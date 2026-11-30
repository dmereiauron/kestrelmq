import type { ConfigService } from '@nestjs/config';
import type { Queue } from 'bullmq';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { QuotaExceededException } from '../../common/billing/quota-exceeded.exception.js';
import type { PrismaService } from '../../common/prisma/prisma.service.js';
import {
  QUOTA_ALERT_JOB_NAMES,
  type QuotaAlertJobPayload,
} from '../../common/queue/queue.constants.js';
import type { RedisService } from '../../common/redis/redis.service.js';
import type { BillingMode, EnvConfig } from '../../config/env.validation.js';
import { WorkspacePlan } from '../../generated/prisma/enums.js';
import type { BillingMeterPort } from './billing-meter.port.js';
import {
  DELIVERY_QUOTA_LUA,
  DeliveryQuotaService,
  formatQuotaPeriod,
  nextQuotaResetEpochSec,
  quotaAlertKey,
  quotaCounterKey,
} from './delivery-quota.service.js';
import { QuotaEvents } from './quota-events.js';

const WORKSPACE_ID = '7b0e7a4e-2f44-4a3d-8f3b-0a1b2c3d4e5f';
const NOW = new Date('2026-11-15T12:00:00.000Z');
const PERIOD = '2026-11';

interface Harness {
  readonly service: DeliveryQuotaService;
  readonly counters: Map<string, number>;
  readonly alertKeys: Set<string>;
  readonly meter: { recordOverage: ReturnType<typeof vi.fn> };
  readonly queueAdd: ReturnType<typeof vi.fn>;
  readonly events: QuotaEvents;
  readonly evalMock: ReturnType<typeof vi.fn>;
  readonly decrby: ReturnType<typeof vi.fn>;
}

function build(plan: WorkspacePlan, billingMode: BillingMode, startCount = 0): Harness {
  const counters = new Map<string, number>([[quotaCounterKey(WORKSPACE_ID, PERIOD), startCount]]);
  const alertKeys = new Set<string>();

  // Mirrors DELIVERY_QUOTA_LUA semantics so service behavior can be exercised without a Redis server.
  const evalMock = vi.fn(
    async (
      script: string,
      keys: readonly string[],
      args: readonly (string | number)[],
    ): Promise<unknown> => {
      expect(script).toBe(DELIVERY_QUOTA_LUA);
      const [delta, limit, mode] = [Number(args[0]), Number(args[1]), String(args[2])];
      const key = keys[0]!;
      const newCount = (counters.get(key) ?? 0) + delta;
      counters.set(key, newCount);
      if (mode === 'hard' && newCount > limit) {
        counters.set(key, newCount - delta);
        return [0, newCount - delta, 0];
      }
      const overageDelta = mode === 'soft' && newCount > limit ? newCount - Math.max(limit, newCount - delta) : 0;
      return [1, newCount, overageDelta];
    },
  );

  const decrby = vi.fn(async (key: string, delta: number) => {
    counters.set(key, (counters.get(key) ?? 0) - delta);
  });

  const redisService = {
    eval: evalMock,
    get: vi.fn(async (key: string) => {
      if (key.startsWith('workspace:plan:')) return plan;
      const value = counters.get(key);
      return value === undefined ? null : String(value);
    }),
    setEx: vi.fn(),
    setNxEx: vi.fn(async (key: string) => {
      if (alertKeys.has(key)) return false;
      alertKeys.add(key);
      return true;
    }),
    getClient: () => ({ decrby }),
  } as unknown as RedisService;

  const meter = { recordOverage: vi.fn().mockResolvedValue(undefined) };
  const queueAdd = vi.fn().mockResolvedValue({});
  const events = new QuotaEvents();
  const config: Record<string, unknown> = {
    BILLING_MODE: billingMode,
    RATE_LIMIT_WINDOW_MS: 60_000,
    RATE_LIMIT_FREE_MAX: 60,
    RATE_LIMIT_PRO_MAX: 3_000,
  };

  const service = new DeliveryQuotaService(
    redisService,
    {} as unknown as PrismaService,
    { get: (key: string) => config[key] } as unknown as ConfigService<EnvConfig, true>,
    meter as unknown as BillingMeterPort,
    events,
    { add: queueAdd } as unknown as Queue<QuotaAlertJobPayload, unknown, string>,
  );

  return { service, counters, alertKeys, meter, queueAdd, events, evalMock, decrby };
}

