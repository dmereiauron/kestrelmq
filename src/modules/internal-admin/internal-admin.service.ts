import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { argon2id, hash as argon2Hash } from 'argon2';
import { randomBytes, randomUUID } from 'node:crypto';
import { CryptoService } from '../../common/crypto/crypto.service.js';
import { apiKeyCacheKey, ApiKeyGuard } from '../../common/guards/api-key.guard.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { RedisService } from '../../common/redis/redis.service.js';
import { SsrfGuard } from '../../common/security/ssrf-guard.js';
import { AlertsService } from '../alerts/alerts.service.js';
import { normalizeAlertWebhookUrl } from '../alerts/alert-url.js';
import { WorkspaceStateService } from '../../common/workspace/workspace-state.service.js';
import { DeliveryStatus } from '../../generated/prisma/enums.js';
import { WorkspaceRole } from '../../generated/prisma/enums.js';
import type { EnvConfig } from '../../config/env.validation.js';
import type { JwtAccessPayload } from '../auth/interfaces/jwt-payload.interface.js';
import type {
  CreateInternalSessionDto,
  InternalSessionRole,
} from './dto/create-internal-session.dto.js';
import type { CreateInternalWorkspaceDto } from './dto/create-internal-workspace.dto.js';
import type { SendWorkspaceAlertDto } from './dto/send-workspace-alert.dto.js';
import type { UpdateWorkspaceAlertsDto } from './dto/update-workspace-alerts.dto.js';
import {
  PLAN_RETENTION_DAYS,
  type UpdateWorkspacePlanDto,
} from './dto/update-workspace-plan.dto.js';
import type { UpdateWorkspaceStatusDto } from './dto/update-workspace-status.dto.js';

export interface InternalWorkspaceCreatedResponse {
  readonly coreWorkspaceId: string;
  readonly externalRef: string;
  /** Plaintext API key; returned exactly once. */
  readonly apiKey: string;
  readonly createdAt: Date;
}

export interface InternalWorkspaceAlertsResponse {
  readonly coreWorkspaceId: string;
  readonly alertWebhookUrl: string | null;
  readonly dlqAlertsEnabled: boolean;
}

export interface InternalWorkspaceSessionResponse {
  readonly accessToken: string;
  readonly coreWorkspaceId: string;
  readonly role: InternalSessionRole;
}

const INTERNAL_ROLE_TO_WORKSPACE_ROLE: Readonly<Record<InternalSessionRole, WorkspaceRole>> = {
  OWNER: WorkspaceRole.OWNER,
  ADMIN: WorkspaceRole.ADMIN,
  MEMBER: WorkspaceRole.VIEWER,
};

export interface InternalWorkspaceStatusResponse {
  readonly coreWorkspaceId: string;
  readonly isSuspended: boolean;
  readonly suspendedReason: string | null;
  readonly updatedAt: Date;
}

export interface InternalWorkspacePlanResponse {
  readonly coreWorkspaceId: string;
  readonly retentionDays: number;
}

export interface InternalWorkspaceMetricsResponse {
  readonly coreWorkspaceId: string;
  readonly totalDeliveriesCurrentMonth: number;
  readonly failedDeliveriesCurrentMonth: number;
  readonly activeEndpoints: number;
}

function slugify(name: string): string {
  const base = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return base.length >= 2 ? base : 'workspace';
}

function isUniqueConstraintViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as Record<string, unknown>)['code'] === 'P2002'
  );
}

