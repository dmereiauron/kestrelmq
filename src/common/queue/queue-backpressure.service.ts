import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Queue } from 'bullmq';
import type { EnvConfig } from '../../config/env.validation.js';
import { RedisService } from '../redis/redis.service.js';
import { QueueBackpressureException } from './queue-backpressure.exception.js';
import { DELIVERIES_QUEUE, type DeliveryJobPayload } from './queue.constants.js';

export const QUEUE_WAITING_CACHE_KEY = 'kmq:queue:deliveries:waiting' as const;
export const QUEUE_WAITING_CACHE_TTL_MS = 500 as const;
export const DEFAULT_MAX_QUEUE_WAITING_JOBS = 50_000 as const;

/**
 * Global delivery queue backpressure gate. Caches BullMQ's `waiting` job count in Redis for `500ms` so high-RPS
 * ingest traffic avoids repeated multi-key BullMQ Lua roundtrips, and rejects new ingest requests with `503`
 * (`Retry-After: 5`) when `waiting >= MAX_QUEUE_WAITING_JOBS`.
 */
@Injectable()
export class QueueBackpressureService {
  readonly #logger = new Logger(QueueBackpressureService.name);
  readonly #deliveriesQueue: Queue<DeliveryJobPayload, unknown, string>;
  readonly #redisService: RedisService;
  readonly #maxWaitingJobs: number;

  constructor(
    @InjectQueue(DELIVERIES_QUEUE) deliveriesQueue: Queue<DeliveryJobPayload, unknown, string>,
    redisService: RedisService,
    configService: ConfigService<EnvConfig, true>,
  ) {
    this.#deliveriesQueue = deliveriesQueue;
    this.#redisService = redisService;
    this.#maxWaitingJobs =
      configService.get('MAX_QUEUE_WAITING_JOBS', { infer: true }) ??
      DEFAULT_MAX_QUEUE_WAITING_JOBS;
  }

  async getWaitingCount(): Promise<number> {
    const cached = await this.#readCachedCount();
    if (cached !== null) {
      return cached;
    }

    const waiting = await this.#deliveriesQueue.getWaitingCount();
    await this.#writeCachedCount(waiting);
    return waiting;
  }

  async assertCapacity(): Promise<void> {
    const waiting = await this.getWaitingCount();
    if (waiting >= this.#maxWaitingJobs) {
      throw new QueueBackpressureException(waiting, this.#maxWaitingJobs);
    }
  }

  async #readCachedCount(): Promise<number | null> {
    try {
      const raw = await this.#redisService.get(QUEUE_WAITING_CACHE_KEY);
      if (raw === null) {
        return null;
      }
      const parsed = Number.parseInt(raw, 10);
      return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
    } catch (error: unknown) {
      this.#logger.warn(
        `Queue waiting-count cache read failed, probing BullMQ directly: ${describeError(error)}`,
      );
      return null;
    }
  }

  async #writeCachedCount(waiting: number): Promise<void> {
    try {
      await this.#redisService.setPx(
        QUEUE_WAITING_CACHE_KEY,
        QUEUE_WAITING_CACHE_TTL_MS,
        String(waiting),
      );
    } catch (error: unknown) {
      this.#logger.warn(`Queue waiting-count cache write failed: ${describeError(error)}`);
    }
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error';
}
