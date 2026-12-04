import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { validateEnv } from './env.validation.js';

function buildValidEnv(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const dbPass = randomBytes(12).toString('hex');
  return {
    NODE_ENV: 'test',
    PORT: '4000',
    POSTGRES_URL: `postgresql://kestrelmq:${dbPass}@localhost:5432/kestrelmq`,
    REDIS_URL: 'redis://localhost:6379',
    APP_SECRET: randomBytes(24).toString('hex'),
    ENCRYPTION_MASTER_KEY: randomBytes(32).toString('hex'),
    JWT_ACCESS_SECRET: randomBytes(32).toString('hex'),
    JWT_REFRESH_SECRET: randomBytes(32).toString('hex'),
    ...overrides,
  };
}

describe('validateEnv circuit breaker & secret rotation', () => {
  it('defaults CIRCUIT_BREAKER_THRESHOLD=25 and SECRET_ROTATION_GRACE_HOURS=24, accepts 0 to disable', () => {
    const defaults = validateEnv(buildValidEnv());
    expect(defaults.CIRCUIT_BREAKER_THRESHOLD).toBe(25);
    expect(defaults.SECRET_ROTATION_GRACE_HOURS).toBe(24);
    expect(validateEnv(buildValidEnv({ CIRCUIT_BREAKER_THRESHOLD: '0' })).CIRCUIT_BREAKER_THRESHOLD).toBe(0);
    expect(() => validateEnv(buildValidEnv({ CIRCUIT_BREAKER_THRESHOLD: '-1' }))).toThrow();
    expect(() => validateEnv(buildValidEnv({ SECRET_ROTATION_GRACE_HOURS: '721' }))).toThrow();
  });
});

