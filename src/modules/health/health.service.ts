import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Optional, ServiceUnavailableException } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { DELIVERIES_QUEUE, type DeliveryJobPayload } from '../../common/queue/queue.constants.js';
import { RedisService } from '../../common/redis/redis.service.js';

export type DependencyHealthState = 'up' | 'down';

export interface DeliveryQueueHealthCounts {
  readonly waiting: number;
  readonly active: number;
  readonly delayed: number;
  readonly failed: number;
}

export interface HealthCheckResponse {
  readonly status: 'ok';
  readonly timestamp: string;
  readonly checks: {
    readonly postgres: DependencyHealthState;
    readonly redis: DependencyHealthState;
  };
  readonly queue: DeliveryQueueHealthCounts;
}

@Injectable()
export class HealthService {
  readonly #prismaService: PrismaService;
  readonly #redisService: RedisService;
  readonly #deliveriesQueue?: Queue<DeliveryJobPayload, unknown, string>;

  constructor(
    prismaService: PrismaService,
    redisService: RedisService,
    @Optional()
    @InjectQueue(DELIVERIES_QUEUE)
    deliveriesQueue?: Queue<DeliveryJobPayload, unknown, string>,
  ) {
    this.#prismaService = prismaService;
    this.#redisService = redisService;
    this.#deliveriesQueue = deliveriesQueue;
  }

  async check(): Promise<HealthCheckResponse> {
    const [postgresOutcome, redisOutcome, queueCountsOutcome] = await Promise.allSettled([
      this.#prismaService.$queryRaw`SELECT 1`,
      this.#redisService.ping(),
      this.#deliveriesQueue
        ? this.#deliveriesQueue.getJobCounts('waiting', 'active', 'delayed', 'failed')
        : Promise.resolve({ waiting: 0, active: 0, delayed: 0, failed: 0 }),
    ]);

    const postgresUp = postgresOutcome.status === 'fulfilled';
    const redisUp =
      redisOutcome.status === 'fulfilled' &&
      typeof redisOutcome.value === 'string' &&
      redisOutcome.value.toUpperCase() === 'PONG' &&
      queueCountsOutcome.status === 'fulfilled';

    if (!postgresUp || !redisUp) {
      const degraded: string[] = [];
      if (!postgresUp) {
        degraded.push('postgres');
      }
      if (!redisUp) {
        degraded.push('redis');
      }

      throw new ServiceUnavailableException(
        `Infrastructure health check failed for: ${degraded.join(', ')}`,
      );
    }

    const rawCounts = queueCountsOutcome.value;

    return {
      status: 'ok',
      timestamp: new Date().toISOString(),
      checks: {
        postgres: 'up',
        redis: 'up',
      },
      queue: {
        waiting: rawCounts['waiting'] ?? 0,
        active: rawCounts['active'] ?? 0,
        delayed: rawCounts['delayed'] ?? 0,
        failed: rawCounts['failed'] ?? 0,
      },
    };
  }
}
