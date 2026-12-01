import {
  type CanActivate,
  type ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Response } from 'express';
import type { EnvConfig } from '../../config/env.validation.js';
import type { AuthenticatedRequest } from '../interfaces/authenticated-request.interface.js';
import { RedisService } from '../redis/redis.service.js';

@Injectable()
export class RateLimitGuard implements CanActivate {
  static readonly RATE_LIMIT_KEY_PREFIX = 'ratelimit:workspace:' as const;

  readonly #redisService: RedisService;
  readonly #windowMs: number;
  readonly #maxRequests: number;

  constructor(redisService: RedisService, configService: ConfigService<EnvConfig, true>) {
    this.#redisService = redisService;
    this.#windowMs = configService.get('RATE_LIMIT_WINDOW_MS', { infer: true });
    this.#maxRequests = configService.get('RATE_LIMIT_MAX', { infer: true });
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const http = context.switchToHttp();
    const request = http.getRequest<AuthenticatedRequest>();
    const response = http.getResponse<Response>();

    const workspaceId = request.workspaceId;
    if (!workspaceId) {
      throw new UnauthorizedException('Authenticated workspace context is required');
    }

    const maxRequests = this.#maxRequests;
    const rateLimitKey = `${RateLimitGuard.RATE_LIMIT_KEY_PREFIX}${workspaceId}`;

    const result = await this.#redisService.checkSlidingWindowRateLimit(
      rateLimitKey,
      maxRequests,
      this.#windowMs,
    );

    const remaining = Math.max(0, maxRequests - result.currentCount);
    const resetDeltaMs = result.allowed ? this.#windowMs : Math.max(1, result.retryAfterMs);
    const resetEpochSec = Math.ceil((Date.now() + resetDeltaMs) / 1_000);

    response.setHeader('X-RateLimit-Limit', String(maxRequests));
    response.setHeader('X-RateLimit-Remaining', String(remaining));
    response.setHeader('X-RateLimit-Reset', String(resetEpochSec));

    if (!result.allowed) {
      const retryAfterSec = Math.max(1, Math.ceil(result.retryAfterMs / 1_000));
      response.setHeader('Retry-After', String(retryAfterSec));
      throw new HttpException('Workspace rate limit exceeded', HttpStatus.TOO_MANY_REQUESTS);
    }

    return true;
  }
}
