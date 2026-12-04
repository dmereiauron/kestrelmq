import {
  type CanActivate,
  type ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import type { Response } from 'express';
import type { EnvConfig } from '../../config/env.validation.js';
import {
  RATE_LIMIT_OPTIONS_KEY,
  type RateLimitBucket,
  type RateLimitOptions,
} from '../decorators/rate-limit.decorator.js';
import type { AuthenticatedRequest } from '../interfaces/authenticated-request.interface.js';
import { RedisService } from '../redis/redis.service.js';

interface RateLimitTarget {
  readonly key: string;
  readonly windowMs: number;
  readonly maxRequests: number;
  readonly errorMessage: string;
}

function normalizeClientIp(rawIp: string | undefined): string {
  if (!rawIp) {
    return 'unknown';
  }
  const trimmed = rawIp.trim();
  if (trimmed.length === 0) {
    return 'unknown';
  }
  if (trimmed.toLowerCase().startsWith('::ffff:')) {
    return trimmed.slice(7);
  }
  return trimmed;
}

@Injectable()
export class RateLimitGuard implements CanActivate {
  static readonly RATE_LIMIT_KEY_PREFIX = 'ratelimit:workspace:' as const;
  static readonly IP_RATE_LIMIT_KEY_PREFIX = 'ratelimit:ip:' as const;

  readonly #redisService: RedisService;
  readonly #reflector?: Reflector;
  readonly #windowMs: number;
  readonly #maxRequests: number;
  readonly #bucketConfigs: Readonly<
    Record<RateLimitBucket, { readonly windowMs: number; readonly maxRequests: number }>
  >;

  constructor(
    redisService: RedisService,
    configService: ConfigService<EnvConfig, true>,
    @Optional() reflector?: Reflector,
  ) {
    this.#redisService = redisService;
    this.#reflector = reflector;
    this.#windowMs = configService.get('RATE_LIMIT_WINDOW_MS', { infer: true });
    this.#maxRequests = configService.get('RATE_LIMIT_MAX', { infer: true });
    this.#bucketConfigs = {
      auth: {
        windowMs: configService.get('AUTH_RATE_LIMIT_WINDOW_MS', { infer: true }) ?? 60_000,
        maxRequests: configService.get('AUTH_RATE_LIMIT_MAX', { infer: true }) ?? 20,
      },
      inbound: {
        windowMs: configService.get('INBOUND_RATE_LIMIT_WINDOW_MS', { infer: true }) ?? 60_000,
        maxRequests: configService.get('INBOUND_RATE_LIMIT_MAX', { infer: true }) ?? 600,
      },
    };
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const http = context.switchToHttp();
    const request = http.getRequest<AuthenticatedRequest>();
    const response = http.getResponse<Response>();

    const options = this.#reflector?.getAllAndOverride<RateLimitOptions>(RATE_LIMIT_OPTIONS_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    const target = this.#resolveTarget(request, options);

    const result = await this.#redisService.checkSlidingWindowRateLimit(
      target.key,
      target.maxRequests,
      target.windowMs,
    );

    const remaining = Math.max(0, target.maxRequests - result.currentCount);
    const resetDeltaMs = result.allowed ? target.windowMs : Math.max(1, result.retryAfterMs);
    const resetEpochSec = Math.ceil((Date.now() + resetDeltaMs) / 1_000);

    response.setHeader('X-RateLimit-Limit', String(target.maxRequests));
    response.setHeader('X-RateLimit-Remaining', String(remaining));
    response.setHeader('X-RateLimit-Reset', String(resetEpochSec));

    if (!result.allowed) {
      const retryAfterSec = Math.max(1, Math.ceil(result.retryAfterMs / 1_000));
      response.setHeader('Retry-After', String(retryAfterSec));
      throw new HttpException(target.errorMessage, HttpStatus.TOO_MANY_REQUESTS);
    }

    return true;
  }

  #resolveTarget(
    request: AuthenticatedRequest,
    options: RateLimitOptions | undefined,
  ): RateLimitTarget {
    if (options?.scope === 'ip') {
      const bucketConfig = this.#bucketConfigs[options.bucket];
      const rawIp = request.ip || request.socket?.remoteAddress;
      const clientIp = normalizeClientIp(rawIp);
      return {
        key: `${RateLimitGuard.IP_RATE_LIMIT_KEY_PREFIX}${options.bucket}:${clientIp}`,
        windowMs: bucketConfig.windowMs,
        maxRequests: bucketConfig.maxRequests,
        errorMessage: 'Rate limit exceeded',
      };
    }

    const workspaceId = request.workspaceId;
    if (!workspaceId) {
      throw new UnauthorizedException('Authenticated workspace context is required');
    }

    return {
      key: `${RateLimitGuard.RATE_LIMIT_KEY_PREFIX}${workspaceId}`,
      windowMs: this.#windowMs,
      maxRequests: this.#maxRequests,
      errorMessage: 'Workspace rate limit exceeded',
    };
  }
}
