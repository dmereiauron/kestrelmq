import { ConflictException, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { ConfigService } from '@nestjs/config';
import type { JwtService } from '@nestjs/jwt';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CryptoService } from '../../common/crypto/crypto.service.js';
import type { PrismaService } from '../../common/prisma/prisma.service.js';
import type { RedisService } from '../../common/redis/redis.service.js';
import type { WorkspaceStateService } from '../../common/workspace/workspace-state.service.js';
import { DeliveryStatus } from '../../generated/prisma/enums.js';
import type { SsrfGuard } from '../../common/security/ssrf-guard.js';
import type { AlertsService } from '../alerts/alerts.service.js';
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
    const serviceEmail = `cloud-service+${workspaceId}@kestrelmq.internal`;

    it('creates the service user with OWNER membership and signs a short-lived access token', async () => {
      workspaceFindUnique.mockResolvedValue({ id: workspaceId });
      userFindUnique.mockResolvedValue(null);
      userCreate.mockResolvedValue({ id: 'user-1', email: serviceEmail });

      const result = await controller.createSession(workspaceId, { email: 'owner@acme.test' });

      expect(result).toEqual({ accessToken: 'core.jwt.token', coreWorkspaceId: workspaceId });
      expect(userCreate.mock.calls[0]![0].data).toMatchObject({ email: serviceEmail });
      expect(memberUpsert).toHaveBeenCalledWith({
        where: { workspaceId_userId: { workspaceId, userId: 'user-1' } },
        create: { workspaceId, userId: 'user-1', role: 'OWNER' },
        update: { role: 'OWNER' },
      });
      expect(signAsync).toHaveBeenCalledWith(
        expect.objectContaining({ sub: 'user-1', email: serviceEmail, type: 'access' }),
        { secret: 'a'.repeat(32), expiresIn: 900 },
      );
    });

    it('reuses an existing service user', async () => {
      workspaceFindUnique.mockResolvedValue({ id: workspaceId });
      userFindUnique.mockResolvedValue({ id: 'user-1', email: serviceEmail });

      await controller.createSession(workspaceId, {});

      expect(userCreate).not.toHaveBeenCalled();
      expect(memberUpsert).toHaveBeenCalledTimes(1);
    });

    it('returns 404 for an unknown workspace and issues no token', async () => {
      workspaceFindUnique.mockResolvedValue(null);

      await expect(controller.createSession(workspaceId, {})).rejects.toBeInstanceOf(NotFoundException);
      expect(signAsync).not.toHaveBeenCalled();
    });
  });
});
