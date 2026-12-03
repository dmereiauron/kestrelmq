import { ServiceUnavailableException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Queue } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import { IS_PUBLIC_KEY } from '../../common/decorators/public.decorator.js';
import type { PrismaService } from '../../common/prisma/prisma.service.js';
import type { DeliveryJobPayload } from '../../common/queue/queue.constants.js';
import type { RedisService } from '../../common/redis/redis.service.js';
import { HealthController } from './health.controller.js';
import { HealthService } from './health.service.js';

describe('HealthService & HealthController', () => {
  function createHarness(options?: {
    postgresError?: Error;
    redisPing?: string;
    redisError?: Error;
    queueCounts?: Record<string, number>;
    queueError?: Error;
  }) {
    const queryRaw = options?.postgresError
      ? vi.fn().mockRejectedValue(options.postgresError)
      : vi.fn().mockResolvedValue([{ '?column?': 1 }]);

    const ping = options?.redisError
      ? vi.fn().mockRejectedValue(options.redisError)
      : vi.fn().mockResolvedValue(options?.redisPing ?? 'PONG');

    const getJobCounts = options?.queueError
      ? vi.fn().mockRejectedValue(options.queueError)
      : vi.fn().mockResolvedValue(
          options?.queueCounts ?? { waiting: 12, active: 3, delayed: 4, failed: 1 },
        );

    const prismaService = {
      $queryRaw: queryRaw,
    } as unknown as PrismaService;

    const redisService = {
      ping,
    } as unknown as RedisService;

    const deliveriesQueue = {
      getJobCounts,
    } as unknown as Queue<DeliveryJobPayload, unknown, string>;

    const service = new HealthService(prismaService, redisService, deliveriesQueue);
    const controller = new HealthController(service);

    return { service, controller, queryRaw, ping, getJobCounts };
  }

  it('marks HealthController and check() with @Public() metadata and exposes delivery queue counts on /v1/health and /health/ready', async () => {
    const reflector = new Reflector();
    expect(reflector.get<boolean>(IS_PUBLIC_KEY, HealthController)).toBe(true);
    expect(reflector.get<boolean>(IS_PUBLIC_KEY, HealthController.prototype.check)).toBe(true);

    const { controller, queryRaw, ping, getJobCounts } = createHarness({
      queueCounts: { waiting: 42, active: 5, delayed: 9, failed: 2 },
    });
    const result = await controller.check();
    const readyResult = await controller.ready();

    expect(queryRaw).toHaveBeenCalledTimes(2);
    expect(ping).toHaveBeenCalledTimes(2);
    expect(getJobCounts).toHaveBeenCalledWith('waiting', 'active', 'delayed', 'failed');
    expect(result.status).toBe('ok');
    expect(result.checks).toEqual({
      postgres: 'up',
      redis: 'up',
    });
    expect(result.queue).toEqual({
      waiting: 42,
      active: 5,
      delayed: 9,
      failed: 2,
    });
    expect(readyResult.queue).toEqual({
      waiting: 42,
      active: 5,
      delayed: 9,
      failed: 2,
    });
    expect(Number.isNaN(Date.parse(result.timestamp))).toBe(false);
  });

  it('throws 503 ServiceUnavailableException when PostgreSQL, Redis, queue probe, or both fail', async () => {
    const pgDown = createHarness({ postgresError: new Error('Connection refused') });
    await expect(pgDown.controller.check()).rejects.toThrow(ServiceUnavailableException);
    await expect(pgDown.controller.check()).rejects.toThrow(/postgres/);

    const redisDown = createHarness({ redisError: new Error('ECONNREFUSED') });
    await expect(redisDown.controller.check()).rejects.toThrow(ServiceUnavailableException);
    await expect(redisDown.controller.check()).rejects.toThrow(/redis/);

    const queueDown = createHarness({ queueError: new Error('Queue Redis error') });
    await expect(queueDown.controller.ready()).rejects.toThrow(ServiceUnavailableException);

    const unexpectedPong = createHarness({ redisPing: 'LOADING' });
    await expect(unexpectedPong.controller.check()).rejects.toThrow(ServiceUnavailableException);

    const bothDown = createHarness({
      postgresError: new Error('PG down'),
      redisError: new Error('Redis down'),
    });
    await expect(bothDown.controller.check()).rejects.toThrow(/postgres, redis/);
  });
});
