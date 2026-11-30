import { InjectQueue } from '@nestjs/bullmq';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Queue } from 'bullmq';
import {
  parseWorkspacePlan,
  type PlanRateLimitConfig,
  readPlanRateLimitConfig,
  resolvePlanLimits,
} from '../../common/billing/plan-entitlements.js';
import { QuotaExceededException } from '../../common/billing/quota-exceeded.exception.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import {
  QUOTA_ALERT_JOB_NAMES,
  QUOTA_ALERTS_QUEUE,
  type QuotaAlertJobPayload,
  type QuotaAlertKind,
} from '../../common/queue/queue.constants.js';
import { RedisService } from '../../common/redis/redis.service.js';
import type { BillingMode, EnvConfig } from '../../config/env.validation.js';
import { WorkspacePlan } from '../../generated/prisma/enums.js';
import { BILLING_METER, type BillingMeterPort } from './billing-meter.port.js';
import { QuotaEvents } from './quota-events.js';

export type QuotaState = 'OK' | 'WARNING' | 'EXCEEDED' | 'OVERAGE' | 'UNLIMITED';

export const QUOTA_COUNTER_TTL_SEC = 40 * 24 * 60 * 60;
const QUOTA_ALERT_DEDUPE_TTL_SEC = 3_456_000;
const WARNING_RATIO = 0.8;
const PLAN_CACHE_KEY_PREFIX = 'workspace:plan:';
const PLAN_CACHE_TTL_SEC = 300;

type QuotaMode = 'hard' | 'soft' | 'none';

/**
 * Atomically increments the monthly counter and applies the plan policy.
 * KEYS[1] counter | ARGV: delta, limit, mode (`hard`|`soft`|`none`), ttlSeconds
 * Returns `{ allowed, count, overageDelta }`; a rejected `hard` increment is rolled back with `DECRBY`.
 */
export const DELIVERY_QUOTA_LUA = `
local delta = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
local mode = ARGV[3]
local ttl = tonumber(ARGV[4])

local newCount = redis.call("INCRBY", KEYS[1], delta)
redis.call("EXPIRE", KEYS[1], ttl, "NX")

if mode == "hard" and newCount > limit then
  redis.call("DECRBY", KEYS[1], delta)
  return { 0, newCount - delta, 0 }
end

local overageDelta = 0
if mode == "soft" and newCount > limit then
  overageDelta = newCount - math.max(limit, newCount - delta)
end

return { 1, newCount, overageDelta }
`;

export interface QuotaReservation {
  readonly allowed: boolean;
  readonly state: QuotaState;
  readonly workspaceId: string;
  readonly plan: WorkspacePlan;
  readonly period: string;
  readonly delta: number;
  readonly count: number;
  readonly limit: number;
  readonly overage: number;
  readonly overageDelta: number;
  readonly resetEpochSec: number;
}

export interface WorkspaceQuotaUsage {
  readonly period: string;
  readonly count: number;
  readonly limit: number;
  readonly remaining: number;
  readonly quotaState: QuotaState;
  readonly overageCount: number;
  readonly resetEpochSec: number;
}

export function formatQuotaPeriod(now: Date): string {
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
}

export function nextQuotaResetEpochSec(now: Date): number {
  return Math.floor(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1) / 1_000);
}

export function quotaCounterKey(workspaceId: string, period: string): string {
  return `kmq:quota:deliveries:${workspaceId}:${period}`;
}

export function quotaAlertKey(workspaceId: string, period: string, threshold: number): string {
  return `kmq:quota:alert:${workspaceId}:${period}:${threshold}`;
}

function classifyState(mode: QuotaMode, count: number, limit: number): QuotaState {
  if (mode === 'none') {
    return 'UNLIMITED';
  }
  if (mode === 'soft' && count > limit) {
    return 'OVERAGE';
  }
  if (mode === 'hard' && count >= limit) {
    return 'EXCEEDED';
  }
  return count >= Math.ceil(limit * WARNING_RATIO) ? 'WARNING' : 'OK';
}

