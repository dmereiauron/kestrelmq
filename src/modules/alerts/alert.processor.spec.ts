import { type Job, UnrecoverableError } from 'bullmq';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CryptoService } from '../../common/crypto/crypto.service.js';
import type { PrismaService } from '../../common/prisma/prisma.service.js';
import type { PinnedHttpClient } from '../../common/security/pinned-http.client.js';
import { type SsrfGuard, SsrfViolationError } from '../../common/security/ssrf-guard.js';
import { AlertProcessor } from './alert.processor.js';
import type { AlertJobPayload } from './alert.types.js';

describe('AlertProcessor', () => {
  const findUnique = vi.fn();
  const post = vi.fn();
  const resolveAndValidate = vi.fn();
  const sign = vi.fn();
  let processor: AlertProcessor;

  const job = {
    data: {
      event: {
        type: 'dlq.threshold',
        workspaceId: 'ws1',
        deliveryId: 'd1',
        eventName: 'order.created',
        error: 'boom',
        timestamp: '2026-12-02T10:00:00.000Z',
      },
    },
  } as Job<AlertJobPayload, unknown, string>;

  const workspace = (over: Record<string, unknown> = {}) => ({
    alertWebhookUrl: 'https://example.com/hook',
    dlqAlertsEnabled: true,
    webhookSigningSecret: 'whsec_test',
    previousSigningSecretEncrypted: null,
    previousSigningSecretExpiresAt: null,
    ...over,
  });

  beforeEach(() => {
    vi.resetAllMocks();
    findUnique.mockResolvedValue(workspace());
    resolveAndValidate.mockImplementation(async (url: string) => ({
      url: new URL(url),
      hostname: new URL(url).hostname,
      addresses: [{ address: '203.0.113.5', family: 4 }],
    }));
    sign.mockReturnValue({ timestamp: 1, signature: 'v1=abc' });
    post.mockResolvedValue({ statusCode: 200, body: '' });
    processor = new AlertProcessor(
      { workspace: { findUnique } } as unknown as PrismaService,
      { signWebhookPayloadMulti: sign } as unknown as CryptoService,
      { resolveAndValidate } as unknown as SsrfGuard,
      { post } as unknown as PinnedHttpClient,
    );
  });

  it('sends a signed event to a generic URL through the pinned client', async () => {
    await processor.process(job);
    expect(post).toHaveBeenCalledWith(
      expect.objectContaining({
        headers: expect.objectContaining({ 'X-KestrelMQ-Signature': 'v1=abc' }),
        body: JSON.stringify(job.data.event),
      }),
    );
  });

  it('does not sign chat destinations', async () => {
    findUnique.mockResolvedValue(
      workspace({ alertWebhookUrl: 'https://hooks.slack.com/services/a' }),
    );
    await processor.process(job);
    expect(sign).not.toHaveBeenCalled();
  });

  it.each([{ alertWebhookUrl: null }, { dlqAlertsEnabled: false }])('skips when %o', async (over) => {
    findUnique.mockResolvedValue(workspace(over));
    await processor.process(job);
    expect(post).not.toHaveBeenCalled();
  });

  it('never sends to a blocked address and does not retry', async () => {
    resolveAndValidate.mockRejectedValue(new SsrfViolationError('BLOCKED_ADDRESS', 'blocked'));
    await expect(processor.process(job)).rejects.toThrow(UnrecoverableError);
    expect(post).not.toHaveBeenCalled();
  });

  it('retries on 500 and gives up on 404', async () => {
    post.mockResolvedValueOnce({ statusCode: 500, body: '' });
    const retryable: unknown = await processor.process(job).catch((e: unknown) => e);
    expect(retryable).not.toBeInstanceOf(UnrecoverableError);

    post.mockResolvedValueOnce({ statusCode: 404, body: '' });
    await expect(processor.process(job)).rejects.toThrow(UnrecoverableError);
  });
});
