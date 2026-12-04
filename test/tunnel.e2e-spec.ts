import { createHmac, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { verifyWebhookSignature } from '../sdk/src/index.js';
import { TunnelGateway } from '../src/modules/tunnel/tunnel.gateway.js';
import type { TunnelEventFrame } from '../src/modules/tunnel/tunnel.types.js';
import { type E2eEnvironment, pollUntil, startE2eEnvironment } from './helpers/e2e-harness.js';

interface Tenant {
  readonly token: string;
  readonly workspaceId: string;
  readonly signingSecret: string;
  readonly apiKey: string;
  readonly apiKeyId: string;
}

interface TunnelClient {
  readonly ws: WebSocket;
  readonly events: TunnelEventFrame[];
  readonly closed: Promise<number>;
  respond(requestId: string, statusCode: number): void;
}

describe('Local tunnel gateway /v1/tunnel (E2E)', () => {
  let env: E2eEnvironment;
  let tenantA: Tenant;
  let tenantB: Tenant;

  async function api<T>(
    path: string,
    options: {
      readonly method?: string;
      readonly headers?: Record<string, string>;
      readonly body?: string;
    } = {},
  ): Promise<{ readonly status: number; readonly body: T }> {
    const response = await fetch(`${env.apiBaseUrl}${path}`, {
      method: options.method ?? 'GET',
      headers: { 'Content-Type': 'application/json', ...options.headers },
      body: options.body,
    });
    const text = await response.text();
    return { status: response.status, body: (text ? JSON.parse(text) : undefined) as T };
  }

  const jwtHeaders = (tenant: Pick<Tenant, 'token' | 'workspaceId'>): Record<string, string> => ({
    Authorization: `Bearer ${tenant.token}`,
    'X-Workspace-Id': tenant.workspaceId,
  });

  async function createTenant(label: string): Promise<Tenant> {
    const suffix = randomBytes(4).toString('hex');
    const registered = await api<{ accessToken: string }>('/v1/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        email: `${label}-${suffix}@kestrelmq.dev`,
        password: `Kestrel!${randomBytes(12).toString('hex')}`,
        fullName: label,
      }),
    });
    expect(registered.status).toBe(201);
    const token = registered.body.accessToken;

    const workspace = await api<{ id: string; webhookSigningSecret: string }>('/v1/workspaces', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ name: label, slug: `${label}-${suffix}` }),
    });
    expect(workspace.status).toBe(201);

    const key = await api<{ id: string; apiKey: string }>(
      `/v1/workspaces/${workspace.body.id}/api-keys`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ name: 'tunnel' }),
      },
    );
    expect(key.status).toBe(201);

    return {
      token,
      workspaceId: workspace.body.id,
      signingSecret: workspace.body.webhookSigningSecret,
      apiKey: key.body.apiKey,
      apiKeyId: key.body.id,
    };
  }

  const tunnelUrl = (): string => `${env.apiBaseUrl.replace(/^http/, 'ws')}/v1/tunnel`;

  async function connect(apiKey: string): Promise<TunnelClient> {
    const ws = new WebSocket(tunnelUrl(), { headers: { Authorization: `Bearer ${apiKey}` } });
    const events: TunnelEventFrame[] = [];
    const closed = new Promise<number>((resolve) => ws.once('close', (code) => resolve(code)));

    await new Promise<void>((resolve, reject) => {
      ws.once('error', reject);
      ws.on('message', (data) => {
        const frame = JSON.parse(String(data)) as { type: string };
        if (frame.type === 'connected') {
          resolve();
        } else {
          events.push(frame as TunnelEventFrame);
        }
      });
    });

    return {
      ws,
      events,
      closed,
      respond(requestId, statusCode) {
        ws.send(
          JSON.stringify({
            type: 'response',
            requestId,
            statusCode,
            responseBody: '{"local":true}',
            error: null,
            durationMs: 7,
          }),
        );
      },
    };
  }

  function rejectionStatus(headers: Record<string, string>): Promise<number | undefined> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(tunnelUrl(), { headers });
      ws.once('unexpected-response', (request, response) => {
        resolve(response.statusCode);
        request.destroy();
      });
      ws.once('open', () => reject(new Error('Upgrade unexpectedly succeeded')));
      ws.once('error', reject);
    });
  }

  async function nextEvent(client: TunnelClient, count = 1): Promise<TunnelEventFrame> {
    await pollUntil(
      async () => client.events.length,
      (length) => length >= count,
      { description: 'tunnel event frame' },
    );
    return client.events[count - 1]!;
  }

  const waitForStatus = (deliveryId: string, status: string) =>
    pollUntil(
      () =>
        env.prisma.delivery.findUniqueOrThrow({
          where: { id: deliveryId },
          include: { attempts: true },
        }),
      (delivery) => delivery.status === status,
      { description: `delivery ${deliveryId} to become ${status}` },
    );

  const ingest = (tenant: Tenant, orderId: string) =>
    api<{ deliveryIds: string[] }>('/v1/events', {
      method: 'POST',
      headers: { Authorization: `Bearer ${tenant.apiKey}` },
      body: JSON.stringify({ event: 'order.created', payload: { orderId } }),
    });

  beforeAll(async () => {
    env = await startE2eEnvironment({ rateLimitMax: 100, backoffScaleFactor: 0.04 });
    tenantA = await createTenant('tunnel-a');
    tenantB = await createTenant('tunnel-b');
  });

  afterAll(async () => {
    if (env) {
      await env.stop();
    }
  });

  it('rejects missing, unknown and query-string API keys with 401', async () => {
    expect(await rejectionStatus({})).toBe(401);
    expect(await rejectionStatus({ 'X-API-Key': 'kmq_live_unknown' })).toBe(401);
  });

  it('streams an event with a verifiable signature, logs the attempt and isolates tenants', async () => {
    const clientA = await connect(tenantA.apiKey);
    const clientB = await connect(tenantB.apiKey);

    const accepted = await ingest(tenantA, 'ord_1');
    expect(accepted.status).toBe(202);
    expect(accepted.body.deliveryIds).toHaveLength(1);
    const deliveryId = accepted.body.deliveryIds[0]!;

    const frame = await nextEvent(clientA);
    expect(frame.deliveryId).toBe(deliveryId);
    expect(frame.rawBody).toBe('{"orderId":"ord_1"}');
    expect(frame.headers['x-kestrelmq-event']).toBe('order.created');
    expect(frame.headers['x-kestrelmq-delivery-id']).toBe(deliveryId);
    expect(
      verifyWebhookSignature({
        payload: frame.rawBody,
        signatureHeader: frame.headers['x-kestrelmq-signature']!,
        timestamp: frame.headers['x-kestrelmq-timestamp'],
        secret: tenantA.signingSecret,
      }),
    ).toBe(true);

    // Another tenant cannot complete the request, even knowing its requestId.
    clientB.respond(frame.requestId, 500);
    clientA.respond(frame.requestId, 200);

    const delivered = await waitForStatus(deliveryId, 'DELIVERED');
    expect(delivered.integrationId).toBeNull();
    expect(delivered.attempts).toHaveLength(1);
    expect(delivered.attempts[0]).toMatchObject({ responseStatus: 200, durationMs: 7 });
    expect(clientB.events).toHaveLength(0);

    clientA.ws.close();
    clientB.ws.close();
    await Promise.all([clientA.closed, clientB.closed]);
  });

  it('marks a 4xx local response as FAILED without retrying', async () => {
    const client = await connect(tenantA.apiKey);
    const accepted = await ingest(tenantA, 'ord_2');
    const frame = await nextEvent(client);
    client.respond(frame.requestId, 400);

    const failed = await waitForStatus(accepted.body.deliveryIds[0]!, 'FAILED');
    expect(failed.attempts).toHaveLength(1);

    client.ws.close();
    await client.closed;
  });

  it('forwards inbound webhooks targeting tunnel.kestrelmq.local', async () => {
    const secret = `whsec_${randomBytes(24).toString('hex')}`;
    const sourceSlug = `tunnel-${randomBytes(4).toString('hex')}`;
    const source = await api('/v1/inbound-sources', {
      method: 'POST',
      headers: jwtHeaders(tenantA),
      body: JSON.stringify({
        name: 'Tunnel inbound',
        sourceSlug,
        providerType: 'STRIPE',
        signingSecret: secret,
        targetUrl: 'https://tunnel.kestrelmq.local/stripe',
      }),
    });
    expect(source.status).toBe(201);

    const client = await connect(tenantA.apiKey);
    const rawBody = '{"id":"evt_1",  "type":"charge.succeeded"}';
    const timestamp = Math.floor(Date.now() / 1_000);
    const digest = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
    const received = await api<{ deliveryId: string }>(`/v1/inbound/${sourceSlug}`, {
      method: 'POST',
      headers: { 'Stripe-Signature': `t=${timestamp},v1=${digest}` },
      body: rawBody,
    });
    expect(received.status).toBe(200);

    const frame = await nextEvent(client);
    expect(frame.direction).toBe('INBOUND');
    // Inbound payloads are stored as JSONB and re-serialized, then signed over the bytes sent.
    expect(JSON.parse(frame.rawBody)).toEqual(JSON.parse(rawBody));
    expect(
      verifyWebhookSignature({
        payload: frame.rawBody,
        signatureHeader: frame.headers['x-kestrelmq-signature']!,
        timestamp: frame.headers['x-kestrelmq-timestamp'],
        secret: tenantA.signingSecret,
      }),
    ).toBe(true);
    client.respond(frame.requestId, 200);
    await waitForStatus(received.body.deliveryId, 'DELIVERED');

    client.ws.close();
    await client.closed;
  });

  it('caps concurrent sessions per workspace with 429', async () => {
    const clients = await Promise.all(Array.from({ length: 5 }, () => connect(tenantB.apiKey)));
    expect(await rejectionStatus({ 'X-API-Key': tenantB.apiKey })).toBe(429);

    for (const client of clients) {
      client.ws.close();
    }
    await Promise.all(clients.map((client) => client.closed));
  });

  it('closes the session with 4001 on the next check after the API key is revoked', async () => {
    const client = await connect(tenantA.apiKey);
    const revoked = await api(
      `/v1/workspaces/${tenantA.workspaceId}/api-keys/${tenantA.apiKeyId}/revoke`,
      { method: 'POST', headers: jwtHeaders(tenantA) },
    );
    expect(revoked.status).toBe(204);

    await env.app.get(TunnelGateway).runHeartbeatTick();

    expect(await client.closed).toBe(4001);
    expect(await rejectionStatus({ 'X-API-Key': tenantA.apiKey })).toBe(401);
  });
});
