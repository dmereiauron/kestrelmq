import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { type Job, UnrecoverableError } from 'bullmq';
import { CryptoService } from '../../common/crypto/crypto.service.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { ALERTS_QUEUE } from '../../common/queue/queue.constants.js';
import { PinnedHttpClient } from '../../common/security/pinned-http.client.js';
import { SsrfGuard, SsrfViolationError } from '../../common/security/ssrf-guard.js';
import { isRetryableStatusCode } from '../providers/errors/provider-delivery.error.js';
import { resolveActivePreviousSecret } from '../workspaces/utils/previous-signing-secret.util.js';
import { detectAlertDestination, formatAlertBody } from './alert-formatter.js';
import type { AlertJobPayload } from './alert.types.js';

const ALERT_TIMEOUT_MS = 10_000;

/** Posts operator alerts. Errors and logs never include the destination URL, which is a credential. */
@Processor(ALERTS_QUEUE, { concurrency: 5 })
export class AlertProcessor extends WorkerHost {
  readonly #logger = new Logger(AlertProcessor.name);
  readonly #prismaService: PrismaService;
  readonly #cryptoService: CryptoService;
  readonly #ssrfGuard: SsrfGuard;
  readonly #httpClient: PinnedHttpClient;

  constructor(
    prismaService: PrismaService,
    cryptoService: CryptoService,
    ssrfGuard: SsrfGuard,
    httpClient: PinnedHttpClient,
  ) {
    super();
    this.#prismaService = prismaService;
    this.#cryptoService = cryptoService;
    this.#ssrfGuard = ssrfGuard;
    this.#httpClient = httpClient;
  }

  override async process(job: Job<AlertJobPayload, unknown, string>): Promise<void> {
    const { event } = job.data;
    const workspace = await this.#prismaService.workspace.findUnique({
      where: { id: event.workspaceId },
      select: {
        alertWebhookUrl: true,
        dlqAlertsEnabled: true,
        webhookSigningSecret: true,
        previousSigningSecretEncrypted: true,
        previousSigningSecretExpiresAt: true,
      },
    });
    if (!workspace?.alertWebhookUrl) {
      return;
    }
    if (event.type === 'dlq.threshold' && !workspace.dlqAlertsEnabled) {
      return;
    }

    let target;
    try {
      target = await this.#ssrfGuard.resolveAndValidate(workspace.alertWebhookUrl, event.workspaceId);
    } catch (error: unknown) {
      if (error instanceof SsrfViolationError) {
        this.#logger.warn(
          JSON.stringify({
            audit: 'ssrf.alert_blocked',
            workspaceId: event.workspaceId,
            reason: error.reason,
          }),
        );
        throw new UnrecoverableError('Alert destination blocked');
      }
      throw error;
    }

    const destination = detectAlertDestination(target.url);
    const body = formatAlertBody(destination, event);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'User-Agent': 'KestrelMQ-Alerts/1.0',
    };

    if (destination === 'generic') {
      let previous: string | undefined;
      try {
        previous = resolveActivePreviousSecret(workspace, (packed) =>
          this.#cryptoService.decrypt(packed),
        );
      } catch {
        previous = undefined;
      }
      const { timestamp, signature } = this.#cryptoService.signWebhookPayloadMulti(
        body,
        previous ? [workspace.webhookSigningSecret, previous] : [workspace.webhookSigningSecret],
      );
      headers['X-KestrelMQ-Timestamp'] = String(timestamp);
      headers['X-KestrelMQ-Signature'] = signature;
    }

    const { statusCode } = await this.#httpClient.post({
      target,
      headers,
      body,
      signal: AbortSignal.timeout(ALERT_TIMEOUT_MS),
    });

    if (statusCode < 200 || statusCode > 299) {
      const message = `Alert endpoint responded with HTTP ${statusCode}`;
      this.#logger.warn(`${message} (workspace ${event.workspaceId}, ${event.type})`);
      throw isRetryableStatusCode(statusCode)
        ? new Error(message)
        : new UnrecoverableError(message);
    }
  }
}
