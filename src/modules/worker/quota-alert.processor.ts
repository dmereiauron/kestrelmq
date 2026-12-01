import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Inject, Logger } from '@nestjs/common';
import type { Job } from 'bullmq';
import { MAIL_PROVIDER, type MailProviderPort } from '../../common/mail/mail.port.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import {
  type IntegrationPausedAlertJobPayload,
  QUOTA_ALERTS_QUEUE,
  type QuotaAlertJobPayload,
  type QuotaAlertKind,
  WORKSPACE_ALERT_JOB_NAMES,
} from '../../common/queue/queue.constants.js';
import { WorkspaceRole } from '../../generated/prisma/enums.js';

const SUBJECTS: Readonly<Record<QuotaAlertKind, (workspace: string) => string>> = {
  WARNING: (workspace) => `[KestrelMQ] ${workspace} has used 80% of its monthly delivery quota`,
  LIMIT_REACHED: (workspace) => `[KestrelMQ] ${workspace} reached its monthly delivery limit`,
  OVERAGE_STARTED: (workspace) => `[KestrelMQ] ${workspace} is now using metered overage deliveries`,
};

function describeAlert(kind: QuotaAlertKind, payload: QuotaAlertJobPayload): string {
  const usage = `${payload.count.toLocaleString('en-US')} of ${payload.limit.toLocaleString('en-US')} deliveries used for ${payload.period} (${payload.plan} plan).`;
  switch (kind) {
    case 'WARNING':
      return `${usage}\n\nYou have used 80% of your monthly allowance.`;
    case 'LIMIT_REACHED':
      return `${usage}\n\nFurther deliveries will be rejected with HTTP 429 until the quota resets on the 1st (UTC) or you upgrade.`;
    case 'OVERAGE_STARTED':
      return `${usage}\n\nDeliveries continue uninterrupted; usage beyond the included allowance is metered as overage.`;
  }
}

/** Sends deduplicated 80% / 100% quota notifications to workspace owners (and admins) via `MailProviderPort`. */
@Processor(QUOTA_ALERTS_QUEUE, { concurrency: 2 })
export class QuotaAlertProcessor extends WorkerHost {
  readonly #logger = new Logger(QuotaAlertProcessor.name);
  readonly #prismaService: PrismaService;
  readonly #mailProvider: MailProviderPort;

  constructor(prismaService: PrismaService, @Inject(MAIL_PROVIDER) mailProvider: MailProviderPort) {
    super();
    this.#prismaService = prismaService;
    this.#mailProvider = mailProvider;
  }

  override async process(
    job: Job<QuotaAlertJobPayload | IntegrationPausedAlertJobPayload, unknown, string>,
  ): Promise<void> {
    if (job.name === WORKSPACE_ALERT_JOB_NAMES.INTEGRATION_PAUSED) {
      await this.#processIntegrationPaused(job.data as IntegrationPausedAlertJobPayload);
      return;
    }
    const payload = job.data as QuotaAlertJobPayload;

    const workspace = await this.#prismaService.workspace.findUnique({
      where: { id: payload.workspaceId },
      select: {
        name: true,
        members: {
          where: { role: { in: [WorkspaceRole.OWNER, WorkspaceRole.ADMIN] } },
          select: { user: { select: { email: true } } },
        },
      },
    });

    if (!workspace) {
      this.#logger.warn(`Skipping quota alert for missing workspace ${payload.workspaceId}`);
      return;
    }

    const recipients = [...new Set(workspace.members.map((member) => member.user.email))];

    this.#logger.log(
      JSON.stringify({
        audit: 'quota.alert',
        workspaceId: payload.workspaceId,
        period: payload.period,
        threshold: payload.threshold,
        kind: payload.kind,
        recipientCount: recipients.length,
      }),
    );

    await this.#mailProvider.send({
      to: recipients,
      subject: SUBJECTS[payload.kind](workspace.name),
      text: describeAlert(payload.kind, payload),
    });
  }

  async #processIntegrationPaused(payload: IntegrationPausedAlertJobPayload): Promise<void> {
    const workspace = await this.#prismaService.workspace.findUnique({
      where: { id: payload.workspaceId },
      select: {
        name: true,
        members: {
          where: { role: { in: [WorkspaceRole.OWNER, WorkspaceRole.ADMIN] } },
          select: { user: { select: { email: true } } },
        },
      },
    });

    if (!workspace) {
      this.#logger.warn(`Skipping integration pause alert for missing workspace ${payload.workspaceId}`);
      return;
    }

    const recipients = [...new Set(workspace.members.map((member) => member.user.email))];

    this.#logger.log(
      JSON.stringify({
        audit: 'integration.paused_alert',
        workspaceId: payload.workspaceId,
        integrationId: payload.integrationId,
        recipientCount: recipients.length,
      }),
    );

    await this.#mailProvider.send({
      to: recipients,
      subject: `[KestrelMQ] Integration "${payload.integrationName}" was auto-paused in ${workspace.name}`,
      text:
        `Integration "${payload.integrationName}" failed ${payload.consecutiveFailures} consecutive deliveries ` +
        `and was paused at ${payload.pausedAt}.\n\n${payload.reason}\n\n` +
        'Fix the destination, then resume it with PATCH /v1/integrations/:id { "isActive": true }. ' +
        'Deliveries that fail while it is paused are marked FAILED and can be replayed afterwards.',
    });
  }
}
