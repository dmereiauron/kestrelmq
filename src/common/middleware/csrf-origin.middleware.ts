import { ForbiddenException, Injectable, type NestMiddleware } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { NextFunction, Request, Response } from 'express';
import type { EnvConfig } from '../../config/env.validation.js';
import { ACCESS_COOKIE_NAME, REFRESH_COOKIE_NAME, readCookie } from '../auth/cookies.js';

const MUTATING_METHODS: ReadonlySet<string> = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function toOrigin(value: string): string | undefined {
  try {
    const url = new URL(value.trim());
    return url.origin === 'null' ? undefined : url.origin;
  } catch {
    return undefined;
  }
}

function headerValue(request: Request, name: string): string | undefined {
  const raw = request.headers[name];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

/**
 * CSRF defence for cookie-authenticated browser sessions: mutating requests that carry the
 * `kmq_access`/`kmq_refresh` cookies and no explicit credentials header must originate from a
 * `CORS_ORIGINS` allowlisted origin (`Origin`, falling back to the `Referer` origin).
 */
@Injectable()
export class CsrfOriginMiddleware implements NestMiddleware {
  readonly #allowAll: boolean;
  readonly #allowedOrigins: ReadonlySet<string>;

  constructor(configService: ConfigService<EnvConfig, true>) {
    const entries = configService
      .get('CORS_ORIGINS', { infer: true })
      .split(',')
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
    this.#allowAll = entries.includes('*');
    this.#allowedOrigins = new Set(
      entries.flatMap((entry) => {
        const origin = toOrigin(entry);
        return origin ? [origin] : [];
      }),
    );
  }

  use(req: Request, _res: Response, next: NextFunction): void {
    if (!MUTATING_METHODS.has(req.method.toUpperCase())) {
      next();
      return;
    }
    if (headerValue(req, 'authorization') !== undefined || headerValue(req, 'x-api-key') !== undefined) {
      next();
      return;
    }
    if (
      readCookie(req, ACCESS_COOKIE_NAME) === undefined &&
      readCookie(req, REFRESH_COOKIE_NAME) === undefined
    ) {
      next();
      return;
    }
    if (this.#allowAll) {
      next();
      return;
    }

    const originHeader = headerValue(req, 'origin');
    const candidate = originHeader ?? headerValue(req, 'referer');
    const origin = candidate !== undefined ? toOrigin(candidate) : undefined;

    if (origin === undefined || !this.#allowedOrigins.has(origin)) {
      throw new ForbiddenException('CSRF origin validation failed');
    }
    next();
  }
}
