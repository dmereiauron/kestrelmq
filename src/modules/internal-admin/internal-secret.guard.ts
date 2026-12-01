import { type CanActivate, type ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';
import type { EnvConfig } from '../../config/env.validation.js';

export const INTERNAL_SECRET_HEADER = 'x-internal-secret' as const;

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/**
 * Guards `/internal/*`. Requires header `x-internal-secret` to equal `CORE_ADMIN_SECRET` (timing-safe).
 * Rejects with 401 when the header is missing/mismatched or when `CORE_ADMIN_SECRET` is unset (API disabled).
 */
@Injectable()
export class InternalSecretGuard implements CanActivate {
  readonly #configService: ConfigService<EnvConfig, true>;

  constructor(configService: ConfigService<EnvConfig, true>) {
    this.#configService = configService;
  }

  canActivate(context: ExecutionContext): boolean {
    const expected = this.#configService.get('CORE_ADMIN_SECRET', { infer: true });
    if (typeof expected !== 'string' || expected.length === 0) {
      throw new UnauthorizedException('Invalid internal credentials');
    }

    const request = context.switchToHttp().getRequest<Request>();
    const provided = request.headers[INTERNAL_SECRET_HEADER];
    if (typeof provided !== 'string' || provided.length === 0) {
      throw new UnauthorizedException('Invalid internal credentials');
    }

    // Hashing first yields equal-length buffers, so the comparison leaks neither content nor length.
    if (!timingSafeEqual(digest(provided), digest(expected))) {
      throw new UnauthorizedException('Invalid internal credentials');
    }
    return true;
  }
}
