import type { Job } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import { NoopMailProvider, type MailProviderPort } from '../../common/mail/mail.port.js';
import type { PrismaService } from '../../common/prisma/prisma.service.js';
import type { QuotaAlertJobPayload } from '../../common/queue/queue.constants.js';
import { QuotaAlertProcessor } from './quota-alert.processor.js';

const payload: QuotaAlertJobPayload = {
  workspaceId: 'ws-1',
  period: '2026-11',
  threshold: 80,
  kind: 'WARNING',
  plan: 'FREE',
  count: 8_000,
  limit: 10_000,
};

const job = { data: payload } as unknown as Job<QuotaAlertJobPayload, unknown, string>;

describe('QuotaAlertProcessor', () => {
  it('mails de-duplicated owners/admins through MailProviderPort', async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const prisma = {
      workspace: {
        findUnique: vi.fn().mockResolvedValue({
          name: 'Acme',
          members: [
            { user: { email: 'owner@acme.test' } },
            { user: { email: 'owner@acme.test' } },
            { user: { email: 'admin@acme.test' } },
          ],
        }),
      },
    } as unknown as PrismaService;

    await new QuotaAlertProcessor(prisma, { send } as MailProviderPort).process(job);

    expect(send).toHaveBeenCalledTimes(1);
    const message = send.mock.calls[0]![0] as { to: string[]; subject: string; text: string };
    expect(message.to).toEqual(['owner@acme.test', 'admin@acme.test']);
    expect(message.subject).toContain('80%');
    expect(message.text).toContain('8,000 of 10,000');
  });

  it('skips missing workspaces and works with the default NoopMailProvider', async () => {
    const send = vi.fn();
    const missing = {
      workspace: { findUnique: vi.fn().mockResolvedValue(null) },
    } as unknown as PrismaService;
    await new QuotaAlertProcessor(missing, { send } as MailProviderPort).process(job);
    expect(send).not.toHaveBeenCalled();

    const present = {
      workspace: { findUnique: vi.fn().mockResolvedValue({ name: 'Acme', members: [] }) },
    } as unknown as PrismaService;
    await expect(
      new QuotaAlertProcessor(present, new NoopMailProvider()).process(job),
    ).resolves.toBeUndefined();
  });
});
