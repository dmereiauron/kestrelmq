import { type CustomDecorator, SetMetadata } from '@nestjs/common';

export const RATE_LIMIT_OPTIONS_KEY = 'kestrelmq:rate_limit_options';

export type RateLimitBucket = 'auth' | 'inbound';

export type RateLimitOptions =
  | { readonly scope: 'workspace' }
  | { readonly scope: 'ip'; readonly bucket: RateLimitBucket };

/**
 * Configures the rate-limit scope (`workspace` or `ip` with `'auth'` / `'inbound'` bucket)
 * enforced by `RateLimitGuard`.
 */
export const RateLimit = (options: RateLimitOptions): CustomDecorator<string> =>
  SetMetadata(RATE_LIMIT_OPTIONS_KEY, options);
