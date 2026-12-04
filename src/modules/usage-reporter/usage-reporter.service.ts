import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { RedisService } from '../../common/redis/redis.service.js';
import type { EnvConfig } from '../../config/env.validation.js';

export const USAGE_FLUSH_INTERVAL_MS = 60_000;
export const USAGE_REQUEST_TIMEOUT_MS = 10_000;
/** Workspaces drained per HTTP batch. */
export const USAGE_MAX_WORKSPACES_PER_BATCH = 500;
const MAX_BATCHES_PER_FLUSH = 20;
/** Largest per-workspace `count` the control plane accepts; the remainder stays pending. */
export const USAGE_MAX_COUNT_PER_WORKSPACE = 100_000_000;

export const USAGE_PENDING_INDEX_KEY = 'usage:pending:index' as const;

export function usagePendingKey(coreWorkspaceId: string): string {
  return `usage:pending:${coreWorkspaceId}`;
}

/** The one unacknowledged batch, stored as the exact JSON body that is POSTed. No TTL. */
export const USAGE_INFLIGHT_KEY = 'usage:inflight' as const;

/**
 * Atomically returns the unacknowledged batch, or drains up to ARGV[1] pending counters into a new one.
 * KEYS: in-flight key, pending index. ARGV: workspace limit, batchId, timestamp, per-workspace count cap.
 * Returns `[1, body]` for a replay, `[0, body]` for a new batch, or nil when nothing is pending.
 */
export const CLAIM_USAGE_LUA = `
local existing = redis.call("GET", KEYS[1])
if existing then
  return { 1, existing }
end
local ids = redis.call("SPOP", KEYS[2], tonumber(ARGV[1]))
local cap = tonumber(ARGV[4])
local deliveries = {}
for _, id in ipairs(ids) do
  local key = "usage:pending:" .. id
  local count = tonumber(redis.call("GET", key) or "")
  if count and count > cap then
    redis.call("DECRBY", key, ARGV[4])
    redis.call("SADD", KEYS[2], id)
    count = cap
  else
    redis.call("DEL", key)
  end
  if count and count > 0 then
    deliveries[#deliveries + 1] = { coreWorkspaceId = id, count = count }
  end
end
if #deliveries == 0 then
  return false
end
local body = cjson.encode({ batchId = ARGV[2], timestamp = ARGV[3], deliveries = deliveries })
redis.call("SET", KEYS[1], body)
return { 0, body }
`;

/** Deletes the in-flight batch only if its `batchId` is ARGV[1]. */
export const ACK_USAGE_LUA = `
local body = redis.call("GET", KEYS[1])
if not body then
  return 0
end
local ok, batch = pcall(cjson.decode, body)
if ok and type(batch) == "table" and batch.batchId == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

/** Moves an unreadable in-flight value (ARGV[1]) aside to KEYS[2] without deleting it. */
export const QUARANTINE_USAGE_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  redis.call("RENAME", KEYS[1], KEYS[2])
  return 1
end
return 0
`;

export interface UsageDeliveryCount {
  readonly coreWorkspaceId: string;
  readonly count: number;
}

export interface UsageBatchPayload {
  readonly batchId: string;
  readonly timestamp: string;
  readonly deliveries: readonly UsageDeliveryCount[];
}

const usageBatchSchema = z.object({
  batchId: z.string().min(1),
  timestamp: z.string().min(1),
  deliveries: z.array(z.object({ coreWorkspaceId: z.string(), count: z.number().int().positive() })).min(1),
});

interface ClaimedBatch {
  readonly replay: boolean;
  /** Stored JSON, sent verbatim so every attempt is byte-identical. */
  readonly body: string;
}

export interface UsageFlushResult {
  readonly batches: number;
  readonly reportedWorkspaces: number;
  readonly reportedDeliveries: number;
  readonly failedBatches: number;
}

/**
 * Optional asynchronous usage reporter. Active only when `CLOUD_USAGE_WEBHOOK_URL` is set: the delivery worker
 * increments `usage:pending:{coreWorkspaceId}` on every successful delivery and this service drains the counters
 * every 60 seconds and POSTs them to the control plane. A batch stays in `usage:inflight` until it is
 * acknowledged and is resent unchanged, so the control plane can deduplicate it by `batchId`. Runs in the worker process only (outbound HTTP never happens in the API request path).
 */
@Injectable()
export class UsageReporterService implements OnModuleInit, OnModuleDestroy {
  readonly #logger = new Logger(UsageReporterService.name);
  readonly #redisService: RedisService;
  readonly #webhookUrl: string | undefined;
  readonly #secret: string | undefined;
  #timer: NodeJS.Timeout | null = null;
  #flushing: Promise<UsageFlushResult> | null = null;

  constructor(redisService: RedisService, configService: ConfigService<EnvConfig, true>) {
    this.#redisService = redisService;
    this.#webhookUrl = configService.get('CLOUD_USAGE_WEBHOOK_URL', { infer: true });
    this.#secret = configService.get('CLOUD_USAGE_SECRET', { infer: true });
  }

  get enabled(): boolean {
    return this.#webhookUrl !== undefined && this.#webhookUrl.length > 0;
  }