/** Start of the current UTC calendar month. */
export function startOfUtcMonth(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

@Injectable()
export class InternalAdminService {
  readonly #prismaService: PrismaService;
  readonly #cryptoService: CryptoService;
  readonly #redisService: RedisService;
  readonly #workspaceState: WorkspaceStateService;
  readonly #jwtService: JwtService;
  readonly #accessSecret: string;
  readonly #accessTtlSec: number;
  readonly #ssrfGuard: SsrfGuard;
  readonly #alertsService: AlertsService;

  constructor(
    prismaService: PrismaService,
    cryptoService: CryptoService,
    redisService: RedisService,
    workspaceState: WorkspaceStateService,
    jwtService: JwtService,
    configService: ConfigService<EnvConfig, true>,
    ssrfGuard: SsrfGuard,
    alertsService: AlertsService,
  ) {
    this.#ssrfGuard = ssrfGuard;
    this.#alertsService = alertsService;
    this.#prismaService = prismaService;
    this.#cryptoService = cryptoService;
    this.#redisService = redisService;
    this.#workspaceState = workspaceState;
    this.#jwtService = jwtService;
    this.#accessSecret = configService.get('JWT_ACCESS_SECRET', { infer: true });
    this.#accessTtlSec = configService.get('JWT_ACCESS_TTL_SEC', { infer: true });
  }

  /**
   * Issues a short-lived workspace-scoped Core access token for a control plane. A dedicated service user per
   * `(workspaceId, role)` (never a login-capable account: its password hash is random and discarded) is bound to
   * the corresponding Core `WorkspaceRole` (`OWNER`, `ADMIN`, or `VIEWER` for `MEMBER`) and mirrored into the JWT
   * claims; omitting `role` defaults to `'MEMBER'`.
   */
  async createSession(
    workspaceId: string,
    dto: CreateInternalSessionDto,
  ): Promise<InternalWorkspaceSessionResponse> {
    const workspace = await this.#prismaService.workspace.findUnique({
      where: { id: workspaceId },
      select: { id: true },
    });
    if (!workspace) {
      throw new NotFoundException('Workspace not found');
    }

    const requestedRole: InternalSessionRole = dto.role ?? 'MEMBER';
    const workspaceRole = INTERNAL_ROLE_TO_WORKSPACE_ROLE[requestedRole];
    const serviceEmail = `cloud-service+${workspaceId}+${requestedRole.toLowerCase()}@kestrelmq.internal`;
    const label = dto.email?.trim();
    let user = await this.#prismaService.user.findUnique({
      where: { email: serviceEmail },
      select: { id: true, email: true },
    });
    if (!user) {
      const passwordHash = await argon2Hash(randomBytes(32), { type: argon2id });
      try {
        user = await this.#prismaService.user.create({
          data: {
            email: serviceEmail,
            passwordHash,
            fullName: label ? `Cloud session (${label})` : 'Cloud session',
          },
          select: { id: true, email: true },
        });
      } catch (error: unknown) {
        if (!isUniqueConstraintViolation(error)) {
          throw error;
        }
        // Concurrent first-session race: the other request created it.
        user = await this.#prismaService.user.findUniqueOrThrow({
          where: { email: serviceEmail },
          select: { id: true, email: true },
        });
      }
    }

    await this.#prismaService.workspaceMember.upsert({
      where: { workspaceId_userId: { workspaceId, userId: user.id } },
      create: { workspaceId, userId: user.id, role: workspaceRole },
      update: { role: workspaceRole },
    });

    const payload: JwtAccessPayload = {
      sub: user.id,
      email: user.email,
      sid: randomUUID(),
      jti: randomUUID(),
      type: 'access',
      workspaceId,
      role: requestedRole,
    };
    const accessToken = await this.#jwtService.signAsync(payload, {
      secret: this.#accessSecret,
      expiresIn: this.#accessTtlSec,
    });

    return { accessToken, coreWorkspaceId: workspaceId, role: requestedRole };
  }

  async createWorkspace(dto: CreateInternalWorkspaceDto): Promise<InternalWorkspaceCreatedResponse> {
    const externalRef = dto.externalRef.trim();
    const name = dto.name.trim();
    const apiKey = `${ApiKeyGuard.API_KEY_PREFIX}${randomBytes(24).toString('hex')}`;

    try {
      const created = await this.#prismaService.workspace.create({
        data: {
          name,
          slug: `${slugify(name)}-${randomBytes(4).toString('hex')}`,
          externalRef,
          retentionDays: PLAN_RETENTION_DAYS.FREE,
          webhookSigningSecret: `whsec_${randomBytes(32).toString('hex')}`,
          apiKeys: {
            create: { name: 'default', keyHash: this.#cryptoService.hashSha256(apiKey) },
          },
        },
        select: { id: true, externalRef: true, createdAt: true },
      });

      await this.#workspaceState.setCachedState(created.id, {
        isSuspended: false,
        suspendedReason: null,
      });

      return {
        coreWorkspaceId: created.id,
        externalRef,
        apiKey,
        createdAt: created.createdAt,
      };
    } catch (error: unknown) {
      if (isUniqueConstraintViolation(error)) {
        throw new ConflictException('A workspace with this externalRef already exists');
      }
      throw error;
    }
  }

  async updateAlerts(
    workspaceId: string,
    dto: UpdateWorkspaceAlertsDto,
  ): Promise<InternalWorkspaceAlertsResponse> {
    const existing = await this.#prismaService.workspace.findUnique({
      where: { id: workspaceId },
      select: { id: true },
    });
    if (!existing) {
      throw new NotFoundException('Workspace not found');
    }

    const updated = await this.#prismaService.workspace.update({
      where: { id: workspaceId },
      data: {
        ...(dto.alertWebhookUrl !== undefined
          ? {
              alertWebhookUrl: await normalizeAlertWebhookUrl(this.#ssrfGuard, dto.alertWebhookUrl, workspaceId),
            }
          : {}),
        ...(dto.dlqAlertsEnabled !== undefined ? { dlqAlertsEnabled: dto.dlqAlertsEnabled } : {}),
      },
      select: { id: true, alertWebhookUrl: true, dlqAlertsEnabled: true },
    });

    return {
      coreWorkspaceId: updated.id,
      alertWebhookUrl: updated.alertWebhookUrl,
      dlqAlertsEnabled: updated.dlqAlertsEnabled,
    };
  }

  /** Queues a control-plane alert (quota or test) to the workspace's saved destination. */
  async sendAlert(
    workspaceId: string,
    dto: SendWorkspaceAlertDto,
  ): Promise<{ readonly queued: true }> {
    const existing = await this.#prismaService.workspace.findUnique({
      where: { id: workspaceId },
      select: { id: true },
    });
    if (!existing) {
      throw new NotFoundException('Workspace not found');
    }

    if (dto.type === 'alert.test') {
      await this.#alertsService.enqueueTestAlert(workspaceId);
    } else {
      await this.#alertsService.enqueueQuotaAlert(workspaceId, {
        type: dto.type,
        periodKey: dto.periodKey,
        used: dto.used,
        limit: dto.limit,
      });
    }
    return { queued: true };
  }

  async updateStatus(
    workspaceId: string,
    dto: UpdateWorkspaceStatusDto,
  ): Promise<InternalWorkspaceStatusResponse> {
    const existing = await this.#prismaService.workspace.findUnique({
      where: { id: workspaceId },
      select: { id: true },
    });
    if (!existing) {
      throw new NotFoundException('Workspace not found');
    }

    const suspendedReason = dto.isSuspended ? (dto.reason?.trim() || null) : null;
    const updated = await this.#prismaService.workspace.update({
      where: { id: workspaceId },
      data: { isSuspended: dto.isSuspended, suspendedReason },
      select: { id: true, isSuspended: true, suspendedReason: true, updatedAt: true },
    });

    await this.#workspaceState.setCachedState(updated.id, {
      isSuspended: updated.isSuspended,
      suspendedReason: updated.suspendedReason,
    });

    return {
      coreWorkspaceId: updated.id,
      isSuspended: updated.isSuspended,
      suspendedReason: updated.suspendedReason,
      updatedAt: updated.updatedAt,
    };
  }

  /** Core stores no plan; it only keeps the retention window the plan implies. */
  async updatePlan(
    workspaceId: string,
    dto: UpdateWorkspacePlanDto,
  ): Promise<InternalWorkspacePlanResponse> {
    const retentionDays = dto.retentionDays ?? PLAN_RETENTION_DAYS[dto.plan];
    const { count } = await this.#prismaService.workspace.updateMany({
      where: { id: workspaceId },
      data: { retentionDays },
    });
    if (count === 0) {
      throw new NotFoundException('Workspace not found');
    }
    return { coreWorkspaceId: workspaceId, retentionDays };
  }

  /**
   * Counts deliveries created since the start of the current UTC month. Totals are bounded by delivery
   * retention: rows purged by the daily cleanup are no longer counted.
   */
  async getMetrics(workspaceId: string, now: Date = new Date()): Promise<InternalWorkspaceMetricsResponse> {
    const existing = await this.#prismaService.workspace.findUnique({
      where: { id: workspaceId },
      select: { id: true },
    });
    if (!existing) {
      throw new NotFoundException('Workspace not found');
    }

    const monthStart = startOfUtcMonth(now);
    const [totalDeliveriesCurrentMonth, failedDeliveriesCurrentMonth, activeEndpoints] =
      await Promise.all([
        this.#prismaService.delivery.count({
          where: { workspaceId, createdAt: { gte: monthStart } },
        }),
        this.#prismaService.delivery.count({
          where: { workspaceId, createdAt: { gte: monthStart }, status: DeliveryStatus.FAILED },
        }),
        this.#prismaService.integration.count({ where: { workspaceId, isActive: true } }),
      ]);

    return {
      coreWorkspaceId: workspaceId,
      totalDeliveriesCurrentMonth,
      failedDeliveriesCurrentMonth,
      activeEndpoints,
    };
  }

  async deleteWorkspace(workspaceId: string): Promise<void> {
    const existing = await this.#prismaService.workspace.findUnique({
      where: { id: workspaceId },
      select: { id: true, apiKeys: { select: { keyHash: true } } },
    });
    if (!existing) {
      throw new NotFoundException('Workspace not found');
    }

    await this.#prismaService.workspace.delete({ where: { id: workspaceId } });

    // Purge caches so a deleted workspace's keys stop authenticating immediately.
    await this.#workspaceState.clearCachedState(workspaceId);
    const cacheKeys = existing.apiKeys.map((key) => apiKeyCacheKey(key.keyHash));
    if (cacheKeys.length > 0) {
      await this.#redisService.del(...cacheKeys);
    }
  }
}

