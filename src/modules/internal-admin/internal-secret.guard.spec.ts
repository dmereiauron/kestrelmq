import { type ExecutionContext, UnauthorizedException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { describe, expect, it } from 'vitest';
import type { EnvConfig } from '../../config/env.validation.js';
import { InternalSecretGuard } from './internal-secret.guard.js';

const SECRET = 'unit-test-admin-secret-value';

function build(secret: string | undefined, headerValue?: string | string[]) {
  const guard = new InternalSecretGuard({
    get: () => secret,
  } as unknown as ConfigService<EnvConfig, true>);
  const context = {
    switchToHttp: () => ({
      getRequest: () => ({
        headers: headerValue === undefined ? {} : { 'x-internal-secret': headerValue },
      }),
    }),
  } as unknown as ExecutionContext;
  return { guard, context };
}

describe('InternalSecretGuard', () => {
  it('allows a request whose x-internal-secret matches CORE_ADMIN_SECRET', () => {
    const { guard, context } = build(SECRET, SECRET);
    expect(guard.canActivate(context)).toBe(true);
  });

  it('rejects with 401 when the header is missing', () => {
    const { guard, context } = build(SECRET);
    expect(() => guard.canActivate(context)).toThrow(UnauthorizedException);
  });

  it('rejects with 401 when the header is empty', () => {
    const { guard, context } = build(SECRET, '');
    expect(() => guard.canActivate(context)).toThrow(UnauthorizedException);
  });

  it.each([
    ['wrong value of equal length', 'x'.repeat(SECRET.length)],
    ['a prefix of the secret', SECRET.slice(0, -1)],
    ['the secret with trailing data', `${SECRET}extra`],
  ])('rejects with 401 for %s', (_label, provided) => {
    const { guard, context } = build(SECRET, provided);
    expect(() => guard.canActivate(context)).toThrow(UnauthorizedException);
  });

  it('rejects with 401 when the header is repeated (array value)', () => {
    const { guard, context } = build(SECRET, [SECRET, SECRET]);
    expect(() => guard.canActivate(context)).toThrow(UnauthorizedException);
  });

  it.each([undefined, ''])('rejects everything with 401 when CORE_ADMIN_SECRET is %j', (unset) => {
    const matchingEmpty = build(unset, '');
    expect(() => matchingEmpty.guard.canActivate(matchingEmpty.context)).toThrow(
      UnauthorizedException,
    );
    const anyValue = build(unset, SECRET);
    expect(() => anyValue.guard.canActivate(anyValue.context)).toThrow(UnauthorizedException);
  });
});
