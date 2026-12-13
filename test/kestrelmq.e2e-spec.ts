import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { KestrelApiError, KestrelClient } from '../sdk/src/index.js';
import { Prisma } from '../src/generated/prisma/client.js';
import { DeliveriesService } from '../src/modules/deliveries/deliveries.service.js';
import { IntegrationChannel } from '../src/generated/prisma/enums.js';
import type { AuthTokenResponse } from '../src/modules/auth/interfaces/jwt-payload.interface.js';
import type {
  InboundSourceResponse,
  ReceiveInboundWebhookResponse,
  ResumeInboundSourceResponse,
} from '../src/modules/inbound/inbound.service.js';
import type {
  IntegrationResponse,
  TestIntegrationResponse,
} from '../src/modules/integrations/integrations.service.js';
import type { RoutingRuleResponse } from '../src/modules/rules/rules.service.js';
import type { TemplateResponse } from '../src/modules/templates/templates.service.js';
import type {
  CreatedApiKeyResponse,
  CreatedWorkspaceResponse,
  RotatedWebhookSecretResponse,
} from '../src/modules/workspaces/workspaces.service.js';
import {
  E2E_CORE_ADMIN_SECRET,
  type E2eEnvironment,
  pollUntil,
  startE2eEnvironment,
} from './helpers/e2e-harness.js';

interface JsonHttpResult<T> {
  readonly status: number;
  readonly headers: Headers;
  readonly body: T;
}

async function httpJson<T>(
  baseUrl: string,
  path: string,
  options: {
    readonly method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
    readonly token?: string;
    readonly workspaceId?: string;
    readonly headers?: Record<string, string>;
    readonly json?: unknown;
    readonly rawBody?: string;
  } = {},
): Promise<JsonHttpResult<T>> {
  const headers: Record<string, string> = {
    Accept: 'application/json, application/problem+json',
    ...(options.token !== undefined ? { Authorization: `Bearer ${options.token}` } : {}),
    ...(options.workspaceId !== undefined ? { 'X-Workspace-Id': options.workspaceId } : {}),
    ...(options.headers ?? {}),
  };

  let body: string | undefined = options.rawBody;
  if (options.json !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.json);
  }

  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body,
  });

  const parsed =
    response.status === 204 ? (undefined as T) : ((await response.json()) as T);

  return {
    status: response.status,
    headers: response.headers,
    body: parsed,
  };
}

function computeExpectedKestrelSignature(
  timestampHeader: string,
  rawBody: string,
  signingSecret: string,
): string {
  const digest = createHmac('sha256', signingSecret)
    .update(`${timestampHeader}.${rawBody}`, 'utf8')
    .digest('hex');
  return `v1=${digest}`;
}

interface McpTextResult {
  readonly isError?: boolean;
  readonly content: ReadonlyArray<{ readonly type: string; readonly text?: string }>;
}

function mcpText(result: unknown): string {
  return (result as McpTextResult).content.find((item) => item.type === 'text')?.text ?? '';
}

function mcpJson<T>(result: unknown): T {
  return JSON.parse(mcpText(result)) as T;
}

async function postRawMcp(
  baseUrl: string,
  path: string,
  headers: Record<string, string> = {},
): Promise<Response> {
  return fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  });
}