describe('validateEnv', () => {
  it('parses valid configuration and coerces PORT and JWT TTLs to numbers', () => {
    const raw = buildValidEnv({
      JWT_ACCESS_TTL_SEC: '600',
      JWT_REFRESH_TTL_SEC: '86400',
    });
    const parsed = validateEnv(raw);

    expect(parsed.NODE_ENV).toBe('test');
    expect(parsed.PORT).toBe(4000);
    expect(parsed.POSTGRES_URL).toBe(raw['POSTGRES_URL']);
    expect(parsed.REDIS_URL).toBe('redis://localhost:6379');
    expect(parsed.JWT_ACCESS_TTL_SEC).toBe(600);
    expect(parsed.JWT_REFRESH_TTL_SEC).toBe(86400);
  });

  it('applies defaults for NODE_ENV, PORT, CORS_ORIGINS, JWT TTLs, and rate limit quotas when omitted', () => {
    const raw = buildValidEnv({ NODE_ENV: undefined, PORT: undefined });
    const parsed = validateEnv(raw);

    expect(parsed.NODE_ENV).toBe('development');
    expect(parsed.PORT).toBe(3000);
    expect(parsed.CORS_ORIGINS).toBe('http://localhost:3001');
    expect(parsed.JWT_ACCESS_TTL_SEC).toBe(900);
    expect(parsed.JWT_REFRESH_TTL_SEC).toBe(604800);
    expect(parsed.RATE_LIMIT_WINDOW_MS).toBe(60_000);
    expect(parsed.RATE_LIMIT_MAX).toBe(3_000);
    expect(parsed.AUTH_RATE_LIMIT_WINDOW_MS).toBe(60_000);
    expect(parsed.AUTH_RATE_LIMIT_MAX).toBe(20);
    expect(parsed.INBOUND_RATE_LIMIT_WINDOW_MS).toBe(60_000);
    expect(parsed.INBOUND_RATE_LIMIT_MAX).toBe(600);
    expect(parsed.TRUST_PROXY).toBe(false);
    expect(parsed.MAX_QUEUE_WAITING_JOBS).toBe(50_000);
    expect(parsed.RETENTION_DAYS).toBe(30);
  });

  it('coerces and validates AUTH_RATE_LIMIT_*, INBOUND_RATE_LIMIT_*, and TRUST_PROXY', () => {
    const parsed = validateEnv(
      buildValidEnv({
        AUTH_RATE_LIMIT_WINDOW_MS: '30000',
        AUTH_RATE_LIMIT_MAX: '10',
        INBOUND_RATE_LIMIT_WINDOW_MS: '15000',
        INBOUND_RATE_LIMIT_MAX: '250',
        TRUST_PROXY: 'true',
      }),
    );

    expect(parsed.AUTH_RATE_LIMIT_WINDOW_MS).toBe(30_000);
    expect(parsed.AUTH_RATE_LIMIT_MAX).toBe(10);
    expect(parsed.INBOUND_RATE_LIMIT_WINDOW_MS).toBe(15_000);
    expect(parsed.INBOUND_RATE_LIMIT_MAX).toBe(250);
    expect(parsed.TRUST_PROXY).toBe(true);

    for (const key of [
      'AUTH_RATE_LIMIT_WINDOW_MS',
      'AUTH_RATE_LIMIT_MAX',
      'INBOUND_RATE_LIMIT_WINDOW_MS',
      'INBOUND_RATE_LIMIT_MAX',
    ] as const) {
      expect(() => validateEnv(buildValidEnv({ [key]: '0' }))).toThrow(new RegExp(key));
      expect(() => validateEnv(buildValidEnv({ [key]: '-5' }))).toThrow(new RegExp(key));
      expect(() => validateEnv(buildValidEnv({ [key]: '1.5' }))).toThrow(new RegExp(key));
    }
  });

  it('coerces MAX_QUEUE_WAITING_JOBS and rejects non-positive values', () => {
    expect(
      validateEnv(buildValidEnv({ MAX_QUEUE_WAITING_JOBS: '12500' })).MAX_QUEUE_WAITING_JOBS,
    ).toBe(12_500);
    expect(() => validateEnv(buildValidEnv({ MAX_QUEUE_WAITING_JOBS: '0' }))).toThrow(
      /MAX_QUEUE_WAITING_JOBS/,
    );
  });

  it('boots with only core variables: every SaaS / cloud variable stays unset', () => {
    const parsed = validateEnv(buildValidEnv());

    expect(parsed.CORE_ADMIN_SECRET).toBeUndefined();
    expect(parsed.CLOUD_USAGE_WEBHOOK_URL).toBeUndefined();
    expect(parsed.CLOUD_USAGE_SECRET).toBeUndefined();
  });

  it('normalizes blank cloud variables to undefined and validates the usage webhook URL', () => {
    const blank = validateEnv(
      buildValidEnv({ CORE_ADMIN_SECRET: '  ', CLOUD_USAGE_WEBHOOK_URL: ' ', CLOUD_USAGE_SECRET: '' }),
    );
    expect(blank.CORE_ADMIN_SECRET).toBeUndefined();
    expect(blank.CLOUD_USAGE_WEBHOOK_URL).toBeUndefined();
    expect(blank.CLOUD_USAGE_SECRET).toBeUndefined();

    const set = validateEnv(
      buildValidEnv({
        CORE_ADMIN_SECRET: ' admin-secret ',
        CLOUD_USAGE_WEBHOOK_URL: 'https://cloud.example.com/usage',
        CLOUD_USAGE_SECRET: 'usage-secret',
      }),
    );
    expect(set.CORE_ADMIN_SECRET).toBe('admin-secret');
    expect(set.CLOUD_USAGE_WEBHOOK_URL).toBe('https://cloud.example.com/usage');
    expect(set.CLOUD_USAGE_SECRET).toBe('usage-secret');

    expect(() => validateEnv(buildValidEnv({ CLOUD_USAGE_WEBHOOK_URL: 'not-a-url' }))).toThrow(
      /CLOUD_USAGE_WEBHOOK_URL/,
    );
  });

  it('accepts comma-separated CORS_ORIGINS and rejects blank values', () => {
    const parsed = validateEnv(
      buildValidEnv({
        CORS_ORIGINS: 'http://localhost:3001, https://dashboard.kestrelmq.dev',
      }),
    );
    expect(parsed.CORS_ORIGINS).toBe('http://localhost:3001, https://dashboard.kestrelmq.dev');

    expect(() => validateEnv(buildValidEnv({ CORS_ORIGINS: '   ' }))).toThrow(
      /CORS_ORIGINS/,
    );
    expect(() => validateEnv(buildValidEnv({ CORS_ORIGINS: ' , ' }))).toThrow(
      /CORS_ORIGINS/,
    );
  });

  it('coerces custom rate limit environment variables when provided', () => {
    const raw = buildValidEnv({
      RATE_LIMIT_WINDOW_MS: '10000',
      RATE_LIMIT_MAX: '250',
      RETENTION_DAYS: '14',
    });
    const parsed = validateEnv(raw);

    expect(parsed.RATE_LIMIT_WINDOW_MS).toBe(10_000);
    expect(parsed.RATE_LIMIT_MAX).toBe(250);
    expect(parsed.RETENTION_DAYS).toBe(14);
  });

  it('accepts postgres:// and rediss:// scheme variants', () => {
    const dbPass = randomBytes(12).toString('hex');
    const parsed = validateEnv(
      buildValidEnv({
        POSTGRES_URL: `postgres://kestrelmq:${dbPass}@127.0.0.1:5432/kestrelmq`,
        REDIS_URL: 'rediss://localhost:6380',
      }),
    );

    expect(parsed.POSTGRES_URL.startsWith('postgres://')).toBe(true);
    expect(parsed.REDIS_URL).toBe('rediss://localhost:6380');
  });

  it('throws formatted error when POSTGRES_URL or REDIS_URL has invalid protocol', () => {
    expect(() =>
      validateEnv(buildValidEnv({ POSTGRES_URL: 'http://localhost:5432/db' })),
    ).toThrow(/Invalid environment configuration/);

    expect(() =>
      validateEnv(buildValidEnv({ REDIS_URL: 'http://localhost:6379' })),
    ).toThrow(/Invalid environment configuration/);
  });

  it('throws when PORT is out of TCP port range', () => {
    expect(() => validateEnv(buildValidEnv({ PORT: '0' }))).toThrow(
      /Invalid environment configuration/,
    );
    expect(() => validateEnv(buildValidEnv({ PORT: '70000' }))).toThrow(
      /Invalid environment configuration/,
    );
  });

  it('throws when APP_SECRET, ENCRYPTION_MASTER_KEY, or JWT secrets fail length/hex constraints', () => {
    expect(() => validateEnv(buildValidEnv({ APP_SECRET: 'too-short' }))).toThrow(
      /APP_SECRET/,
    );
    expect(() =>
      validateEnv(buildValidEnv({ ENCRYPTION_MASTER_KEY: 'not-64-hex-chars' })),
    ).toThrow(/ENCRYPTION_MASTER_KEY/);
    expect(() => validateEnv(buildValidEnv({ JWT_ACCESS_SECRET: 'short' }))).toThrow(
      /JWT_ACCESS_SECRET/,
    );
    expect(() => validateEnv(buildValidEnv({ JWT_REFRESH_SECRET: 'short' }))).toThrow(
      /JWT_REFRESH_SECRET/,
    );
  });

  it('throws when JWT_ACCESS_SECRET and JWT_REFRESH_SECRET are identical', () => {
    const sharedSecret = randomBytes(32).toString('hex');
    expect(() =>
      validateEnv(
        buildValidEnv({
          JWT_ACCESS_SECRET: sharedSecret,
          JWT_REFRESH_SECRET: sharedSecret,
        }),
      ),
    ).toThrow(/JWT_ACCESS_SECRET and JWT_REFRESH_SECRET must be distinct secrets/);
  });

  it('derives COOKIE_SAMESITE from NODE_ENV, honours overrides, and normalises COOKIE_DOMAIN', () => {
    expect(validateEnv(buildValidEnv({ NODE_ENV: 'production' })).COOKIE_SAMESITE).toBe('none');
    expect(validateEnv(buildValidEnv({ NODE_ENV: 'development' })).COOKIE_SAMESITE).toBe('lax');
    expect(validateEnv(buildValidEnv({ NODE_ENV: 'test' })).COOKIE_SAMESITE).toBe('lax');
    expect(
      validateEnv(buildValidEnv({ NODE_ENV: 'production', COOKIE_SAMESITE: 'strict' })).COOKIE_SAMESITE,
    ).toBe('strict');
    expect(() =>
      validateEnv(buildValidEnv({ NODE_ENV: 'development', COOKIE_SAMESITE: 'none' })),
    ).toThrow(/COOKIE_SAMESITE/);
    expect(() => validateEnv(buildValidEnv({ COOKIE_SAMESITE: 'bogus' }))).toThrow(/COOKIE_SAMESITE/);

    expect(validateEnv(buildValidEnv()).COOKIE_DOMAIN).toBeUndefined();
    expect(validateEnv(buildValidEnv({ COOKIE_DOMAIN: '' })).COOKIE_DOMAIN).toBeUndefined();
    expect(validateEnv(buildValidEnv({ COOKIE_DOMAIN: ' .example.com ' })).COOKIE_DOMAIN).toBe(
      '.example.com',
    );
  });

  it('treats PUBLIC_API_URL as optional and validates it as an http(s) URL', () => {
    expect(validateEnv(buildValidEnv()).PUBLIC_API_URL).toBeUndefined();
    expect(validateEnv(buildValidEnv({ PUBLIC_API_URL: '' })).PUBLIC_API_URL).toBeUndefined();
    expect(validateEnv(buildValidEnv({ PUBLIC_API_URL: 'https://api.example.com' })).PUBLIC_API_URL).toBe(
      'https://api.example.com',
    );
    expect(() => validateEnv(buildValidEnv({ PUBLIC_API_URL: 'ftp://x' }))).toThrow(/PUBLIC_API_URL/);
    expect(() => validateEnv(buildValidEnv({ PUBLIC_API_URL: 'nope' }))).toThrow(/PUBLIC_API_URL/);
  });

  it('defaults ALLOW_PRIVATE_WEBHOOK_TARGETS to false, accepts it outside production, and rejects it in production', () => {
    expect(validateEnv(buildValidEnv()).ALLOW_PRIVATE_WEBHOOK_TARGETS).toBe(false);
    expect(
      validateEnv(buildValidEnv({ ALLOW_PRIVATE_WEBHOOK_TARGETS: 'true' })).ALLOW_PRIVATE_WEBHOOK_TARGETS,
    ).toBe(true);
    expect(
      validateEnv(buildValidEnv({ NODE_ENV: 'development', ALLOW_PRIVATE_WEBHOOK_TARGETS: 'true' }))
        .ALLOW_PRIVATE_WEBHOOK_TARGETS,
    ).toBe(true);
    expect(() =>
      validateEnv(buildValidEnv({ NODE_ENV: 'production', ALLOW_PRIVATE_WEBHOOK_TARGETS: 'true' })),
    ).toThrow(/ALLOW_PRIVATE_WEBHOOK_TARGETS/);
    expect(
      validateEnv(buildValidEnv({ NODE_ENV: 'production', ALLOW_PRIVATE_WEBHOOK_TARGETS: 'false' }))
        .ALLOW_PRIVATE_WEBHOOK_TARGETS,
    ).toBe(false);
  });

  it('applies WORKER_SHUTDOWN_TIMEOUT_MS default (25000)', () => {
    expect(validateEnv(buildValidEnv()).WORKER_SHUTDOWN_TIMEOUT_MS).toBe(25_000);
    expect(validateEnv(buildValidEnv({ WORKER_SHUTDOWN_TIMEOUT_MS: '1500' })).WORKER_SHUTDOWN_TIMEOUT_MS).toBe(
      1_500,
    );
    expect(() => validateEnv(buildValidEnv({ WORKER_SHUTDOWN_TIMEOUT_MS: '0' }))).toThrow(
      /WORKER_SHUTDOWN_TIMEOUT_MS/,
    );
  });
});
