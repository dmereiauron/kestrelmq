import {
  ConflictException,
  type ExecutionContext,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { randomUUID } from 'node:crypto';
import type { ConfigService } from '@nestjs/config';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CryptoService } from '../../common/crypto/crypto.service.js';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard.js';
import { RolesGuard } from '../../common/guards/roles.guard.js';
import type { AuthenticatedRequest } from '../../common/interfaces/authenticated-request.interface.js';
import type { PrismaService } from '../../common/prisma/prisma.service.js';
import type { RedisService } from '../../common/redis/redis.service.js';
import type { WorkspaceStateService } from '../../common/workspace/workspace-state.service.js';
import { DeliveryStatus, WorkspaceRole } from '../../generated/prisma/enums.js';
import type { SsrfGuard } from '../../common/security/ssrf-guard.js';
import type { AlertsService } from '../alerts/alerts.service.js';
import { IntegrationsController } from '../integrations/integrations.controller.js';
import type { IntegrationsService } from '../integrations/integrations.service.js';
import { RulesController } from '../rules/rules.controller.js';
import type { RulesService } from '../rules/rules.service.js';
import type { ApiKeysService } from '../workspaces/api-keys.service.js';
import { WorkspacesController } from '../workspaces/workspaces.controller.js';
import type { WorkspacesService } from '../workspaces/workspaces.service.js';
import { CreateInternalSessionDto } from './dto/create-internal-session.dto.js';
import { InternalAdminController } from './internal-admin.controller.js';
import { InternalAdminService, startOfUtcMonth } from './internal-admin.service.js';

