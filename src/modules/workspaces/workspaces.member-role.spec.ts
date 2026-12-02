import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomBytes, randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CryptoService } from '../../common/crypto/crypto.service.js';
import type { PrismaService } from '../../common/prisma/prisma.service.js';
import type { SsrfGuard } from '../../common/security/ssrf-guard.js';
import type { AlertsService } from '../alerts/alerts.service.js';
import type { RedisService } from '../../common/redis/redis.service.js';
import type { EnvConfig } from '../../config/env.validation.js';
import { WorkspaceRole } from '../../generated/prisma/enums.js';
import { SOLE_OWNER_DEMOTION_FORBIDDEN } from './sole-owner-demotion.exception.js';
import { WorkspacesService } from './workspaces.service.js';

describe('WorkspacesService.updateMemberRole sole-owner guard', () => {
  const workspaceId = randomUUID();
  let ownerIds: string[];
  let member: { id: string; workspaceId: string; userId: string; role: WorkspaceRole; createdAt: Date } | null;
  let updateMock: ReturnType<typeof vi.fn>;
  let deleteMock: ReturnType<typeof vi.fn>;
  let service: WorkspacesService;

  beforeEach(() => {
    ownerIds = [];
    member = null;
    updateMock = vi.fn(async ({ data }: { data: { role: WorkspaceRole } }) => ({ ...member!, role: data.role }));
    deleteMock = vi.fn(async () => member);
    const tx = {
      workspaceMember: {
        findFirst: vi.fn(async () =>
          member ? { ...member, user: { email: 'a@kestrelmq.dev', fullName: 'A' } } : null,
        ),
        update: updateMock,
        delete: deleteMock,
      },
      $queryRaw: vi.fn(async () => ownerIds.map((id) => ({ id }))),
    };
    const prisma = {
      $transaction: vi.fn(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
    } as unknown as PrismaService;
    const config: Record<string, unknown> = {
      RATE_LIMIT_WINDOW_MS: 60_000,
      RATE_LIMIT_MAX: 3_000,
      RETENTION_DAYS: 30,
      ENCRYPTION_MASTER_KEY: randomBytes(32).toString('hex'),
    };
    const configService = { get: (k: string) => config[k] } as unknown as ConfigService<EnvConfig, true>;
    service = new WorkspacesService(
      prisma,
      new CryptoService(configService),
      {} as unknown as RedisService,
      configService,
      {} as unknown as SsrfGuard,
      {} as unknown as AlertsService,
    );
  });

  const seedMember = (role: WorkspaceRole, owners: number): string => {
    const id = randomUUID();
    member = { id, workspaceId, userId: randomUUID(), role, createdAt: new Date() };
    ownerIds = Array.from({ length: owners }, () => randomUUID());
    return id;
  };

  it.each([WorkspaceRole.ADMIN, WorkspaceRole.VIEWER])(
    'rejects demoting the sole OWNER to %s with 403 SOLE_OWNER_DEMOTION_FORBIDDEN',
    async (target) => {
      const id = seedMember(WorkspaceRole.OWNER, 1);
      const error: unknown = await service
        .updateMemberRole(workspaceId, id, WorkspaceRole.OWNER, { role: target })
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ForbiddenException);
      expect((error as ForbiddenException).getResponse()).toMatchObject({
        message: 'Cannot demote the sole workspace owner',
        code: SOLE_OWNER_DEMOTION_FORBIDDEN,
      });
      expect(updateMock).not.toHaveBeenCalled();
    },
  );

  it('allows demoting one of two OWNERs', async () => {
    const id = seedMember(WorkspaceRole.OWNER, 2);
    const result = await service.updateMemberRole(workspaceId, id, WorkspaceRole.OWNER, {
      role: WorkspaceRole.ADMIN,
    });
    expect(result.role).toBe(WorkspaceRole.ADMIN);
    expect(updateMock).toHaveBeenCalledOnce();
  });

  it('allows non-demoting changes for the sole OWNER (OWNER -> OWNER) and ordinary members', async () => {
    const ownerId = seedMember(WorkspaceRole.OWNER, 1);
    await expect(
      service.updateMemberRole(workspaceId, ownerId, WorkspaceRole.OWNER, { role: WorkspaceRole.OWNER }),
    ).resolves.toMatchObject({ role: WorkspaceRole.OWNER });

    const viewerId = seedMember(WorkspaceRole.VIEWER, 1);
    await expect(
      service.updateMemberRole(workspaceId, viewerId, WorkspaceRole.ADMIN, { role: WorkspaceRole.ADMIN }),
    ).resolves.toMatchObject({ role: WorkspaceRole.ADMIN });
  });

  it('forbids ADMIN callers from changing or granting OWNER', async () => {
    const ownerId = seedMember(WorkspaceRole.OWNER, 2);
    await expect(
      service.updateMemberRole(workspaceId, ownerId, WorkspaceRole.ADMIN, { role: WorkspaceRole.VIEWER }),
    ).rejects.toThrow(ForbiddenException);
    const viewerId = seedMember(WorkspaceRole.VIEWER, 1);
    await expect(
      service.updateMemberRole(workspaceId, viewerId, WorkspaceRole.ADMIN, { role: WorkspaceRole.OWNER }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('returns 404 for an unknown member', async () => {
    await expect(
      service.updateMemberRole(workspaceId, randomUUID(), WorkspaceRole.OWNER, { role: WorkspaceRole.ADMIN }),
    ).rejects.toThrow(NotFoundException);
  });

  describe('removeMember', () => {
    it('rejects removing the sole OWNER with 403 SOLE_OWNER_DEMOTION_FORBIDDEN', async () => {
      const id = seedMember(WorkspaceRole.OWNER, 1);
      const error: unknown = await service
        .removeMember(workspaceId, id, WorkspaceRole.OWNER)
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ForbiddenException);
      expect((error as ForbiddenException).getResponse()).toMatchObject({
        code: SOLE_OWNER_DEMOTION_FORBIDDEN,
      });
      expect(deleteMock).not.toHaveBeenCalled();
    });

    it('allows removing one of two OWNERs and any non-owner member', async () => {
      const ownerId = seedMember(WorkspaceRole.OWNER, 2);
      await expect(service.removeMember(workspaceId, ownerId, WorkspaceRole.OWNER)).resolves.toBeUndefined();
      const viewerId = seedMember(WorkspaceRole.VIEWER, 1);
      await expect(service.removeMember(workspaceId, viewerId, WorkspaceRole.ADMIN)).resolves.toBeUndefined();
      expect(deleteMock).toHaveBeenCalledTimes(2);
    });

    it('forbids ADMIN callers from removing an OWNER', async () => {
      const ownerId = seedMember(WorkspaceRole.OWNER, 2);
      await expect(service.removeMember(workspaceId, ownerId, WorkspaceRole.ADMIN)).rejects.toThrow(
        ForbiddenException,
      );
      expect(deleteMock).not.toHaveBeenCalled();
    });

    it('returns 404 for an unknown member', async () => {
      await expect(service.removeMember(workspaceId, randomUUID(), WorkspaceRole.OWNER)).rejects.toThrow(
        NotFoundException,
      );
    });
  });
});

describe('WorkspacesService.listMembers', () => {
  it('maps membership rows with the real membership id and user profile', async () => {
    const workspaceId = randomUUID();
    const row = {
      id: randomUUID(),
      workspaceId,
      userId: randomUUID(),
      role: WorkspaceRole.VIEWER,
      createdAt: new Date('2026-12-01T00:00:00Z'),
      user: { email: 'v@kestrelmq.dev', fullName: 'V' },
    };
    const findMany = vi.fn(async () => [row]);
    const config: Record<string, unknown> = { ENCRYPTION_MASTER_KEY: randomBytes(32).toString('hex') };
    const configService = { get: (k: string) => config[k] } as unknown as ConfigService<EnvConfig, true>;
    const service = new WorkspacesService(
      { workspaceMember: { findMany } } as unknown as PrismaService,
      new CryptoService(configService),
      {} as unknown as RedisService,
      configService,
      {} as unknown as SsrfGuard,
      {} as unknown as AlertsService,
    );

    const result = await service.listMembers(workspaceId);

    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { workspaceId } }));
    expect(result).toEqual([
      {
        id: row.id,
        workspaceId,
        userId: row.userId,
        email: 'v@kestrelmq.dev',
        fullName: 'V',
        role: WorkspaceRole.VIEWER,
        createdAt: row.createdAt,
      },
    ]);
  });
});
