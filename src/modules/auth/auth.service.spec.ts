import { ConflictException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { verify as argon2Verify } from 'argon2';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { randomBytes, randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../../common/prisma/prisma.service.js';
import type { RedisService } from '../../common/redis/redis.service.js';
import type { EnvConfig } from '../../config/env.validation.js';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard.js';
import type { AuthenticatedRequest } from '../../common/interfaces/authenticated-request.interface.js';
import { AuthCookieService } from './auth-cookie.service.js';
import { TurnstileService } from '../../common/security/turnstile.service.js';
import { AuthController } from './auth.controller.js';
import { AuthService, ROTATE_REFRESH_TOKEN_LUA } from './auth.service.js';
import { LoginDto } from './dto/login.dto.js';
import { RefreshTokenDto } from './dto/refresh-token.dto.js';
import { RegisterDto } from './dto/register.dto.js';

interface StoredUser {
  id: string;
  email: string;
  passwordHash: string;
  fullName: string;
  createdAt: Date;
}

interface StoredMembership {
  role: string;
  workspace: { id: string; name: string; slug: string };
}

interface StoredUserWithMemberships extends StoredUser {
  workspaceMembers: StoredMembership[];
}

interface CookieCall {
  readonly name: string;
  readonly value?: string;
  readonly options: Record<string, unknown>;
}

function fakeRes(): { res: Response; set: CookieCall[]; cleared: CookieCall[] } {
  const set: CookieCall[] = [];
  const cleared: CookieCall[] = [];
  const res = {
    cookie: (name: string, value: string, options: Record<string, unknown>) => {
      set.push({ name, value, options });
    },
    clearCookie: (name: string, options: Record<string, unknown>) => {
      cleared.push({ name, options });
    },
  } as unknown as Response;
  return { res, set, cleared };
}

function fakeReq(init: { authorization?: string; cookies?: Record<string, string> } = {}): Request {
  return {
    headers: init.authorization !== undefined ? { authorization: init.authorization } : {},
    cookies: init.cookies,
  } as unknown as Request;
}

describe('AuthService & AuthController', () => {
  let usersById: Map<string, StoredUser>;
  let redisStore: Map<string, string>;
  let jwtService: JwtService;
  let accessSecret: string;
  let refreshSecret: string;
  let authService: AuthService;
  let authController: AuthController;
  let guard: JwtAuthGuard;
  let memberships: StoredMembership[];

  beforeEach(() => {
    usersById = new Map<string, StoredUser>();
    memberships = [];
    redisStore = new Map<string, string>();
    jwtService = new JwtService();
    accessSecret = randomBytes(32).toString('hex');
    refreshSecret = randomBytes(32).toString('hex');

    const prismaService = {
      user: {
        findUnique: vi.fn(
          async ({
            where,
          }: {
            where: { id?: string; email?: string };
          }): Promise<StoredUser | StoredUserWithMemberships | null> => {
            if (where.id) {
              const found = usersById.get(where.id);
              return found ? { ...found, workspaceMembers: memberships } : null;
            }
            if (where.email) {
              for (const u of usersById.values()) {
                if (u.email === where.email) return u;
              }
            }
            return null;
          },
        ),
        create: vi.fn(
          async ({
            data,
          }: {
            data: { email: string; passwordHash: string; fullName: string };
          }): Promise<StoredUser> => {
            for (const existing of usersById.values()) {
              if (existing.email === data.email) {
                throw Object.assign(new Error('Unique violation'), { code: 'P2002' });
              }
            }
            const created: StoredUser = {
              id: randomUUID(),
              email: data.email,
              passwordHash: data.passwordHash,
              fullName: data.fullName,
              createdAt: new Date(),
            };
            usersById.set(created.id, created);
            return created;
          },
        ),
      },
    } as unknown as PrismaService;

    const redisService = {
      setEx: vi.fn(async (key: string, _ttl: number, value: string): Promise<void> => {
        redisStore.set(key, value);
      }),
      del: vi.fn(async (...keys: string[]): Promise<number> => {
        let removed = 0;
        for (const k of keys) {
          if (redisStore.delete(k)) removed += 1;
        }
        return removed;
      }),
      eval: vi.fn(
        async (
          script: string,
          keys: readonly string[],
          args: readonly (string | number)[],
        ): Promise<string> => {
          expect(script).toBe(ROTATE_REFRESH_TOKEN_LUA);
          const familyKey = keys[0]!;
          const expected = String(args[0]);
          const next = String(args[1]);

          const current = redisStore.get(familyKey);
          if (current === undefined) {
            return 'MISSING';
          }
          if (current !== expected) {
            redisStore.delete(familyKey);
            return 'REUSED';
          }
          redisStore.set(familyKey, next);
          return 'ROTATED';
        },
      ),
    } as unknown as RedisService;

    const configMap: Record<string, unknown> = {
      JWT_ACCESS_SECRET: accessSecret,
      JWT_REFRESH_SECRET: refreshSecret,
      JWT_ACCESS_TTL_SEC: 900,
      JWT_REFRESH_TTL_SEC: 604800,
      NODE_ENV: 'production',
      COOKIE_SAMESITE: 'none',
      COOKIE_DOMAIN: '.kestrelmq.dev',
    };

    const configService = {
      get: (key: string): unknown => configMap[key],
    } as unknown as ConfigService<EnvConfig, true>;

    authService = new AuthService(prismaService, redisService, jwtService, configService);
    guard = new JwtAuthGuard(jwtService, configService);
    authController = new AuthController(
      authService,
      new AuthCookieService(configService),
      new TurnstileService({ get: () => undefined } as unknown as ConfigService<EnvConfig, true>),
    );
  });

  it('registers a user with Argon2id password hash, normalizes email, and rejects duplicates with 409', async () => {
    const rawPassword = randomBytes(16).toString('hex');
    const { res, set } = fakeRes();
    const result = await authController.register(
      {
        email: '  Founder@KestrelMQ.dev ',
        password: rawPassword,
        fullName: '  Ada Lovelace ',
      },
      res,
      fakeReq(),
    );

    expect(set).toEqual([
      {
        name: 'kmq_access',
        value: result.accessToken,
        options: {
          httpOnly: true,
          secure: true,
          sameSite: 'none',
          path: '/',
          domain: '.kestrelmq.dev',
          maxAge: 900_000,
        },
      },
      {
        name: 'kmq_refresh',
        value: result.refreshToken,
        options: {
          httpOnly: true,
          secure: true,
          sameSite: 'none',
          path: '/v1/auth',
          domain: '.kestrelmq.dev',
          maxAge: 604_800_000,
        },
      },
    ]);

    expect(result.user.email).toBe('founder@kestrelmq.dev');
    expect(result.user.fullName).toBe('Ada Lovelace');
    expect(result.expiresIn).toBe(900);
    expect(result.accessToken.split('.')).toHaveLength(3);
    expect(result.refreshToken.split('.')).toHaveLength(3);

    const persisted = usersById.get(result.user.id)!;
    expect(persisted.passwordHash.startsWith('$argon2id$')).toBe(true);
    expect(await argon2Verify(persisted.passwordHash, rawPassword)).toBe(true);

    await expect(
      authController.register(
        {
          email: 'founder@kestrelmq.dev',
          password: rawPassword,
          fullName: 'Duplicate User',
        },
        fakeRes().res,
        fakeReq(),
      ),
    ).rejects.toThrow(ConflictException);
  });

  it('authenticates valid login credentials and rejects wrong password or unknown email with 401', async () => {
    const rawPassword = randomBytes(16).toString('hex');
    await authService.register({
      email: 'ops@kestrelmq.dev',
      password: rawPassword,
      fullName: 'Ops User',
    });

    const login = fakeRes();
    const loginRes = await authController.login(
      { email: 'OPS@kestrelmq.dev', password: rawPassword },
      login.res,
      fakeReq(),
    );
    expect(loginRes.user.email).toBe('ops@kestrelmq.dev');
    expect(login.set.map((c) => c.name)).toEqual(['kmq_access', 'kmq_refresh']);

    await expect(
      authService.login({
        email: 'ops@kestrelmq.dev',
        password: randomBytes(16).toString('hex'),
      }),
    ).rejects.toThrow(UnauthorizedException);

    await expect(
      authService.login({
        email: 'unknown@kestrelmq.dev',
        password: rawPassword,
      }),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('rotates refresh tokens atomically and revokes entire session family upon token reuse detection', async () => {
    const rawPassword = randomBytes(16).toString('hex');
    const initial = await authService.register({
      email: 'sec@kestrelmq.dev',
      password: rawPassword,
      fullName: 'Security Engineer',
    });

    // Legitimate rotation #1 (via Authorization Bearer header in controller)
    const viaHeader = fakeRes();
    const rotated = await authController.refresh(
      fakeReq({ authorization: `Bearer ${initial.refreshToken}` }),
      {},
      viaHeader.res,
    );
    expect(rotated.refreshToken).not.toBe(initial.refreshToken);
    expect(rotated.accessToken).not.toBe(initial.accessToken);
    expect(viaHeader.set.map((c) => [c.name, c.value])).toEqual([
      ['kmq_access', rotated.accessToken],
      ['kmq_refresh', rotated.refreshToken],
    ]);

    // Cookie takes precedence over body; rotation #2 via kmq_refresh cookie
    const viaCookie = fakeRes();
    const rotatedAgain = await authController.refresh(
      fakeReq({ cookies: { kmq_refresh: rotated.refreshToken } }),
      { refreshToken: initial.refreshToken },
      viaCookie.res,
    );
    expect(rotatedAgain.refreshToken).not.toBe(rotated.refreshToken);
    expect(viaCookie.set).toHaveLength(2);

    // Replay of already-rotated initial.refreshToken (body fallback) -> REUSE DETECTION!
    await expect(
      authController.refresh(fakeReq(), { refreshToken: initial.refreshToken }, fakeRes().res),
    ).rejects.toThrow(/reuse detected/i);

    // Compromised session family was deleted -> rotated.refreshToken is ALSO now invalid!
    await expect(authService.refresh(rotatedAgain.refreshToken)).rejects.toThrow(
      UnauthorizedException,
    );
  });

  it('revokes refresh session on logout and rejects access tokens passed to refresh', async () => {
    const rawPassword = randomBytes(16).toString('hex');
    const session = await authService.register({
      email: 'logout@kestrelmq.dev',
      password: rawPassword,
      fullName: 'Logout User',
    });

    // Passing an access token to refresh must fail
    await expect(authService.refresh(session.accessToken)).rejects.toThrow(UnauthorizedException);
    await expect(authService.refresh('')).rejects.toThrow(UnauthorizedException);

    const { res, cleared } = fakeRes();
    await authController.logout(
      fakeReq({ cookies: { kmq_refresh: session.refreshToken } }),
      {},
      res,
    );

    expect(cleared).toEqual([
      {
        name: 'kmq_access',
        options: { httpOnly: true, secure: true, sameSite: 'none', path: '/', domain: '.kestrelmq.dev' },
      },
      {
        name: 'kmq_refresh',
        options: {
          httpOnly: true,
          secure: true,
          sameSite: 'none',
          path: '/v1/auth',
          domain: '.kestrelmq.dev',
        },
      },
    ]);
    await expect(authService.refresh(session.refreshToken)).rejects.toThrow(UnauthorizedException);

    // Idempotent: logging out again (or with no credentials) still clears cookies without error
    const again = fakeRes();
    await expect(authController.logout(fakeReq(), {}, again.res)).resolves.toBeUndefined();
    expect(again.cleared).toHaveLength(2);
  });

  it('logs out via an expired access token (signature verified, expiry ignored)', async () => {
    const session = await authService.register({
      email: 'expired@kestrelmq.dev',
      password: randomBytes(16).toString('hex'),
      fullName: 'Expired User',
    });
    const decoded = jwtService.decode<{ sub: string; email: string; sid: string }>(
      session.accessToken,
    );
    const expired = await jwtService.signAsync(
      { sub: decoded.sub, email: decoded.email, sid: decoded.sid, jti: randomUUID(), type: 'access' },
      { secret: accessSecret, expiresIn: -10 },
    );

    await authController.logout(fakeReq({ authorization: `Bearer ${expired}` }), {}, fakeRes().res);
    await expect(authService.refresh(session.refreshToken)).rejects.toThrow(UnauthorizedException);
  });

  it('GET /auth/session reports authenticated user for a valid kmq_access cookie and never throws otherwise', async () => {
    const session = await authService.register({
      email: 'probe@kestrelmq.dev',
      password: randomBytes(16).toString('hex'),
      fullName: 'Probe User',
    });

    await expect(
      authController.session(fakeReq({ cookies: { kmq_access: session.accessToken } })),
    ).resolves.toEqual({
      authenticated: true,
      user: { id: session.user.id, email: 'probe@kestrelmq.dev', name: 'Probe User' },
    });

    const expired = await jwtService.signAsync(
      { sub: session.user.id, email: 'probe@kestrelmq.dev', sid: randomUUID(), jti: randomUUID(), type: 'access' },
      { secret: accessSecret, expiresIn: -10 },
    );
    const wrongType = await jwtService.signAsync(
      { sub: session.user.id, email: 'probe@kestrelmq.dev', sid: randomUUID(), jti: randomUUID(), type: 'refresh' },
      { secret: accessSecret, expiresIn: 900 },
    );
    const cookieCases: ReadonlyArray<Record<string, string> | undefined> = [
      undefined,
      {},
      { kmq_access: 'garbage' },
      { kmq_access: expired },
      { kmq_access: wrongType },
      { kmq_access: session.refreshToken },
    ];
    for (const cookies of cookieCases) {
      await expect(
        authController.session(fakeReq(cookies ? { cookies } : {})),
      ).resolves.toEqual({ authenticated: false });
    }
  });

  it('GET /auth/me returns profile with workspaces for a valid kmq_access cookie and rejects missing/invalid cookies', async () => {
    const session = await authService.register({
      email: 'me@kestrelmq.dev',
      password: randomBytes(16).toString('hex'),
      fullName: 'Me User',
    });
    const workspace = { id: randomUUID(), name: 'Acme', slug: 'acme' };
    memberships.push({ role: 'OWNER', workspace });

    const run = async (cookies?: Record<string, string>) => {
      const request = { headers: {}, cookies } as unknown as AuthenticatedRequest;
      const context = {
        switchToHttp: () => ({ getRequest: () => request }),
      } as unknown as import('@nestjs/common').ExecutionContext;
      await guard.canActivate(context);
      return authController.me(request.user!);
    };

    await expect(run({ kmq_access: session.accessToken })).resolves.toEqual({
      id: session.user.id,
      email: 'me@kestrelmq.dev',
      name: 'Me User',
      workspaces: [{ ...workspace, role: 'OWNER' }],
    });
    await expect(run(undefined)).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(run({ kmq_access: 'garbage' })).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('validates RegisterDto, LoginDto, and RefreshTokenDto constraints via class-validator', async () => {
    const validPassword = randomBytes(12).toString('hex');
    const validRegister = plainToInstance(RegisterDto, {
      email: 'valid@kestrelmq.dev',
      password: validPassword,
      fullName: 'Valid User',
    });
    expect(await validate(validRegister)).toHaveLength(0);

    const invalidRegister = plainToInstance(RegisterDto, {
      email: 'not-an-email',
      password: 'short',
      fullName: '',
    });
    expect((await validate(invalidRegister)).length).toBeGreaterThanOrEqual(3);

    const validLogin = plainToInstance(LoginDto, {
      email: 'valid@kestrelmq.dev',
      password: validPassword,
    });
    expect(await validate(validLogin)).toHaveLength(0);

    const emptyRefresh = plainToInstance(RefreshTokenDto, {});
    expect(await validate(emptyRefresh)).toHaveLength(0);
  });
});