  onModuleInit(): void {
    if (!this.enabled) {
      return;
    }
    this.#timer = setInterval(() => {
      void this.flush();
    }, USAGE_FLUSH_INTERVAL_MS);
    this.#timer.unref();
    this.#logger.log('Cloud usage reporting enabled (flush every 60s)');
  }

  #stopped = false;

  async onModuleDestroy(): Promise<void> {
    await this.shutdown();
  }

  /** Stops the timer and runs one final flush. Must run while Redis is still connected; idempotent. */
  async shutdown(): Promise<void> {
    if (this.#stopped) {
      return;
    }
    this.#stopped = true;
    if (this.#timer !== null) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
    if (this.enabled) {
      // An in-flight flush may have drained before the last deliveries were counted.
      await this.#flushing;
      await this.flush();
    }
  }

  /** Counts one successful delivery. No-op when reporting is disabled. Never throws. */
  async recordDelivery(coreWorkspaceId: string, count = 1): Promise<void> {
    if (!this.enabled) {
      return;
    }
    try {
      await this.#redisService
        .getClient()
        .multi()
        .incrby(usagePendingKey(coreWorkspaceId), count)
        .sadd(USAGE_PENDING_INDEX_KEY, coreWorkspaceId)
        .exec();
    } catch (error: unknown) {
      this.#logger.warn(`Failed to record usage for workspace ${coreWorkspaceId}: ${describe(error)}`);
    }
  }

  /** Drains pending counters and reports them. Concurrent calls share one in-flight flush. */
  flush(): Promise<UsageFlushResult> {
    if (!this.enabled) {
      return Promise.resolve({ batches: 0, reportedWorkspaces: 0, reportedDeliveries: 0, failedBatches: 0 });
    }
    this.#flushing ??= this.#runFlush().finally(() => {
      this.#flushing = null;
    });
    return this.#flushing;
  }

  async #runFlush(): Promise<UsageFlushResult> {
    let batches = 0;
    let reportedWorkspaces = 0;
    let reportedDeliveries = 0;
    let failedBatches = 0;

    try {
      for (let index = 0; index < MAX_BATCHES_PER_FLUSH; index += 1) {
        const claimed = await this.#claim();
        if (claimed === null) {
          break;
        }
        const payload = parseBatch(claimed.body);
        if (payload === null) {
          await this.#quarantine(claimed.body);
          continue;
        }
        batches += 1;

        if (!(await this.#send(payload.batchId, claimed.body))) {
          failedBatches += 1;
          // The control plane is unreachable or failing: retry on the next tick rather than hammering it.
          break;
        }
        reportedWorkspaces += payload.deliveries.length;
        reportedDeliveries += payload.deliveries.reduce((sum, item) => sum + item.count, 0);
        await this.#redisService.eval(ACK_USAGE_LUA, [USAGE_INFLIGHT_KEY], [payload.batchId]);

        if (!claimed.replay && payload.deliveries.length < USAGE_MAX_WORKSPACES_PER_BATCH) {
          break;
        }
      }
    } catch (error: unknown) {
      this.#logger.error(`Usage flush failed: ${describe(error)}`);
    }

    return { batches, reportedWorkspaces, reportedDeliveries, failedBatches };
  }

  async #claim(): Promise<ClaimedBatch | null> {
    const raw = await this.#redisService.eval(
      CLAIM_USAGE_LUA,
      [USAGE_INFLIGHT_KEY, USAGE_PENDING_INDEX_KEY],
      [USAGE_MAX_WORKSPACES_PER_BATCH, randomUUID(), new Date().toISOString(), USAGE_MAX_COUNT_PER_WORKSPACE],
    );
    if (!Array.isArray(raw)) {
      return null;
    }
    return { replay: Number(raw[0]) === 1, body: String(raw[1]) };
  }

  async #quarantine(body: string): Promise<void> {
    const target = `${USAGE_INFLIGHT_KEY}:corrupt:${Date.now()}`;
    await this.#redisService.eval(QUARANTINE_USAGE_LUA, [USAGE_INFLIGHT_KEY, target], [body]);
    this.#logger.error(`Unreadable usage batch moved to ${target}`);
  }

  /** Returns `true` only on HTTP 200/201; everything else leaves the batch in flight. */
  async #send(batchId: string, body: string): Promise<boolean> {
    if (this.#webhookUrl === undefined) {
      return false;
    }
    try {
      const response = await fetch(this.#webhookUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(this.#secret !== undefined ? { 'x-cloud-secret': this.#secret } : {}),
        },
        body,
        signal: AbortSignal.timeout(USAGE_REQUEST_TIMEOUT_MS),
      });
      if (response.status !== 200 && response.status !== 201) {
        this.#logger.warn(`Usage batch ${batchId} rejected with HTTP ${response.status}; will resend`);
        return false;
      }
      return true;
    } catch (error: unknown) {
      this.#logger.warn(`Usage batch ${batchId} failed (${describe(error)}); will resend`);
      return false;
    }
  }
}

function parseBatch(body: string): UsageBatchPayload | null {
  try {
    const result = usageBatchSchema.safeParse(JSON.parse(body));
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error';
}
