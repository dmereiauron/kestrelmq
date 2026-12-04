import {
  BadGatewayException,
  BadRequestException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { randomBytes, randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CryptoService } from '../../common/crypto/crypto.service.js';
import type { PrismaService } from '../../common/prisma/prisma.service.js';
import type { PinnedHttpClient } from '../../common/security/pinned-http.client.js';
import { type SsrfGuard, SsrfViolationError } from '../../common/security/ssrf-guard.js';
import type { EnvConfig } from '../../config/env.validation.js';
import { IntegrationChannel, IntegrationProvider } from '../../generated/prisma/enums.js';
import { MailgunAdapter } from '../providers/adapters/mailgun.adapter.js';
import { TelegramAdapter } from '../providers/adapters/telegram.adapter.js';
import { WebhookAdapter } from '../providers/adapters/webhook.adapter.js';
import {
  ProviderConfigurationError,
  ProviderDeliveryError,
} from '../providers/errors/provider-delivery.error.js';
import { ProviderFactory } from '../providers/provider.factory.js';
import { CreateIntegrationDto } from './dto/create-integration.dto.js';
import { TestIntegrationDto } from './dto/test-integration.dto.js';
import { UpdateIntegrationDto } from './dto/update-integration.dto.js';
import type { CircuitBreakerService } from './circuit-breaker.service.js';
import { IntegrationsController } from './integrations.controller.js';
import { IntegrationsService } from './integrations.service.js';

describe('IntegrationsService & IntegrationsController', () => {
  let cryptoService: CryptoService;
  let webhookAdapter: WebhookAdapter;
  let telegramAdapter: TelegramAdapter;
  let mailgunAdapter: MailgunAdapter;
  let providerFactory: ProviderFactory;
  let integrationCreateMock: ReturnType<typeof vi.fn>;
  let integrationFindManyMock: ReturnType<typeof vi.fn>;
  let integrationFindFirstMock: ReturnType<typeof vi.fn>;
  let integrationDeleteManyMock: ReturnType<typeof vi.fn>;
  let integrationUpdateMock: ReturnType<typeof vi.fn>;
  let ssrfResolveMock: ReturnType<typeof vi.fn>;
  let circuitBreakerResetMock: ReturnType<typeof vi.fn>;
  let service: IntegrationsService;
  let controller: IntegrationsController;

  beforeEach(() => {
    const masterKeyHex = randomBytes(32).toString('hex');
    const configService = {
      get: vi.fn((key: keyof EnvConfig) =>
        key === 'ENCRYPTION_MASTER_KEY' ? masterKeyHex : undefined,
      ),
    } as unknown as ConfigService<EnvConfig, true>;

    ssrfResolveMock = vi.fn(async (candidate: string) => {
      const url = new URL(candidate);
      return { url, hostname: url.hostname, addresses: [{ address: '93.184.216.34', family: 4 }] };
    });
    const ssrfGuard = { resolveAndValidate: ssrfResolveMock } as unknown as SsrfGuard;
    cryptoService = new CryptoService(configService);
    webhookAdapter = new WebhookAdapter(
      cryptoService,
      ssrfGuard,
      {} as unknown as PinnedHttpClient,
    );
    telegramAdapter = new TelegramAdapter(ssrfGuard, {} as unknown as PinnedHttpClient);
    mailgunAdapter = new MailgunAdapter(ssrfGuard, {} as unknown as PinnedHttpClient);
    providerFactory = new ProviderFactory([webhookAdapter, telegramAdapter, mailgunAdapter]);

    integrationCreateMock = vi.fn();
    integrationFindManyMock = vi.fn();
    integrationFindFirstMock = vi.fn();
    integrationDeleteManyMock = vi.fn();
    integrationUpdateMock = vi.fn();

    const prismaService = {
      integration: {
        create: integrationCreateMock,
        findMany: integrationFindManyMock,
        findFirst: integrationFindFirstMock,
        deleteMany: integrationDeleteManyMock,
        update: integrationUpdateMock,
      },
    } as unknown as PrismaService;

    circuitBreakerResetMock = vi.fn().mockResolvedValue(undefined);
    service = new IntegrationsService(prismaService, cryptoService, providerFactory, ssrfGuard, {
      reset: circuitBreakerResetMock,
    } as unknown as CircuitBreakerService);
    controller = new IntegrationsController(service);
  });

  it('encrypts credentials via CryptoService.encryptDetached and never exposes ciphertext/iv/authTag in responses', async () => {
    const workspaceId = randomUUID();
    const integrationId = randomUUID();
    const apiKey = `key-${randomBytes(16).toString('hex')}`;
    const now = new Date();

    let persistedData: {
      encryptedCredentials: string;
      iv: string;
      authTag: string;
      provider: IntegrationProvider;
    } | null = null;

    integrationCreateMock.mockImplementation(
      async ({
        data,
      }: {
        data: {
          workspaceId: string;
          name: string;
          channel: IntegrationChannel;
          provider: IntegrationProvider;
          encryptedCredentials: string;
          iv: string;
          authTag: string;
          isActive: boolean;
        };
      }) => {
        persistedData = {
          provider: data.provider,
          encryptedCredentials: data.encryptedCredentials,
          iv: data.iv,
          authTag: data.authTag,
        };
        return {
          id: integrationId,
          workspaceId: data.workspaceId,
          name: data.name,
          channel: data.channel,
          provider: data.provider,
          isActive: data.isActive,
          createdAt: now,
          updatedAt: now,
        };
      },
    );

    const created = await controller.createIntegration(workspaceId, {
      name: 'Transactional Mailgun',
      channel: IntegrationChannel.EMAIL,
      provider: IntegrationProvider.MAILGUN,
      credentials: {
        apiKey,
        domain: 'mg.kestrelmq.dev',
        from: 'KestrelMQ <noreply@mg.kestrelmq.dev>',
        region: 'US',
      },
    });

    expect(created).toEqual({
      id: integrationId,
      workspaceId,
      name: 'Transactional Mailgun',
      channel: IntegrationChannel.EMAIL,
      provider: IntegrationProvider.MAILGUN,
      isActive: true,
      createdAt: now,
      updatedAt: now,
    });

    expect('encryptedCredentials' in created).toBe(false);
    expect('iv' in created).toBe(false);
    expect('authTag' in created).toBe(false);
    expect('credentials' in created).toBe(false);

    expect(persistedData).not.toBeNull();
    expect(persistedData!.encryptedCredentials).not.toContain(apiKey);

    const decrypted = service.decryptIntegrationCredentials(persistedData!);
    expect(decrypted).toEqual({
      apiKey,
      domain: 'mg.kestrelmq.dev',
      from: 'KestrelMQ <noreply@mg.kestrelmq.dev>',
      region: 'US',
    });
  });

  it('rejects empty names, mismatched channel/provider pairs, unsupported providers, and invalid credentials with 400', async () => {
    const workspaceId = randomUUID();

    await expect(
      service.createIntegration(workspaceId, {
        name: '   ',
        channel: IntegrationChannel.WEBHOOK,
        provider: IntegrationProvider.CUSTOM_WEBHOOK,
        credentials: { url: 'https://hooks.example.com/in' },
      }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      service.createIntegration(workspaceId, {
        name: 'Mismatched',
        channel: IntegrationChannel.EMAIL,
        provider: IntegrationProvider.TELEGRAM_BOT,
        credentials: { botToken: randomBytes(12).toString('hex') },
      }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      service.createIntegration(workspaceId, {
        name: 'Unsupported Resend',
        channel: IntegrationChannel.EMAIL,
        provider: IntegrationProvider.RESEND,
        credentials: { apiKey: randomBytes(12).toString('hex') },
      }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      service.createIntegration(workspaceId, {
        name: 'Broken Webhook',
        channel: IntegrationChannel.WEBHOOK,
        provider: IntegrationProvider.CUSTOM_WEBHOOK,
        credentials: { url: 'ftp://invalid.url' },
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('lists and deletes workspace-scoped integrations and returns 404 on cross-workspace delete', async () => {
    const workspaceId = randomUUID();
    const integrationId = randomUUID();
    const now = new Date();

    integrationFindManyMock.mockResolvedValueOnce([
      {
        id: integrationId,
        workspaceId,
        name: 'Primary Webhook',
        channel: IntegrationChannel.WEBHOOK,
        provider: IntegrationProvider.CUSTOM_WEBHOOK,
        isActive: true,
        createdAt: now,
        updatedAt: now,
      },
    ]);

    const list = await controller.listIntegrations(workspaceId);
    expect(list).toHaveLength(1);
    expect(list[0]!.id).toBe(integrationId);

    integrationDeleteManyMock.mockResolvedValueOnce({ count: 1 });
    await expect(controller.deleteIntegration(workspaceId, integrationId)).resolves.toBeUndefined();

    integrationDeleteManyMock.mockResolvedValueOnce({ count: 0 });
    await expect(controller.deleteIntegration(workspaceId, randomUUID())).rejects.toThrow(
      NotFoundException,
    );
  });

  it('executes live /test connectivity ping and maps config errors to 400 and upstream errors to 502', async () => {
    const workspaceId = randomUUID();
    const integrationId = randomUUID();
    const signingSecret = `whsec_${randomBytes(24).toString('hex')}`;

    // Missing integration -> 404
    integrationFindFirstMock.mockResolvedValueOnce(null);
    await expect(controller.testIntegration(workspaceId, integrationId, {})).rejects.toThrow(
      NotFoundException,
    );

    const encrypted = cryptoService.encryptDetached(
      JSON.stringify({ url: 'https://hooks.example.com/ping' }),
    );
    const dbRecord = {
      id: integrationId,
      provider: IntegrationProvider.CUSTOM_WEBHOOK,
      encryptedCredentials: encrypted.ciphertext,
      iv: encrypted.iv,
      authTag: encrypted.authTag,
      workspace: {
        webhookSigningSecret: signingSecret,
      },
    };

    // 200 OK ping
    integrationFindFirstMock.mockResolvedValueOnce(dbRecord);
    const testConnectionSpy = vi.spyOn(webhookAdapter, 'testConnection').mockResolvedValueOnce({
      provider: IntegrationProvider.CUSTOM_WEBHOOK,
      statusCode: 200,
      responseBody: '{"pong":true}',
      durationMs: 37,
    });

    const pingResult = await controller.testIntegration(workspaceId, integrationId, {});
    expect(pingResult).toEqual({
      ok: true,
      integrationId,
      provider: IntegrationProvider.CUSTOM_WEBHOOK,
      statusCode: 200,
      durationMs: 37,
    });
    expect(testConnectionSpy).toHaveBeenCalledWith(
      { url: 'https://hooks.example.com/ping' },
      { target: undefined, workspaceId, workspaceSigningSecret: signingSecret },
    );

    // ProviderConfigurationError -> 400 BadRequestException
    integrationFindFirstMock.mockResolvedValueOnce(dbRecord);
    testConnectionSpy.mockRejectedValueOnce(
      new ProviderConfigurationError(IntegrationProvider.CUSTOM_WEBHOOK, 'Invalid target URL'),
    );
    await expect(
      controller.testIntegration(workspaceId, integrationId, { target: 'bad' }),
    ).rejects.toThrow(BadRequestException);

    // ProviderDeliveryError -> 502 BadGatewayException
    integrationFindFirstMock.mockResolvedValueOnce(dbRecord);
    testConnectionSpy.mockRejectedValueOnce(
      new ProviderDeliveryError({
        provider: IntegrationProvider.CUSTOM_WEBHOOK,
        message: 'Webhook endpoint responded with HTTP 500',
        retryable: true,
        statusCode: 500,
        responseBody: 'Internal Error',
        durationMs: 112,
      }),
    );
    await expect(controller.testIntegration(workspaceId, integrationId, {})).rejects.toThrow(
      BadGatewayException,
    );
  });

  it('rejects webhook integrations targeting blocked addresses with 422 on POST and PATCH (no write performed)', async () => {
    const workspaceId = randomUUID();
    ssrfResolveMock.mockRejectedValue(
      new SsrfViolationError('BLOCKED_ADDRESS', 'resolves to a blocked address', {
        hostname: 'evil.example',
        blockedAddress: '169.254.169.254',
      }),
    );

    await expect(
      service.createIntegration(workspaceId, {
        name: 'Metadata',
        channel: IntegrationChannel.WEBHOOK,
        provider: IntegrationProvider.CUSTOM_WEBHOOK,
        credentials: { url: 'http://evil.example/latest/meta-data' },
      }),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
    expect(integrationCreateMock).not.toHaveBeenCalled();

    const integrationId = randomUUID();
    integrationFindFirstMock.mockResolvedValueOnce({
      id: integrationId,
      provider: IntegrationProvider.CUSTOM_WEBHOOK,
    });
    await expect(
      service.updateIntegration(workspaceId, integrationId, {
        credentials: { url: 'http://evil.example/hook' },
      }),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
    expect(integrationUpdateMock).not.toHaveBeenCalled();
  });

  it.each([
    [IntegrationProvider.TELEGRAM_BOT, IntegrationChannel.TELEGRAM, { botToken: 't' }],
    [
      IntegrationProvider.MAILGUN,
      IntegrationChannel.EMAIL,
      { apiKey: 'k', domain: 'mg.example.com', from: 'a@example.com' },
    ],
  ])('rejects blocked %s baseUrl with 422 on create and update', async (provider, channel, creds) => {
    ssrfResolveMock.mockRejectedValue(
      new SsrfViolationError('BLOCKED_ADDRESS', 'resolves to a blocked address'),
    );
    const credentials = { ...creds, baseUrl: 'http://169.254.169.254' };

    await expect(
      service.createIntegration(randomUUID(), { name: 'x', channel, provider, credentials }),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);

    const id = randomUUID();
    integrationFindFirstMock.mockResolvedValueOnce({ id, provider });
    await expect(
      service.updateIntegration(randomUUID(), id, { credentials }),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
    expect(integrationCreateMock).not.toHaveBeenCalled();
    expect(integrationUpdateMock).not.toHaveBeenCalled();
  });

  it('updates integrations: re-validates and re-encrypts credentials, scopes lookups to the workspace, 404 otherwise', async () => {
    const workspaceId = randomUUID();
    const integrationId = randomUUID();

    integrationFindFirstMock.mockResolvedValueOnce(null);
    await expect(
      service.updateIntegration(workspaceId, integrationId, { name: 'x' }),
    ).rejects.toBeInstanceOf(NotFoundException);

    integrationFindFirstMock.mockResolvedValueOnce({
      id: integrationId,
      provider: IntegrationProvider.CUSTOM_WEBHOOK,
    });
    integrationUpdateMock.mockResolvedValueOnce({ id: integrationId, name: 'Renamed' });

    await service.updateIntegration(workspaceId, integrationId, {
      name: '  Renamed  ',
      isActive: false,
      credentials: { url: 'https://hooks.client.example/new' },
    });

    expect(integrationFindFirstMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { id: integrationId, workspaceId } }),
    );
    expect(ssrfResolveMock).toHaveBeenCalledWith('https://hooks.client.example/new', workspaceId);
    const updateArgs = integrationUpdateMock.mock.calls[0]![0] as {
      data: Record<string, unknown>;
    };
    expect(updateArgs.data['name']).toBe('Renamed');
    expect(updateArgs.data['isActive']).toBe(false);
    expect(typeof updateArgs.data['encryptedCredentials']).toBe('string');
    expect(typeof updateArgs.data['iv']).toBe('string');
    expect(typeof updateArgs.data['authTag']).toBe('string');
  });

  it('manual resume (isActive=true) clears the auto-pause marker and resets the circuit breaker counter; deactivation does not', async () => {
    const workspaceId = randomUUID();
    const integrationId = randomUUID();
    integrationFindFirstMock.mockResolvedValue({
      id: integrationId,
      provider: IntegrationProvider.CUSTOM_WEBHOOK,
    });
    integrationUpdateMock.mockResolvedValue({ id: integrationId });

    await service.updateIntegration(workspaceId, integrationId, { isActive: true });
    const resumeArgs = integrationUpdateMock.mock.calls[0]![0] as { data: Record<string, unknown> };
    expect(resumeArgs.data).toMatchObject({ isActive: true, pausedAt: null, pausedReason: null });
    expect(circuitBreakerResetMock).toHaveBeenCalledWith(integrationId);

    circuitBreakerResetMock.mockClear();
    await service.updateIntegration(workspaceId, integrationId, { isActive: false });
    const pauseArgs = integrationUpdateMock.mock.calls[1]![0] as { data: Record<string, unknown> };
    expect(pauseArgs.data).not.toHaveProperty('pausedAt');
    expect(circuitBreakerResetMock).not.toHaveBeenCalled();
  });

  it('validates CreateIntegrationDto and TestIntegrationDto class-validator constraints', async () => {
    expect(
      await validate(
        plainToInstance(CreateIntegrationDto, {
          workspaceId: randomUUID(),
          name: 'Alerts Bot',
          channel: IntegrationChannel.TELEGRAM,
          provider: IntegrationProvider.TELEGRAM_BOT,
          credentials: { botToken: randomBytes(12).toString('hex') },
          isActive: true,
        }),
      ),
    ).toHaveLength(0);

    expect(
      (
        await validate(
          plainToInstance(CreateIntegrationDto, {
            name: '',
            channel: 'INVALID',
            provider: 'INVALID',
            credentials: {},
          }),
        )
      ).length,
    ).toBeGreaterThanOrEqual(3);

    expect(
      await validate(plainToInstance(TestIntegrationDto, { target: 'ops@example.com' })),
    ).toHaveLength(0);
  });

  it('defaults maxConcurrency to 5, accepts 1..50 on create/update, and rejects out-of-range values with 400', async () => {
    const workspaceId = randomUUID();
    const integrationId = randomUUID();

    integrationCreateMock.mockImplementation(
      async ({ data }: { data: { maxConcurrency?: number } }) => ({
        id: integrationId,
        workspaceId,
        name: 'Hook',
        channel: IntegrationChannel.WEBHOOK,
        provider: IntegrationProvider.CUSTOM_WEBHOOK,
        isActive: true,
        maxConcurrency: data.maxConcurrency,
        pausedAt: null,
        pausedReason: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      }),
    );

    const defaulted = await service.createIntegration(workspaceId, {
      name: 'Default Concurrency',
      channel: IntegrationChannel.WEBHOOK,
      provider: IntegrationProvider.CUSTOM_WEBHOOK,
      credentials: { url: 'https://hooks.example.com/default' },
    });
    expect(defaulted.maxConcurrency).toBe(5);

    const custom = await service.createIntegration(workspaceId, {
      name: 'High Concurrency',
      channel: IntegrationChannel.WEBHOOK,
      provider: IntegrationProvider.CUSTOM_WEBHOOK,
      credentials: { url: 'https://hooks.example.com/high' },
      maxConcurrency: 25,
    });
    expect(custom.maxConcurrency).toBe(25);

    for (const invalidConcurrency of [0, -1, 51, 2.5]) {
      await expect(
        service.createIntegration(workspaceId, {
          name: 'Bad Concurrency',
          channel: IntegrationChannel.WEBHOOK,
          provider: IntegrationProvider.CUSTOM_WEBHOOK,
          credentials: { url: 'https://hooks.example.com/bad' },
          maxConcurrency: invalidConcurrency,
        }),
      ).rejects.toThrow(BadRequestException);

      await expect(
        service.updateIntegration(workspaceId, integrationId, {
          maxConcurrency: invalidConcurrency,
        }),
      ).rejects.toThrow(BadRequestException);
    }

    integrationFindFirstMock.mockResolvedValueOnce({
      id: integrationId,
      provider: IntegrationProvider.CUSTOM_WEBHOOK,
    });
    integrationUpdateMock.mockResolvedValueOnce({ id: integrationId, maxConcurrency: 50 });
    await service.updateIntegration(workspaceId, integrationId, { maxConcurrency: 50 });
    expect(integrationUpdateMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: { maxConcurrency: 50 } }),
    );

    expect(
      await validate(
        plainToInstance(CreateIntegrationDto, {
          name: 'Valid Range',
          channel: IntegrationChannel.WEBHOOK,
          provider: IntegrationProvider.CUSTOM_WEBHOOK,
          credentials: { url: 'https://hooks.example.com/ok' },
          maxConcurrency: 1,
        }),
      ),
    ).toHaveLength(0);
    expect(
      (
        await validate(
          plainToInstance(CreateIntegrationDto, {
            name: 'Too Low',
            channel: IntegrationChannel.WEBHOOK,
            provider: IntegrationProvider.CUSTOM_WEBHOOK,
            credentials: { url: 'https://hooks.example.com/low' },
            maxConcurrency: 0,
          }),
        )
      ).length,
    ).toBeGreaterThan(0);
    expect(
      (
        await validate(
          plainToInstance(UpdateIntegrationDto, {
            maxConcurrency: 51,
          }),
        )
      ).length,
    ).toBeGreaterThan(0);
  });

  it('allows http(s)://tunnel.kestrelmq.local on CUSTOM_WEBHOOK without DNS lookup, while rejecting embedded credentials with 422', async () => {
    const workspaceId = randomUUID();
    const integrationId = randomUUID();

    ssrfResolveMock.mockClear();
    integrationCreateMock.mockResolvedValueOnce({
      id: integrationId,
      workspaceId,
      name: 'Local Tunnel Hook',
      channel: IntegrationChannel.WEBHOOK,
      provider: IntegrationProvider.CUSTOM_WEBHOOK,
      isActive: true,
      maxConcurrency: 5,
      pausedAt: null,
      pausedReason: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const created = await service.createIntegration(workspaceId, {
      name: 'Local Tunnel Hook',
      channel: IntegrationChannel.WEBHOOK,
      provider: IntegrationProvider.CUSTOM_WEBHOOK,
      credentials: { url: 'https://tunnel.kestrelmq.local/webhooks' },
    });

    expect(created.id).toBe(integrationId);
    expect(ssrfResolveMock).not.toHaveBeenCalled();

    await expect(
      service.createIntegration(workspaceId, {
        name: 'Credentialed Tunnel Hook',
        channel: IntegrationChannel.WEBHOOK,
        provider: IntegrationProvider.CUSTOM_WEBHOOK,
        credentials: { url: 'https://user:secret@tunnel.kestrelmq.local/webhooks' },
      }),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
  });
});