@Injectable()
export class DeliveryQuotaService {
  readonly #logger = new Logger(DeliveryQuotaService.name);
  readonly #redisService: RedisService;
  readonly #prismaService: PrismaService;
  readonly #billingMeter: BillingMeterPort;
  readonly #quotaEvents: QuotaEvents;
  readonly #alertsQueue: Queue<QuotaAlertJobPayload, unknown, string>;
  readonly #billingMode: BillingMode;
  readonly #planConfig: PlanRateLimitConfig;

  constructor(
    redisService: RedisService,
    prismaService: PrismaService,
    configService: ConfigService<EnvConfig, true>,
    @Inject(BILLING_METER) billingMeter: BillingMeterPort,
    quotaEvents: QuotaEvents,
    @InjectQueue(QUOTA_ALERTS_QUEUE) alertsQueue: Queue<QuotaAlertJobPayload, unknown, string>,
  ) {
    this.#redisService = redisService;
    this.#prismaService = prismaService;
    this.#billingMeter = billingMeter;
    this.#quotaEvents = quotaEvents;
    this.#alertsQueue = alertsQueue;
    this.#billingMode = configService.get('BILLING_MODE', { infer: true });
    this.#planConfig = readPlanRateLimitConfig(configService);
  }

  /**
   * Atomically accounts `delta` deliveries. Never throws for quota reasons: inspect `allowed` (hard-capped
   * `FREE` plans return `allowed: false`, `state: 'EXCEEDED'`).
   */
  async reserve(workspaceId: string, delta: number, now: Date = new Date()): Promise<QuotaReservation> {
    const plan = await this.#resolvePlan(workspaceId);
    const limit = resolvePlanLimits(plan, this.#planConfig).monthlyDeliveries;
    const mode = this.#resolveMode(plan);
    const period = formatQuotaPeriod(now);
    const resetEpochSec = nextQuotaResetEpochSec(now);

    const raw = await this.#redisService.eval(
      DELIVERY_QUOTA_LUA,
      [quotaCounterKey(workspaceId, period)],
      [delta, limit, mode, QUOTA_COUNTER_TTL_SEC],
    );

    if (!Array.isArray(raw) || raw.length < 3) {
      throw new Error('Unexpected response from Redis delivery quota script');
    }

    const allowed = Number(raw[0]) === 1;
    const count = Number(raw[1]);
    const overageDelta = Number(raw[2]);

    const reservation: QuotaReservation = {
      allowed,
      state: allowed ? classifyState(mode, count, limit) : 'EXCEEDED',
      workspaceId,
      plan,
      period,
      delta,
      count,
      limit,
      overage: mode === 'soft' ? Math.max(0, count - limit) : 0,
      overageDelta,
      resetEpochSec,
    };

    if (allowed && mode !== 'none') {
      await this.#afterIncrement(reservation, mode);
    }

    return reservation;
  }

  /** Like `reserve`, but raises `QuotaExceededException` (`429`) when the hard cap rejects the increment. */
  async reserveOrThrow(workspaceId: string, delta: number): Promise<QuotaReservation> {
    const reservation = await this.reserve(workspaceId, delta);
    if (!reservation.allowed) {
      throw new QuotaExceededException({
        limit: reservation.limit,
        resetEpochSec: reservation.resetEpochSec,
        period: reservation.period,
      });
    }
    return reservation;
  }

