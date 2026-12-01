import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { CookieOptions, Response } from 'express';
import { ACCESS_COOKIE_NAME, REFRESH_COOKIE_NAME } from '../../common/auth/cookies.js';
import type { EnvConfig } from '../../config/env.validation.js';
import type { AuthTokenResponse } from './interfaces/jwt-payload.interface.js';

export const REFRESH_COOKIE_PATH = '/v1/auth';

@Injectable()
export class AuthCookieService {
  readonly #isProd: boolean;
  readonly #sameSite: CookieOptions['sameSite'];
  readonly #domain: string | undefined;
  readonly #accessTtlMs: number;
  readonly #refreshTtlMs: number;

  constructor(configService: ConfigService<EnvConfig, true>) {
    this.#isProd = configService.get('NODE_ENV', { infer: true }) === 'production';
    this.#sameSite = configService.get('COOKIE_SAMESITE', { infer: true });
    this.#domain = configService.get('COOKIE_DOMAIN', { infer: true });
    this.#accessTtlMs = configService.get('JWT_ACCESS_TTL_SEC', { infer: true }) * 1000;
    this.#refreshTtlMs = configService.get('JWT_REFRESH_TTL_SEC', { infer: true }) * 1000;
  }

  /** Sets both session cookies on a single response (rotated together). */
  setSession(res: Response, tokens: Pick<AuthTokenResponse, 'accessToken' | 'refreshToken'>): void {
    res.cookie(ACCESS_COOKIE_NAME, tokens.accessToken, {
      ...this.#baseOptions('/'),
      maxAge: this.#accessTtlMs,
    });
    res.cookie(REFRESH_COOKIE_NAME, tokens.refreshToken, {
      ...this.#baseOptions(REFRESH_COOKIE_PATH),
      maxAge: this.#refreshTtlMs,
    });
  }

  /** Clears both cookies using the exact Path/SameSite/Secure/Domain they were set with. */
  clearSession(res: Response): void {
    res.clearCookie(ACCESS_COOKIE_NAME, this.#baseOptions('/'));
    res.clearCookie(REFRESH_COOKIE_NAME, this.#baseOptions(REFRESH_COOKIE_PATH));
  }

  #baseOptions(path: string): CookieOptions {
    return {
      httpOnly: true,
      secure: this.#isProd,
      sameSite: this.#sameSite,
      path,
      ...(this.#domain !== undefined ? { domain: this.#domain } : {}),
    };
  }
}
