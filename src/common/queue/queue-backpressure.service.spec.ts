import type { ConfigService } from '@nestjs/config';
import type { Queue } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import type { EnvConfig } from '../../config/env.validation.js';
import type { RedisService } from '../redis/redis.service.js';
import {
  DEFAULT_BACKPRESSURE_RETRY_AFTER_SEC,
  QueueBackpressureException,
} from './queue-backpressure.exception.js';
import {
  QUEUE_WAITING_CACHE_KEY,
  QUEUE_WAITING_CACHE_TTL_MS,
  QueueBackpressureService,
} from './queue-backpressure.service.js';
import type { DeliveryJobPayload } from './queue.constants.js';

describe('QueueBackpressureService', () => {
  function buildHarness(maxWaiting = 50_000) {
    const getWaitingCount = vi.fn<() => Promise<number>>();
    const redisGet = vi.fn<(key: string) => Promise<string | null>>().mockResolvedValue(null);
    const redisSetPx = vi
      .fn<(key: string, ttlMs: number, value: string) => Promise<void>>()
      .mockResolvedValue(undefined);

    const service = new QueueBackpressureService(
      { getWaitingCount } as unknown as Queue<DeliveryJobPayload, unknown, string>,
      { get: redisGet, setPx: redisSetPx } as unknown as RedisService,
      {
        get: (key: keyof EnvConfig) =>
          key === 'MAX_QUEUE_WAITING_JOBS' ? maxWaiting : undefined,
      } as unknown as ConfigService<EnvConfig, true>,
    );

    return { service, getWaitingCount, redisGet, redisSetPx };
  }

  it('fetches BullMQ waiting count on cache miss, caches it for 500ms in Redis, and serves cached value on hit', async () => {
    const { service, getWaitingCount, redisGet, redisSetPx } = buildHarness(50_000);

    getWaitingCount.mockResolvedValueOnce(1_234);
    await expect(service.assertCapacity()).resolves.toBeUndefined();
    expect(redisGet).toHaveBeenCalledWith(QUEUE_WAITING_CACHE_KEY);
    expect(getWaitingCount).toHaveBeenCalledOnce();
    expect(redisSetPx).toHaveBeenCalledWith(
      QUEUE_WAITING_CACHE_KEY,
      QUEUE_WAITING_CACHE_TTL_MS,
      '1234',
    );

    redisGet.mockResolvedValueOnce('1234');
    await expect(service.assertCapacity()).resolves.toBeUndefined();
    expect(getWaitingCount).toHaveBeenCalledOnce();
  });

  it('rejects with 503 QueueBackpressureException (Retry-After: 5) when waiting jobs reach or exceed MAX_QUEUE_WAITING_JOBS', async () => {
    const { service, getWaitingCount, redisGet } = buildHarness(100);

    getWaitingCount.mockResolvedValueOnce(99);
    await expect(service.assertCapacity()).resolves.toBeUndefined();

    redisGet.mockResolvedValueOnce('100');
    const err = await service.assertCapacity().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(QueueBackpressureException);
    const backpressureErr = err as QueueBackpressureException;
    expect(backpressureErr.getStatus()).toBe(503);
    expect(backpressureErr.retryAfterSec).toBe(DEFAULT_BACKPRESSURE_RETRY_AFTER_SEC);
    expect(backpressureErr.waitingJobs).toBe(100);
    expect(backpressureErr.maxWaitingJobs).toBe(100);

    redisGet.mockResolvedValueOnce('150');
    await expect(service.assertCapacity()).rejects.toBeInstanceOf(QueueBackpressureException);
  });
});