  /** Returns a reservation's units when the guarded write failed. Rejected reservations were already rolled back. */
  async release(reservation: QuotaReservation): Promise<void> {
    if (!reservation.allowed || reservation.delta <= 0) {
      return;
    }
    try {
      await this.#redisService
        .getClient()
        .decrby(quotaCounterKey(reservation.workspaceId, reservation.period), reservation.delta);
    } catch (error: unknown) {
      this.#logger.warn(
        `Failed to release quota reservation for workspace ${reservation.workspaceId}: ${
          error instanceof Error ? error.message : 'unknown error'
        }`,
      );
    }
  }

  async getUsage(workspaceId: string, plan: WorkspacePlan, now: Date = new Date()): Promise<WorkspaceQuotaUsage> {
    const limit = resolvePlanLimits(plan, this.#planConfig).monthlyDeliveries;
    const mode = this.#resolveMode(plan);
    const period = formatQuotaPeriod(now);
    const raw = await this.#redisService.get(quotaCounterKey(workspaceId, period));
    const parsed = raw === null ? 0 : Number.parseInt(raw, 10);
    const count = Number.isFinite(parsed) ? Math.max(0, parsed) : 0;

    return {
      period,
      count,
      limit,
      remaining: Math.max(0, limit - count),
      quotaState: classifyState(mode, count, limit),
      overageCount: mode === 'soft' ? Math.max(0, count - limit) : 0,
      resetEpochSec: nextQuotaResetEpochSec(now),
    };
  }

  #resolveMode(plan: WorkspacePlan): QuotaMode {
    if (this.#billingMode !== 'cloud') {
      return 'none';
    }
    return plan === WorkspacePlan.FREE ? 'hard' : 'soft';
  }

  async #afterIncrement(reservation: QuotaReservation, mode: QuotaMode): Promise<void> {
    const previous = reservation.count - reservation.delta;

    if (reservation.overageDelta > 0) {
      try {
        await this.#billingMeter.recordOverage({
          workspaceId: reservation.workspaceId,
          period: reservation.period,
          overageDelta: reservation.overageDelta,
          totalCount: reservation.count,
          overageTotal: reservation.overage,
        });
      } catch (error: unknown) {
        this.#logger.error(
          `Billing meter failed for workspace ${reservation.workspaceId}: ${
            error instanceof Error ? error.message : 'unknown error'
          }`,
        );
      }
    }

    const warningAt = Math.ceil(reservation.limit * WARNING_RATIO);
    if (previous < warningAt && reservation.count >= warningAt) {
      await this.#raiseAlert(reservation, 80, 'WARNING');
    }

    if (mode === 'hard' && previous < reservation.limit && reservation.count >= reservation.limit) {
      await this.#raiseAlert(reservation, 100, 'LIMIT_REACHED');
    } else if (mode === 'soft' && previous <= reservation.limit && reservation.count > reservation.limit) {
      await this.#raiseAlert(reservation, 100, 'OVERAGE_STARTED');
    }
  }

  async #raiseAlert(
    reservation: QuotaReservation,
    threshold: 80 | 100,
    kind: QuotaAlertKind,
  ): Promise<void> {
    try {
      const first = await this.#redisService.setNxEx(
        quotaAlertKey(reservation.workspaceId, reservation.period, threshold),
        QUOTA_ALERT_DEDUPE_TTL_SEC,
        '1',
      );
      if (!first) {
        return;
      }

      const payload: QuotaAlertJobPayload = {
        workspaceId: reservation.workspaceId,
        period: reservation.period,
        threshold,
        kind,
        plan: reservation.plan,
        count: reservation.count,
        limit: reservation.limit,
      };

      this.#quotaEvents.emit({ type: 'quota.threshold_reached', ...payload });
      await this.#alertsQueue.add(QUOTA_ALERT_JOB_NAMES.SEND_QUOTA_ALERT, payload, {
        jobId: `quota-alert:${reservation.workspaceId}:${reservation.period}:${threshold}`,
      });
    } catch (error: unknown) {
      this.#logger.error(
        `Quota alert (${kind}) failed for workspace ${reservation.workspaceId}: ${
          error instanceof Error ? error.message : 'unknown error'
        }`,
      );
    }
  }

  async #resolvePlan(workspaceId: string): Promise<WorkspacePlan> {
    const cacheKey = `${PLAN_CACHE_KEY_PREFIX}${workspaceId}`;
    const cached = await this.#redisService.get(cacheKey);
    const parsedCached = cached === null ? null : parseWorkspacePlan(cached);
    if (parsedCached !== null) {
      return parsedCached;
    }

    const workspace = await this.#prismaService.workspace.findUnique({
      where: { id: workspaceId },
      select: { plan: true },
    });
    if (!workspace) {
      return WorkspacePlan.FREE;
    }

    await this.#redisService.setEx(cacheKey, PLAN_CACHE_TTL_SEC, workspace.plan);
    return workspace.plan;
  }
}