describe('KestrelMQ End-to-End Integration Suite (Testcontainers)', () => {
  let env: E2eEnvironment;

  let accessToken = '';
  let workspaceId = '';
  let webhookSigningSecret = '';
  let previousWebhookSigningSecret = '';
  let apiKey = '';
  let outboundIntegrationId = '';
  let orderTemplateId = '';
  let sdkClient: KestrelClient;

  beforeAll(async () => {
    env = await startE2eEnvironment({
      rateLimitMax: 15,
      backoffScaleFactor: 0.04,
    });
  });

  afterAll(async () => {
    if (env) {
      await env.stop();
    }
  });

  it('Flow 1: Healthcheck -> Auth registration/login -> Workspace + Secret Rotation -> API key -> Encrypted Integration + Handlebars Template + Routing Rule & OpenAPI /docs', async () => {
    // Verify public GET /v1/health probing Postgres (SELECT 1) and Redis (PING)
    const healthRes = await httpJson<{
      readonly status: string;
      readonly checks: { readonly postgres: string; readonly redis: string };
    }>(env.apiBaseUrl, '/v1/health');
    expect(healthRes.status).toBe(200);
    expect(healthRes.body.status).toBe('ok');
    expect(healthRes.body.checks).toEqual({ postgres: 'up', redis: 'up' });

    // Verify Swagger UI (/docs) & OpenAPI JSON (/docs-json)
    const swaggerUiRes = await fetch(`${env.apiBaseUrl}/docs`);
    expect(swaggerUiRes.status).toBe(200);
    expect(swaggerUiRes.headers.get('content-type')).toContain('text/html');

    const openApiRes = await httpJson<{
      readonly openapi: string;
      readonly components: { readonly securitySchemes: Record<string, unknown> };
      readonly paths: Record<string, unknown>;
    }>(env.apiBaseUrl, '/docs-json');
    expect(openApiRes.status).toBe(200);
    expect(openApiRes.body.openapi).toMatch(/^3\./);
    expect(openApiRes.body.components.securitySchemes).toHaveProperty('bearerAuth');
    expect(openApiRes.body.components.securitySchemes).toHaveProperty('apiKey');
    expect(openApiRes.body.paths).toHaveProperty('/v1/events');

    // 1. Register user + login + refresh rotation
    const dynamicPassword = `Kestrel!${randomBytes(12).toString('hex')}`;
    const email = `ada-${randomBytes(4).toString('hex')}@kestrelmq.dev`;

    const registerRes = await httpJson<AuthTokenResponse>(env.apiBaseUrl, '/v1/auth/register', {
      method: 'POST',
      json: {
        email,
        password: dynamicPassword,
        fullName: 'Ada Lovelace',
      },
    });
    expect(registerRes.status).toBe(201);
    expect(registerRes.body.user.email).toBe(email);

    const loginRes = await httpJson<AuthTokenResponse>(env.apiBaseUrl, '/v1/auth/login', {
      method: 'POST',
      json: {
        email,
        password: dynamicPassword,
      },
    });
    expect(loginRes.status).toBe(200);

    const refreshRes = await httpJson<AuthTokenResponse>(env.apiBaseUrl, '/v1/auth/refresh', {
      method: 'POST',
      token: loginRes.body.refreshToken,
      json: {},
    });
    expect(refreshRes.status).toBe(200);
    accessToken = refreshRes.body.accessToken;

    // 2. Create Workspace
    const workspaceRes = await httpJson<CreatedWorkspaceResponse>(
      env.apiBaseUrl,
      '/v1/workspaces',
      {
        method: 'POST',
        token: accessToken,
        json: {
          name: 'Acme E2E Workspace',
          slug: 'acme-e2e',
        },
      },
    );
    expect(workspaceRes.status).toBe(201);
    expect(workspaceRes.body.webhookSigningSecret).toMatch(/^whsec_/);
    workspaceId = workspaceRes.body.id;
    const initialSecret = workspaceRes.body.webhookSigningSecret;

    // Rotate workspace webhookSigningSecret via POST /v1/workspaces/:id/rotate-secret
    const rotatedSecretRes = await httpJson<RotatedWebhookSecretResponse>(
      env.apiBaseUrl,
      `/v1/workspaces/${workspaceId}/rotate-secret`,
      {
        method: 'POST',
        token: accessToken,
      },
    );
    expect(rotatedSecretRes.status).toBe(200);
    expect(rotatedSecretRes.body.webhookSigningSecret).toMatch(/^whsec_/);
    expect(rotatedSecretRes.body.webhookSigningSecret).not.toBe(initialSecret);
    webhookSigningSecret = rotatedSecretRes.body.webhookSigningSecret;
    previousWebhookSigningSecret = initialSecret;
    // Default grace window (24h): the outgoing secret keeps signing alongside the new one.
    expect(rotatedSecretRes.body.previousSigningSecretExpiresAt).not.toBeNull();

    // 3. Generate API Key
    const apiKeyRes = await httpJson<CreatedApiKeyResponse>(
      env.apiBaseUrl,
      `/v1/workspaces/${workspaceId}/api-keys`,
      {
        method: 'POST',
        token: accessToken,
        json: { name: 'E2E Primary Key' },
      },
    );
    expect(apiKeyRes.status).toBe(201);
    expect(apiKeyRes.body.apiKey).toMatch(/^kmq_live_/);
    apiKey = apiKeyRes.body.apiKey;

    sdkClient = new KestrelClient({
      baseUrl: env.apiBaseUrl,
      apiKey,
      timeoutMs: 10_000,
    });

    // 4. Create CUSTOM_WEBHOOK Integration & verify AES-256-GCM encryption + test ping
    const outboundUrl = env.sink.urlFor('/sink/outbound');
    const integrationRes = await httpJson<IntegrationResponse>(
      env.apiBaseUrl,
      '/v1/integrations',
      {
        method: 'POST',
        token: accessToken,
        workspaceId,
        json: {
          name: 'Outbound Sink Webhook',
          channel: 'WEBHOOK',
          provider: 'CUSTOM_WEBHOOK',
          credentials: {
            url: outboundUrl,
          },
        },
      },
    );
    expect(integrationRes.status).toBe(201);
    expect(integrationRes.body).not.toHaveProperty('encryptedCredentials');
    outboundIntegrationId = integrationRes.body.id;

    const storedIntegration = await env.prisma.integration.findUniqueOrThrow({
      where: { id: outboundIntegrationId },
    });
    expect(storedIntegration.encryptedCredentials).not.toContain(outboundUrl);
    expect(storedIntegration.iv.length).toBeGreaterThan(0);
    expect(storedIntegration.authTag.length).toBeGreaterThan(0);

    const testPingRes = await httpJson<TestIntegrationResponse>(
      env.apiBaseUrl,
      `/v1/integrations/${outboundIntegrationId}/test`,
      {
        method: 'POST',
        token: accessToken,
        workspaceId,
        json: {},
      },
    );
    expect(testPingRes.status).toBe(200);
    await env.sink.waitForRequests('/sink/outbound', 1);
    env.sink.clearRequests('/sink/outbound');

    // 5. Create Handlebars Template
    const templateRes = await httpJson<TemplateResponse>(env.apiBaseUrl, '/v1/templates', {
      method: 'POST',
      token: accessToken,
      workspaceId,
      json: {
        name: 'Order Paid Webhook Payload',
        bodyTemplate:
          '{ "orderId": "{{orderId}}", "customer": "{{customer.name}}", "amount": {{amount}} }',
      },
    });
    expect(templateRes.status).toBe(201);
    orderTemplateId = templateRes.body.id;

    // 6. Create Routing Rule & verify JsonLogic engine in DI container
    const ruleRes = await httpJson<RoutingRuleResponse>(env.apiBaseUrl, '/v1/rules', {
      method: 'POST',
      token: accessToken,
      workspaceId,
      json: {
        eventName: 'order.paid',
        integrationId: outboundIntegrationId,
        templateId: orderTemplateId,
      },
    });
    expect(ruleRes.status).toBe(201);
    expect(ruleRes.body.eventName).toBe('order.paid');

    const jsonLogicMatches = env.rulesService.evaluateRules(
      [
        {
          id: ruleRes.body.id,
          eventName: 'order.*',
          channel: IntegrationChannel.WEBHOOK,
          condition: {
            and: [
              { '>=': [{ var: 'payload.amount' }, 100] },
              { '==': [{ var: 'payload.tier' }, 'VIP'] },
            ],
          },
        },
      ],
      {
        eventName: 'order.paid',
        payload: { amount: 250, tier: 'VIP', webhookUrl: outboundUrl },
      },
    );
    expect(jsonLogicMatches).toHaveLength(1);
    expect(jsonLogicMatches[0]?.resolvedTarget).toBe(outboundUrl);
  });

  it('Flow 1b: HttpOnly cookie auth -> login cookies -> GET /auth/session -> cookie-authenticated request -> refresh rotation -> logout clears cookies', async () => {
    const TRUSTED_ORIGIN = 'http://localhost:3001';
    interface SessionBody {
      readonly authenticated: boolean;
      readonly user?: { readonly id: string; readonly email: string; readonly name: string };
    }
    const parseSetCookies = (headers: Headers): Map<string, { value: string; attrs: string }> => {
      const jar = new Map<string, { value: string; attrs: string }>();
      for (const raw of headers.getSetCookie()) {
        const [pair = '', ...attrs] = raw.split(';');
        const eq = pair.indexOf('=');
        jar.set(pair.slice(0, eq), { value: pair.slice(eq + 1), attrs: attrs.join(';').toLowerCase() });
      }
      return jar;
    };
    const cookieHeader = (jar: Map<string, { value: string }>, names: readonly string[]): string =>
      names.map((n) => `${n}=${jar.get(n)?.value ?? ''}`).join('; ');

    // Unauthenticated probe is 200 { authenticated: false }, never 401
    const anon = await httpJson<SessionBody>(env.apiBaseUrl, '/v1/auth/session');
    expect(anon.status).toBe(200);
    expect(anon.body).toEqual({ authenticated: false });

    const password = `Kestrel!${randomBytes(12).toString('hex')}`;
    const email = `cookie-${randomBytes(4).toString('hex')}@kestrelmq.dev`;
    const registered = await httpJson<AuthTokenResponse>(env.apiBaseUrl, '/v1/auth/register', {
      method: 'POST',
      json: { email, password, fullName: 'Cookie User' },
    });
    expect(registered.status).toBe(201);

    const login = await httpJson<AuthTokenResponse>(env.apiBaseUrl, '/v1/auth/login', {
      method: 'POST',
      json: { email, password },
    });
    expect(login.status).toBe(200);
    const jar = parseSetCookies(login.headers);
    expect(jar.get('kmq_access')?.value).toBe(login.body.accessToken);
    expect(jar.get('kmq_access')?.attrs).toContain('httponly');
    expect(jar.get('kmq_access')?.attrs).toContain('path=/');
    expect(jar.get('kmq_access')?.attrs).toContain('samesite=lax');
    expect(jar.get('kmq_refresh')?.value).toBe(login.body.refreshToken);
    expect(jar.get('kmq_refresh')?.attrs).toContain('httponly');
    expect(jar.get('kmq_refresh')?.attrs).toContain('path=/v1/auth');

    // Session probe with the access cookie
    const session = await httpJson<SessionBody>(env.apiBaseUrl, '/v1/auth/session', {
      headers: { Origin: TRUSTED_ORIGIN, Cookie: cookieHeader(jar, ['kmq_access']) },
    });
    expect(session.status).toBe(200);
    expect(session.body).toEqual({
      authenticated: true,
      user: { id: login.body.user.id, email, name: 'Cookie User' },
    });

    // JwtAuthGuard accepts the cookie without any Authorization header
    const created = await httpJson<CreatedWorkspaceResponse>(env.apiBaseUrl, '/v1/workspaces', {
      method: 'POST',
      headers: { Origin: TRUSTED_ORIGIN, Cookie: cookieHeader(jar, ['kmq_access']) },
      json: { name: 'Cookie Workspace', slug: `cookie-${randomBytes(3).toString('hex')}` },
    });
    expect(created.status).toBe(201);

    // CSRF: cookie-authenticated mutating request from an untrusted (or missing) Origin -> 403 problem+json
    const csrfHeaders: ReadonlyArray<Record<string, string>> = [
      { Origin: 'https://evil.example', Cookie: cookieHeader(jar, ['kmq_access']) },
      { Cookie: cookieHeader(jar, ['kmq_access']) },
    ];
    for (const headers of csrfHeaders) {
      const csrf = await httpJson<{ readonly status: number; readonly detail: string }>(
        env.apiBaseUrl,
        '/v1/workspaces',
        { method: 'POST', headers, json: { name: 'Evil', slug: `evil-${randomBytes(3).toString('hex')}` } },
      );
      expect(csrf.status).toBe(403);
      expect(csrf.body.status).toBe(403);
      expect(csrf.body.detail).toBe('CSRF origin validation failed');
    }
    const csrfRefresh = await httpJson<unknown>(env.apiBaseUrl, '/v1/auth/refresh', {
      method: 'POST',
      headers: { Origin: 'https://evil.example', Cookie: cookieHeader(jar, ['kmq_refresh']) },
      json: {},
    });
    expect(csrfRefresh.status).toBe(403);

    // Refresh via kmq_refresh cookie rotates both cookies
    const refreshed = await httpJson<AuthTokenResponse>(env.apiBaseUrl, '/v1/auth/refresh', {
      method: 'POST',
      headers: { Origin: TRUSTED_ORIGIN, Cookie: cookieHeader(jar, ['kmq_refresh']) },
      json: {},
    });
    expect(refreshed.status).toBe(200);
    const rotatedJar = parseSetCookies(refreshed.headers);
    expect(rotatedJar.get('kmq_refresh')?.value).toBe(refreshed.body.refreshToken);
    expect(rotatedJar.get('kmq_refresh')?.value).not.toBe(jar.get('kmq_refresh')?.value);
    expect(rotatedJar.get('kmq_access')?.value).toBe(refreshed.body.accessToken);

    // Replaying the old refresh cookie triggers reuse detection (401)
    const replay = await httpJson<unknown>(env.apiBaseUrl, '/v1/auth/refresh', {
      method: 'POST',
      headers: { Origin: TRUSTED_ORIGIN, Cookie: cookieHeader(jar, ['kmq_refresh']) },
      json: {},
    });
    expect(replay.status).toBe(401);

    // Fresh login, then logout clears both cookies with matching Path and revokes the family
    const relogin = await httpJson<AuthTokenResponse>(env.apiBaseUrl, '/v1/auth/login', {
      method: 'POST',
      json: { email, password },
    });
    const reloginJar = parseSetCookies(relogin.headers);
    const logout = await httpJson<undefined>(env.apiBaseUrl, '/v1/auth/logout', {
      method: 'POST',
      headers: { Origin: TRUSTED_ORIGIN, Cookie: cookieHeader(reloginJar, ['kmq_access', 'kmq_refresh']) },
    });
    expect(logout.status).toBe(204);
    const cleared = parseSetCookies(logout.headers);
    expect(cleared.get('kmq_access')?.value).toBe('');
    expect(cleared.get('kmq_access')?.attrs).toContain('path=/;');
    expect(cleared.get('kmq_refresh')?.value).toBe('');
    expect(cleared.get('kmq_refresh')?.attrs).toContain('path=/v1/auth');
    expect(cleared.get('kmq_refresh')?.attrs).toMatch(/expires=thu, 01 jan 1970/);

    const afterLogout = await httpJson<unknown>(env.apiBaseUrl, '/v1/auth/refresh', {
      method: 'POST',
      headers: { Origin: TRUSTED_ORIGIN, Cookie: cookieHeader(reloginJar, ['kmq_refresh']) },
      json: {},
    });
    expect(afterLogout.status).toBe(401);

    // Bearer-only (CLI/SDK) clients are unaffected
    const cliLogin = await httpJson<AuthTokenResponse>(env.apiBaseUrl, '/v1/auth/login', {
      method: 'POST',
      json: { email, password },
    });
    const bearer = await httpJson<AuthTokenResponse>(env.apiBaseUrl, '/v1/auth/refresh', {
      method: 'POST',
      token: cliLogin.body.refreshToken,
      json: {},
    });
    expect(bearer.status).toBe(200);
    expect(bearer.body.accessToken).toBeTruthy();
  });

  it('Flow 2: Outbound POST /v1/events (202) -> BullMQ worker delivery with verified X-KestrelMQ-Signature (v1=) -> DELIVERED + audit row + Idempotent replay (202)', async () => {
    env.sink.clearRequests('/sink/outbound');

    // Dispatch first request and verify HTTP 202 Accepted
    const rawFirstRes = await httpJson<{
      readonly eventId: string;
      readonly idempotentReplay: boolean;
      readonly deliveryIds: readonly string[];
    }>(env.apiBaseUrl, '/v1/events', {
      method: 'POST',
      token: apiKey,
      headers: {
        'Idempotency-Key': 'idem-order-101',
      },
      json: {
        event: 'order.paid',
        payload: {
          orderId: 'ord_101',
          amount: 299,
          customer: { name: 'Ada Lovelace' },
        },
      },
    });

    expect(rawFirstRes.status).toBe(202);
    expect(rawFirstRes.body.idempotentReplay).toBe(false);
    expect(rawFirstRes.body.deliveryIds).toHaveLength(1);
    const deliveryId = rawFirstRes.body.deliveryIds[0]!;

    // Wait for standalone WorkerModule to compile Handlebars template and POST to sink
    const received = await env.sink.waitForRequests('/sink/outbound', 1, 15_000);
    const webhookReq = received[0]!;
    expect(webhookReq.parsedJson).toEqual({
      orderId: 'ord_101',
      customer: 'Ada Lovelace',
      amount: 299,
    });

    // Verify X-KestrelMQ-Timestamp + X-KestrelMQ-Signature (v1=<hmac>)
    const tsHeader = webhookReq.headers['x-kestrelmq-timestamp'];
    const sigHeader = webhookReq.headers['x-kestrelmq-signature'];
    expect(typeof tsHeader).toBe('string');
    expect(typeof sigHeader).toBe('string');
    // Flow 1 rotated with the default 24h grace window, so both secrets sign: v1=<new>,v1=<old>
    expect(sigHeader).toBe(
      [webhookSigningSecret, previousWebhookSigningSecret]
        .map((secret) =>
          computeExpectedKestrelSignature(tsHeader as string, webhookReq.rawBody, secret),
        )
        .join(','),
    );

    // Poll delivery via @kestrelmq/sdk until DELIVERED with audit trail
    const detail = await pollUntil(
      () => sdkClient.deliveries.get(deliveryId),
      (d) => d.status === 'DELIVERED',
      { description: 'outbound delivery to reach DELIVERED' },
    );

    expect(detail.attemptCount).toBe(1);
    expect(detail.deliveredAt).not.toBeNull();
    expect(detail.attempts).toHaveLength(1);
    expect(detail.attempts[0]?.attemptNumber).toBe(1);
    expect(detail.attempts[0]?.responseStatus).toBe(200);

    // Replay identical event with same Idempotency-Key via raw HTTP (assert 202 Accepted)
    const rawReplayRes = await httpJson<{
      readonly eventId: string;
      readonly idempotentReplay: boolean;
      readonly deliveryIds: readonly string[];
    }>(env.apiBaseUrl, '/v1/events', {
      method: 'POST',
      token: apiKey,
      headers: {
        'Idempotency-Key': 'idem-order-101',
      },
      json: {
        event: 'order.paid',
        payload: {
          orderId: 'ord_101',
          amount: 299,
          customer: { name: 'Ada Lovelace' },
        },
      },
    });

    expect(rawReplayRes.status).toBe(202);
    expect(rawReplayRes.body.idempotentReplay).toBe(true);
    expect(rawReplayRes.body.eventId).toBe(rawFirstRes.body.eventId);
    expect(rawReplayRes.body.deliveryIds).toEqual([deliveryId]);

    // Confirm zero duplicate webhook calls were dispatched
    expect(env.sink.getRequests('/sink/outbound')).toHaveLength(1);
  });

  it('Flow 3: Exponential backoff retry simulation on 500 failures -> RETRYING transition -> recovery on 200', async () => {
    // Program /sink/flaky: fail twice with 500, then succeed with 200
    env.sink.clearRequests('/sink/flaky');
    env.sink.enqueueResponses('/sink/flaky', [
      { statusCode: 500, body: JSON.stringify({ error: 'Upstream DB down #1' }) },
      { statusCode: 500, body: JSON.stringify({ error: 'Upstream DB down #2' }) },
      { statusCode: 200, body: JSON.stringify({ ok: true, recovered: true }) },
    ]);

    const flakyIntegrationRes = await httpJson<IntegrationResponse>(
      env.apiBaseUrl,
      '/v1/integrations',
      {
        method: 'POST',
        token: accessToken,
        workspaceId,
        json: {
          name: 'Flaky Billing Webhook',
          channel: 'WEBHOOK',
          provider: 'CUSTOM_WEBHOOK',
          credentials: {
            url: env.sink.urlFor('/sink/flaky'),
          },
        },
      },
    );
    expect(flakyIntegrationRes.status).toBe(201);

    const flakyRuleRes = await httpJson<RoutingRuleResponse>(env.apiBaseUrl, '/v1/rules', {
      method: 'POST',
      token: accessToken,
      workspaceId,
      json: {
        eventName: 'invoice.failed',
        integrationId: flakyIntegrationRes.body.id,
      },
    });
    expect(flakyRuleRes.status).toBe(201);

    const sent = await sdkClient.events.send({
      event: 'invoice.failed',
      payload: { invoiceId: 'inv_500_test', amount: 499 },
      idempotencyKey: 'idem-flaky-inv-1',
    });
    expect(sent.deliveryIds).toHaveLength(1);
    const flakyDeliveryId = sent.deliveryIds[0]!;

    // Wait for attempt #1 to hit /sink/flaky and verify intermediate RETRYING state in Postgres
    await env.sink.waitForRequests('/sink/flaky', 1, 10_000);
    const retryingSnapshot = await pollUntil(
      () => sdkClient.deliveries.get(flakyDeliveryId),
      (d) => d.status === 'RETRYING' && d.attemptCount >= 1,
      { timeoutMs: 5_000, intervalMs: 25, description: 'delivery to enter RETRYING state' },
    );
    expect(retryingSnapshot.status).toBe('RETRYING');
    expect(retryingSnapshot.nextRetryAt).not.toBeNull();
    expect(retryingSnapshot.attempts[0]?.responseStatus).toBe(500);

    // Wait for attempt #2 (500) and attempt #3 (200) via BullMQ exponential backoff
    const allFlakyRequests = await env.sink.waitForRequests('/sink/flaky', 3, 20_000);
    expect(allFlakyRequests).toHaveLength(3);

    const gap1To2Ms = allFlakyRequests[1]!.receivedAtMs - allFlakyRequests[0]!.receivedAtMs;
    const gap2To3Ms = allFlakyRequests[2]!.receivedAtMs - allFlakyRequests[1]!.receivedAtMs;
    // Backoff schedule scales 10s -> 60s (6x); even with ±10% jitter, gap2To3Ms >> gap1To2Ms
    expect(gap2To3Ms).toBeGreaterThan(gap1To2Ms * 2.5);

    const recovered = await pollUntil(
      () => sdkClient.deliveries.get(flakyDeliveryId),
      (d) => d.status === 'DELIVERED',
      { timeoutMs: 10_000, description: 'flaky delivery to recover to DELIVERED' },
    );
    expect(recovered.attemptCount).toBe(3);
    expect(recovered.nextRetryAt).toBeNull();
    expect(recovered.deliveredAt).not.toBeNull();
    expect(recovered.attempts.map((a) => a.responseStatus)).toEqual([500, 500, 200]);
  });

  it('Flow 4: Inbound webhook gateway (POST /v1/inbound/:sourceSlug) with HMAC verification, Pause buffering (PAUSED), and Resume flushing', async () => {
    env.sink.clearRequests('/sink/inbound');
    const stripeSigningSecret = `whsec_${randomBytes(24).toString('hex')}`;

    const createSourceRes = await httpJson<InboundSourceResponse>(
      env.apiBaseUrl,
      '/v1/inbound-sources',
      {
        method: 'POST',
        token: accessToken,
        workspaceId,
        json: {
          name: 'Stripe Inbound Gateway',
          sourceSlug: 'stripe-e2e-gateway',
          providerType: 'STRIPE',
          signingSecret: stripeSigningSecret,
          targetUrl: env.sink.urlFor('/sink/inbound'),
          maxRatePerSec: 10,
        },
      },
    );
    expect(createSourceRes.status).toBe(201);
    const sourceId = createSourceRes.body.id;

    // 1. Reject forged HMAC signature with 401 ProblemDetails
    const nowSec = Math.floor(Date.now() / 1_000);
    const forgedBody = JSON.stringify({ id: 'evt_forged', type: 'charge.succeeded' });
    const invalidRes = await httpJson<{ readonly status: number; readonly type: string }>(
      env.apiBaseUrl,
      '/v1/inbound/stripe-e2e-gateway',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Stripe-Signature': `t=${nowSec},v1=${'a'.repeat(64)}`,
        },
        rawBody: forgedBody,
      },
    );
    expect(invalidRes.status).toBe(401);
    expect(invalidRes.headers.get('content-type')).toContain('application/problem+json');

    // 2. Pause inbound source for zero-downtime deployment buffering
    const pauseRes = await httpJson<InboundSourceResponse>(
      env.apiBaseUrl,
      `/v1/inbound-sources/${sourceId}/pause`,
      {
        method: 'POST',
        token: accessToken,
        workspaceId,
      },
    );
    expect(pauseRes.status).toBe(200);
    expect(pauseRes.body.isPaused).toBe(true);

    // 3. Send 3 validly signed Stripe webhooks while paused
    const bufferedDeliveryIds: string[] = [];
    for (let idx = 1; idx <= 3; idx += 1) {
      const rawWebhook = JSON.stringify({
        id: `evt_stripe_${idx}`,
        type: 'payment_intent.succeeded',
        seq: idx,
      });
      const ts = Math.floor(Date.now() / 1_000);
      const hmac = createHmac('sha256', stripeSigningSecret)
        .update(`${ts}.${rawWebhook}`, 'utf8')
        .digest('hex');

      const inboundRes = await httpJson<ReceiveInboundWebhookResponse>(
        env.apiBaseUrl,
        '/v1/inbound/stripe-e2e-gateway',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Stripe-Signature': `t=${ts},v1=${hmac}`,
          },
          rawBody: rawWebhook,
        },
      );

      expect(inboundRes.status).toBe(200);
      expect(inboundRes.body.received).toBe(true);
      expect(inboundRes.body.status).toBe('PAUSED');
      expect(inboundRes.body.buffered).toBe(true);
      bufferedDeliveryIds.push(inboundRes.body.deliveryId);
    }

    // Verify zero webhooks leaked to downstream targetUrl while paused
    expect(env.sink.getRequests('/sink/inbound')).toHaveLength(0);
    const pausedDetail = await sdkClient.deliveries.get(bufferedDeliveryIds[0]!);
    expect(pausedDetail.status).toBe('PAUSED');

    // 4. Resume inbound source and verify worker drains all 3 buffered webhooks
    const resumeRes = await httpJson<ResumeInboundSourceResponse>(
      env.apiBaseUrl,
      `/v1/inbound-sources/${sourceId}/resume`,
      {
        method: 'POST',
        token: accessToken,
        workspaceId,
      },
    );
    expect(resumeRes.status).toBe(200);
    expect(resumeRes.body.source.isPaused).toBe(false);
    expect(resumeRes.body.resumedDeliveriesCount).toBe(3);

    const forwarded = await env.sink.waitForRequests('/sink/inbound', 3, 15_000);
    expect(forwarded).toHaveLength(3);

    for (const deliveryId of bufferedDeliveryIds) {
      const drained = await pollUntil(
        () => sdkClient.deliveries.get(deliveryId),
        (d) => d.status === 'DELIVERED',
        { description: `buffered inbound delivery ${deliveryId} to drain` },
      );
      expect(drained.status).toBe('DELIVERED');
    }
  });

  it('Flow 5: Streaming CSV bulk import, Cancel & Replay, Cursor pagination, Analytics Cache-Aside, and 429 Sliding-Window Rate Limiting', async () => {
    env.sink.clearRequests('/sink/outbound');

    // 1. Streaming CSV bulk upload (5 rows: 3 immediate + 1 duplicate idempotency_key + 1 future scheduled)
    const futureDeliverAt = new Date(Date.now() + 3_600_000).toISOString();
    const csvLines = [
      'event_name,payload,idempotency_key,deliver_at',
      'order.paid,"{""orderId"":""csv_1"",""amount"":110,""customer"":{""name"":""Grace""}}",idem_csv_1,',
      'order.paid,"{""orderId"":""csv_1_dup"",""amount"":110,""customer"":{""name"":""Grace""}}",idem_csv_1,',
      'order.paid,"{""orderId"":""csv_2"",""amount"":220,""customer"":{""name"":""Alan""}}",idem_csv_2,',
      'order.paid,"{""orderId"":""csv_3"",""amount"":330,""customer"":{""name"":""Edsger""}}",idem_csv_3,',
      `order.paid,"{""orderId"":""csv_future"",""amount"":440,""customer"":{""name"":""Barbara""}}",idem_csv_future,${futureDeliverAt}`,
    ];
    const csvBuffer = Buffer.from(csvLines.join('\n'), 'utf8');

    const bulkResult = await sdkClient.events.sendBulk(csvBuffer, { filename: 'orders.csv' });
    expect(bulkResult).toEqual({
      totalRows: 5,
      importedEvents: 4,
      createdDeliveries: 4,
      skippedDuplicates: 1,
      failedRows: 0,
      errors: [],
    });

    // Wait for the 3 immediate CSV deliveries to arrive at /sink/outbound
    await env.sink.waitForRequests('/sink/outbound', 3, 15_000);

    // 2. Locate the SCHEDULED delivery, Cancel it, and then Replay it for immediate execution
    const scheduledList = await sdkClient.deliveries.list({ status: 'SCHEDULED', limit: 10 });
    expect(scheduledList.data).toHaveLength(1);
    const scheduledDeliveryId = scheduledList.data[0]!.id;

    const cancelRes = await sdkClient.deliveries.cancel(scheduledDeliveryId);
    expect(cancelRes.status).toBe('CANCELED');
    expect(cancelRes.canceled).toBe(true);

    const afterCancel = await sdkClient.deliveries.get(scheduledDeliveryId);
    expect(afterCancel.status).toBe('CANCELED');

    const replayRes = await sdkClient.deliveries.replay(scheduledDeliveryId);
    expect(replayRes.status).toBe('PENDING');
    expect(replayRes.replayed).toBe(true);

    await env.sink.waitForRequests('/sink/outbound', 4, 15_000);
    const afterReplay = await pollUntil(
      () => sdkClient.deliveries.get(scheduledDeliveryId),
      (d) => d.status === 'DELIVERED',
      { description: 'replayed delivery to reach DELIVERED' },
    );
    expect(afterReplay.attemptCount).toBe(1);

    // Ensure all 9 deliveries across Flows 2–5 have settled as DELIVERED before analytics & pagination checks
    await pollUntil(
      () => sdkClient.deliveries.list({ limit: 50 }),
      (page) => page.data.length === 9 && page.data.every((item) => item.status === 'DELIVERED'),
      { description: 'all 9 workspace deliveries to settle as DELIVERED' },
    );

    // 3. Keyset cursor pagination across pages of limit=3
    const collectedIds: string[] = [];
    let cursor: string | undefined;
    let pageCount = 0;

    do {
      const page = await sdkClient.deliveries.list({ limit: 3, cursor });
      pageCount += 1;
      for (const item of page.data) {
        collectedIds.push(item.id);
      }
      cursor = page.hasMore && page.nextCursor !== null ? page.nextCursor : undefined;
    } while (cursor !== undefined);

    expect(pageCount).toBe(3);
    expect(collectedIds).toHaveLength(9);
    expect(new Set(collectedIds).size).toBe(9);

    // 4. Analytics summary Cache-Aside behavior (miss -> cached hit)
    const freshSummary = await sdkClient.analytics.summary('24h');
    expect(freshSummary.cached).toBe(false);
    expect(freshSummary.totalEvents).toBe(9);
    expect(freshSummary.totalDeliveries).toBe(9);
    expect(freshSummary.deliveriesByStatus.DELIVERED).toBe(9);
    expect(freshSummary.successRate).toBe(100);
    expect(freshSummary.avgDurationMs).toBeGreaterThanOrEqual(0);
    expect(freshSummary.p95DurationMs).toBeGreaterThanOrEqual(0);

    const cachedSummary = await sdkClient.analytics.summary('24h');
    expect(cachedSummary.cached).toBe(true);
    expect(cachedSummary.totalDeliveries).toBe(9);

    // 5. Sliding-window 429 rate limiting on the workspace quota (RATE_LIMIT_MAX = 15)
    let rateLimitError: KestrelApiError | null = null;
    for (let i = 0; i < 20; i += 1) {
      try {
        await sdkClient.events.send({
          event: 'quota.probe',
          payload: { attempt: i },
        });
      } catch (err: unknown) {
        if (err instanceof KestrelApiError && err.status === 429) {
          rateLimitError = err;
          break;
        }
        throw err;
      }
    }

    expect(rateLimitError).not.toBeNull();
    expect(rateLimitError?.status).toBe(429);
    expect(rateLimitError?.type).toBe('https://errors.kestrelmq.dev/too-many-requests');
    expect(rateLimitError?.retryAfterSec).not.toBeNull();
    expect(rateLimitError?.retryAfterSec).toBeGreaterThanOrEqual(1);

    // Verify raw HTTP rate-limit headers directly
    const raw429 = await httpJson<{ readonly status: number }>(env.apiBaseUrl, '/v1/events', {
      method: 'POST',
      token: apiKey,
      json: { event: 'quota.probe.raw', payload: {} },
    });
    expect(raw429.status).toBe(429);
    expect(raw429.headers.get('x-ratelimit-limit')).toBe('15');
    expect(raw429.headers.get('x-ratelimit-remaining')).toBe('0');
    expect(Number(raw429.headers.get('x-ratelimit-reset'))).toBeGreaterThanOrEqual(
      Math.floor(Date.now() / 1_000),
    );
    expect(Number(raw429.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
  });

  it('Flow 6: MCP Streamable HTTP (/mcp) -> API-key tenant isolation, endpoint 401/429, send_event -> worker delivery, inspect & resources', async () => {
    env.sink.clearRequests('/sink/mcp');

    // 1. Endpoint-level ApiKeyGuard: no key -> RFC 9457 401 before any JSON-RPC handling
    const unauthenticated = await postRawMcp(env.apiBaseUrl, '/mcp');
    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.headers.get('content-type')).toContain('application/problem+json');

    // 2. Mounted outside the v1 global prefix
    const prefixed = await postRawMcp(env.apiBaseUrl, '/v1/mcp', { 'X-API-Key': apiKey });
    expect(prefixed.status).toBe(404);

    // 3. Endpoint-level RateLimitGuard: the primary workspace quota was exhausted by Flow 5
    const throttled = await postRawMcp(env.apiBaseUrl, '/mcp', { Authorization: `Bearer ${apiKey}` });
    expect(throttled.status).toBe(429);
    expect(throttled.headers.get('content-type')).toContain('application/problem+json');

    // 4. Second workspace with its own key, integration and BYOT routing rule
    const workspaceRes = await httpJson<CreatedWorkspaceResponse>(env.apiBaseUrl, '/v1/workspaces', {
      method: 'POST',
      token: accessToken,
      json: { name: 'MCP E2E Workspace', slug: `mcp-e2e-${randomBytes(3).toString('hex')}` },
    });
    expect(workspaceRes.status).toBe(201);
    const mcpWorkspaceId = workspaceRes.body.id;

    const mcpKeyRes = await httpJson<CreatedApiKeyResponse>(
      env.apiBaseUrl,
      `/v1/workspaces/${mcpWorkspaceId}/api-keys`,
      { method: 'POST', token: accessToken, json: { name: 'MCP Agent Key' } },
    );
    expect(mcpKeyRes.status).toBe(201);
    const mcpApiKey = mcpKeyRes.body.apiKey;

    const mcpIntegrationRes = await httpJson<IntegrationResponse>(env.apiBaseUrl, '/v1/integrations', {
      method: 'POST',
      token: accessToken,
      workspaceId: mcpWorkspaceId,
      json: {
        name: 'MCP Sink Webhook',
        channel: 'WEBHOOK',
        provider: 'CUSTOM_WEBHOOK',
        credentials: { url: env.sink.urlFor('/sink/mcp') },
      },
    });
    expect(mcpIntegrationRes.status).toBe(201);

    const mcpRuleRes = await httpJson<RoutingRuleResponse>(env.apiBaseUrl, '/v1/rules', {
      method: 'POST',
      token: accessToken,
      workspaceId: mcpWorkspaceId,
      json: { eventName: 'mcp.order.paid', integrationId: mcpIntegrationRes.body.id },
    });
    expect(mcpRuleRes.status).toBe(201);

    // 5. Official MCP client over real Streamable HTTP
    const client = new Client({ name: 'kestrelmq-e2e', version: '0.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL('/mcp', env.apiBaseUrl), {
        requestInit: { headers: { Authorization: `Bearer ${mcpApiKey}` } },
      }),
    );

    try {
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name).sort()).toEqual([
        'get_analytics_summary',
        'inspect_delivery',
        'list_deliveries',
        'replay_delivery',
        'send_event',
        'toggle_inbound_source',
      ]);

      const sendResult = await client.callTool({
        name: 'send_event',
        arguments: {
          event: 'mcp.order.paid',
          payload: { orderId: 'mcp_1', amount: 42 },
          idempotencyKey: `mcp-${randomUUID()}`,
        },
      });
      expect(sendResult.isError).toBeFalsy();
      const sent = mcpJson<{ readonly workspaceId: string; readonly deliveryIds: readonly string[] }>(
        sendResult,
      );
      expect(sent.workspaceId).toBe(mcpWorkspaceId);
      expect(sent.deliveryIds).toHaveLength(1);
      const mcpDeliveryId = sent.deliveryIds[0] as string;

      // Worker (not the API process) performs the outbound call
      const received = await env.sink.waitForRequests('/sink/mcp', 1, 15_000);
      expect(received[0]?.rawBody).toContain('mcp_1');

      const delivered = await pollUntil(
        async () =>
          mcpJson<{ readonly status: string; readonly attempts: readonly unknown[] }>(
            await client.callTool({ name: 'inspect_delivery', arguments: { deliveryId: mcpDeliveryId } }),
          ),
        (delivery) => delivery.status === 'DELIVERED',
        { description: 'MCP delivery to reach DELIVERED' },
      );
      expect(delivered.attempts.length).toBeGreaterThanOrEqual(1);

      const listed = mcpJson<{ readonly data: ReadonlyArray<{ readonly id: string }> }>(
        await client.callTool({ name: 'list_deliveries', arguments: { limit: 10 } }),
      );
      expect(listed.data.map((delivery) => delivery.id)).toEqual([mcpDeliveryId]);

      // Cross-tenant: a delivery of the primary workspace is invisible to this key
      const foreignDelivery = await env.prisma.delivery.findFirstOrThrow({ where: { workspaceId } });
      const foreignResult = await client.callTool({
        name: 'inspect_delivery',
        arguments: { deliveryId: foreignDelivery.id },
      });
      expect(foreignResult.isError).toBe(true);
      expect(mcpText(foreignResult)).toMatch(/not found/i);

      // Client-supplied workspaceId is rejected by the strict input schema
      const injected = await client.callTool({
        name: 'get_analytics_summary',
        arguments: { workspaceId },
      });
      expect(injected.isError).toBe(true);

      const { contents } = await client.readResource({ uri: 'kestrelmq://templates' });
      const templatesBody = contents[0] !== undefined && 'text' in contents[0] ? contents[0].text : '';
      expect(JSON.parse(templatesBody)).toEqual([]);
    } finally {
      await client.close();
    }
  });

  it('Flow 7: Zero-downtime secret rotation (v1=<new>,v1=<old> -> expiry fallback -> immediate invalidation) and circuit breaker auto-pause -> manual resume -> counter reset', async () => {
    const { RedisService } = await import('../src/common/redis/redis.service.js');
    const redis = env.app.get(RedisService);

    const workspaceRes = await httpJson<CreatedWorkspaceResponse>(env.apiBaseUrl, '/v1/workspaces', {
      method: 'POST',
      token: accessToken,
      json: { name: 'Rotation & Breaker Workspace', slug: `rot-cb-${randomBytes(3).toString('hex')}` },
    });
    expect(workspaceRes.status).toBe(201);
    const wsId = workspaceRes.body.id;
    const secretV0 = workspaceRes.body.webhookSigningSecret;

    const keyRes = await httpJson<CreatedApiKeyResponse>(
      env.apiBaseUrl,
      `/v1/workspaces/${wsId}/api-keys`,
      { method: 'POST', token: accessToken, json: { name: 'Flow 7 Key' } },
    );
    expect(keyRes.status).toBe(201);
    const flowKey = keyRes.body.apiKey;

    const createIntegration = async (name: string, path: string, eventName: string) => {
      const integrationRes = await httpJson<IntegrationResponse>(env.apiBaseUrl, '/v1/integrations', {
        method: 'POST',
        token: accessToken,
        workspaceId: wsId,
        json: {
          name,
          channel: 'WEBHOOK',
          provider: 'CUSTOM_WEBHOOK',
          credentials: { url: env.sink.urlFor(path) },
        },
      });
      expect(integrationRes.status).toBe(201);
      const ruleRes = await httpJson<RoutingRuleResponse>(env.apiBaseUrl, '/v1/rules', {
        method: 'POST',
        token: accessToken,
        workspaceId: wsId,
        json: { eventName, integrationId: integrationRes.body.id },
      });
      expect(ruleRes.status).toBe(201);
      return integrationRes.body.id;
    };
    const sendEvent = async (event: string) => {
      const res = await httpJson<{ readonly deliveryIds: readonly string[] }>(env.apiBaseUrl, '/v1/events', {
        method: 'POST',
        token: flowKey,
        json: { event, payload: { n: randomUUID() } },
      });
      expect(res.status).toBe(202);
      return res.body.deliveryIds[0]!;
    };
    const signatures = (req: { headers: Record<string, string | string[] | undefined>; rawBody: string }) => ({
      header: req.headers['x-kestrelmq-signature'] as string,
      expected: (...secrets: string[]) =>
        secrets
          .map((secret) =>
            computeExpectedKestrelSignature(req.headers['x-kestrelmq-timestamp'] as string, req.rawBody, secret),
          )
          .join(','),
    });

    // --- A. Secret rotation grace window ---
    env.sink.clearRequests('/sink/rotation');
    await createIntegration('Rotation Sink', '/sink/rotation', 'rotation.check');

    const rotateRes = await httpJson<RotatedWebhookSecretResponse>(
      env.apiBaseUrl,
      `/v1/workspaces/${wsId}/rotate-secret`,
      { method: 'POST', token: accessToken, json: {} },
    );
    expect(rotateRes.status).toBe(200);
    const secretV1 = rotateRes.body.webhookSigningSecret;
    const graceMs = new Date(rotateRes.body.previousSigningSecretExpiresAt as unknown as string).getTime() - Date.now();
    expect(graceMs).toBeGreaterThan(23 * 3_600_000);
    expect(graceMs).toBeLessThanOrEqual(24 * 3_600_000);

    const storedWs = await env.prisma.workspace.findUniqueOrThrow({ where: { id: wsId } });
    expect(storedWs.previousSigningSecretEncrypted).not.toBeNull();
    expect(storedWs.previousSigningSecretEncrypted).not.toContain(secretV0);

    await sendEvent('rotation.check');
    let received = await env.sink.waitForRequests('/sink/rotation', 1, 15_000);
    let sig = signatures(received[0]!);
    expect(sig.header).toMatch(/^v1=[0-9a-f]{64},v1=[0-9a-f]{64}$/);
    expect(sig.header).toBe(sig.expected(secretV1, secretV0));

    // 24h later: previous secret expired -> lazy expiry falls back to a single v1=<new>
    await env.prisma.workspace.update({
      where: { id: wsId },
      data: { previousSigningSecretExpiresAt: new Date(Date.now() - 1_000) },
    });
    await sendEvent('rotation.check');
    received = await env.sink.waitForRequests('/sink/rotation', 2, 15_000);
    sig = signatures(received[1]!);
    expect(sig.header).toMatch(/^v1=[0-9a-f]{64}$/);
    expect(sig.header).toBe(sig.expected(secretV1));

    // Immediate invalidation: gracePeriodHours=0 stores no previous secret
    const hardRotate = await httpJson<RotatedWebhookSecretResponse>(
      env.apiBaseUrl,
      `/v1/workspaces/${wsId}/rotate-secret`,
      { method: 'POST', token: accessToken, json: { gracePeriodHours: 0 } },
    );
    expect(hardRotate.status).toBe(200);
    expect(hardRotate.body.previousSigningSecretExpiresAt).toBeNull();
    const hardStored = await env.prisma.workspace.findUniqueOrThrow({ where: { id: wsId } });
    expect(hardStored.previousSigningSecretEncrypted).toBeNull();
    await sendEvent('rotation.check');
    received = await env.sink.waitForRequests('/sink/rotation', 3, 15_000);
    sig = signatures(received[2]!);
    expect(sig.header).toBe(sig.expected(hardRotate.body.webhookSigningSecret));

    const invalidGrace = await httpJson<unknown>(env.apiBaseUrl, `/v1/workspaces/${wsId}/rotate-secret`, {
      method: 'POST',
      token: accessToken,
      json: { gracePeriodHours: 100_000 },
    });
    expect(invalidGrace.status).toBe(400);

    // --- B. Circuit breaker (CIRCUIT_BREAKER_THRESHOLD=3 in the E2E harness) ---
    env.sink.clearRequests('/sink/breaker');
    env.sink.setDefaultResponse('/sink/breaker', { statusCode: 503, body: '{"error":"down"}' });
    const breakerIntegrationId = await createIntegration('Breaker Sink', '/sink/breaker', 'breaker.check');
    const counterKey = `kmq:cb:failures:${breakerIntegrationId}`;

    const failingDeliveryId = await sendEvent('breaker.check');
    const paused = await pollUntil(
      () => env.prisma.integration.findUniqueOrThrow({ where: { id: breakerIntegrationId } }),
      (integration) => !integration.isActive,
      { timeoutMs: 20_000, description: 'circuit breaker to auto-pause the integration' },
    );
    expect(paused.pausedAt).not.toBeNull();
    expect(paused.pausedReason).toContain('3 consecutive delivery failures');
    expect(env.sink.getRequests('/sink/breaker')).toHaveLength(3);
    expect(await redis.get(counterKey)).toBeNull();

    // The in-flight delivery's next attempt hits the paused integration and fails terminally (no more sink traffic)
    await pollUntil(
      () => env.prisma.delivery.findUniqueOrThrow({ where: { id: failingDeliveryId } }),
      (delivery) => delivery.status === 'FAILED',
      { timeoutMs: 20_000, description: 'delivery to fail once the integration is paused' },
    );
    expect(env.sink.getRequests('/sink/breaker')).toHaveLength(3);

    // Manual resume clears the pause marker and the failure counter
    const resumed = await httpJson<IntegrationResponse>(
      env.apiBaseUrl,
      `/v1/integrations/${breakerIntegrationId}`,
      { method: 'PATCH', token: accessToken, workspaceId: wsId, json: { isActive: true } },
    );
    expect(resumed.status).toBe(200);
    expect(resumed.body.isActive).toBe(true);
    expect(resumed.body.pausedAt).toBeNull();
    expect(resumed.body.pausedReason).toBeNull();
    expect(await redis.get(counterKey)).toBeNull();

    // Two failures then a 2xx: the success resets the consecutive counter to zero
    env.sink.clearRequests('/sink/breaker');
    env.sink.enqueueResponses('/sink/breaker', [
      { statusCode: 503 },
      { statusCode: 503 },
      { statusCode: 200, body: '{"ok":true}' },
    ]);
    const recoveringDeliveryId = await sendEvent('breaker.check');
    await pollUntil(
      () => env.prisma.delivery.findUniqueOrThrow({ where: { id: recoveringDeliveryId } }),
      (delivery) => delivery.status === 'DELIVERED',
      { timeoutMs: 20_000, description: 'delivery to recover after two failures' },
    );
    expect(await redis.get(counterKey)).toBeNull();
    const stillActive = await env.prisma.integration.findUniqueOrThrow({
      where: { id: breakerIntegrationId },
    });
    expect(stillActive.isActive).toBe(true);
  });

  it('Flow 8: API key lifecycle create -> use (warm cache) -> revoke -> immediate 401 on /v1/events and /mcp; delete purges too; sole OWNER demotion/removal -> 403', async () => {
    const { RedisService } = await import('../src/common/redis/redis.service.js');
    const { apiKeyCacheKey } = await import('../src/common/guards/api-key.guard.js');
    const redis = env.app.get(RedisService);

    const workspaceRes = await httpJson<CreatedWorkspaceResponse>(env.apiBaseUrl, '/v1/workspaces', {
      method: 'POST',
      token: accessToken,
      json: { name: 'Key Lifecycle Workspace', slug: `key-life-${randomBytes(3).toString('hex')}` },
    });
    expect(workspaceRes.status).toBe(201);
    const wsId = workspaceRes.body.id;

    const createKey = async (name: string): Promise<CreatedApiKeyResponse> => {
      const res = await httpJson<CreatedApiKeyResponse>(env.apiBaseUrl, `/v1/workspaces/${wsId}/api-keys`, {
        method: 'POST',
        token: accessToken,
        json: { name },
      });
      expect(res.status).toBe(201);
      return res.body;
    };
    const postEvent = async (key: string): Promise<number> =>
      (
        await httpJson<unknown>(env.apiBaseUrl, '/v1/events', {
          method: 'POST',
          token: key,
          json: { event: 'key.lifecycle', payload: { n: randomUUID() } },
        })
      ).status;
    const postMcp = async (key: string): Promise<number> =>
      (await postRawMcp(env.apiBaseUrl, '/mcp', { Authorization: `Bearer ${key}` })).status;
    const cacheKeyOf = (key: string, hash: string): string => {
      expect(key.startsWith('kmq_live_')).toBe(true);
      return apiKeyCacheKey(hash);
    };

    // revoke path
    const revocable = await createKey('Revocable');
    const revocableHash = (await env.prisma.apiKey.findUniqueOrThrow({ where: { id: revocable.id } })).keyHash;
    const revocableCache = cacheKeyOf(revocable.apiKey, revocableHash);

    expect(await postEvent(revocable.apiKey)).toBe(202);
    expect(await postMcp(revocable.apiKey)).toBe(200);
    expect(await redis.get(revocableCache)).not.toBeNull();

    const revoked = await httpJson<undefined>(
      env.apiBaseUrl,
      `/v1/workspaces/${wsId}/api-keys/${revocable.id}/revoke`,
      { method: 'POST', token: accessToken },
    );
    expect(revoked.status).toBe(204);
    expect(await redis.get(revocableCache)).toBeNull();
    expect(await postEvent(revocable.apiKey)).toBe(401);
    expect(await postMcp(revocable.apiKey)).toBe(401);
    expect((await postRawMcp(env.apiBaseUrl, '/mcp', { 'X-API-Key': revocable.apiKey })).status).toBe(401);

    // delete path
    const deletable = await createKey('Deletable');
    const deletableHash = (await env.prisma.apiKey.findUniqueOrThrow({ where: { id: deletable.id } })).keyHash;
    expect(await postEvent(deletable.apiKey)).toBe(202);
    expect(await postMcp(deletable.apiKey)).toBe(200);
    const deleted = await httpJson<undefined>(env.apiBaseUrl, `/v1/workspaces/${wsId}/api-keys/${deletable.id}`, {
      method: 'DELETE',
      token: accessToken,
    });
    expect(deleted.status).toBe(204);
    expect(await redis.get(apiKeyCacheKey(deletableHash))).toBeNull();
    expect(await postEvent(deletable.apiKey)).toBe(401);
    expect(await postMcp(deletable.apiKey)).toBe(401);

    // member listing exposes real membership UUIDs
    const listed = await httpJson<ReadonlyArray<{ readonly id: string; readonly userId: string; readonly role: string; readonly email: string }>>(
      env.apiBaseUrl,
      `/v1/workspaces/${wsId}/members`,
      { method: 'GET', token: accessToken },
    );
    expect(listed.status).toBe(200);
    const listedOwner = listed.body.find((m) => m.role === 'OWNER');
    expect(listedOwner?.id).toMatch(/^[0-9a-f-]{36}$/);
    expect((await env.prisma.workspaceMember.findUniqueOrThrow({ where: { id: listedOwner!.id } })).userId).toBe(listedOwner!.userId);
    const unauth = await httpJson(env.apiBaseUrl, `/v1/workspaces/${wsId}/members`, { method: 'GET' });
    expect(unauth.status).toBe(401);

    // sole OWNER guard
    const ownerMember = await env.prisma.workspaceMember.findFirstOrThrow({
      where: { workspaceId: wsId, role: 'OWNER' },
    });
    const demote = await httpJson<{ readonly code?: string }>(
      env.apiBaseUrl,
      `/v1/workspaces/${wsId}/members/${ownerMember.id}`,
      { method: 'PATCH', token: accessToken, json: { role: 'ADMIN' } },
    );
    expect(demote.status).toBe(403);
    expect(demote.body.code).toBe('SOLE_OWNER_DEMOTION_FORBIDDEN');

    const remove = await httpJson<{ readonly code?: string }>(
      env.apiBaseUrl,
      `/v1/workspaces/${wsId}/members/${ownerMember.id}`,
      { method: 'DELETE', token: accessToken },
    );
    expect(remove.status).toBe(403);
    expect(remove.body.code).toBe('SOLE_OWNER_DEMOTION_FORBIDDEN');

    const stillOwner = await env.prisma.workspaceMember.findUniqueOrThrow({ where: { id: ownerMember.id } });
    expect(stillOwner.role).toBe('OWNER');

    // DB-level guard: direct SQL (bypassing the API) is rejected too
    await expect(
      env.prisma.$executeRaw`UPDATE workspace_members SET role = 'ADMIN' WHERE id = ${ownerMember.id}::uuid`,
    ).rejects.toThrow(/SOLE_OWNER_DEMOTION_FORBIDDEN/);
    await expect(
      env.prisma.$executeRaw`DELETE FROM workspace_members WHERE id = ${ownerMember.id}::uuid`,
    ).rejects.toThrow(/SOLE_OWNER_DEMOTION_FORBIDDEN/);
    expect((await env.prisma.workspaceMember.findUniqueOrThrow({ where: { id: ownerMember.id } })).role).toBe('OWNER');

    // with a second OWNER present, demotion is allowed
    const extra = await env.prisma.user.create({
      data: { email: `second-owner-${Date.now()}@example.com`, passwordHash: 'x', fullName: 'Second Owner' },
    });
    await env.prisma.workspaceMember.create({
      data: { workspaceId: wsId, userId: extra.id, role: 'OWNER' },
    });
    await env.prisma.$executeRaw`UPDATE workspace_members SET role = 'ADMIN' WHERE id = ${ownerMember.id}::uuid`;
  });

  it('Flow 9: Internal Admin API (/internal/workspaces) -> provisioned key ingests -> suspension returns 402 WORKSPACE_SUSPENDED (Redis-cached) -> resume -> metrics -> delete; health probes', async () => {
    const { RedisService } = await import('../src/common/redis/redis.service.js');
    const { workspaceStateKey } = await import('../src/common/workspace/workspace-state.service.js');
    const redis = env.app.get(RedisService);
    const admin = { 'x-internal-secret': E2E_CORE_ADMIN_SECRET };

    // health probes live outside /v1
    expect((await httpJson<{ status: string }>(env.apiBaseUrl, '/health/live')).status).toBe(200);
    const ready = await httpJson<{ checks: { postgres: string; redis: string } }>(env.apiBaseUrl, '/health/ready');
    expect(ready.status).toBe(200);
    expect(ready.body.checks).toEqual({ postgres: 'up', redis: 'up' });

    // auth: missing or wrong secret -> 401
    const body = { externalRef: `org_${randomBytes(4).toString('hex')}`, name: 'Cloud Tenant' };
    expect((await httpJson<unknown>(env.apiBaseUrl, '/internal/workspaces', { method: 'POST', json: body })).status).toBe(401);
    expect(
      (
        await httpJson<unknown>(env.apiBaseUrl, '/internal/workspaces', {
          method: 'POST',
          json: body,
          headers: { 'x-internal-secret': 'wrong' },
        })
      ).status,
    ).toBe(401);

    // create
    const created = await httpJson<{
      coreWorkspaceId: string;
      externalRef: string;
      apiKey: string;
      createdAt: string;
    }>(env.apiBaseUrl, '/internal/workspaces', { method: 'POST', json: body, headers: admin });
    expect(created.status).toBe(201);
    expect(created.body.externalRef).toBe(body.externalRef);
    const coreWorkspaceId = created.body.coreWorkspaceId;
    const key = created.body.apiKey;
    expect(JSON.parse((await redis.get(workspaceStateKey(coreWorkspaceId))) ?? 'null')).toEqual({
      isSuspended: false,
      suspendedReason: null,
    });

    // duplicate externalRef -> 409
    expect(
      (await httpJson<unknown>(env.apiBaseUrl, '/internal/workspaces', { method: 'POST', json: body, headers: admin })).status,
    ).toBe(409);

    const ingest = async (): Promise<JsonHttpResult<{ code?: string; message?: string; reason?: string | null }>> =>
      httpJson(env.apiBaseUrl, '/v1/events', {
        method: 'POST',
        token: key,
        json: { event: 'cloud.probe', payload: { n: randomUUID() } },
      });

    expect((await ingest()).status).toBe(202);

    // suspend -> immediate 402 served from the Redis cache
    const suspended = await httpJson<{ isSuspended: boolean; suspendedReason: string | null }>(
      env.apiBaseUrl,
      `/internal/workspaces/${coreWorkspaceId}/status`,
      { method: 'PATCH', json: { isSuspended: true, reason: 'Payment overdue' }, headers: admin },
    );
    expect(suspended.status).toBe(200);
    expect(suspended.body).toMatchObject({ isSuspended: true, suspendedReason: 'Payment overdue' });

    const blocked = await ingest();
    expect(blocked.status).toBe(402);
    expect(blocked.body).toMatchObject({
      code: 'WORKSPACE_SUSPENDED',
      message: 'Workspace ingestion is suspended',
      reason: 'Payment overdue',
    });

    // cache miss falls back to PostgreSQL and still enforces
    await redis.del(workspaceStateKey(coreWorkspaceId));
    expect((await ingest()).status).toBe(402);
    expect(JSON.parse((await redis.get(workspaceStateKey(coreWorkspaceId))) ?? 'null')).toMatchObject({
      isSuspended: true,
    });

    // resume
    expect(
      (
        await httpJson<unknown>(env.apiBaseUrl, `/internal/workspaces/${coreWorkspaceId}/status`, {
          method: 'PATCH',
          json: { isSuspended: false },
          headers: admin,
        })
      ).status,
    ).toBe(200);
    expect((await ingest()).status).toBe(202);

    // metrics
    const metrics = await httpJson<{
      coreWorkspaceId: string;
      totalDeliveriesCurrentMonth: number;
      failedDeliveriesCurrentMonth: number;
      activeEndpoints: number;
    }>(env.apiBaseUrl, `/internal/workspaces/${coreWorkspaceId}/metrics`, { headers: admin });
    expect(metrics.status).toBe(200);
    expect(metrics.body).toEqual({
      coreWorkspaceId,
      totalDeliveriesCurrentMonth: 0,
      failedDeliveriesCurrentMonth: 0,
      activeEndpoints: 0,
    });

    // delete: row, state cache and key auth cache are gone; the key stops working at once
    expect(
      (await httpJson<unknown>(env.apiBaseUrl, `/internal/workspaces/${coreWorkspaceId}`, { method: 'DELETE', headers: admin })).status,
    ).toBe(204);
    expect(await env.prisma.workspace.findUnique({ where: { id: coreWorkspaceId } })).toBeNull();
    expect(await redis.get(workspaceStateKey(coreWorkspaceId))).toBeNull();
    expect((await ingest()).status).toBe(401);
    expect(
      (await httpJson<unknown>(env.apiBaseUrl, `/internal/workspaces/${coreWorkspaceId}/metrics`, { headers: admin })).status,
    ).toBe(404);
  });

  it('Flow 10: plan-driven retention and outbox recovery of stranded deliveries against real PostgreSQL', async () => {
    const { OutboxSweeperProcessor } = await import('../src/modules/worker/outbox-sweeper.processor.js');
    const { RetentionProcessor } = await import('../src/modules/worker/retention.processor.js');
    const admin = { 'x-internal-secret': E2E_CORE_ADMIN_SECRET };

    const provision = async (): Promise<string> => {
      const created = await httpJson<{ coreWorkspaceId: string }>(env.apiBaseUrl, '/internal/workspaces', {
        method: 'POST',
        json: { externalRef: `org_${randomUUID()}`, name: 'Retention Tenant' },
        headers: admin,
      });
      return created.body.coreWorkspaceId;
    };
    const freeId = await provision();
    const proId = await provision();
    const patched = await httpJson<{ retentionDays: number }>(
      env.apiBaseUrl,
      `/internal/workspaces/${proId}/plan`,
      { method: 'PATCH', json: { plan: 'PRO' }, headers: admin },
    );
    expect(patched.body.retentionDays).toBe(30);
    expect((await env.prisma.workspace.findUniqueOrThrow({ where: { id: freeId } })).retentionDays).toBe(7);

    const strand = async (workspaceId: string, status: 'PENDING' | 'SCHEDULED' | 'RETRYING' | 'PROCESSING') => {
      const event = await env.prisma.event.create({
        data: {
          workspaceId,
          eventName: 'stranded.probe',
          recipient: {},
          payload: {},
          direction: 'OUTBOUND',
          ...(status === 'SCHEDULED' ? { scheduledFor: new Date() } : {}),
        },
      });
      const delivery = await env.prisma.delivery.create({
        data: {
          workspaceId,
          eventId: event.id,
          status,
          ...(status === 'RETRYING' ? { nextRetryAt: new Date() } : {}),
        },
      });
      return delivery.id;
    };
    const ids = [
      await strand(freeId, 'PENDING'),
      await strand(freeId, 'SCHEDULED'),
      await strand(proId, 'RETRYING'),
      await strand(proId, 'PROCESSING'),
    ];

    await env.workerContext
      .get(OutboxSweeperProcessor)
      .process({ data: { nowMs: Date.now() + 10 * 60_000 } } as never);

    // No integration is attached, so each recovered job is claimed once and fails terminally.
    await pollUntil(
      () => env.prisma.delivery.findMany({ where: { id: { in: ids } }, include: { attempts: true } }),
      (rows) => rows.every((row) => row.status === 'FAILED' && row.attempts.length === 1),
      { description: 'stranded deliveries recovered' },
    );

    await env.workerContext
      .get(RetentionProcessor)
      .process({ data: { nowMs: Date.now() + 8 * 86_400_000 } } as never);

    expect(await env.prisma.delivery.count({ where: { workspaceId: freeId } })).toBe(0);
    expect(await env.prisma.delivery.count({ where: { workspaceId: proId } })).toBe(2);
  });

  it('Flow 11: dead-lettered deliveries send one signed, debounced alert to the saved webhook', async () => {
    const admin = { 'x-internal-secret': E2E_CORE_ADMIN_SECRET };
    const created = await httpJson<{ coreWorkspaceId: string }>(env.apiBaseUrl, '/internal/workspaces', {
      method: 'POST',
      json: { externalRef: `org_${randomUUID()}`, name: 'Alert Tenant' },
      headers: admin,
    });
    const id = created.body.coreWorkspaceId;
    env.sink.clearRequests('/sink/alerts');

    const saved = await httpJson<{ alertWebhookUrl: string }>(env.apiBaseUrl, `/internal/workspaces/${id}`, {
      method: 'PATCH',
      json: { alertWebhookUrl: env.sink.urlFor('/sink/alerts') },
      headers: admin,
    });
    expect(saved.status).toBe(200);

    // Two deliveries with no integration fail terminally; the same event name alerts once.
    const { OutboxSweeperProcessor } = await import('../src/modules/worker/outbox-sweeper.processor.js');
    const ids: string[] = [];
    for (let i = 0; i < 2; i += 1) {
      const event = await env.prisma.event.create({
        data: { workspaceId: id, eventName: 'alert.probe', direction: 'OUTBOUND', payload: {}, recipient: {} },
      });
      const delivery = await env.prisma.delivery.create({
        data: { workspaceId: id, eventId: event.id, status: 'PENDING' },
      });
      ids.push(delivery.id);
    }
    await env.workerContext
      .get(OutboxSweeperProcessor)
      .process({ data: { nowMs: Date.now() + 10 * 60_000 } } as never);
    await pollUntil(
      () => env.prisma.delivery.findMany({ where: { id: { in: ids } } }),
      (rows) => rows.every((row) => row.status === 'FAILED'),
      { description: 'deliveries dead-lettered' },
    );

    await env.sink.waitForRequests('/sink/alerts', 1);
    await new Promise((resolve) => setTimeout(resolve, 500));
    const requests = env.sink.getRequests('/sink/alerts');
    expect(requests).toHaveLength(1);
    expect(requests[0]?.parsedJson).toMatchObject({
      type: 'dlq.threshold',
      workspaceId: id,
      eventName: 'alert.probe',
    });
    expect(requests[0]?.headers['x-kestrelmq-signature']).toMatch(/^v1=/);
  });

  it('Flow 12: Echo Sandbox sink modes, signature verification, tenant isolation and triggeredBy attribution', async () => {
    const workspaceRes = await httpJson<CreatedWorkspaceResponse>(env.apiBaseUrl, '/v1/workspaces', {
      method: 'POST',
      token: accessToken,
      json: { name: 'Sandbox E2E', slug: `sandbox-e2e-${randomBytes(3).toString('hex')}` },
    });
    const id = workspaceRes.body.id;
    const key = (
      await httpJson<CreatedApiKeyResponse>(env.apiBaseUrl, `/v1/workspaces/${id}/api-keys`, {
        method: 'POST',
        token: accessToken,
        json: { name: 'Sandbox Key' },
      })
    ).body.apiKey;
    const sinkUrl = `${env.apiBaseUrl}/v1/sandbox/sink/${id}`;

    for (const [suffix, status] of [['', 200], ['/200', 200], ['/500', 500], ['/429', 429], ['/bogus', 400]] as const) {
      const res = await fetch(`${sinkUrl}${suffix}`, { method: 'PUT', headers: { authorization: 'Bearer leak-me' } });
      expect(res.status, suffix).toBe(status);
      expect(await res.text()).not.toContain('leak-me');
    }
    // The `:mode` route must not shadow the authenticated management routes.
    expect((await fetch(`${sinkUrl}/config`)).status).toBe(401);
    expect((await fetch(`${sinkUrl}/requests`)).status).toBe(401);

    const integration = await httpJson<IntegrationResponse>(env.apiBaseUrl, '/v1/integrations', {
      method: 'POST',
      token: accessToken,
      workspaceId: id,
      json: { name: 'Echo Sandbox', channel: 'WEBHOOK', provider: 'CUSTOM_WEBHOOK', credentials: { url: sinkUrl } },
    });
    await httpJson(env.apiBaseUrl, '/v1/rules', {
      method: 'POST',
      token: accessToken,
      workspaceId: id,
      json: { eventName: 'sandbox.ping', integrationId: integration.body.id },
    });

    const sent = await httpJson<{ readonly deliveryIds: readonly string[] }>(env.apiBaseUrl, '/v1/events', {
      method: 'POST',
      headers: { 'x-api-key': key },
      json: { event: 'sandbox.ping', payload: { n: 1 } },
    });
    const deliveryId = sent.body.deliveryIds[0] as string;
    const delivered = await pollUntil(
      () => env.prisma.delivery.findUniqueOrThrow({ where: { id: deliveryId }, include: { attempts: true, event: true } }),
      (row) => row.status === 'DELIVERED',
      { description: 'sandbox delivery' },
    );
    expect(delivered.triggeredBy).toBe('api');
    expect(delivered.event.triggeredBy).toBe('api');
    expect(JSON.parse(delivered.attempts[0]?.responseBody ?? '{}')).toMatchObject({ signatureValid: true });
    expect(delivered.attempts[0]?.requestPayload).toMatchObject({
      signedRequest: { rawBodyRedacted: false, headers: { 'x-kestrelmq-signature': expect.stringMatching(/^v1=/) } },
    });

    const replayed = await httpJson(env.apiBaseUrl, `/v1/deliveries/${deliveryId}/replay`, {
      method: 'POST',
      token: accessToken,
      workspaceId: id,
    });
    expect(replayed.status).toBe(200);
    expect((await env.prisma.delivery.findUniqueOrThrow({ where: { id: deliveryId } })).triggeredBy).toBe('dashboard');

    const client = new Client({ name: 'kestrelmq-e2e', version: '0.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL('/mcp', env.apiBaseUrl), {
        requestInit: { headers: { Authorization: `Bearer ${key}` } },
      }),
    );
    try {
      const result = await client.callTool({ name: 'send_event', arguments: { event: 'sandbox.ping', payload: {} } });
      const { eventId } = mcpJson<{ readonly eventId: string }>(result);
      expect((await env.prisma.event.findUniqueOrThrow({ where: { id: eventId } })).triggeredBy).toBe('mcp');

      for (const uri of ['kestrelmq://integrations', 'kestrelmq://routing-rules']) {
        const { contents } = await client.readResource({ uri });
        const text = contents[0] !== undefined && 'text' in contents[0] ? contents[0].text : '';
        expect(JSON.parse(text)).toHaveLength(1);
        expect(text).not.toMatch(/whsec_|encryptedCredentials|authTag|sandbox\/sink/);
      }
    } finally {
      await client.close();
    }
  });

  it('Flow 13 (KAN-9): Routing rule JsonLogic content filters, missing-field relational safety, Slack/Telegram JSON payloadTransforms, and VIEWER RBAC', async () => {
    env.sink.clearRequests('/sink/slack-vip');
    env.sink.clearRequests('/sink/tg-budget');

    const wsRes = await httpJson<CreatedWorkspaceResponse>(env.apiBaseUrl, '/v1/workspaces', {
      method: 'POST',
      token: accessToken,
      json: {
        name: 'KAN-9 Filters & Transforms',
        slug: `kan9-e2e-${randomBytes(3).toString('hex')}`,
      },
    });
    expect(wsRes.status).toBe(201);
    const kan9WorkspaceId = wsRes.body.id;
    const kan9SigningSecret = wsRes.body.webhookSigningSecret;

    const kan9KeyRes = await httpJson<CreatedApiKeyResponse>(
      env.apiBaseUrl,
      `/v1/workspaces/${kan9WorkspaceId}/api-keys`,
      {
        method: 'POST',
        token: accessToken,
        json: { name: 'KAN-9 Ingestion Key' },
      },
    );
    expect(kan9KeyRes.status).toBe(201);
    const kan9ApiKey = kan9KeyRes.body.apiKey;

    // Register a VIEWER member and verify read-only RBAC on /v1/rules
    const viewerPassword = `Kestrel!${randomBytes(10).toString('hex')}`;
    const viewerEmail = `viewer-${randomBytes(4).toString('hex')}@kestrelmq.dev`;
    const viewerReg = await httpJson<AuthTokenResponse>(env.apiBaseUrl, '/v1/auth/register', {
      method: 'POST',
      json: { email: viewerEmail, password: viewerPassword, fullName: 'Read Only Viewer' },
    });
    expect(viewerReg.status).toBe(201);
    const viewerToken = viewerReg.body.accessToken;

    const addViewer = await httpJson<unknown>(
      env.apiBaseUrl,
      `/v1/workspaces/${kan9WorkspaceId}/members`,
      {
        method: 'POST',
        token: accessToken,
        json: { email: viewerEmail, role: 'VIEWER' },
      },
    );
    expect(addViewer.status).toBe(201);

    const slackIntRes = await httpJson<IntegrationResponse>(env.apiBaseUrl, '/v1/integrations', {
      method: 'POST',
      token: accessToken,
      workspaceId: kan9WorkspaceId,
      json: {
        name: 'Slack Incoming Webhook Sink',
        channel: 'WEBHOOK',
        provider: 'CUSTOM_WEBHOOK',
        credentials: { url: env.sink.urlFor('/sink/slack-vip') },
      },
    });
    expect(slackIntRes.status).toBe(201);

    const tgWebhookIntRes = await httpJson<IntegrationResponse>(
      env.apiBaseUrl,
      '/v1/integrations',
      {
        method: 'POST',
        token: accessToken,
        workspaceId: kan9WorkspaceId,
        json: {
          name: 'Telegram Bot API Webhook Sink',
          channel: 'WEBHOOK',
          provider: 'CUSTOM_WEBHOOK',
          credentials: { url: env.sink.urlFor('/sink/tg-budget') },
        },
      },
    );
    expect(tgWebhookIntRes.status).toBe(201);

    // 1. Reject invalid JsonLogic AST, prototype-pollution path, and malformed Handlebars with 400 problem+json
    for (const badBody of [
      {
        eventName: 'checkout.completed',
        integrationId: slackIntRes.body.id,
        condition: { log: ['forbidden-op'] },
      },
      {
        eventName: 'checkout.completed',
        integrationId: slackIntRes.body.id,
        condition: { '==': [{ var: '__proto__.polluted' }, true] },
      },
      {
        eventName: 'checkout.completed',
        integrationId: slackIntRes.body.id,
        payloadTransform: '{"text":"{{#if payload.vip}}unclosed"}',
      },
    ]) {
      const badRes = await httpJson<{ readonly status: number }>(env.apiBaseUrl, '/v1/rules', {
        method: 'POST',
        token: accessToken,
        workspaceId: kan9WorkspaceId,
        json: badBody,
      });
      expect(badRes.status).toBe(400);
      expect(badRes.headers.get('content-type')).toContain('application/problem+json');
    }

    // VIEWER cannot create rules (403)
    const viewerCreate = await httpJson<{ readonly status: number }>(env.apiBaseUrl, '/v1/rules', {
      method: 'POST',
      token: viewerToken,
      workspaceId: kan9WorkspaceId,
      json: {
        eventName: 'checkout.completed',
        integrationId: slackIntRes.body.id,
      },
    });
    expect(viewerCreate.status).toBe(403);

    // 2. Create VIP Slack Block Kit rule (amount >= 500 AND tier in [PRO, ENTERPRISE])
    const vipRuleRes = await httpJson<RoutingRuleResponse>(env.apiBaseUrl, '/v1/rules', {
      method: 'POST',
      token: accessToken,
      workspaceId: kan9WorkspaceId,
      json: {
        eventName: 'checkout.completed',
        integrationId: slackIntRes.body.id,
        condition: {
          and: [
            { '>=': [{ var: 'payload.amount' }, 500] },
            { in: [{ var: 'payload.tier' }, ['PRO', 'ENTERPRISE']] },
          ],
        },
        payloadTransform: `{
          "channel": "{{default recipient.slackChannel '#sales'}}",
          "text": "[{{event}}] {{payload.orderId}} by {{default payload.customer.name 'Guest'}}",
          "eventId": "{{eventId}}",
          "note": "{{payload.note}}",
          "amount": {{payload.amount}},
          "discount": {{payload.discount}},
          "items": {{{json payload.items}}}
        }`,
      },
    });
    expect(vipRuleRes.status).toBe(201);
    expect(vipRuleRes.body.condition).toEqual({
      and: [
        { '>=': [{ var: 'payload.amount' }, 500] },
        { in: [{ var: 'payload.tier' }, ['PRO', 'ENTERPRISE']] },
      ],
    });
    expect(vipRuleRes.body.payloadTransform).toContain('{{payload.orderId}}');

    // Create Budget Telegram Bot API JSON rule (amount < 100)
    const budgetRuleRes = await httpJson<RoutingRuleResponse>(env.apiBaseUrl, '/v1/rules', {
      method: 'POST',
      token: accessToken,
      workspaceId: kan9WorkspaceId,
      json: {
        eventName: 'checkout.completed',
        integrationId: tgWebhookIntRes.body.id,
        condition: { '<': [{ var: 'payload.amount' }, 100] },
        payloadTransform:
          '{"chat_id":"{{default recipient.telegramChatId \'-100777\'}}","parse_mode":"HTML","text":"Budget order {{payload.orderId}} (${{payload.amount}})"}',
      },
    });
    expect(budgetRuleRes.status).toBe(201);

    // VIEWER can list rules (200) but cannot PATCH rules (403)
    const viewerList = await httpJson<RoutingRuleResponse[]>(env.apiBaseUrl, '/v1/rules', {
      token: viewerToken,
      workspaceId: kan9WorkspaceId,
    });
    expect(viewerList.status).toBe(200);
    expect(viewerList.body).toHaveLength(2);

    const viewerPatch = await httpJson<unknown>(
      env.apiBaseUrl,
      `/v1/rules/${vipRuleRes.body.id}`,
      {
        method: 'PATCH',
        token: viewerToken,
        workspaceId: kan9WorkspaceId,
        json: { condition: null },
      },
    );
    expect(viewerPatch.status).toBe(403);

    // 3. Event with missing amount field MUST NOT match `< 100` (no JS null -> 0 coercion) and creates 0 deliveries
    const missingAmountIngest = await httpJson<{
      readonly eventId: string;
      readonly deliveryIds: readonly string[];
    }>(env.apiBaseUrl, '/v1/events', {
      method: 'POST',
      token: kan9ApiKey,
      headers: { 'Idempotency-Key': 'kan9-missing-amount' },
      json: {
        event: 'checkout.completed',
        payload: { orderId: 'ord_missing_amt', tier: 'PRO' },
      },
    });
    expect(missingAmountIngest.status).toBe(202);
    expect(missingAmountIngest.body.deliveryIds).toEqual([]);
    expect(
      await env.prisma.delivery.count({ where: { eventId: missingAmountIngest.body.eventId } }),
    ).toBe(0);

    // Event with amount=250 fails both >=500 and <100 -> 0 deliveries
    const filteredMidIngest = await httpJson<{
      readonly eventId: string;
      readonly deliveryIds: readonly string[];
    }>(env.apiBaseUrl, '/v1/events', {
      method: 'POST',
      token: kan9ApiKey,
      headers: { 'Idempotency-Key': 'kan9-mid-250' },
      json: {
        event: 'checkout.completed',
        payload: { orderId: 'ord_mid_250', amount: 250, tier: 'PRO' },
      },
    });
    expect(filteredMidIngest.status).toBe(202);
    expect(filteredMidIngest.body.deliveryIds).toEqual([]);

    // 4. Matching VIP event -> transformed Slack JSON signed with HMAC-SHA256
    const matchedVipIngest = await httpJson<{
      readonly eventId: string;
      readonly deliveryIds: readonly string[];
    }>(env.apiBaseUrl, '/v1/events', {
      method: 'POST',
      token: kan9ApiKey,
      headers: { 'Idempotency-Key': 'kan9-vip-900' },
      json: {
        event: 'checkout.completed',
        recipient: { slackChannel: '#vip-alerts' },
        payload: {
          orderId: 'ord_vip_900',
          amount: 900,
          tier: 'ENTERPRISE',
          customer: { name: '' },
          note: 'Ada "VIP" & Co.\nLine 2',
          items: ['kestrel-enterprise'],
        },
      },
    });
    expect(matchedVipIngest.status).toBe(202);
    expect(matchedVipIngest.body.deliveryIds).toHaveLength(1);
    const vipDeliveryId = matchedVipIngest.body.deliveryIds[0]!;

    const slackRequests = await env.sink.waitForRequests('/sink/slack-vip', 1, 15_000);
    const slackReq = slackRequests[0]!;
    expect(slackReq.parsedJson).toEqual({
      channel: '#vip-alerts',
      text: '[checkout.completed] ord_vip_900 by Guest',
      eventId: matchedVipIngest.body.eventId,
      note: 'Ada "VIP" & Co.\nLine 2',
      amount: 900,
      discount: null,
      items: ['kestrel-enterprise'],
    });
    const slackTs = slackReq.headers['x-kestrelmq-timestamp'] as string;
    const slackSig = slackReq.headers['x-kestrelmq-signature'] as string;
    expect(slackSig).toBe(
      computeExpectedKestrelSignature(slackTs, slackReq.rawBody, kan9SigningSecret),
    );
    expect(env.sink.getRequests('/sink/tg-budget')).toHaveLength(0);

    const vipDelivered = await pollUntil(
      () =>
        httpJson<{
          readonly status: string;
          readonly routingRule: {
            readonly condition: unknown;
            readonly payloadTransform: string | null;
          } | null;
        }>(env.apiBaseUrl, `/v1/deliveries/${vipDeliveryId}`, {
          token: accessToken,
          workspaceId: kan9WorkspaceId,
        }),
      (res) => res.body.status === 'DELIVERED',
      { description: 'KAN-9 VIP transformed webhook delivery' },
    );
    expect(vipDelivered.body.routingRule?.condition).toEqual(vipRuleRes.body.condition);
    expect(vipDelivered.body.routingRule?.payloadTransform).toBe(vipRuleRes.body.payloadTransform);

    // 5. Bulk CSV ingestion respects JsonLogic filters (1 match < 100, 1 mid 300 skipped, 1 missing amount skipped)
    const bulkCsv = [
      'event_name,payload,idempotency_key',
      'checkout.completed,"{""orderId"":""bulk_40"",""amount"":40}",kan9_bulk_1',
      'checkout.completed,"{""orderId"":""bulk_300"",""amount"":300}",kan9_bulk_2',
      'checkout.completed,"{""orderId"":""bulk_missing""}",kan9_bulk_3',
    ].join('\n');
    const bulkForm = new FormData();
    bulkForm.append('file', new Blob([bulkCsv], { type: 'text/csv' }), 'kan9.csv');
    const bulkRes = await fetch(`${env.apiBaseUrl}/v1/events/bulk`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${kan9ApiKey}` },
      body: bulkForm,
    });
    expect(bulkRes.status).toBe(202);
    const bulkJson = (await bulkRes.json()) as {
      readonly importedEvents: number;
      readonly createdDeliveries: number;
    };
    expect(bulkJson.importedEvents).toBe(3);
    expect(bulkJson.createdDeliveries).toBe(1);

    const tgRequests = await env.sink.waitForRequests('/sink/tg-budget', 1, 15_000);
    expect(tgRequests[0]?.parsedJson).toEqual({
      chat_id: '-100777',
      parse_mode: 'HTML',
      text: 'Budget order bulk_40 ($40)',
    });

    // 6. PATCH rule clearing condition and payloadTransform to null
    const clearedRule = await httpJson<RoutingRuleResponse>(
      env.apiBaseUrl,
      `/v1/rules/${vipRuleRes.body.id}`,
      {
        method: 'PATCH',
        token: accessToken,
        workspaceId: kan9WorkspaceId,
        json: { condition: null, payloadTransform: null },
      },
    );
    expect(clearedRule.status).toBe(200);
    expect(clearedRule.body.condition).toBeNull();
    expect(clearedRule.body.payloadTransform).toBeNull();
  });
  it('KAN-10: replay respects workspace, creation window and event prefix', async () => {
    const service = env.app.get(DeliveriesService);
    const seed = async () => {
      const workspace = await env.prisma.workspace.create({ data: {
        name: 'Replay', slug: randomUUID(), webhookSigningSecret: randomBytes(32).toString('hex'),
      } });
      const workspaceId = workspace.id;
      const event = await env.prisma.event.create({ data: {
        workspaceId, eventName: 'order.paid', recipient: {}, payload: {},
      } });
      return env.prisma.delivery.create({ data: { workspaceId, eventId: event.id, status: 'FAILED' } });
    };
    const row = await seed();
    const other = await seed();
    const viewer = await httpJson<AuthTokenResponse>(env.apiBaseUrl, '/v1/auth/register', {
      method: 'POST', json: { email: `replay-${randomUUID()}@example.com`, password: randomBytes(20).toString('hex') + 'Aa1!', fullName: 'Viewer' },
    });
    await env.prisma.workspaceMember.create({ data: { workspaceId: row.workspaceId, userId: viewer.body.user.id, role: 'VIEWER' } });
    expect((await httpJson(env.apiBaseUrl, '/v1/deliveries/replay-failed', {
      method: 'POST', workspaceId: row.workspaceId, token: viewer.body.accessToken, json: {},
    })).status).toBe(403);
    const replay = (eventName: string, from = row.createdAt.toISOString()) =>
      service.replayFailed(row.workspaceId, { eventName, from }, 'dashboard');
    expect(await replay('other.*')).toEqual({ accepted: 0 });
    expect(await replay('order.*', '2099-01-01')).toEqual({ accepted: 0 });
    expect(await replay('order.*')).toEqual({ accepted: 1 });
    expect(await env.prisma.delivery.findFirst({ where: { id: row.id, workspaceId: row.workspaceId } }))
      .toMatchObject({ triggeredBy: 'dashboard' });
    expect(await env.prisma.delivery.findFirst({ where: { id: other.id, workspaceId: other.workspaceId } }))
      .toMatchObject({ status: 'FAILED' });
  });

  it('KAN-11: PostgreSQL search branches, literal terms, keyset pages, roles and tenant isolation', async () => {
    const dynamicPassword = `${randomBytes(20).toString('hex')}Aa1!`;
    const ws = await env.prisma.workspace.create({ data: { name: 'Search', slug: `search-${randomUUID()}`, webhookSigningSecret: randomBytes(32).toString('hex') } });
    const foreign = await env.prisma.workspace.create({ data: { name: 'Foreign search', slug: `foreign-${randomUUID()}`, webhookSigningSecret: randomBytes(32).toString('hex') } });
    const service = env.app.get(DeliveriesService);
    const now = new Date();
    const literal = "%_\\' OR 1=1 --";
    const event = await env.prisma.event.create({ data: { workspaceId: ws.id, eventName: `Order.${literal}.日本語`, idempotencyKey: 'Exact-Key', recipient: {}, payload: { 'Dot.Key': null, PrivateKey: 'hidden', nested: { inside: 1 } } } });
    const statuses = ['PENDING', 'SCHEDULED', 'RETRYING', 'PROCESSING', 'DELIVERED', 'FAILED', 'CANCELED', 'PAUSED'] as const;
    const rows = await Promise.all(statuses.map((status) => env.prisma.delivery.create({ data: { workspaceId: ws.id, eventId: event.id, status, createdAt: now } })));
    const otherEvent = await env.prisma.event.create({ data: { workspaceId: foreign.id, eventName: event.eventName, idempotencyKey: 'Exact-Key', payload: event.payload as Prisma.InputJsonValue, recipient: {} } });
    const otherDelivery = await env.prisma.delivery.create({ data: { workspaceId: foreign.id, eventId: otherEvent.id, status: 'DELIVERED' } });
    for (const payload of [Prisma.JsonNull, ['Dot.Key'], 'Dot.Key', { nested: { 'Dot.Key': true } }]) {
      const e = await env.prisma.event.create({ data: { workspaceId: ws.id, eventName: 'nonmatching', payload, recipient: {} } });
      await env.prisma.delivery.create({ data: { workspaceId: ws.id, eventId: e.id, status: 'CANCELED', createdAt: now } });
    }
    await env.prisma.event.create({ data: { workspaceId: ws.id, eventName: event.eventName, payload: {}, recipient: {} } });
    const queryRaw = vi.spyOn(env.prisma, '$executeRaw');
    const enqueue = vi.spyOn(env.app.get<import('bullmq').Queue>('BullQueue_deliveries'), 'add');
    for (const q of ['order.', literal, '日本語', 'Exact-Key', event.id, event.id.toUpperCase(), 'Dot.Key', 'PrivateKey']) {
      const result = await service.listDeliveries(ws.id, { q });
      expect(result.data, q).toHaveLength(8);
      expect(JSON.stringify(result)).not.toContain('hidden');
      expect(result.data.every((d) => d.workspaceId === ws.id)).toBe(true);
      expect(result.data[0]?.event).not.toHaveProperty('idempotencyKey');
      expect(result.data[0]?.event).not.toHaveProperty('payload');
    }
    for (const q of ['exact-key', 'dot.key', 'inside', 'hidden', 'bad-uuid', "' UNION SELECT * --"]) {
      expect((await service.listDeliveries(ws.id, { q })).data, q).toHaveLength(0);
    }
    for (const [i, status] of statuses.entries()) {
      expect((await service.listDeliveries(ws.id, { q: status.toLowerCase(), eventName: event.eventName })).data.map((d) => d.id)).toEqual([rows[i]!.id]);
    }
    expect((await service.listDeliveries(ws.id, { q: rows[0]!.id })).data.map((d) => d.id)).toEqual([rows[0]!.id]);
    expect((await service.listDeliveries(ws.id, { q: 'Dot.Key', status: 'FAILED' })).data).toHaveLength(1);
    expect((await service.listDeliveries(ws.id, { q: 'Dot.Key', integrationId: randomUUID() })).data).toHaveLength(0);
    const found: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await service.listDeliveries(ws.id, { q: 'Dot.Key', limit: 3, ...(cursor ? { cursor } : {}) });
      found.push(...page.data.map((d) => d.id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(found).toEqual(rows.map((d) => d.id).sort().reverse());
    expect(new Set(found).size).toBe(8);
    expect((await service.listDeliveries(ws.id, { q: otherDelivery.id })).data).toHaveLength(0);
    await expect(service.getDeliveryById(ws.id, otherDelivery.id)).rejects.toThrow('Delivery not found');
    expect(queryRaw).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    queryRaw.mockRestore(); enqueue.mockRestore();

    for (const role of ['OWNER', 'ADMIN', 'VIEWER'] as const) {
      const auth = await httpJson<AuthTokenResponse>(env.apiBaseUrl, '/v1/auth/register', { method: 'POST', json: { email: `search-${randomUUID()}@example.com`, password: dynamicPassword, fullName: role } });
      expect(auth.status).toBe(201);
      await env.prisma.workspaceMember.create({ data: { workspaceId: ws.id, userId: auth.body.user.id, role } });
      const options = { token: auth.body.accessToken, workspaceId: ws.id };
      const result = await httpJson<{ data: { id: string }[] }>(env.apiBaseUrl, '/v1/deliveries?q=Dot.Key', options);
      expect(result.status, role).toBe(200);
      expect(result.body.data).toHaveLength(8);
      expect((await httpJson(env.apiBaseUrl, `/v1/deliveries/${otherDelivery.id}`, options)).status).toBe(404);
      expect((await httpJson(env.apiBaseUrl, '/v1/deliveries?q=Dot.Key', { ...options, workspaceId: foreign.id })).status).toBe(403);
      for (const invalid of ['q=', 'q=%20%20', `q=${'x'.repeat(256)}`, 'q=a&q=b', 'q=Dot.Key&cursor=invalid']) {
        const res = await httpJson<{ instance: string }>(env.apiBaseUrl, `/v1/deliveries?${invalid}`, options);
        expect(res.status, invalid).toBe(400);
        expect(res.headers.get('content-type')).toContain('application/problem+json');
        expect(res.body.instance).not.toContain('Dot.Key');
      }
      if (role === 'VIEWER') {
        expect((await httpJson(env.apiBaseUrl, `/v1/deliveries/${rows[0]!.id}/cancel`, { ...options, method: 'POST' })).status).toBe(403);
      }
      if (role === 'OWNER') {
        const ownerKey = await httpJson<CreatedApiKeyResponse>(env.apiBaseUrl, `/v1/workspaces/${ws.id}/api-keys`, { method: 'POST', token: auth.body.accessToken, json: { name: 'search' } });
        expect(ownerKey.status).toBe(201);
        expect((await httpJson(env.apiBaseUrl, '/v1/deliveries?q=Dot.Key', { headers: { 'x-api-key': ownerKey.body.apiKey } })).status).toBe(200);
        await httpJson(env.apiBaseUrl, `/internal/workspaces/${ws.id}/status`, { method: 'PATCH', headers: { 'x-internal-secret': E2E_CORE_ADMIN_SECRET }, json: { isSuspended: true } });
        // Existing read policy: suspension guards ingestion, not delivery-list API-key reads.
        expect((await httpJson(env.apiBaseUrl, '/v1/deliveries?q=Dot.Key', { headers: { 'x-api-key': ownerKey.body.apiKey } })).status).toBe(200);
      }
    }
    expect((await httpJson(env.apiBaseUrl, '/v1/deliveries?q=Dot.Key')).status).toBe(401);
    const catalog = await env.prisma.$queryRaw<{ indexdef: string }[]>`SELECT indexdef FROM pg_indexes WHERE indexname = 'events_payload_search_gin_idx'`;
    expect(catalog[0]?.indexdef).toContain('USING gin (payload)');
    const opclass = await env.prisma.$queryRaw<{ opcname: string }[]>`SELECT opc.opcname FROM pg_index idx JOIN pg_class c ON c.oid = idx.indexrelid JOIN pg_opclass opc ON opc.oid = idx.indclass[0] WHERE c.relname = 'events_payload_search_gin_idx'`;
    expect(opclass[0]?.opcname).toBe('jsonb_ops');
    const explain = await env.prisma.$queryRaw<unknown[]>`EXPLAIN (FORMAT JSON) SELECT id FROM events WHERE jsonb_typeof(payload) = 'object' AND payload ? 'Dot.Key'`;
    expect(JSON.stringify(explain)).toContain('Dot.Key');
    // Simulate upgrading an existing events table in an isolated schema, timing the actual migration SQL.
    const { readFileSync } = await import('node:fs');
    const migration = readFileSync(new URL('../prisma/migrations/20261204220000_event_payload_search_gin/migration.sql', import.meta.url), 'utf8');
    await env.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`CREATE SCHEMA kan11_migration_check`;
      await tx.$executeRaw`SET LOCAL search_path TO kan11_migration_check`;
      await tx.$executeRaw`CREATE TABLE events AS SELECT id, payload FROM public.events`;
      await tx.$executeRaw`INSERT INTO events SELECT md5(g::text)::uuid, jsonb_build_object('orderId', g, 'padding', repeat('x', 1024)) || CASE WHEN g = 1 THEN '{"rare-key": null}'::jsonb ELSE '{}'::jsonb END FROM generate_series(1, 50000) g`;
      const started = performance.now();
      await tx.$executeRawUnsafe(migration);
      console.info(`KAN-11 index migration on 50k synthetic 1KB events plus existing fixtures: ${(performance.now() - started).toFixed(2)} ms (fixture only; production timing required)`);
      await tx.$executeRaw`ANALYZE events`;
      const eligible = await tx.$queryRaw<unknown[]>`EXPLAIN (FORMAT JSON) SELECT id FROM events WHERE jsonb_typeof(payload) = 'object' AND payload ? 'rare-key'`;
      expect(JSON.stringify(eligible)).toContain('events_payload_search_gin_idx');
      await tx.$executeRaw`DROP SCHEMA kan11_migration_check CASCADE`;
    });
  });

});
