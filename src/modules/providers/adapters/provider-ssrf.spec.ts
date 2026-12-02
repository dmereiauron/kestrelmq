import type { ConfigService } from '@nestjs/config';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PinnedHttpClient } from '../../../common/security/pinned-http.client.js';
import { SsrfGuard } from '../../../common/security/ssrf-guard.js';
import type { EnvConfig } from '../../../config/env.validation.js';
import { ProviderSsrfBlockedError } from '../errors/provider-delivery.error.js';
import { MailgunAdapter } from './mailgun.adapter.js';
import { TelegramAdapter } from './telegram.adapter.js';

const guard = (allowPrivate: boolean): SsrfGuard =>
  new SsrfGuard({
    get: (key: string) => (key === 'ALLOW_PRIVATE_WEBHOOK_TARGETS' ? allowPrivate : undefined),
  } as unknown as ConfigService<EnvConfig, true>);

const sendTelegram = (ssrf: SsrfGuard, http: PinnedHttpClient, baseUrl: string) =>
  new TelegramAdapter(ssrf, http).send({
    credentials: { botToken: 'test-token', defaultChatId: '1', baseUrl },
    content: { body: 'hi' },
  });

const sendMailgun = (ssrf: SsrfGuard, http: PinnedHttpClient, baseUrl: string) =>
  new MailgunAdapter(ssrf, http).send({
    credentials: { apiKey: 'test-key', domain: 'mg.example.com', from: 'a@example.com', region: 'US', baseUrl },
    target: 'b@example.com',
    content: { subject: 's', body: 'b' },
  });

describe.each([
  ['Telegram', sendTelegram],
  ['Mailgun', sendMailgun],
])('%s baseUrl SSRF protection', (_name, send) => {
  let server: Server;
  let origin: string;
  const paths: string[] = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      paths.push(req.url ?? '');
      res.writeHead(302, { location: '/redirected' }).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(() => {
    server.close();
  });

  it.each([
    'http://127.0.0.1',
    'http://10.0.0.5',
    'http://192.168.1.10',
    'http://169.254.169.254/latest/meta-data',
    'http://[::1]',
    'http://[::ffff:169.254.169.254]',
  ])('blocks %s before opening a socket', async (baseUrl) => {
    const http = new PinnedHttpClient();
    const request = vi.spyOn(http, 'request');
    await expect(send(guard(false), http, baseUrl)).rejects.toThrow(ProviderSsrfBlockedError);
    expect(request).not.toHaveBeenCalled();
  });

  it('fails on a 302 without following it', async () => {
    paths.length = 0;
    // Private targets are allowed here only so the local redirecting server is reachable.
    await expect(send(guard(true), new PinnedHttpClient(), origin)).rejects.toMatchObject({
      statusCode: 302,
      retryable: false,
    });
    expect(paths).toHaveLength(1);
    expect(paths[0]).not.toBe('/redirected');
  });
});
