import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomBytes } from 'node:crypto';
import { CryptoService } from '../../common/crypto/crypto.service.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { RedisService } from '../../common/redis/redis.service.js';
import { SsrfGuard } from '../../common/security/ssrf-guard.js';
import { AlertsService } from '../alerts/alerts.service.js';
import { normalizeAlertWebhookUrl } from '../alerts/alert-url.js';
import type { EnvConfig } from '../../config/env.validation.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { WorkspaceRole } from '../../generated/prisma/enums.js';
import { SoleOwnerDemotionForbiddenException } from './sole-owner-demotion.exception.js';
import type { AddWorkspaceMemberDto } from './dto/add-workspace-member.dto.js';
import type { UpdateWorkspaceMemberDto } from './dto/update-workspace-member.dto.js';
import type { CreateApiKeyDto } from './dto/create-api-key.dto.js';
import type { CreateWorkspaceDto } from './dto/create-workspace.dto.js';
import type { RotateSecretDto } from './dto/rotate-secret.dto.js';
import type { UpdateWorkspaceDto } from './dto/update-workspace.dto.js';

export interface WorkspaceResponse {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly rateLimitPerMinute: number;
  readonly retentionDays: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  /** Only returned to OWNER/ADMIN: the URL itself is a credential. */
  readonly alertWebhookUrl?: string | null;
  readonly dlqAlertsEnabled?: boolean;
}

export interface CreatedWorkspaceResponse extends WorkspaceResponse {
  readonly webhookSigningSecret: string;
  readonly role: WorkspaceRole;
}

interface WorkspaceRecord {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly retentionDays: number | null;
  readonly alertWebhookUrl?: string | null;
  readonly dlqAlertsEnabled?: boolean;
}

const WORKSPACE_RECORD_SELECT = {
  id: true,
  name: true,
  slug: true,
  createdAt: true,
  updatedAt: true,
  retentionDays: true,
  alertWebhookUrl: true,
  dlqAlertsEnabled: true,
} as const;

export interface WorkspaceMemberResponse {
  readonly id: string;
  readonly workspaceId: string;
  readonly userId: string;
  readonly email: string;
  readonly fullName: string;
  readonly role: WorkspaceRole;
  readonly createdAt: Date;
}

export interface CreatedApiKeyResponse {
  readonly id: string;
  readonly workspaceId: string;
  readonly name: string;
  readonly apiKey: string;
  readonly createdAt: Date;
}

export interface RotatedWebhookSecretResponse {
  readonly id: string;
  readonly webhookSigningSecret: string;
  /** End of the grace window in which the previous secret is also signed with; `null` if none. */
  readonly previousSigningSecretExpiresAt: Date | null;
  readonly updatedAt: Date;
}

function slugifyName(name: string): string {
  const base = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);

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

@Injectable()
export class WorkspacesService {
  static readonly API_KEY_PREFIX = 'kmq_live_' as const;
  static readonly WEBHOOK_SECRET_PREFIX = 'whsec_' as const;

  readonly #prismaService: PrismaService;
  readonly #cryptoService: CryptoService;
  readonly #redisService: RedisService;
  readonly #rateLimitPerMinute: number;
  readonly #retentionDays: number;
  readonly #defaultGraceHours: number;
  readonly #ssrfGuard: SsrfGuard;
  readonly #alertsService: AlertsService;

