import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { RedisService } from '../../common/redis/redis.service.js';
import type { EnvConfig } from '../../config/env.validation.js';

const FAILURE_COUNTER_TTL_SEC = 604_800;

export interface CircuitBreakerTarget {
  readonly id: string;
  readonly workspaceId: string;
  readonly name: string;
}

export function circuitBreakerFailuresKey(integrationId: string): string {
  return `kmq:cb:failures:${integrationId}`;
}

/**
 * Per-integration circuit breaker. Consecutive terminal/5xx/timeout failures are counted in Redis
 * (`kmq:cb:failures:{integrationId}`); any `2xx` resets the counter. At `CIRCUIT_BREAKER_THRESHOLD`
 * the integration is auto-paused (`isActive=false`, `pausedAt`, `pausedReason`) and an audit log line is emitted.
 * Never throws: breaker faults must not affect delivery bookkeeping.
 */
@Injectable()
export class CircuitBreakerService {
  readonly #logger = new Logger(CircuitBreakerService.name);
  readonly #prismaService: PrismaService;
  readonly #redisService: RedisService;
  readonly #threshold: number;

  constructor(
    prismaService: PrismaService,
    redisService: RedisService,
    configService: ConfigService<EnvConfig, true>,
  ) {
    this.#prismaService = prismaService;
    this.#redisService = redisService;
    this.#threshold = configService.get('CIRCUIT_BREAKER_THRESHOLD', { infer: true }) ?? 25;
  }

  get enabled(): boolean {
    return this.#threshold > 0;
  }

  /** Resets the consecutive-failure counter (on `2xx` delivery or manual resume). */
  async reset(integrationId: string): Promise<void> {
    try {
      await this.#redisService.del(circuitBreakerFailuresKey(integrationId));
    } catch (error: unknown) {
      this.#logger.warn(`Circuit breaker reset failed: ${this.#describe(error)}`);
    }
  }

  /** Records a failure; returns `true` when this call tripped the breaker and paused the integration. */
  async recordFailure(integration: CircuitBreakerTarget, reason: string): Promise<boolean> {
    if (!this.enabled) {
      return false;
    }

    try {
      const failures = await this.#redisService.incrWithTtl(
        circuitBreakerFailuresKey(integration.id),
        FAILURE_COUNTER_TTL_SEC,
      );
      if (failures < this.#threshold) {
        return false;
      }

      const pausedAt = new Date();
      const pausedReason = `Circuit breaker: ${failures} consecutive delivery failures. Last error: ${reason}`.slice(
        0,
        500,
      );
      // Conditional update makes concurrent workers pause exactly once.
      const { count } = await this.#prismaService.integration.updateMany({
        where: { id: integration.id, isActive: true },
        data: { isActive: false, pausedAt, pausedReason },
      });
      if (count === 0) {
        return false;
      }

      await this.#redisService.del(circuitBreakerFailuresKey(integration.id));
      this.#logger.warn(
        JSON.stringify({
          audit: 'integration.circuit_breaker_paused',
          integrationId: integration.id,
          workspaceId: integration.workspaceId,
          consecutiveFailures: failures,
        }),
      );
      return true;
    } catch (error: unknown) {
      this.#logger.error(`Circuit breaker failure tracking failed: ${this.#describe(error)}`);
      return false;
    }
  }

  #describe(error: unknown): string {
    return error instanceof Error ? error.message : 'unknown error';
  }
}
