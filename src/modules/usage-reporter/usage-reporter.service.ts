import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { RedisService } from '../../common/redis/redis.service.js';
import type { EnvConfig } from '../../config/env.validation.js';

export const USAGE_FLUSH_INTERVAL_MS = 60_000;
export const USAGE_REQUEST_TIMEOUT_MS = 10_000;
/** Workspaces drained per HTTP batch. */
export const USAGE_MAX_WORKSPACES_PER_BATCH = 500;
const MAX_BATCHES_PER_FLUSH = 20;

export const USAGE_PENDING_INDEX_KEY = 'usage:pending:index' as const;

export function usagePendingKey(coreWorkspaceId: string): string {
  return `usage:pending:${coreWorkspaceId}`;
}

/**
 * Atomically pops up to ARGV[1] workspace ids from the pending index and drains their counters.
 * Returns a flat array `[id1, count1, id2, count2, ...]`.
 */
export const DRAIN_USAGE_LUA = `
local ids = redis.call("SPOP", KEYS[1], tonumber(ARGV[1]))
local out = {}
for _, id in ipairs(ids) do
  local key = "usage:pending:" .. id
  local value = redis.call("GET", key)
  redis.call("DEL", key)
  if value then
    out[#out + 1] = id
    out[#out + 1] = value
  end
end
return out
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

export interface UsageFlushResult {
  readonly batches: number;
  readonly reportedWorkspaces: number;
  readonly reportedDeliveries: number;
  readonly failedBatches: number;
}

/**
 * Optional asynchronous usage reporter. Active only when `CLOUD_USAGE_WEBHOOK_URL` is set: the delivery worker
 * increments `usage:pending:{coreWorkspaceId}` on every successful delivery and this service drains the counters
 * every 60 seconds and POSTs them to the control plane. Failed batches are merged back into Redis, so no usage is
 * lost. Runs in the worker process only (outbound HTTP never happens in the API request path).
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
        const deliveries = await this.#drain();
        if (deliveries.length === 0) {
          break;
        }
        batches += 1;

        const payload: UsageBatchPayload = {
          batchId: randomUUID(),
          timestamp: new Date().toISOString(),
          deliveries,
        };

        if (await this.#send(payload)) {
          reportedWorkspaces += deliveries.length;
          reportedDeliveries += deliveries.reduce((sum, item) => sum + item.count, 0);
        } else {
          failedBatches += 1;
          await this.#requeue(deliveries);
          // The control plane is unreachable or failing: retry on the next tick rather than hammering it.
          break;
        }

        if (deliveries.length < USAGE_MAX_WORKSPACES_PER_BATCH) {
          break;
        }
      }
    } catch (error: unknown) {
      this.#logger.error(`Usage flush failed: ${describe(error)}`);
    }

    return { batches, reportedWorkspaces, reportedDeliveries, failedBatches };
  }

  async #drain(): Promise<UsageDeliveryCount[]> {
    const raw = await this.#redisService.eval(
      DRAIN_USAGE_LUA,
      [USAGE_PENDING_INDEX_KEY],
      [USAGE_MAX_WORKSPACES_PER_BATCH],
    );
    if (!Array.isArray(raw)) {
      return [];
    }
    const deliveries: UsageDeliveryCount[] = [];
    for (let index = 0; index + 1 < raw.length; index += 2) {
      const count = Number(raw[index + 1]);
      if (Number.isInteger(count) && count > 0) {
        deliveries.push({ coreWorkspaceId: String(raw[index]), count });
      }
    }
    return deliveries;
  }

  /** Returns `true` only on a 2xx response; network errors, timeouts and non-2xx are failures. */
  async #send(payload: UsageBatchPayload): Promise<boolean> {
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
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(USAGE_REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) {
        this.#logger.warn(
          `Usage batch ${payload.batchId} rejected with HTTP ${response.status}; counts re-queued`,
        );
        return false;
      }
      return true;
    } catch (error: unknown) {
      this.#logger.warn(`Usage batch ${payload.batchId} failed (${describe(error)}); counts re-queued`);
      return false;
    }
  }

  async #requeue(deliveries: readonly UsageDeliveryCount[]): Promise<void> {
    try {
      const pipeline = this.#redisService.getClient().multi();
      for (const item of deliveries) {
        pipeline.incrby(usagePendingKey(item.coreWorkspaceId), item.count);
        pipeline.sadd(USAGE_PENDING_INDEX_KEY, item.coreWorkspaceId);
      }
      await pipeline.exec();
    } catch (error: unknown) {
      this.#logger.error(
        `Failed to re-queue ${deliveries.length} usage counters: ${describe(error)}; ${JSON.stringify(deliveries)}`,
      );
    }
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error';
}
