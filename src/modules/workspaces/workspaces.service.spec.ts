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
import { type SsrfGuard, SsrfViolationError } from '../../common/security/ssrf-guard.js';
import type { AlertsService } from '../alerts/alerts.service.js';
import type { EnvConfig } from '../../config/env.validation.js';
import { WorkspaceRole } from '../../generated/prisma/enums.js';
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
  const resolveAlertTargetMock = vi.fn();
  let prismaService: PrismaService;
  let service: WorkspacesService;
  let controller: WorkspacesController;

  const buildService = (
    overrides: Partial<Record<keyof EnvConfig, number>> = {},
  ): WorkspacesService => {
    const config: Record<string, unknown> = {
      RATE_LIMIT_WINDOW_MS: 60_000,
      RATE_LIMIT_MAX: 3_000,
      RETENTION_DAYS: 30,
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
      { resolveAndValidate: resolveAlertTargetMock } as unknown as SsrfGuard,
      {} as unknown as AlertsService,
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

    service = buildService();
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
    const svc = buildService({ SECRET_ROTATION_GRACE_HOURS: 24 });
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
  describe('GET/PATCH /v1/workspaces/:id', () => {
    const wsId = '11111111-1111-4111-8111-111111111111';
    const createdAt = new Date('2026-11-01T00:00:00.000Z');
    const buildRecord = (name = 'Acme') => ({
      id: wsId,
      name,
      slug: 'acme',
      createdAt,
      updatedAt: new Date(),
    });

    it('returns workspace details with config-derived limits from GET, and 404 when missing', async () => {
      workspaceFindUniqueMock.mockResolvedValueOnce(buildRecord());
      const details = await controller.getWorkspace(wsId);
      expect(details).toMatchObject({
        id: wsId,
        name: 'Acme',
        slug: 'acme',
        rateLimitPerMinute: 3_000,
        retentionDays: 30,
      });
      expect(details).not.toHaveProperty('plan');
      expect(details).not.toHaveProperty('billingMode');

      workspaceFindUniqueMock.mockResolvedValueOnce(null);
      await expect(service.getWorkspace(wsId)).rejects.toThrow(NotFoundException);
    });

    it('normalises RATE_LIMIT_MAX to requests per minute and honours RETENTION_DAYS', async () => {
      const overridden = buildService({
        RATE_LIMIT_WINDOW_MS: 10_000,
        RATE_LIMIT_MAX: 1_000,
        RETENTION_DAYS: 14,
      });
      workspaceFindUniqueMock.mockResolvedValueOnce(buildRecord());

      const details = await overridden.getWorkspace(wsId);
      expect(details.rateLimitPerMinute).toBe(6_000);
      expect(details.retentionDays).toBe(14);
    });

    it('renames the workspace and treats an empty patch as a read', async () => {
      workspaceFindUniqueMock.mockResolvedValueOnce(buildRecord());
      workspaceUpdateMock.mockResolvedValueOnce(buildRecord('Renamed'));

      const renamed = await service.updateWorkspace(wsId, { name: '  Renamed  ' });
      expect(workspaceUpdateMock).toHaveBeenCalledWith(
        expect.objectContaining({ data: { name: 'Renamed' } }),
      );
      expect(renamed.name).toBe('Renamed');

      workspaceUpdateMock.mockClear();
      workspaceFindUniqueMock.mockResolvedValueOnce(buildRecord());
      await expect(service.updateWorkspace(wsId, {})).resolves.toMatchObject({ name: 'Acme' });
      expect(workspaceUpdateMock).not.toHaveBeenCalled();

      workspaceFindUniqueMock.mockResolvedValueOnce(null);
      await expect(service.updateWorkspace(wsId, { name: 'X1' })).rejects.toThrow(
        NotFoundException,
      );
    });

    it('SSRF-validates the alert URL before saving it, and clears it without a lookup', async () => {
      const record = {
        id: wsId,
        name: 'Acme',
        slug: 'acme',
        createdAt: new Date(),
        updatedAt: new Date(),
        retentionDays: null,
      };
      workspaceFindUniqueMock.mockResolvedValue(record);
      workspaceUpdateMock.mockResolvedValue(record);

      resolveAlertTargetMock.mockRejectedValueOnce(
        new SsrfViolationError('BLOCKED_ADDRESS', 'blocked'),
      );
      await expect(
        service.updateWorkspace(wsId, { alertWebhookUrl: 'http://169.254.169.254/' }),
      ).rejects.toThrow(BadRequestException);
      expect(workspaceUpdateMock).not.toHaveBeenCalled();

      resolveAlertTargetMock.mockClear();
      await service.updateWorkspace(wsId, { alertWebhookUrl: '' });
      expect(resolveAlertTargetMock).not.toHaveBeenCalled();
      expect(workspaceUpdateMock).toHaveBeenCalledWith(
        expect.objectContaining({ data: { alertWebhookUrl: null } }),
      );
    });

    it('UpdateWorkspaceDto validates name length and rejects the removed plan field', async () => {
      expect(await validate(plainToInstance(UpdateWorkspaceDto, { name: 'Acme' }))).toHaveLength(0);

      const shortName = plainToInstance(UpdateWorkspaceDto, { name: 'A' });
      expect((await validate(shortName)).map((e) => e.property)).toContain('name');
    });
  });
});
