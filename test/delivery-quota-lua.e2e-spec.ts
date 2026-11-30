import { RedisContainer, type StartedRedisContainer } from '@testcontainers/redis';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DELIVERY_QUOTA_LUA,
  QUOTA_COUNTER_TTL_SEC,
} from '../src/modules/billing/delivery-quota.service.js';

describe('DELIVERY_QUOTA_LUA against real Redis', () => {
  let container: StartedRedisContainer;
  let redis: Redis;

  const run = async (
    key: string,
    delta: number,
    limit: number,
    mode: 'hard' | 'soft' | 'none',
  ): Promise<number[]> =>
    (await redis.eval(DELIVERY_QUOTA_LUA, 1, key, delta, limit, mode, QUOTA_COUNTER_TTL_SEC)) as number[];

  beforeAll(async () => {
    container = await new RedisContainer('redis:8.2-alpine').start();
    redis = new Redis(container.getConnectionUrl());
  });

  afterAll(async () => {
    redis.disconnect();
    await container.stop();
  });

  it('hard cap: allows up to the limit, then rejects with rollback (10,001st delivery)', async () => {
    const key = 'kmq:quota:deliveries:e2e-free:2026-11';
    await redis.set(key, 9_999);

    expect(await run(key, 1, 10_000, 'hard')).toEqual([1, 10_000, 0]);
    expect(await run(key, 1, 10_000, 'hard')).toEqual([0, 10_000, 0]);
    expect(await redis.get(key)).toBe('10000');

    // Batches are all-or-nothing.
    await redis.set(key, 9_998);
    expect(await run(key, 5, 10_000, 'hard')).toEqual([0, 9_998, 0]);
    expect(await redis.get(key)).toBe('9998');
  });

  it('soft cap: never blocks, keeps the increment and reports only the overage portion', async () => {
    const key = 'kmq:quota:deliveries:e2e-pro:2026-11';
    await redis.set(key, 499_995);

    expect(await run(key, 10, 500_000, 'soft')).toEqual([1, 500_005, 5]);
    expect(await run(key, 1, 500_000, 'soft')).toEqual([1, 500_006, 1]);
    expect(await redis.get(key)).toBe('500006');
  });

  it('none mode counts without limits; TTL (~40d) is set once with EXPIRE NX and not refreshed', async () => {
    const key = 'kmq:quota:deliveries:e2e-self:2026-11';

    expect(await run(key, 3, 10_000, 'none')).toEqual([1, 3, 0]);
    const ttl = await redis.ttl(key);
    expect(ttl).toBeGreaterThan(QUOTA_COUNTER_TTL_SEC - 10);
    expect(ttl).toBeLessThanOrEqual(QUOTA_COUNTER_TTL_SEC);

    await redis.expire(key, 1_000);
    await run(key, 1, 10_000, 'none');
    expect(await redis.ttl(key)).toBeLessThanOrEqual(1_000);
  });

  it('is atomic under concurrency: exactly `limit` of N parallel increments succeed', async () => {
    const key = 'kmq:quota:deliveries:e2e-race:2026-11';
    const results = await Promise.all(Array.from({ length: 200 }, () => run(key, 1, 150, 'hard')));

    expect(results.filter(([allowed]) => allowed === 1)).toHaveLength(150);
    expect(await redis.get(key)).toBe('150');
  });
});
