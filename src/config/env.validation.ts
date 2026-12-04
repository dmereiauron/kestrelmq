import { z } from 'zod';

export const COOKIE_SAME_SITE_VALUES = ['none', 'lax', 'strict'] as const;
export type CookieSameSite = (typeof COOKIE_SAME_SITE_VALUES)[number];

export const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    CORS_ORIGINS: z
      .string()
      .trim()
      .min(1, {
        error: 'CORS_ORIGINS must contain at least one origin',
      })
      .refine((val) => val.split(',').some((origin) => origin.trim().length > 0), {
        message: 'CORS_ORIGINS must contain at least one valid origin',
      })
      .default('http://localhost:3001'),
    COOKIE_DOMAIN: z
      .string()
      .trim()
      .optional()
      .transform((val) => (val && val.length > 0 ? val : undefined)),
    COOKIE_SAMESITE: z.enum(COOKIE_SAME_SITE_VALUES).optional(),
    POSTGRES_URL: z.url({
      protocol: /^postgres(ql)?$/,
      error: 'POSTGRES_URL must be a valid postgres:// or postgresql:// connection URL',
    }),
    REDIS_URL: z.url({
      protocol: /^rediss?$/,
      error: 'REDIS_URL must be a valid redis:// or rediss:// connection URL',
    }),
    APP_SECRET: z.string().min(32, {
      error: 'APP_SECRET must be at least 32 characters long',
    }),
    ENCRYPTION_MASTER_KEY: z.string().regex(/^[0-9a-fA-F]{64}$/, {
      error: 'ENCRYPTION_MASTER_KEY must be an exact 64-character hexadecimal string (32 bytes)',
    }),
    JWT_ACCESS_SECRET: z.string().min(32, {
      error: 'JWT_ACCESS_SECRET must be at least 32 characters long',
    }),
    JWT_REFRESH_SECRET: z.string().min(32, {
      error: 'JWT_REFRESH_SECRET must be at least 32 characters long',
    }),
    JWT_ACCESS_TTL_SEC: z.coerce.number().int().positive().default(900),
    JWT_REFRESH_TTL_SEC: z.coerce.number().int().positive().default(604800),
    RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
    RATE_LIMIT_MAX: z.coerce.number().int().positive().default(3_000),
    /** Per-IP sliding-window rate limit for public auth endpoints (`POST /v1/auth/register`, `/login`). */
    AUTH_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
    AUTH_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(20),
    /** Per-IP sliding-window rate limit for public inbound webhook receiver (`POST /v1/inbound/:sourceSlug`). */
    INBOUND_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
    INBOUND_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(600),
    /** Enable Express `trust proxy` (1 hop) so `req.ip` resolves client IP from `X-Forwarded-For`. */
    TRUST_PROXY: z.stringbool().default(false),
    /** Maximum BullMQ `deliveries` waiting job count before ingestion rejects with 503 backpressure. */
    MAX_QUEUE_WAITING_JOBS: z.coerce.number().int().positive().default(50_000),
    /** Retention (days) for terminal deliveries and their attempt audit trail. */
    RETENTION_DAYS: z.coerce.number().int().positive().default(30),
    BACKOFF_SCALE_FACTOR: z.coerce.number().positive().default(1),
    ALLOW_PRIVATE_WEBHOOK_TARGETS: z.stringbool().default(false),
    /** Public origin of this API (e.g. https://api.example.com). Enables the built-in sandbox sink as a webhook target. */
    PUBLIC_API_URL: z
      .string()
      .trim()
      .optional()
      .transform((val) => (val && val.length > 0 ? val : undefined))
      .pipe(z.url({ protocol: /^https?$/, error: 'PUBLIC_API_URL must be a valid http(s) URL' }).optional()),
    /** Origin used to reach the sandbox sink when `PUBLIC_API_URL` is not routable from this process. */
    SANDBOX_INTERNAL_URL: z
      .string()
      .trim()
      .optional()
      .transform((val) => (val && val.length > 0 ? val : undefined))
      .pipe(z.url({ protocol: /^https?$/, error: 'SANDBOX_INTERNAL_URL must be a valid http(s) URL' }).optional()),
    WORKER_SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().positive().default(25_000),
    /** Consecutive terminal/5xx/timeout failures that auto-pause an outbound integration (`0` disables). */
    CIRCUIT_BREAKER_THRESHOLD: z.coerce.number().int().min(0).default(25),
    /** Default grace window (hours) during which a rotated-out webhook signing secret still signs requests. */
    SECRET_ROTATION_GRACE_HOURS: z.coerce.number().int().min(0).max(720).default(24),
    /**
     * Optional shared secret for the Internal Admin API (`/internal/*`, header `x-internal-secret`).
     * When unset every `/internal/*` request is rejected with 401.
     */
    CORE_ADMIN_SECRET: z
      .string()
      .trim()
      .optional()
      .transform((val) => (val && val.length > 0 ? val : undefined)),
    /** Optional control-plane endpoint receiving batched delivery usage. Reporting is disabled when unset. */
    CLOUD_USAGE_WEBHOOK_URL: z
      .string()
      .trim()
      .optional()
      .transform((val) => (val && val.length > 0 ? val : undefined))
      .pipe(z.url({ protocol: /^https?$/, error: 'CLOUD_USAGE_WEBHOOK_URL must be a valid http(s) URL' }).optional()),
    CLOUD_USAGE_SECRET: z
      .string()
      .trim()
      .optional()
      .transform((val) => (val && val.length > 0 ? val : undefined)),
  })
  .refine((env) => env.JWT_ACCESS_SECRET !== env.JWT_REFRESH_SECRET, {
    path: ['JWT_REFRESH_SECRET'],
    message: 'JWT_ACCESS_SECRET and JWT_REFRESH_SECRET must be distinct secrets',
  })
  .refine((env) => !(env.ALLOW_PRIVATE_WEBHOOK_TARGETS && env.NODE_ENV === 'production'), {
    path: ['ALLOW_PRIVATE_WEBHOOK_TARGETS'],
    message: 'ALLOW_PRIVATE_WEBHOOK_TARGETS=true is not permitted when NODE_ENV=production (SSRF protection)',
  })
  .refine((env) => env.COOKIE_SAMESITE !== 'none' || env.NODE_ENV === 'production', {
    path: ['COOKIE_SAMESITE'],
    message: 'COOKIE_SAMESITE=none requires NODE_ENV=production (browsers reject non-Secure SameSite=None cookies)',
  })
  .transform((env) => ({
    ...env,
    COOKIE_SAMESITE: (env.COOKIE_SAMESITE ??
      (env.NODE_ENV === 'production' ? 'none' : 'lax')) as CookieSameSite,
  }));

export type EnvConfig = z.infer<typeof envSchema>;

export function validateEnv(config: Record<string, unknown>): EnvConfig {
  const parsed = envSchema.safeParse(config);

  if (!parsed.success) {
    const formatted = z.prettifyError(parsed.error);
    throw new Error(`Invalid environment configuration:\n${formatted}`);
  }

  return parsed.data;
}