describe('quota helpers', () => {
  it('uses UTC calendar-month periods and reset boundaries', () => {
    expect(formatQuotaPeriod(new Date('2026-01-31T23:59:59.999Z'))).toBe('2026-01');
    expect(formatQuotaPeriod(new Date('2026-12-01T00:00:00.000Z'))).toBe('2026-12');
    expect(nextQuotaResetEpochSec(new Date('2026-12-15T00:00:00.000Z'))).toBe(
      Date.UTC(2027, 0, 1) / 1_000,
    );
    expect(quotaCounterKey('ws', '2026-11')).toBe('kmq:quota:deliveries:ws:2026-11');
    expect(quotaAlertKey('ws', '2026-11', 80)).toBe('kmq:quota:alert:ws:2026-11:80');
  });

  it('ships a Lua script that increments, sets a 40-day TTL with NX, and rolls back hard-cap rejections', () => {
    expect(DELIVERY_QUOTA_LUA).toContain('INCRBY');
    expect(DELIVERY_QUOTA_LUA).toContain('"EXPIRE", KEYS[1], ttl, "NX"');
    expect(DELIVERY_QUOTA_LUA).toContain('DECRBY');
  });
});

describe('DeliveryQuotaService', () => {
  let harness: Harness;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });

  describe('FREE (hard cap 10,000)', () => {
    beforeEach(() => {
      harness = build(WorkspacePlan.FREE, 'cloud', 9_999);
    });

    it('allows the 10,000th delivery, then blocks 10,001 with rollback and 429 headers data', async () => {
      const at10k = await harness.service.reserve(WORKSPACE_ID, 1);
      expect(at10k).toMatchObject({ allowed: true, count: 10_000, limit: 10_000, overage: 0 });

      const blocked = await harness.service.reserve(WORKSPACE_ID, 1);
      expect(blocked).toMatchObject({
        allowed: false,
        state: 'EXCEEDED',
        count: 10_000,
        limit: 10_000,
        overage: 0,
        overageDelta: 0,
      });
      expect(harness.counters.get(quotaCounterKey(WORKSPACE_ID, PERIOD))).toBe(10_000);

      await expect(harness.service.reserveOrThrow(WORKSPACE_ID, 1)).rejects.toMatchObject({
        name: 'QuotaExceededException',
        quota: { limit: 10_000, period: PERIOD, resetEpochSec: Date.UTC(2026, 11, 1) / 1_000 },
      });
      await expect(harness.service.reserveOrThrow(WORKSPACE_ID, 1)).rejects.toBeInstanceOf(
        QuotaExceededException,
      );
      expect(harness.counters.get(quotaCounterKey(WORKSPACE_ID, PERIOD))).toBe(10_000);
      expect(harness.meter.recordOverage).not.toHaveBeenCalled();
    });

    it('rejects a batch atomically when it would cross the cap', async () => {
      const result = await harness.service.reserve(WORKSPACE_ID, 5);
      expect(result.allowed).toBe(false);
      expect(harness.counters.get(quotaCounterKey(WORKSPACE_ID, PERIOD))).toBe(9_999);
    });

    it('sends a single LIMIT_REACHED alert when the cap is reached and dedupes concurrent crossings', async () => {
      await harness.service.reserve(WORKSPACE_ID, 1); // 10,000 -> limit reached
      await harness.service.reserve(WORKSPACE_ID, 1); // rejected, no second alert

      const alerts = harness.queueAdd.mock.calls.filter(
        ([name]) => name === QUOTA_ALERT_JOB_NAMES.SEND_QUOTA_ALERT,
      );
      // 99.99% -> 100% crosses 80% (already past: previous 9,999 >= 8,000) so only LIMIT_REACHED fires.
      expect(alerts.map(([, payload]) => (payload as QuotaAlertJobPayload).kind)).toEqual([
        'LIMIT_REACHED',
      ]);
      expect(harness.alertKeys.has(quotaAlertKey(WORKSPACE_ID, PERIOD, 100))).toBe(true);
    });

    it('releases a reservation (DECRBY) but ignores rejected ones', async () => {
      const ok = await harness.service.reserve(WORKSPACE_ID, 1);
      await harness.service.release(ok);
      expect(harness.decrby).toHaveBeenCalledWith(quotaCounterKey(WORKSPACE_ID, PERIOD), 1);

      harness.decrby.mockClear();
      const full = build(WorkspacePlan.FREE, 'cloud', 10_000);
      const rejected = await full.service.reserve(WORKSPACE_ID, 1);
      await full.service.release(rejected);
      expect(full.decrby).not.toHaveBeenCalled();
    });
  });

  describe('thresholds', () => {
    it('fires exactly one WARNING at 80% (deduplicated via SET NX) and emits a domain event', async () => {
      harness = build(WorkspacePlan.FREE, 'cloud', 7_998);
      const listener = vi.fn();
      harness.events.subscribe(listener);

      await harness.service.reserve(WORKSPACE_ID, 1); // 7,999 - below
      expect(harness.queueAdd).not.toHaveBeenCalled();

      const crossing = await harness.service.reserve(WORKSPACE_ID, 1); // 8,000
      expect(crossing.state).toBe('WARNING');
      await harness.service.reserve(WORKSPACE_ID, 1); // 8,001 - already past, no re-fire

      expect(harness.queueAdd).toHaveBeenCalledTimes(1);
      expect(harness.queueAdd).toHaveBeenCalledWith(
        QUOTA_ALERT_JOB_NAMES.SEND_QUOTA_ALERT,
        expect.objectContaining({
          workspaceId: WORKSPACE_ID,
          period: PERIOD,
          threshold: 80,
          kind: 'WARNING',
          count: 8_000,
          limit: 10_000,
        }),
        { jobId: `quota-alert:${WORKSPACE_ID}:${PERIOD}:80` },
      );
      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener.mock.calls[0]![0]).toMatchObject({
        type: 'quota.threshold_reached',
        kind: 'WARNING',
      });
    });

    it('does not re-alert when the dedupe key already exists (e.g. after a rollback re-crossing)', async () => {
      harness = build(WorkspacePlan.FREE, 'cloud', 7_999);
      harness.alertKeys.add(quotaAlertKey(WORKSPACE_ID, PERIOD, 80));

      await harness.service.reserve(WORKSPACE_ID, 1);

      expect(harness.queueAdd).not.toHaveBeenCalled();
    });

    it('never fails the reservation when alert enqueueing breaks', async () => {
      harness = build(WorkspacePlan.FREE, 'cloud', 7_999);
      harness.queueAdd.mockRejectedValueOnce(new Error('redis blip'));

      await expect(harness.service.reserve(WORKSPACE_ID, 1)).resolves.toMatchObject({ allowed: true });
    });
  });

  describe('PRO (soft cap 500,000 + overage metering)', () => {
    it('never blocks past 500,000, keeps the increment and reports overage to BillingMeterPort', async () => {
      harness = build(WorkspacePlan.PRO, 'cloud', 500_000);

      const result = await harness.service.reserve(WORKSPACE_ID, 1);

      expect(result).toMatchObject({
        allowed: true,
        state: 'OVERAGE',
        count: 500_001,
        limit: 500_000,
        overage: 1,
        overageDelta: 1,
      });
      expect(harness.counters.get(quotaCounterKey(WORKSPACE_ID, PERIOD))).toBe(500_001);
      expect(harness.meter.recordOverage).toHaveBeenCalledWith({
        workspaceId: WORKSPACE_ID,
        period: PERIOD,
        overageDelta: 1,
        totalCount: 500_001,
        overageTotal: 1,
      });
    });

    it('meters only the portion of a batch above the allowance', async () => {
      harness = build(WorkspacePlan.PRO, 'cloud', 499_995);

      const result = await harness.service.reserve(WORKSPACE_ID, 10);

      expect(result).toMatchObject({ allowed: true, count: 500_005, overage: 5, overageDelta: 5 });
      expect(harness.meter.recordOverage).toHaveBeenCalledWith(
        expect.objectContaining({ overageDelta: 5, overageTotal: 5, totalCount: 500_005 }),
      );
    });

    it('sends WARNING at 80% and a single OVERAGE_STARTED when the allowance is first exceeded', async () => {
      harness = build(WorkspacePlan.PRO, 'cloud', 399_999);

      await harness.service.reserve(WORKSPACE_ID, 1); // 400,000 -> WARNING
      const harness2 = harness;
      harness2.counters.set(quotaCounterKey(WORKSPACE_ID, PERIOD), 499_999);
      await harness2.service.reserve(WORKSPACE_ID, 1); // 500,000 -> at limit, not overage yet
      await harness2.service.reserve(WORKSPACE_ID, 1); // 500,001 -> OVERAGE_STARTED
      await harness2.service.reserve(WORKSPACE_ID, 1); // 500,002 -> no new alert

      const kinds = harness2.queueAdd.mock.calls.map(
        ([, payload]) => (payload as QuotaAlertJobPayload).kind,
      );
      expect(kinds).toEqual(['WARNING', 'OVERAGE_STARTED']);
      expect(harness2.meter.recordOverage).toHaveBeenCalledTimes(2);
    });

    it('still delivers when the billing meter fails', async () => {
      harness = build(WorkspacePlan.PRO, 'cloud', 500_000);
      harness.meter.recordOverage.mockRejectedValueOnce(new Error('meter down'));

      await expect(harness.service.reserve(WORKSPACE_ID, 1)).resolves.toMatchObject({
        allowed: true,
        state: 'OVERAGE',
      });
    });
  });

  describe('BILLING_MODE=self-hosted', () => {
    it('tracks usage without blocking, metering or alerting (UNLIMITED)', async () => {
      harness = build(WorkspacePlan.FREE, 'self-hosted', 50_000);

      const result = await harness.service.reserve(WORKSPACE_ID, 3);

      expect(result).toMatchObject({ allowed: true, state: 'UNLIMITED', count: 50_003, overage: 0 });
      expect(harness.evalMock.mock.calls[0]![2][2]).toBe('none');
      expect(harness.meter.recordOverage).not.toHaveBeenCalled();
      expect(harness.queueAdd).not.toHaveBeenCalled();
    });
  });

  describe('getUsage', () => {
    it.each([
      [WorkspacePlan.FREE, 'cloud', 100, 'OK', 0],
      [WorkspacePlan.FREE, 'cloud', 8_000, 'WARNING', 0],
      [WorkspacePlan.FREE, 'cloud', 10_000, 'EXCEEDED', 0],
      [WorkspacePlan.PRO, 'cloud', 450_000, 'WARNING', 0],
      [WorkspacePlan.PRO, 'cloud', 500_000, 'WARNING', 0],
      [WorkspacePlan.PRO, 'cloud', 500_250, 'OVERAGE', 250],
      [WorkspacePlan.PRO, 'self-hosted', 900_000, 'UNLIMITED', 0],
    ] as const)('%s/%s count=%i -> %s (overage %i)', async (plan, mode, count, state, overage) => {
      harness = build(plan, mode, count);

      const usage = await harness.service.getUsage(WORKSPACE_ID, plan, NOW);

      expect(usage).toMatchObject({
        period: PERIOD,
        count,
        quotaState: state,
        overageCount: overage,
        resetEpochSec: Date.UTC(2026, 11, 1) / 1_000,
      });
      expect(usage.limit).toBe(plan === WorkspacePlan.FREE ? 10_000 : 500_000);
    });

    it('reports zero usage when no counter exists yet', async () => {
      harness = build(WorkspacePlan.FREE, 'cloud');
      harness.counters.clear();

      await expect(harness.service.getUsage(WORKSPACE_ID, WorkspacePlan.FREE, NOW)).resolves.toMatchObject({
        count: 0,
        remaining: 10_000,
        quotaState: 'OK',
      });
    });
  });
});