describe('InternalAdminService / InternalAdminController', () => {
  const workspaceId = randomUUID();
  const createdAt = new Date('2026-12-01T10:00:00.000Z');

  let workspaceCreate: ReturnType<typeof vi.fn>;
  let workspaceFindUnique: ReturnType<typeof vi.fn>;
  let workspaceUpdate: ReturnType<typeof vi.fn>;
  let workspaceDelete: ReturnType<typeof vi.fn>;
  let deliveryCount: ReturnType<typeof vi.fn>;
  let integrationCount: ReturnType<typeof vi.fn>;
  let setCachedState: ReturnType<typeof vi.fn>;
  let clearCachedState: ReturnType<typeof vi.fn>;
  let redisDel: ReturnType<typeof vi.fn>;
  let controller: InternalAdminController;
  let userFindUnique: ReturnType<typeof vi.fn>;
  let userCreate: ReturnType<typeof vi.fn>;
  let memberUpsert: ReturnType<typeof vi.fn>;
  let signAsync: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    workspaceCreate = vi.fn();
    workspaceFindUnique = vi.fn();
    workspaceUpdate = vi.fn();
    workspaceDelete = vi.fn().mockResolvedValue({});
    deliveryCount = vi.fn();
    integrationCount = vi.fn();
    setCachedState = vi.fn().mockResolvedValue(undefined);
    clearCachedState = vi.fn().mockResolvedValue(undefined);
    redisDel = vi.fn().mockResolvedValue(1);
    userFindUnique = vi.fn();
    userCreate = vi.fn();
    memberUpsert = vi.fn().mockResolvedValue({});
    signAsync = vi.fn().mockResolvedValue('core.jwt.token');

    const service = new InternalAdminService(
      {
        workspace: {
          create: workspaceCreate,
          findUnique: workspaceFindUnique,
          update: workspaceUpdate,
          delete: workspaceDelete,
        },
        delivery: { count: deliveryCount },
        integration: { count: integrationCount },
        user: { findUnique: userFindUnique, create: userCreate, findUniqueOrThrow: userFindUnique },
        workspaceMember: { upsert: memberUpsert },
      } as unknown as PrismaService,
      { hashSha256: (value: string) => `hash(${value})` } as unknown as CryptoService,
      { del: redisDel } as unknown as RedisService,
      { setCachedState, clearCachedState } as unknown as WorkspaceStateService,
      { signAsync } as unknown as JwtService,
      {
        get: (key: string) => ({ JWT_ACCESS_SECRET: 'a'.repeat(32), JWT_ACCESS_TTL_SEC: 900 })[key],
      } as unknown as ConfigService<never, true>,
      {} as unknown as SsrfGuard,
      {} as unknown as AlertsService,
    );
    controller = new InternalAdminController(service);
  });

  describe('POST /internal/workspaces', () => {
    it('creates the workspace with a hashed live API key, caches isSuspended=false and returns the key once', async () => {
      workspaceCreate.mockResolvedValue({ id: workspaceId, externalRef: 'org_1', createdAt });

      const result = await controller.createWorkspace({ externalRef: ' org_1 ', name: ' Acme Corp ' });

      expect(result).toEqual({
        coreWorkspaceId: workspaceId,
        externalRef: 'org_1',
        apiKey: expect.stringMatching(/^kmq_live_[0-9a-f]{48}$/),
        createdAt,
      });

      const data = (workspaceCreate.mock.calls[0]![0] as { data: Record<string, unknown> }).data;
      expect(data).toMatchObject({
        name: 'Acme Corp',
        externalRef: 'org_1',
        webhookSigningSecret: expect.stringMatching(/^whsec_[0-9a-f]{64}$/),
        slug: expect.stringMatching(/^acme-corp-[0-9a-f]{8}$/),
      });
      // Only the SHA-256 hash is persisted, never the raw key.
      expect(data['apiKeys']).toEqual({
        create: { name: 'default', keyHash: `hash(${result.apiKey})` },
      });
      expect(setCachedState).toHaveBeenCalledWith(workspaceId, {
        isSuspended: false,
        suspendedReason: null,
      });
    });

    it('maps an externalRef unique violation to 409 Conflict and caches nothing', async () => {
      workspaceCreate.mockRejectedValue({ code: 'P2002' });

      await expect(
        controller.createWorkspace({ externalRef: 'org_1', name: 'Acme' }),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(setCachedState).not.toHaveBeenCalled();
    });

    it('rethrows unexpected database errors', async () => {
      workspaceCreate.mockRejectedValue(new Error('db down'));
      await expect(controller.createWorkspace({ externalRef: 'o', name: 'Acme' })).rejects.toThrow(
        'db down',
      );
    });
  });

  describe('PATCH /internal/workspaces/:id/status', () => {
    it('suspends in PostgreSQL then writes the Redis state cache immediately', async () => {
      const updatedAt = new Date();
      workspaceFindUnique.mockResolvedValue({ id: workspaceId });
      workspaceUpdate.mockResolvedValue({
        id: workspaceId,
        isSuspended: true,
        suspendedReason: 'Payment overdue',
        updatedAt,
      });

      const result = await controller.updateStatus(workspaceId, {
        isSuspended: true,
        reason: ' Payment overdue ',
      });

      expect(workspaceUpdate).toHaveBeenCalledWith({
        where: { id: workspaceId },
        data: { isSuspended: true, suspendedReason: 'Payment overdue' },
        select: { id: true, isSuspended: true, suspendedReason: true, updatedAt: true },
      });
      expect(setCachedState).toHaveBeenCalledWith(workspaceId, {
        isSuspended: true,
        suspendedReason: 'Payment overdue',
      });
      expect(result).toEqual({
        coreWorkspaceId: workspaceId,
        isSuspended: true,
        suspendedReason: 'Payment overdue',
        updatedAt,
      });
    });

    it('clears the reason when un-suspending, even if one is supplied', async () => {
      workspaceFindUnique.mockResolvedValue({ id: workspaceId });
      workspaceUpdate.mockResolvedValue({
        id: workspaceId,
        isSuspended: false,
        suspendedReason: null,
        updatedAt: new Date(),
      });

      await controller.updateStatus(workspaceId, { isSuspended: false, reason: 'ignored' });

      expect(workspaceUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ data: { isSuspended: false, suspendedReason: null } }),
      );
      expect(setCachedState).toHaveBeenCalledWith(workspaceId, {
        isSuspended: false,
        suspendedReason: null,
      });
    });

    it('stores a null reason when suspending without one', async () => {
      workspaceFindUnique.mockResolvedValue({ id: workspaceId });
      workspaceUpdate.mockResolvedValue({
        id: workspaceId,
        isSuspended: true,
        suspendedReason: null,
        updatedAt: new Date(),
      });

      await controller.updateStatus(workspaceId, { isSuspended: true, reason: '   ' });

      expect(workspaceUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ data: { isSuspended: true, suspendedReason: null } }),
      );
    });

    it('returns 404 for an unknown workspace without touching PostgreSQL writes or Redis', async () => {
      workspaceFindUnique.mockResolvedValue(null);

      await expect(
        controller.updateStatus(workspaceId, { isSuspended: true }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(workspaceUpdate).not.toHaveBeenCalled();
      expect(setCachedState).not.toHaveBeenCalled();
    });
  });

  describe('GET /internal/workspaces/:id/metrics', () => {
    it('reports current-UTC-month totals, failed deliveries and active endpoints', async () => {
      workspaceFindUnique.mockResolvedValue({ id: workspaceId });
      deliveryCount.mockResolvedValueOnce(120).mockResolvedValueOnce(7);
      integrationCount.mockResolvedValue(3);

      const result = await controller.getMetrics(workspaceId);

      expect(result).toEqual({
        coreWorkspaceId: workspaceId,
        totalDeliveriesCurrentMonth: 120,
        failedDeliveriesCurrentMonth: 7,
        activeEndpoints: 3,
      });
      const monthStart = startOfUtcMonth(new Date());
      expect(deliveryCount).toHaveBeenNthCalledWith(1, {
        where: { workspaceId, createdAt: { gte: monthStart } },
      });
      expect(deliveryCount).toHaveBeenNthCalledWith(2, {
        where: { workspaceId, createdAt: { gte: monthStart }, status: DeliveryStatus.FAILED },
      });
      expect(integrationCount).toHaveBeenCalledWith({ where: { workspaceId, isActive: true } });
    });

    it('returns 404 for an unknown workspace', async () => {
      workspaceFindUnique.mockResolvedValue(null);
      await expect(controller.getMetrics(workspaceId)).rejects.toBeInstanceOf(NotFoundException);
      expect(deliveryCount).not.toHaveBeenCalled();
    });

    it('startOfUtcMonth truncates to the first instant of the UTC month', () => {
      expect(startOfUtcMonth(new Date('2026-12-31T23:59:59.999Z')).toISOString()).toBe(
        '2026-12-01T00:00:00.000Z',
      );
    });
  });

  describe('DELETE /internal/workspaces/:id', () => {
    it('deletes the workspace and clears the state cache and cached API keys', async () => {
      workspaceFindUnique.mockResolvedValue({
        id: workspaceId,
        apiKeys: [{ keyHash: 'h1' }, { keyHash: 'h2' }],
      });

      await controller.deleteWorkspace(workspaceId);

      expect(workspaceDelete).toHaveBeenCalledWith({ where: { id: workspaceId } });
      expect(clearCachedState).toHaveBeenCalledWith(workspaceId);
      expect(redisDel).toHaveBeenCalledWith('apikey:h1', 'apikey:h2');
    });

    it('skips the API key cache purge when the workspace had no keys', async () => {
      workspaceFindUnique.mockResolvedValue({ id: workspaceId, apiKeys: [] });

      await controller.deleteWorkspace(workspaceId);

      expect(clearCachedState).toHaveBeenCalledWith(workspaceId);
      expect(redisDel).not.toHaveBeenCalled();
    });

    it('returns 404 for an unknown workspace and deletes nothing', async () => {
      workspaceFindUnique.mockResolvedValue(null);

      await expect(controller.deleteWorkspace(workspaceId)).rejects.toBeInstanceOf(NotFoundException);
      expect(workspaceDelete).not.toHaveBeenCalled();
      expect(clearCachedState).not.toHaveBeenCalled();
    });
  });

  describe('POST /internal/workspaces/:id/session', () => {
    it('defaults omitted role to MEMBER (Core VIEWER membership + MEMBER JWT claim)', async () => {
      const memberEmail = `cloud-service+${workspaceId}+member@kestrelmq.internal`;
      workspaceFindUnique.mockResolvedValue({ id: workspaceId });
      userFindUnique.mockResolvedValue(null);
      userCreate.mockResolvedValue({ id: 'user-member', email: memberEmail });

      const result = await controller.createSession(workspaceId, { email: 'member@acme.test' });

      expect(result).toEqual({
        accessToken: 'core.jwt.token',
        coreWorkspaceId: workspaceId,
        role: 'MEMBER',
      });
      expect(userCreate.mock.calls[0]![0].data).toMatchObject({ email: memberEmail });
      expect(memberUpsert).toHaveBeenCalledWith({
        where: { workspaceId_userId: { workspaceId, userId: 'user-member' } },
        create: { workspaceId, userId: 'user-member', role: WorkspaceRole.VIEWER },
        update: { role: WorkspaceRole.VIEWER },
      });
      expect(signAsync).toHaveBeenCalledWith(
        expect.objectContaining({
          sub: 'user-member',
          email: memberEmail,
          type: 'access',
          workspaceId,
          role: 'MEMBER',
        }),
        { secret: 'a'.repeat(32), expiresIn: 900 },
      );
    });

    it.each([
      ['OWNER', WorkspaceRole.OWNER, 'owner'],
      ['ADMIN', WorkspaceRole.ADMIN, 'admin'],
      ['MEMBER', WorkspaceRole.VIEWER, 'member'],
    ] as const)(
      'binds explicit role %s to Core %s membership and isolated per-role service user',
      async (requestedRole, expectedCoreRole, suffix) => {
        const scopedEmail = `cloud-service+${workspaceId}+${suffix}@kestrelmq.internal`;
        workspaceFindUnique.mockResolvedValue({ id: workspaceId });
        userFindUnique.mockResolvedValue(null);
        userCreate.mockResolvedValue({ id: `user-${suffix}`, email: scopedEmail });

        const result = await controller.createSession(workspaceId, {
          email: `${suffix}@acme.test`,
          role: requestedRole,
        });

        expect(result).toEqual({
          accessToken: 'core.jwt.token',
          coreWorkspaceId: workspaceId,
          role: requestedRole,
        });
        expect(memberUpsert).toHaveBeenCalledWith({
          where: { workspaceId_userId: { workspaceId, userId: `user-${suffix}` } },
          create: { workspaceId, userId: `user-${suffix}`, role: expectedCoreRole },
          update: { role: expectedCoreRole },
        });
        expect(signAsync).toHaveBeenCalledWith(
          expect.objectContaining({
            sub: `user-${suffix}`,
            email: scopedEmail,
            type: 'access',
            workspaceId,
            role: requestedRole,
          }),
          { secret: 'a'.repeat(32), expiresIn: 900 },
        );
      },
    );

    it('reuses an existing role-scoped service user', async () => {
      const memberEmail = `cloud-service+${workspaceId}+member@kestrelmq.internal`;
      workspaceFindUnique.mockResolvedValue({ id: workspaceId });
      userFindUnique.mockResolvedValue({ id: 'user-1', email: memberEmail });

      await controller.createSession(workspaceId, {});

      expect(userCreate).not.toHaveBeenCalled();
      expect(memberUpsert).toHaveBeenCalledTimes(1);
    });

    it('validates CreateInternalSessionDto role values', async () => {
      expect(await validate(plainToInstance(CreateInternalSessionDto, {}))).toHaveLength(0);
      expect(
        await validate(plainToInstance(CreateInternalSessionDto, { role: 'OWNER' })),
      ).toHaveLength(0);
      expect(
        await validate(plainToInstance(CreateInternalSessionDto, { role: 'ADMIN' })),
      ).toHaveLength(0);
      expect(
        await validate(plainToInstance(CreateInternalSessionDto, { role: 'MEMBER' })),
      ).toHaveLength(0);
      expect(
        (await validate(plainToInstance(CreateInternalSessionDto, { role: 'SUPERADMIN' }))).length,
      ).toBeGreaterThan(0);
    });

    it('returns 404 for an unknown workspace and issues no token', async () => {
      workspaceFindUnique.mockResolvedValue(null);

      await expect(controller.createSession(workspaceId, {})).rejects.toBeInstanceOf(NotFoundException);
      expect(signAsync).not.toHaveBeenCalled();
    });

    it('blocks a Cloud MEMBER Core session from mutating alertWebhookUrl, rotating secrets, or deleting integrations/rules (403) while allowing read endpoints', async () => {
      const accessSecret = 's'.repeat(32);
      const realJwt = new JwtService();
      const reflector = new Reflector();
      const memberships = new Map<string, WorkspaceRole>();
      const usersByEmail = new Map<string, { id: string; email: string }>();

      const configStub = {
        get: (key: string) => ({ JWT_ACCESS_SECRET: accessSecret, JWT_ACCESS_TTL_SEC: 900 })[key],
      } as unknown as ConfigService<never, true>;

      const prismaStub = {
        workspace: { findUnique: vi.fn().mockResolvedValue({ id: workspaceId }) },
        user: {
          findUnique: vi.fn(async ({ where }: { where: { email: string } }) =>
            usersByEmail.get(where.email) ?? null,
          ),
          create: vi.fn(async ({ data }: { data: { email: string } }) => {
            const created = { id: randomUUID(), email: data.email };
            usersByEmail.set(data.email, created);
            return created;
          }),
        },
        workspaceMember: {
          upsert: vi.fn(
            async ({
              create,
              update,
            }: {
              create: { workspaceId: string; userId: string; role: WorkspaceRole };
              update: { role: WorkspaceRole };
            }) => {
              const key = `${create.workspaceId}:${create.userId}`;
              memberships.set(key, memberships.has(key) ? update.role : create.role);
              return {};
            },
          ),
          findUnique: vi.fn(
            async ({
              where,
            }: {
              where: { workspaceId_userId: { workspaceId: string; userId: string } };
            }) => {
              const role = memberships.get(
                `${where.workspaceId_userId.workspaceId}:${where.workspaceId_userId.userId}`,
              );
              return role ? { role } : null;
            },
          ),
        },
      } as unknown as PrismaService;

      const realAdminService = new InternalAdminService(
        prismaStub,
        {} as unknown as CryptoService,
        {} as unknown as RedisService,
        {} as unknown as WorkspaceStateService,
        realJwt,
        configStub,
        {} as unknown as SsrfGuard,
        {} as unknown as AlertsService,
      );

      const jwtGuard = new JwtAuthGuard(realJwt, configStub, reflector);
      const rolesGuard = new RolesGuard(reflector, prismaStub);

      const memberSession = await realAdminService.createSession(workspaceId, {
        email: 'member@acme.test',
        role: 'MEMBER',
      });
      expect(memberSession.role).toBe('MEMBER');

      const authorize = async (
        controllerClass: new (...args: never[]) => unknown,
        handlerName: string,
        opts: { params?: Record<string, string>; headers?: Record<string, string> },
      ): Promise<AuthenticatedRequest> => {
        const handler = (controllerClass.prototype as Record<string, (...a: unknown[]) => unknown>)[
          handlerName
        ]!;
        const request = {
          headers: {
            authorization: `Bearer ${memberSession.accessToken}`,
            ...opts.headers,
          },
          params: opts.params ?? {},
          body: {},
          query: {},
        } as unknown as AuthenticatedRequest;

        const ctx = {
          getHandler: () => handler,
          getClass: () => controllerClass,
          switchToHttp: () => ({ getRequest: () => request }),
        } as unknown as ExecutionContext;

        await jwtGuard.canActivate(ctx);
        await rolesGuard.canActivate(ctx);
        return request;
      };

      // Mutations must fail with 403 Forbidden for MEMBER:
      await expect(
        authorize(WorkspacesController, 'updateWorkspace', { params: { id: workspaceId } }),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        authorize(WorkspacesController, 'rotateSecret', { params: { id: workspaceId } }),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        authorize(IntegrationsController, 'deleteIntegration', {
          params: { id: randomUUID() },
          headers: { 'x-workspace-id': workspaceId },
        }),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        authorize(RulesController, 'deleteRule', {
          params: { id: randomUUID() },
          headers: { 'x-workspace-id': workspaceId },
        }),
      ).rejects.toThrow(ForbiddenException);

      // Cross-workspace token replay must also fail with 403 Forbidden:
      await expect(
        authorize(WorkspacesController, 'getWorkspace', { params: { id: randomUUID() } }),
      ).rejects.toThrow(ForbiddenException);

      // Read endpoints succeed and strip sensitive alertWebhookUrl for MEMBER (VIEWER):
      const getWorkspaceMock = vi.fn().mockResolvedValue({ id: workspaceId, name: 'Acme' });
      const wsCtrl = new WorkspacesController(
        { getWorkspace: getWorkspaceMock } as unknown as WorkspacesService,
        {} as unknown as ApiKeysService,
      );
      const wsReq = await authorize(WorkspacesController, 'getWorkspace', {
        params: { id: workspaceId },
      });
      expect(wsReq.memberRole).toBe(WorkspaceRole.VIEWER);
      await wsCtrl.getWorkspace(workspaceId, wsReq);
      expect(getWorkspaceMock).toHaveBeenCalledWith(workspaceId, { includeAlerts: false });

      const listIntegrationsMock = vi.fn().mockResolvedValue([]);
      const integrationsCtrl = new IntegrationsController({
        listIntegrations: listIntegrationsMock,
      } as unknown as IntegrationsService);
      const intReq = await authorize(IntegrationsController, 'listIntegrations', {
        headers: { 'x-workspace-id': workspaceId },
      });
      await expect(integrationsCtrl.listIntegrations(intReq.workspaceId!)).resolves.toEqual([]);

      const listRulesMock = vi.fn().mockResolvedValue([]);
      const rulesCtrl = new RulesController({
        listRules: listRulesMock,
      } as unknown as RulesService);
      const rulesReq = await authorize(RulesController, 'listRules', {
        headers: { 'x-workspace-id': workspaceId },
      });
      await expect(rulesCtrl.listRules(rulesReq.workspaceId!)).resolves.toEqual([]);
    });
  });
});
