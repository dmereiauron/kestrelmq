import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { randomBytes, randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CryptoService } from '../../common/crypto/crypto.service.js';
import type { AuthenticatedRequest } from '../../common/interfaces/authenticated-request.interface.js';
import type { PrismaService } from '../../common/prisma/prisma.service.js';
import type { RedisService } from '../../common/redis/redis.service.js';
import type { BillingMode, EnvConfig } from '../../config/env.validation.js';
import { WorkspacePlan, WorkspaceRole } from '../../generated/prisma/enums.js';
import type { DeliveryQuotaService } from '../billing/delivery-quota.service.js';
import { AddWorkspaceMemberDto } from './dto/add-workspace-member.dto.js';
import { CreateApiKeyDto } from './dto/create-api-key.dto.js';
import { CreateWorkspaceDto } from './dto/create-workspace.dto.js';
import { RotateSecretDto } from './dto/rotate-secret.dto.js';
import { UpdateWorkspaceDto } from './dto/update-workspace.dto.js';
import { ApiKeysService } from './api-keys.service.js';
import { WorkspacesController } from './workspaces.controller.js';
import { WorkspacesService } from './workspaces.service.js';

describe('WorkspacesService & WorkspacesController', () => {
  let cryptoService: CryptoService;
  let workspaceFindUniqueMock: ReturnType<typeof vi.fn>;
  let workspaceCreateMock: ReturnType<typeof vi.fn>;
  let workspaceUpdateMock: ReturnType<typeof vi.fn>;
  let userFindUniqueMock: ReturnType<typeof vi.fn>;
  let memberCreateMock: ReturnType<typeof vi.fn>;
  let apiKeyCreateMock: ReturnType<typeof vi.fn>;
  let redisDelMock: ReturnType<typeof vi.fn>;
  const getUsageMock = vi.fn();
  let prismaService: PrismaService;
  let service: WorkspacesService;
  let controller: WorkspacesController;

  const buildService = (
    billingMode: BillingMode,
    overrides: Partial<Record<keyof EnvConfig, number>> = {},
  ): WorkspacesService => {
    const config: Record<string, unknown> = {
      RATE_LIMIT_WINDOW_MS: 60_000,
      RATE_LIMIT_FREE_MAX: 60,
      RATE_LIMIT_PRO_MAX: 3_000,
      BILLING_MODE: billingMode,
      ...overrides,
    };
    const configService = {
      get: (key: string) => config[key],
    } as unknown as ConfigService<EnvConfig, true>;
    const redisService = { del: redisDelMock } as unknown as RedisService;
    return new WorkspacesService(
      prismaService,
      cryptoService,
      redisService,
      configService,
      { getUsage: getUsageMock } as unknown as DeliveryQuotaService,
    );
  };

  beforeEach(() => {
    const masterKey = randomBytes(32).toString('hex');
    const configService = {
      get: () => masterKey,
    } as unknown as ConfigService<EnvConfig, true>;
    cryptoService = new CryptoService(configService);

    workspaceFindUniqueMock = vi.fn().mockResolvedValue(null);
    workspaceCreateMock = vi.fn();
    workspaceUpdateMock = vi.fn();
    userFindUniqueMock = vi.fn();
    memberCreateMock = vi.fn();
    apiKeyCreateMock = vi.fn();
    redisDelMock = vi.fn().mockResolvedValue(1);

    prismaService = {
      workspace: {
        findUnique: workspaceFindUniqueMock,
        create: workspaceCreateMock,
        update: workspaceUpdateMock,
      },
      user: {
        findUnique: userFindUniqueMock,
      },
      workspaceMember: {
        create: memberCreateMock,
      },
      apiKey: {
        create: apiKeyCreateMock,
      },
    } as unknown as PrismaService;

    service = buildService('self-hosted');
    controller = new WorkspacesController(
      service,
      new ApiKeysService(prismaService, { del: redisDelMock } as unknown as RedisService),
    );
  });

  it('creates a workspace with whsec_ signing secret, assigns creator as OWNER, and handles slug collisions', async () => {
    const creatorId = randomUUID();
    const wsId = randomUUID();
    const now = new Date();

    workspaceCreateMock.mockImplementation(
      async ({ data }: { data: { name: string; slug: string; webhookSigningSecret: string } }) => ({
        id: wsId,
        name: data.name,
        slug: data.slug,
        plan: WorkspacePlan.FREE,
        webhookSigningSecret: data.webhookSigningSecret,
        createdAt: now,
        updatedAt: now,
      }),
    );

    const created = await controller.createWorkspace(
      { userId: creatorId, email: 'owner@kestrelmq.dev', sessionId: randomUUID() },
      { name: 'Acme Notifications' },
    );

    expect(created.id).toBe(wsId);
    expect(created.slug).toBe('acme-notifications');
    expect(created.role).toBe(WorkspaceRole.OWNER);
    expect(created.webhookSigningSecret).toMatch(/^whsec_[0-9a-f]{64}$/);
    expect(workspaceCreateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          members: {
            create: { userId: creatorId, role: WorkspaceRole.OWNER },
          },
        }),
      }),
    );

    // Auto-slug appends suffix when base slug already exists
    workspaceFindUniqueMock.mockResolvedValueOnce({ id: randomUUID() });
    const suffixed = await service.createWorkspace(creatorId, { name: 'Acme Notifications' });
    expect(suffixed.slug).toMatch(/^acme-notifications-[0-9a-f]{6}$/);

    // Explicit slug collision throws 409 ConflictException
    workspaceFindUniqueMock.mockResolvedValueOnce({ id: randomUUID() });
    await expect(
      service.createWorkspace(creatorId, { name: 'Acme', slug: 'acme-notifications' }),
    ).rejects.toThrow(ConflictException);
  });

  it('adds workspace members with privilege-escalation protection and 404/409 handling', async () => {
    const workspaceId = randomUUID();
    const targetUserId = randomUUID();
    const now = new Date();

    // ADMIN cannot grant OWNER
    await expect(
      service.addMember(workspaceId, WorkspaceRole.ADMIN, {
        userId: targetUserId,
        role: WorkspaceRole.OWNER,
      }),
    ).rejects.toThrow(ForbiddenException);

    // Controller rejects missing req.memberRole
    await expect(
      controller.addMember(workspaceId, {} as AuthenticatedRequest, {
        userId: targetUserId,
        role: WorkspaceRole.VIEWER,
      }),
    ).rejects.toThrow(ForbiddenException);

    // Missing both userId and email -> 400
    await expect(
      service.addMember(workspaceId, WorkspaceRole.OWNER, { role: WorkspaceRole.VIEWER }),
    ).rejects.toThrow(BadRequestException);

    // Unknown target user -> 404
    userFindUniqueMock.mockResolvedValueOnce(null);
    await expect(
      service.addMember(workspaceId, WorkspaceRole.OWNER, {
        email: 'ghost@kestrelmq.dev',
        role: WorkspaceRole.VIEWER,
      }),
    ).rejects.toThrow(NotFoundException);

    // Valid member addition via controller
    userFindUniqueMock.mockResolvedValueOnce({
      id: targetUserId,
      email: 'teammate@kestrelmq.dev',
      fullName: 'Teammate',
    });
    memberCreateMock.mockResolvedValueOnce({
      id: randomUUID(),
      workspaceId,
      userId: targetUserId,
      role: WorkspaceRole.ADMIN,
      createdAt: now,
    });

    const added = await controller.addMember(
      workspaceId,
      { memberRole: WorkspaceRole.OWNER } as AuthenticatedRequest,
      { email: 'Teammate@KestrelMQ.dev', role: WorkspaceRole.ADMIN },
    );
    expect(added.userId).toBe(targetUserId);
    expect(added.role).toBe(WorkspaceRole.ADMIN);

    // Duplicate member -> 409
    userFindUniqueMock.mockResolvedValueOnce({
      id: targetUserId,
      email: 'teammate@kestrelmq.dev',
      fullName: 'Teammate',
    });
    memberCreateMock.mockRejectedValueOnce(
      Object.assign(new Error('Unique constraint'), { code: 'P2002' }),
    );
    await expect(
      service.addMember(workspaceId, WorkspaceRole.OWNER, {
        userId: targetUserId,
        role: WorkspaceRole.VIEWER,
      }),
    ).rejects.toThrow(ConflictException);
  });

  it('generates kmq_live_ API key, persists only SHA-256 keyHash, and returns raw key once', async () => {
    const workspaceId = randomUUID();
    const keyId = randomUUID();
    const now = new Date();
    let storedHash = '';

    apiKeyCreateMock.mockImplementation(
      async ({ data }: { data: { workspaceId: string; name: string; keyHash: string } }) => {
        storedHash = data.keyHash;
        return {
          id: keyId,
          workspaceId: data.workspaceId,
          name: data.name,
          createdAt: now,
        };
      },
    );

    const res = await controller.createApiKey(workspaceId, { name: 'Production Ingestion' });

    expect(res.id).toBe(keyId);
    expect(res.workspaceId).toBe(workspaceId);
    expect(res.name).toBe('Production Ingestion');
    expect(res.apiKey).toMatch(/^kmq_live_[0-9a-f]{48}$/);
    expect(storedHash).toBe(cryptoService.hashSha256(res.apiKey));
    expect(storedHash).not.toBe(res.apiKey);
  });

  it('rotates workspace webhookSigningSecret via POST /v1/workspaces/:id/rotate-secret and throws 404 when missing', async () => {
    const workspaceId = randomUUID();
    const updatedAt = new Date();

    workspaceFindUniqueMock.mockResolvedValueOnce(null);
    await expect(controller.rotateSecret(workspaceId, {})).rejects.toThrow(NotFoundException);

    workspaceFindUniqueMock.mockResolvedValueOnce({ id: workspaceId, webhookSigningSecret: 'whsec_old' });
    workspaceUpdateMock.mockImplementationOnce(
      async ({ data }: { data: { webhookSigningSecret: string } }) => ({
        id: workspaceId,
        webhookSigningSecret: data.webhookSigningSecret,
        previousSigningSecretExpiresAt: null,
        updatedAt,
      }),
    );

    const rotated = await controller.rotateSecret(workspaceId, { gracePeriodHours: 0 });
    expect(rotated.id).toBe(workspaceId);
    expect(rotated.webhookSigningSecret).toMatch(/^whsec_[0-9a-f]{64}$/);
    expect(rotated.updatedAt).toBe(updatedAt);
  });

  it('rotate-secret keeps the encrypted outgoing secret for the grace window (default 24h, custom hours) and drops it for 0', async () => {
    const workspaceId = randomUUID();
    const oldSecret = `whsec_${randomBytes(32).toString('hex')}`;
    const svc = buildService('self-hosted', { SECRET_ROTATION_GRACE_HOURS: 24 });
    workspaceFindUniqueMock.mockResolvedValue({ id: workspaceId, webhookSigningSecret: oldSecret });
    workspaceUpdateMock.mockImplementation(
      async ({ data }: { data: Record<string, unknown> }) => ({
        id: workspaceId,
        webhookSigningSecret: data['webhookSigningSecret'],
        previousSigningSecretExpiresAt: data['previousSigningSecretExpiresAt'],
        updatedAt: new Date(),
      }),
    );
    const lastData = (): Record<string, unknown> =>
      (workspaceUpdateMock.mock.calls.at(-1)![0] as { data: Record<string, unknown> }).data;

    const before = Date.now();
    await svc.rotateWebhookSecret(workspaceId);
    const stored = lastData();
    expect(cryptoService.decrypt(stored['previousSigningSecretEncrypted'] as string)).toBe(oldSecret);
    expect(stored['previousSigningSecretEncrypted']).not.toContain(oldSecret);
    const expiresMs = (stored['previousSigningSecretExpiresAt'] as Date).getTime();
    expect(expiresMs).toBeGreaterThanOrEqual(before + 24 * 3_600_000);
    expect(expiresMs).toBeLessThanOrEqual(Date.now() + 24 * 3_600_000);

    await svc.rotateWebhookSecret(workspaceId, { gracePeriodHours: 2 });
    const twoHours = (lastData()['previousSigningSecretExpiresAt'] as Date).getTime();
    expect(twoHours).toBeLessThanOrEqual(Date.now() + 2 * 3_600_000);
    expect(twoHours).toBeGreaterThan(Date.now() + 3_600_000);

    await svc.rotateWebhookSecret(workspaceId, { gracePeriodHours: 0 });
    expect(lastData()['previousSigningSecretEncrypted']).toBeNull();
    expect(lastData()['previousSigningSecretExpiresAt']).toBeNull();
  });

  it('validates RotateSecretDto gracePeriodHours bounds', async () => {
    expect(await validate(plainToInstance(RotateSecretDto, {}))).toHaveLength(0);
    expect(await validate(plainToInstance(RotateSecretDto, { gracePeriodHours: 0 }))).toHaveLength(0);
    expect(await validate(plainToInstance(RotateSecretDto, { gracePeriodHours: -1 }))).not.toHaveLength(0);
    expect(await validate(plainToInstance(RotateSecretDto, { gracePeriodHours: 721 }))).not.toHaveLength(0);
    expect(await validate(plainToInstance(RotateSecretDto, { gracePeriodHours: 1.5 }))).not.toHaveLength(0);
  });

  it('GET usage returns quota state, overage count and plan limit; 404 for unknown workspaces', async () => {
    const wsId = randomUUID();
    const cloud = buildService('cloud');

    workspaceFindUniqueMock.mockResolvedValueOnce(null);
    await expect(cloud.getWorkspaceUsage(wsId)).rejects.toBeInstanceOf(NotFoundException);

    workspaceFindUniqueMock.mockResolvedValueOnce({ id: wsId, plan: WorkspacePlan.PRO });
    getUsageMock.mockResolvedValueOnce({
      period: '2026-11',
      count: 500_250,
      limit: 500_000,
      remaining: 0,
      quotaState: 'OVERAGE',
      overageCount: 250,
      resetEpochSec: 1_796_083_200,
    });

    await expect(cloud.getWorkspaceUsage(wsId)).resolves.toMatchObject({
      workspaceId: wsId,
      plan: WorkspacePlan.PRO,
      billingMode: 'cloud',
      monthlyDeliveries: 500_000,
      currentUsage: 500_250,
      monthlyDeliveriesUsed: 500_250,
      quotaState: 'OVERAGE',
      overageCount: 250,
    });
    expect(getUsageMock).toHaveBeenCalledWith(wsId, WorkspacePlan.PRO);
  });

  it('validates CreateWorkspaceDto, AddWorkspaceMemberDto, and CreateApiKeyDto constraints', async () => {
    expect(
      await validate(plainToInstance(CreateWorkspaceDto, { name: 'Acme', slug: 'acme-prod' })),
    ).toHaveLength(0);
    expect(
      (await validate(plainToInstance(CreateWorkspaceDto, { name: 'A', slug: 'Invalid Slug!' })))
        .length,
    ).toBeGreaterThanOrEqual(2);

    expect(
      await validate(
        plainToInstance(AddWorkspaceMemberDto, {
          email: 'member@kestrelmq.dev',
          role: WorkspaceRole.ADMIN,
        }),
      ),
    ).toHaveLength(0);
    expect(
      await validate(
        plainToInstance(AddWorkspaceMemberDto, {
          userId: randomUUID(),
          role: WorkspaceRole.VIEWER,
        }),
      ),
    ).toHaveLength(0);
    expect(
      (await validate(plainToInstance(AddWorkspaceMemberDto, { role: WorkspaceRole.VIEWER })))
        .length,
    ).toBeGreaterThanOrEqual(1);

    expect(
      await validate(plainToInstance(CreateApiKeyDto, { name: 'Primary Key' })),
    ).toHaveLength(0);
  });
  describe('GET/PATCH /v1/workspaces/:id plan entitlements', () => {
    const wsId = '11111111-1111-4111-8111-111111111111';
    const createdAt = new Date('2026-11-01T00:00:00.000Z');
    const buildRecord = (plan: WorkspacePlan, name = 'Acme') => ({
      id: wsId,
      name,
      slug: 'acme',
      plan,
      createdAt,
      updatedAt: new Date(),
    });

    it('returns FREE tier limits and billing mode from GET, and 404 when missing', async () => {
      workspaceFindUniqueMock.mockResolvedValueOnce(buildRecord(WorkspacePlan.FREE));
      getUsageMock.mockResolvedValueOnce({
        period: '2026-11',
        count: 8_500,
        limit: 10_000,
        remaining: 1_500,
        quotaState: 'WARNING',
        overageCount: 0,
        resetEpochSec: 1_796_083_200,
      });
      await expect(controller.getWorkspace(wsId)).resolves.toMatchObject({
        quotaState: 'WARNING',
        overageCount: 0,
        monthlyDeliveriesUsed: 8_500,
        id: wsId,
        name: 'Acme',
        slug: 'acme',
        plan: WorkspacePlan.FREE,
        rateLimitPerMinute: 60,
        monthlyDeliveries: 10_000,
        retentionDays: 7,
        billingMode: 'self-hosted',
        canSelfManagePlan: true,
      });

      workspaceFindUniqueMock.mockResolvedValueOnce(null);
      await expect(service.getWorkspace(wsId)).rejects.toThrow(NotFoundException);
    });

    it('upgrades FREE -> PRO, persists plan, invalidates plan cache, and returns recalculated limits', async () => {
      workspaceFindUniqueMock.mockResolvedValueOnce(buildRecord(WorkspacePlan.FREE));
      workspaceUpdateMock.mockResolvedValueOnce(buildRecord(WorkspacePlan.PRO));

      const updated = await controller.updateWorkspace(wsId, { plan: WorkspacePlan.PRO });

      expect(workspaceUpdateMock).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: wsId }, data: { plan: WorkspacePlan.PRO } }),
      );
      expect(redisDelMock).toHaveBeenCalledWith(`workspace:plan:${wsId}`);
      expect(updated).toMatchObject({
        id: wsId,
        name: 'Acme',
        slug: 'acme',
        plan: WorkspacePlan.PRO,
        rateLimitPerMinute: 3_000,
        monthlyDeliveries: 500_000,
        retentionDays: 30,
      });
    });

    it('honours RATE_LIMIT_<PLAN>_MAX overrides normalised to requests per minute', async () => {
      const overridden = buildService('self-hosted', {
        RATE_LIMIT_WINDOW_MS: 10_000,
        RATE_LIMIT_PRO_MAX: 1_000,
      });
      workspaceFindUniqueMock.mockResolvedValueOnce(buildRecord(WorkspacePlan.FREE));
      workspaceUpdateMock.mockResolvedValueOnce(buildRecord(WorkspacePlan.PRO));

      const updated = await overridden.updateWorkspace(wsId, { plan: WorkspacePlan.PRO });
      expect(updated.rateLimitPerMinute).toBe(6_000);
    });

    it('renames without touching plan cache and treats an empty/no-op patch as a read', async () => {
      workspaceFindUniqueMock.mockResolvedValueOnce(buildRecord(WorkspacePlan.PRO));
      workspaceUpdateMock.mockResolvedValueOnce(buildRecord(WorkspacePlan.PRO, 'Renamed'));

      const renamed = await service.updateWorkspace(wsId, {
        name: '  Renamed  ',
        plan: WorkspacePlan.PRO,
      });
      expect(workspaceUpdateMock).toHaveBeenCalledWith(
        expect.objectContaining({ data: { name: 'Renamed' } }),
      );
      expect(renamed.name).toBe('Renamed');
      expect(redisDelMock).not.toHaveBeenCalled();

      workspaceUpdateMock.mockClear();
      workspaceFindUniqueMock.mockResolvedValueOnce(buildRecord(WorkspacePlan.PRO));
      await expect(service.updateWorkspace(wsId, {})).resolves.toMatchObject({
        plan: WorkspacePlan.PRO,
      });
      expect(workspaceUpdateMock).not.toHaveBeenCalled();

      workspaceFindUniqueMock.mockResolvedValueOnce(null);
      await expect(service.updateWorkspace(wsId, { name: 'X1' })).rejects.toThrow(
        NotFoundException,
      );
    });

    it('rejects direct plan changes with 403 when BILLING_MODE=cloud but allows renames', async () => {
      const cloud = buildService('cloud');

      workspaceFindUniqueMock.mockResolvedValueOnce(buildRecord(WorkspacePlan.FREE));
      await expect(cloud.updateWorkspace(wsId, { plan: WorkspacePlan.PRO })).rejects.toThrow(
        ForbiddenException,
      );
      expect(workspaceUpdateMock).not.toHaveBeenCalled();
      expect(redisDelMock).not.toHaveBeenCalled();

      workspaceFindUniqueMock.mockResolvedValueOnce(buildRecord(WorkspacePlan.FREE));
      workspaceUpdateMock.mockResolvedValueOnce(buildRecord(WorkspacePlan.FREE, 'Renamed'));
      await expect(
        cloud.updateWorkspace(wsId, { name: 'Renamed', plan: WorkspacePlan.FREE }),
      ).resolves.toMatchObject({
        name: 'Renamed',
        plan: WorkspacePlan.FREE,
        billingMode: 'cloud',
        canSelfManagePlan: false,
      });
    });

    it('UpdateWorkspaceDto accepts only FREE/PRO plans', async () => {
      const valid = plainToInstance(UpdateWorkspaceDto, { plan: 'PRO', name: 'Acme' });
      expect(await validate(valid)).toHaveLength(0);

      for (const plan of ['ENTERPRISE', 'free', 42]) {
        const invalid = plainToInstance(UpdateWorkspaceDto, { plan });
        const errors = await validate(invalid);
        expect(errors.map((e) => e.property)).toContain('plan');
      }

      const shortName = plainToInstance(UpdateWorkspaceDto, { name: 'A' });
      expect((await validate(shortName)).map((e) => e.property)).toContain('name');
    });
  });
});