  constructor(
    prismaService: PrismaService,
    cryptoService: CryptoService,
    redisService: RedisService,
    configService: ConfigService<EnvConfig, true>,
    ssrfGuard: SsrfGuard,
    alertsService: AlertsService,
  ) {
    this.#ssrfGuard = ssrfGuard;
    this.#alertsService = alertsService;
    this.#prismaService = prismaService;
    this.#cryptoService = cryptoService;
    this.#redisService = redisService;
    this.#rateLimitPerMinute = Math.max(
      1,
      Math.floor(
        (configService.get('RATE_LIMIT_MAX', { infer: true }) * 60_000) /
          configService.get('RATE_LIMIT_WINDOW_MS', { infer: true }),
      ),
    );
    this.#retentionDays = configService.get('RETENTION_DAYS', { infer: true });
    this.#defaultGraceHours = configService.get('SECRET_ROTATION_GRACE_HOURS', { infer: true }) ?? 24;
  }

  async getWorkspace(
    workspaceId: string,
    options: { readonly includeAlerts?: boolean } = {},
  ): Promise<WorkspaceResponse> {
    const workspace = await this.#prismaService.workspace.findUnique({
      where: { id: workspaceId },
      select: WORKSPACE_RECORD_SELECT,
    });

    if (!workspace) {
      throw new NotFoundException('Workspace not found');
    }

    const response = this.#toWorkspaceResponse(workspace);
    return options.includeAlerts ? { ...response, ...this.#alertSettings(workspace) } : response;
  }

  /** Sends a test message to the saved alert destination (queued; at most one per 10 seconds). */
  async sendTestAlert(workspaceId: string): Promise<{ readonly queued: true }> {
    await this.#alertsService.enqueueTestAlert(workspaceId);
    return { queued: true };
  }

  /** Updates the workspace name and alert settings. */
  async updateWorkspace(workspaceId: string, dto: UpdateWorkspaceDto): Promise<WorkspaceResponse> {
    const existing = await this.#prismaService.workspace.findUnique({
      where: { id: workspaceId },
      select: WORKSPACE_RECORD_SELECT,
    });

    if (!existing) {
      throw new NotFoundException('Workspace not found');
    }

    const data: Prisma.WorkspaceUpdateInput = {
      ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
      ...(dto.alertWebhookUrl !== undefined
        ? {
            alertWebhookUrl: await normalizeAlertWebhookUrl(this.#ssrfGuard, dto.alertWebhookUrl, workspaceId),
          }
        : {}),
      ...(dto.dlqAlertsEnabled !== undefined ? { dlqAlertsEnabled: dto.dlqAlertsEnabled } : {}),
    };

    if (Object.keys(data).length === 0) {
      return { ...this.#toWorkspaceResponse(existing), ...this.#alertSettings(existing) };
    }

    const updated = await this.#prismaService.workspace.update({
      where: { id: existing.id },
      data,
      select: WORKSPACE_RECORD_SELECT,
    });

    return { ...this.#toWorkspaceResponse(updated), ...this.#alertSettings(updated) };
  }

  async createWorkspace(
    creatorUserId: string,
    dto: CreateWorkspaceDto,
  ): Promise<CreatedWorkspaceResponse> {
    return this.#createWorkspaceRecord(creatorUserId, dto);
  }

  async #createWorkspaceRecord(
    creatorUserId: string,
    dto: CreateWorkspaceDto,
  ): Promise<CreatedWorkspaceResponse> {
    const trimmedName = dto.name.trim();
    const webhookSigningSecret = `${WorkspacesService.WEBHOOK_SECRET_PREFIX}${randomBytes(32).toString('hex')}`;
    const slug = await this.#resolveWorkspaceSlug(trimmedName, dto.slug);

    try {
      const created = await this.#prismaService.workspace.create({
        data: {
          name: trimmedName,
          slug,
          webhookSigningSecret,
          members: {
            create: {
              userId: creatorUserId,
              role: WorkspaceRole.OWNER,
            },
          },
        },
      });

      return {
        ...this.#toWorkspaceResponse(created),
        webhookSigningSecret: created.webhookSigningSecret,
        role: WorkspaceRole.OWNER,
      };
    } catch (error: unknown) {
      if (isUniqueConstraintViolation(error)) {
        throw new ConflictException('Workspace slug is already in use');
      }
      throw error;
    }
  }

  /** Lists workspace memberships (oldest first) with the real membership UUID and user profile fields. */
  async listMembers(workspaceId: string): Promise<WorkspaceMemberResponse[]> {
    const members = await this.#prismaService.workspaceMember.findMany({
      where: { workspaceId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      include: { user: { select: { email: true, fullName: true } } },
    });
    return members.map((member) => ({
      id: member.id,
      workspaceId: member.workspaceId,
      userId: member.userId,
      email: member.user.email,
      fullName: member.user.fullName,
      role: member.role,
      createdAt: member.createdAt,
    }));
  }

  async addMember(
    workspaceId: string,
    callerRole: WorkspaceRole,
    dto: AddWorkspaceMemberDto,
  ): Promise<WorkspaceMemberResponse> {
    if (callerRole !== WorkspaceRole.OWNER && dto.role === WorkspaceRole.OWNER) {
      throw new ForbiddenException('Only workspace owners can assign the OWNER role');
    }

    if (!dto.userId && !dto.email) {
      throw new BadRequestException('Either userId or email must be provided');
    }

    const targetUser = await this.#prismaService.user.findUnique({
      where: dto.userId ? { id: dto.userId } : { email: dto.email!.trim().toLowerCase() },
      select: {
        id: true,
        email: true,
        fullName: true,
      },
    });

    if (!targetUser) {
      throw new NotFoundException('Target user not found');
    }

    try {
      const membership = await this.#prismaService.workspaceMember.create({
        data: {
          workspaceId,
          userId: targetUser.id,
          role: dto.role,
        },
      });

      return {
        id: membership.id,
        workspaceId: membership.workspaceId,
        userId: targetUser.id,
        email: targetUser.email,
        fullName: targetUser.fullName,
        role: membership.role,
        createdAt: membership.createdAt,
      };
    } catch (error: unknown) {
      if (isUniqueConstraintViolation(error)) {
        throw new ConflictException('User is already a member of this workspace');
      }
      throw error;
    }
  }

  async updateMemberRole(
    workspaceId: string,
    memberId: string,
    callerRole: WorkspaceRole,
    dto: UpdateWorkspaceMemberDto,
  ): Promise<WorkspaceMemberResponse> {
    return this.#prismaService.$transaction(async (tx) => {
      const member = await tx.workspaceMember.findFirst({
        where: { id: memberId, workspaceId },
        include: { user: { select: { email: true, fullName: true } } },
      });
      if (!member) {
        throw new NotFoundException('Workspace member not found');
      }

      const touchesOwner = member.role === WorkspaceRole.OWNER || dto.role === WorkspaceRole.OWNER;
      if (callerRole !== WorkspaceRole.OWNER && touchesOwner) {
        throw new ForbiddenException('Only workspace owners can assign or change the OWNER role');
      }

      if (member.role === WorkspaceRole.OWNER && dto.role !== WorkspaceRole.OWNER) {
        await this.#assertNotSoleOwner(tx, workspaceId);
      }

      const updated = await tx.workspaceMember.update({
        where: { id: member.id },
        data: { role: dto.role },
      });

      return {
        id: updated.id,
        workspaceId: updated.workspaceId,
        userId: updated.userId,
        email: member.user.email,
        fullName: member.user.fullName,
        role: updated.role,
        createdAt: updated.createdAt,
      };
    });
  }

  async removeMember(
    workspaceId: string,
    memberId: string,
    callerRole: WorkspaceRole,
  ): Promise<void> {
    await this.#prismaService.$transaction(async (tx) => {
      const member = await tx.workspaceMember.findFirst({ where: { id: memberId, workspaceId } });
      if (!member) {
        throw new NotFoundException('Workspace member not found');
      }
      if (callerRole !== WorkspaceRole.OWNER && member.role === WorkspaceRole.OWNER) {
        throw new ForbiddenException('Only workspace owners can remove an OWNER');
      }
      if (member.role === WorkspaceRole.OWNER) {
        await this.#assertNotSoleOwner(tx, workspaceId);
      }
      await tx.workspaceMember.delete({ where: { id: member.id } });
    });
  }

  /** Row-locks every OWNER membership so concurrent demotions/removals serialize and the count is race-free. */
  async #assertNotSoleOwner(
    tx: Pick<Prisma.TransactionClient, '$queryRaw'>,
    workspaceId: string,
  ): Promise<void> {
    const owners = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM workspace_members
      WHERE workspace_id = ${workspaceId}::uuid AND role::text = 'OWNER'
      FOR UPDATE`;
    if (owners.length <= 1) {
      throw new SoleOwnerDemotionForbiddenException();
    }
  }

  async createApiKey(
    workspaceId: string,
    dto: CreateApiKeyDto,
  ): Promise<CreatedApiKeyResponse> {
    const rawKey = `${WorkspacesService.API_KEY_PREFIX}${randomBytes(24).toString('hex')}`;
    const keyHash = this.#cryptoService.hashSha256(rawKey);

    const created = await this.#prismaService.apiKey.create({
      data: {
        workspaceId,
        name: dto.name.trim(),
        keyHash,
      },
      select: {
        id: true,
        workspaceId: true,
        name: true,
        createdAt: true,
      },
    });

    return {
      id: created.id,
      workspaceId: created.workspaceId,
      name: created.name,
      apiKey: rawKey,
      createdAt: created.createdAt,
    };
  }

  /**
   * Rotates the outbound signing secret. The outgoing secret is kept encrypted for `gracePeriodHours`
   * (default `SECRET_ROTATION_GRACE_HOURS`, `0` = invalidate immediately) so receivers can switch keys
   * without downtime; the worker then signs with both (`v1=<new>,v1=<old>`).
   */
  async rotateWebhookSecret(
    workspaceId: string,
    dto?: RotateSecretDto,
  ): Promise<RotatedWebhookSecretResponse> {
    const existing = await this.#prismaService.workspace.findUnique({
      where: { id: workspaceId },
      select: { id: true, webhookSigningSecret: true },
    });

    if (!existing) {
      throw new NotFoundException('Workspace not found');
    }

    const webhookSigningSecret = `${WorkspacesService.WEBHOOK_SECRET_PREFIX}${randomBytes(32).toString('hex')}`;

    const graceHours = dto?.gracePeriodHours ?? this.#defaultGraceHours;
    const keepPrevious = graceHours > 0;

    const updated = await this.#prismaService.workspace.update({
      where: { id: existing.id },
      data: {
        webhookSigningSecret,
        previousSigningSecretEncrypted: keepPrevious
          ? this.#cryptoService.encrypt(existing.webhookSigningSecret)
          : null,
        previousSigningSecretExpiresAt: keepPrevious
          ? new Date(Date.now() + graceHours * 3_600_000)
          : null,
      },
      select: {
        id: true,
        webhookSigningSecret: true,
        previousSigningSecretExpiresAt: true,
        updatedAt: true,
      },
    });

    return updated;
  }

  #alertSettings(workspace: WorkspaceRecord) {
    return {
      alertWebhookUrl: workspace.alertWebhookUrl ?? null,
      dlqAlertsEnabled: workspace.dlqAlertsEnabled ?? true,
    };
  }

  #toWorkspaceResponse(workspace: WorkspaceRecord): WorkspaceResponse {
    return {
      id: workspace.id,
      name: workspace.name,
      slug: workspace.slug,
      rateLimitPerMinute: this.#rateLimitPerMinute,
      retentionDays: workspace.retentionDays ?? this.#retentionDays,
      createdAt: workspace.createdAt,
      updatedAt: workspace.updatedAt,
    };
  }

  async #resolveWorkspaceSlug(name: string, explicitSlug?: string): Promise<string> {
    if (explicitSlug) {
      const existing = await this.#prismaService.workspace.findUnique({
        where: { slug: explicitSlug },
        select: { id: true },
      });
      if (existing) {
        throw new ConflictException('Workspace slug is already in use');
      }
      return explicitSlug;
    }

    const baseSlug = slugifyName(name);
    const existing = await this.#prismaService.workspace.findUnique({
      where: { slug: baseSlug },
      select: { id: true },
    });

    if (!existing) {
      return baseSlug;
    }

    return `${baseSlug}-${randomBytes(3).toString('hex')}`;
  }
}
