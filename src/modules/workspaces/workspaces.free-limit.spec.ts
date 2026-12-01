import { ConflictException, ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomBytes } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CryptoService } from '../../common/crypto/crypto.service.js';
import type { PrismaService } from '../../common/prisma/prisma.service.js';
import type { RedisService } from '../../common/redis/redis.service.js';
import type { BillingMode, EnvConfig } from '../../config/env.validation.js';
import { WorkspacePlan, WorkspaceRole } from '../../generated/prisma/enums.js';
import type { DeliveryQuotaService } from '../billing/delivery-quota.service.js';
import { HttpExceptionFilter } from '../../common/filters/http-exception.filter.js';
import { FREE_WORKSPACE_LIMIT_REACHED } from './free-workspace-limit.exception.js';
import { WorkspacesService } from './workspaces.service.js';

describe('WorkspacesService.createWorkspace free-workspace limit', () => {
  let owned: { workspace: { plan: WorkspacePlan } }[];
  let lockAvailable: boolean;
  let createMock: ReturnType<typeof vi.fn>;
  let findManyMock: ReturnType<typeof vi.fn>;
  let compareAndDel: ReturnType<typeof vi.fn>;

  const build = (billingMode: BillingMode): WorkspacesService => {
    createMock = vi.fn(async ({ data }: { data: { name: string; slug: string; webhookSigningSecret: string } }) => ({
      id: 'ws-new',
      name: data.name,
      slug: data.slug,
      plan: WorkspacePlan.FREE,
      webhookSigningSecret: data.webhookSigningSecret,
      createdAt: new Date(),
      updatedAt: new Date(),
    }));
    findManyMock = vi.fn(async () => owned);
    compareAndDel = vi.fn().mockResolvedValue(true);
    const prisma = {
      workspace: { findUnique: vi.fn().mockResolvedValue(null), create: createMock },
      workspaceMember: { findMany: findManyMock },
    } as unknown as PrismaService;
    const redis = {
      setNxEx: vi.fn(async () => lockAvailable),
      compareAndDel,
    } as unknown as RedisService;
    const config: Record<string, unknown> = {
      RATE_LIMIT_WINDOW_MS: 60_000,
      RATE_LIMIT_FREE_MAX: 60,
      RATE_LIMIT_PRO_MAX: 3_000,
      BILLING_MODE: billingMode,
      ENCRYPTION_MASTER_KEY: randomBytes(32).toString('hex'),
    };
    const configService = { get: (key: string) => config[key] } as unknown as ConfigService<EnvConfig, true>;
    return new WorkspacesService(
      prisma,
      new CryptoService(configService),
      redis,
      configService,
      {} as unknown as DeliveryQuotaService,
    );
  };

  beforeEach(() => {
    owned = [];
    lockAvailable = true;
  });

  it('cloud: first workspace is allowed', async () => {
    const service = build('cloud');
    await expect(service.createWorkspace('u1', { name: 'First' })).resolves.toMatchObject({
      role: WorkspaceRole.OWNER,
    });
    expect(findManyMock).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: 'u1', role: WorkspaceRole.OWNER } }),
    );
    expect(compareAndDel).toHaveBeenCalled();
  });

  it('cloud: second workspace is rejected with 403 FREE_WORKSPACE_LIMIT_REACHED when the user has no PRO workspace', async () => {
    owned = [{ workspace: { plan: WorkspacePlan.FREE } }];
    const service = build('cloud');
    const error = await service.createWorkspace('u1', { name: 'Second' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ForbiddenException);
    expect((error as ForbiddenException).getResponse()).toMatchObject({ code: FREE_WORKSPACE_LIMIT_REACHED });
    expect(createMock).not.toHaveBeenCalled();
    expect(compareAndDel).toHaveBeenCalled();
  });

  it('cloud: a user owning a PRO workspace may create more', async () => {
    owned = [{ workspace: { plan: WorkspacePlan.FREE } }, { workspace: { plan: WorkspacePlan.PRO } }];
    await expect(build('cloud').createWorkspace('u1', { name: 'Another' })).resolves.toBeDefined();
  });

  it('cloud: concurrent creation by the same user is rejected while the lock is held', async () => {
    lockAvailable = false;
    await expect(build('cloud').createWorkspace('u1', { name: 'Race' })).rejects.toBeInstanceOf(ConflictException);
    expect(createMock).not.toHaveBeenCalled();
  });

  it('self-hosted: no limit and no membership lookup', async () => {
    owned = [{ workspace: { plan: WorkspacePlan.FREE } }];
    await expect(build('self-hosted').createWorkspace('u1', { name: 'Many' })).resolves.toBeDefined();
    expect(findManyMock).not.toHaveBeenCalled();
  });
});

