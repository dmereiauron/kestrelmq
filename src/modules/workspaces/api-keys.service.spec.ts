import { NotFoundException, type ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomBytes, randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CryptoService } from '../../common/crypto/crypto.service.js';
import { ApiKeyGuard, apiKeyCacheKey } from '../../common/guards/api-key.guard.js';
import type { AuthenticatedRequest } from '../../common/interfaces/authenticated-request.interface.js';
import type { PrismaService } from '../../common/prisma/prisma.service.js';
import type { RedisService } from '../../common/redis/redis.service.js';
import type { EnvConfig } from '../../config/env.validation.js';
import { createMcpCallFixture } from '../mcp/testing/mcp-context.fixture.js';
import { ApiKeysService } from './api-keys.service.js';

interface KeyRow {
  id: string;
  workspaceId: string;
  keyHash: string;
  revokedAt: Date | null;
}

describe('ApiKeysService revoke/delete + ApiKeyGuard cache purge', () => {
  let crypto: CryptoService;
  let rows: KeyRow[];
  let cache: Map<string, string>;
  let service: ApiKeysService;
  let guard: ApiKeyGuard;
  const workspaceId = randomUUID();

  beforeEach(() => {
    const masterKey = randomBytes(32).toString('hex');
    crypto = new CryptoService({ get: () => masterKey } as unknown as ConfigService<EnvConfig, true>);
    rows = [];
    cache = new Map();

    const prisma = {
      apiKey: {
        findUnique: vi.fn(async ({ where }: { where: { keyHash: string } }) =>
          rows.find((r) => r.keyHash === where.keyHash) ?? null,
        ),
        findFirst: vi.fn(async ({ where }: { where: { id: string; workspaceId: string } }) =>
          rows.find((r) => r.id === where.id && r.workspaceId === where.workspaceId) ?? null,
        ),
        update: vi.fn().mockResolvedValue({}),
        updateMany: vi.fn(async ({ where, data }: { where: { id: string }; data: { revokedAt: Date } }) => {
          const row = rows.find((r) => r.id === where.id && r.revokedAt === null);
          if (row) row.revokedAt = data.revokedAt;
          return { count: row ? 1 : 0 };
        }),
        deleteMany: vi.fn(async ({ where }: { where: { id: string } }) => {
          rows = rows.filter((r) => r.id !== where.id);
          return { count: 1 };
        }),
      },
    } as unknown as PrismaService;
    const redis = {
      get: vi.fn(async (k: string) => cache.get(k) ?? null),
      setEx: vi.fn(async (k: string, _ttl: number, v: string) => void cache.set(k, v)),
      del: vi.fn(async (...keys: string[]) => keys.filter((k) => cache.delete(k)).length),
    } as unknown as RedisService;

    service = new ApiKeysService(prisma, redis);
    guard = new ApiKeyGuard(prisma, redis, crypto);
  });

  const seedKey = (): { rawKey: string; row: KeyRow } => {
    const rawKey = `kmq_live_${randomBytes(24).toString('hex')}`;
    const row: KeyRow = { id: randomUUID(), workspaceId, keyHash: crypto.hashSha256(rawKey), revokedAt: null };
    rows.push(row);
    return { rawKey, row };
  };

  const httpContext = (rawKey: string): ExecutionContext => {
    const request = { headers: { 'x-api-key': rawKey } } as unknown as AuthenticatedRequest;
    return {
      getType: () => 'http',
      switchToHttp: () => ({ getRequest: () => request }),
    } as unknown as ExecutionContext;
  };

  it('uses the exact cache key the guard writes (apikey:{sha256})', async () => {
    const { rawKey, row } = seedKey();
    await guard.canActivate(httpContext(rawKey));
    expect(cache.has(apiKeyCacheKey(row.keyHash))).toBe(true);
    expect(apiKeyCacheKey(row.keyHash)).toBe(`apikey:${crypto.hashSha256(rawKey)}`);
  });

  it('revoke() purges the cache so a previously cached key gets 401 immediately on /v1/events', async () => {
    const { rawKey, row } = seedKey();
    await expect(guard.canActivate(httpContext(rawKey))).resolves.toBe(true);
    expect(cache.size).toBe(1);

    await service.revoke(workspaceId, row.id);

    expect(cache.size).toBe(0);
    expect(row.revokedAt).not.toBeNull();
    await expect(guard.canActivate(httpContext(rawKey))).rejects.toThrow(UnauthorizedException);
  });

  it('revoke() purges the cache so a previously cached key gets 401 immediately on /mcp', async () => {
    const { rawKey, row } = seedKey();
    await guard.canActivate(createMcpCallFixture({ request: { headers: { 'x-api-key': rawKey } } }).executionContext);
    expect(cache.size).toBe(1);

    await service.revoke(workspaceId, row.id);

    const fresh = createMcpCallFixture({ request: { headers: { 'x-api-key': rawKey } } });
    await expect(guard.canActivate(fresh.executionContext)).rejects.toThrow(UnauthorizedException);
  });

  it('rejects a revoked key from the database even when no cache entry exists', async () => {
    const { rawKey, row } = seedKey();
    row.revokedAt = new Date();
    await expect(guard.canActivate(httpContext(rawKey))).rejects.toThrow(UnauthorizedException);
    expect(cache.size).toBe(0);
  });

  it('delete() removes the key and purges its cache entry', async () => {
    const { rawKey, row } = seedKey();
    await guard.canActivate(httpContext(rawKey));

    await service.delete(workspaceId, row.id);

    expect(cache.size).toBe(0);
    expect(rows).toHaveLength(0);
    await expect(guard.canActivate(httpContext(rawKey))).rejects.toThrow(UnauthorizedException);
  });

  it('returns 404 for unknown keys and for keys of another workspace', async () => {
    const { row } = seedKey();
    await expect(service.revoke(workspaceId, randomUUID())).rejects.toThrow(NotFoundException);
    await expect(service.delete(randomUUID(), row.id)).rejects.toThrow(NotFoundException);
  });
});
