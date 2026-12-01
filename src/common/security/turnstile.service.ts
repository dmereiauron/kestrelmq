import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { EnvConfig } from '../../config/env.validation.js';

export const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
export const TURNSTILE_TIMEOUT_MS = 5_000;
export const CAPTCHA_FAILED_MESSAGE = 'CAPTCHA verification failed';

interface SiteverifyResponse {
  success?: unknown;
}

/**
 * Cloudflare Turnstile server-side verification.
 * Disabled (no-op) when `TURNSTILE_SECRET_KEY` is unset (local dev, unit/E2E tests).
 * Fails closed when enabled: missing token, `success: false`, non-2xx, timeout or network error -> 400.
 */
@Injectable()
export class TurnstileService {
  readonly #logger = new Logger(TurnstileService.name);
  readonly #secret: string | undefined;

  constructor(configService: ConfigService<EnvConfig, true>) {
    this.#secret = configService.get('TURNSTILE_SECRET_KEY', { infer: true });
  }

  get enabled(): boolean {
    return this.#secret !== undefined;
  }

  async verify(token: string | undefined, remoteIp?: string): Promise<void> {
    if (this.#secret === undefined) {
      return;
    }
    if (token === undefined || token.trim().length === 0) {
      throw new BadRequestException(CAPTCHA_FAILED_MESSAGE);
    }

    const body = new URLSearchParams({ secret: this.#secret, response: token });
    if (remoteIp !== undefined && remoteIp.length > 0) {
      body.set('remoteip', remoteIp);
    }

    let success = false;
    try {
      const response = await fetch(TURNSTILE_VERIFY_URL, {
        method: 'POST',
        body,
        signal: AbortSignal.timeout(TURNSTILE_TIMEOUT_MS),
      });
      if (response.ok) {
        const payload = (await response.json()) as SiteverifyResponse;
        success = payload.success === true;
      } else {
        this.#logger.warn(`Turnstile siteverify responded with HTTP ${response.status}`);
      }
    } catch (error) {
      this.#logger.warn(
        `Turnstile siteverify request failed: ${error instanceof Error ? error.name : 'unknown error'}`,
      );
    }

    if (!success) {
      throw new BadRequestException(CAPTCHA_FAILED_MESSAGE);
    }
  }
}