describe('WorkspacesService.createWorkspace first-workspace regression (cloud)', () => {
  it('brand-new user: 1st creation succeeds (201 path), 2nd is 403 FREE_WORKSPACE_LIMIT_REACHED', async () => {
    const memberships: { userId: string; role: WorkspaceRole; workspace: { plan: WorkspacePlan } }[] = [];
    const findMany = vi.fn(async ({ where }: { where: { userId: string; role: WorkspaceRole } }) =>
      memberships.filter((m) => m.userId === where.userId && m.role === where.role),
    );
    const create = vi.fn(
      async ({ data }: { data: { name: string; slug: string; webhookSigningSecret: string; members: { create: { userId: string; role: WorkspaceRole } } } }) => {
        memberships.push({ ...data.members.create, workspace: { plan: WorkspacePlan.FREE } });
        return {
          id: `ws-${memberships.length}`,
          name: data.name,
          slug: data.slug,
          plan: WorkspacePlan.FREE,
          webhookSigningSecret: data.webhookSigningSecret,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
      },
    );
    const prisma = {
      workspace: { findUnique: vi.fn().mockResolvedValue(null), create },
      workspaceMember: { findMany },
    } as unknown as PrismaService;
    const redis = {
      setNxEx: vi.fn().mockResolvedValue(true),
      compareAndDel: vi.fn().mockResolvedValue(true),
    } as unknown as RedisService;
    const config: Record<string, unknown> = {
      RATE_LIMIT_WINDOW_MS: 60_000,
      RATE_LIMIT_FREE_MAX: 60,
      RATE_LIMIT_PRO_MAX: 3_000,
      BILLING_MODE: 'cloud',
      ENCRYPTION_MASTER_KEY: randomBytes(32).toString('hex'),
    };
    const configService = { get: (key: string) => config[key] } as unknown as ConfigService<EnvConfig, true>;
    const service = new WorkspacesService(
      prisma,
      new CryptoService(configService),
      redis,
      configService,
      {} as unknown as DeliveryQuotaService,
    );

    expect(memberships).toHaveLength(0);
    await expect(service.createWorkspace('new-user', { name: 'First' })).resolves.toMatchObject({
      role: WorkspaceRole.OWNER,
    });
    expect(memberships).toHaveLength(1);

    const error = await service.createWorkspace('new-user', { name: 'Second' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ForbiddenException);

    let status = 0;
    let body: { code?: string } = {};
    const response = {
      status: (code: number) => {
        status = code;
        return response;
      },
      type: () => response,
      json: (payload: { code?: string }) => {
        body = payload;
        return response;
      },
      setHeader: () => undefined,
    };
    const host = {
      getType: () => 'http',
      switchToHttp: () => ({
        getResponse: () => response,
        getRequest: () => ({ url: '/v1/workspaces', method: 'POST', headers: {} }),
      }),
    };
    new HttpExceptionFilter().catch(error, host as never);
    expect(status).toBe(403);
    expect(body.code).toBe(FREE_WORKSPACE_LIMIT_REACHED);
    expect(memberships).toHaveLength(1);
  });
});
