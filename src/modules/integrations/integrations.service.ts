import {
  BadGatewayException,
  BadRequestException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { CryptoService } from '../../common/crypto/crypto.service.js';
import { CircuitBreakerService } from './circuit-breaker.service.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import {
  parseSafeUrlShape,
  SsrfGuard,
  SsrfResolutionError,
  SsrfViolationError,
} from '../../common/security/ssrf-guard.js';
import { IntegrationProvider as IntegrationProviderValue } from '../../generated/prisma/enums.js';
import type { IntegrationChannel, IntegrationProvider } from '../../generated/prisma/enums.js';
import { isTunnelSentinelHostname } from '../tunnel/tunnel.constants.js';
import {
  ProviderConfigurationError,
  ProviderDeliveryError,
} from '../providers/errors/provider-delivery.error.js';
import { ProviderFactory } from '../providers/provider.factory.js';
import {
  parseProviderCredentials,
  type ProviderCredentials,
  validateChannelProviderPair,
} from '../providers/schemas/provider-credentials.schema.js';
import type { CreateIntegrationDto } from './dto/create-integration.dto.js';
import type { TestIntegrationDto } from './dto/test-integration.dto.js';
import type { UpdateIntegrationDto } from './dto/update-integration.dto.js';

export const DEFAULT_INTEGRATION_MAX_CONCURRENCY = 5 as const;
export const MIN_INTEGRATION_MAX_CONCURRENCY = 1 as const;
export const MAX_INTEGRATION_MAX_CONCURRENCY = 50 as const;

export interface IntegrationResponse {
  readonly id: string;
  readonly workspaceId: string;
  readonly name: string;
  readonly channel: IntegrationChannel;
  readonly provider: IntegrationProvider;
  readonly isActive: boolean;
  readonly maxConcurrency?: number | null;
  /** Set when the circuit breaker auto-paused the integration; cleared on resume. */
  readonly pausedAt: Date | null;
  readonly pausedReason: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface TestIntegrationResponse {
  readonly ok: true;
  readonly integrationId: string;
  readonly provider: IntegrationProvider;
  readonly statusCode: number;
  readonly durationMs: number;
}

export interface EncryptedIntegrationRecord {
  readonly provider: IntegrationProvider;
  readonly encryptedCredentials: string;
  readonly iv: string;
  readonly authTag: string;
}

const SAFE_INTEGRATION_SELECT = {
  id: true,
  workspaceId: true,
  name: true,
  channel: true,
  provider: true,
  isActive: true,
  maxConcurrency: true,
  pausedAt: true,
  pausedReason: true,
  createdAt: true,
  updatedAt: true,
} as const;

function assertValidMaxConcurrency(value: number | undefined): void {
  if (value === undefined) {
    return;
  }
  if (
    !Number.isInteger(value) ||
    value < MIN_INTEGRATION_MAX_CONCURRENCY ||
    value > MAX_INTEGRATION_MAX_CONCURRENCY
  ) {
    throw new BadRequestException(
      `maxConcurrency must be an integer between ${MIN_INTEGRATION_MAX_CONCURRENCY} and ${MAX_INTEGRATION_MAX_CONCURRENCY}`,
    );
  }
}

@Injectable()
export class IntegrationsService {
  readonly #prismaService: PrismaService;
  readonly #cryptoService: CryptoService;
  readonly #providerFactory: ProviderFactory;
  readonly #ssrfGuard: SsrfGuard;
  readonly #circuitBreaker: CircuitBreakerService;

  constructor(
    prismaService: PrismaService,
    cryptoService: CryptoService,
    providerFactory: ProviderFactory,
    ssrfGuard: SsrfGuard,
    circuitBreaker: CircuitBreakerService,
  ) {
    this.#prismaService = prismaService;
    this.#cryptoService = cryptoService;
    this.#providerFactory = providerFactory;
    this.#ssrfGuard = ssrfGuard;
    this.#circuitBreaker = circuitBreaker;
  }

  /** Rejects webhook URLs and provider `baseUrl` overrides that that resolve to private/loopback/metadata ranges with `422`. */
  async #assertSafeTarget(
    workspaceId: string,
    provider: IntegrationProvider,
    credentials: ProviderCredentials,
  ): Promise<void> {
    const isWebhook = provider === IntegrationProviderValue.CUSTOM_WEBHOOK;
    const target = isWebhook
      ? 'url' in credentials
        ? credentials.url
        : undefined
      : 'baseUrl' in credentials
        ? credentials.baseUrl
        : undefined;
    if (target === undefined) {
      return;
    }
    try {
      const parsed = parseSafeUrlShape(String(target));
      if (isWebhook && isTunnelSentinelHostname(parsed.hostname)) {
        return;
      }
      await this.#ssrfGuard.resolveAndValidate(String(target), workspaceId);
    } catch (error: unknown) {
      if (error instanceof SsrfViolationError || error instanceof SsrfResolutionError) {
        throw new UnprocessableEntityException(`${isWebhook ? 'Webhook URL' : 'Provider baseUrl'} rejected: ${error.message}`);
      }
      throw error;
    }
  }

  async createIntegration(
    workspaceId: string,
    dto: CreateIntegrationDto,
  ): Promise<IntegrationResponse> {
    const trimmedName = dto.name.trim();
    if (trimmedName.length === 0) {
      throw new BadRequestException('Integration name must not be empty');
    }

    assertValidMaxConcurrency(dto.maxConcurrency);

    let validatedCredentials: ProviderCredentials;
    try {
      validateChannelProviderPair(dto.channel, dto.provider);
      if (!this.#providerFactory.hasProvider(dto.provider)) {
        throw new ProviderConfigurationError(
          dto.provider,
          `Notification provider "${dto.provider}" is not supported`,
        );
      }
      validatedCredentials = parseProviderCredentials(dto.provider, dto.credentials);
    } catch (error: unknown) {
      if (error instanceof ProviderConfigurationError) {
        throw new BadRequestException(error.message);
      }
      throw error;
    }

    await this.#assertSafeTarget(workspaceId, dto.provider, validatedCredentials);

    const { ciphertext, iv, authTag } = this.#cryptoService.encryptDetached(
      JSON.stringify(validatedCredentials),
    );

    return this.#prismaService.integration.create({
      data: {
        workspaceId,
        name: trimmedName,
        channel: dto.channel,
        provider: dto.provider,
        encryptedCredentials: ciphertext,
        iv,
        authTag,
        isActive: dto.isActive ?? true,
        maxConcurrency: dto.maxConcurrency ?? DEFAULT_INTEGRATION_MAX_CONCURRENCY,
      },
      select: SAFE_INTEGRATION_SELECT,
    });
  }

  async updateIntegration(
    workspaceId: string,
    integrationId: string,
    dto: UpdateIntegrationDto,
  ): Promise<IntegrationResponse> {
    assertValidMaxConcurrency(dto.maxConcurrency);

    const existing = await this.#prismaService.integration.findFirst({
      where: { id: integrationId, workspaceId },
      select: { id: true, provider: true },
    });

    if (!existing) {
      throw new NotFoundException('Integration not found');
    }

    const data: {
      name?: string;
      isActive?: boolean;
      maxConcurrency?: number;
      pausedAt?: null;
      pausedReason?: null;
      encryptedCredentials?: string;
      iv?: string;
      authTag?: string;
    } = {};

    if (dto.maxConcurrency !== undefined) {
      data.maxConcurrency = dto.maxConcurrency;
    }

    if (dto.name !== undefined) {
      const trimmedName = dto.name.trim();
      if (trimmedName.length === 0) {
        throw new BadRequestException('Integration name must not be empty');
      }
      data.name = trimmedName;
    }

    if (dto.isActive !== undefined) {
      data.isActive = dto.isActive;
      if (dto.isActive) {
        // Manual resume/activate clears any circuit-breaker pause marker.
        data.pausedAt = null;
        data.pausedReason = null;
      }
    }

    if (dto.credentials !== undefined) {
      let validatedCredentials: ProviderCredentials;
      try {
        validatedCredentials = parseProviderCredentials(existing.provider, dto.credentials);
      } catch (error: unknown) {
        if (error instanceof ProviderConfigurationError) {
          throw new BadRequestException(error.message);
        }
        throw error;
      }

      await this.#assertSafeTarget(workspaceId, existing.provider, validatedCredentials);

      const { ciphertext, iv, authTag } = this.#cryptoService.encryptDetached(
        JSON.stringify(validatedCredentials),
      );
      data.encryptedCredentials = ciphertext;
      data.iv = iv;
      data.authTag = authTag;
    }

    const updated = await this.#prismaService.integration.update({
      where: { id: existing.id },
      data,
      select: SAFE_INTEGRATION_SELECT,
    });

    if (dto.isActive === true) {
      await this.#circuitBreaker.reset(existing.id);
    }

    return updated;
  }

  async listIntegrations(workspaceId: string): Promise<IntegrationResponse[]> {
    return this.#prismaService.integration.findMany({
      where: { workspaceId },
      select: SAFE_INTEGRATION_SELECT,
      orderBy: { createdAt: 'desc' },
    });
  }

  async deleteIntegration(workspaceId: string, integrationId: string): Promise<void> {
    const deleted = await this.#prismaService.integration.deleteMany({
      where: {
        id: integrationId,
        workspaceId,
      },
    });

    if (deleted.count === 0) {
      throw new NotFoundException('Integration not found');
    }
  }

  decryptIntegrationCredentials(record: EncryptedIntegrationRecord): ProviderCredentials {
    const decryptedJson = this.#cryptoService.decryptDetached({
      ciphertext: record.encryptedCredentials,
      iv: record.iv,
      authTag: record.authTag,
    });

    const parsedJson: unknown = JSON.parse(decryptedJson);
    return parseProviderCredentials(record.provider, parsedJson);
  }

  async testIntegration(
    workspaceId: string,
    integrationId: string,
    dto?: TestIntegrationDto,
  ): Promise<TestIntegrationResponse> {
    const integration = await this.#prismaService.integration.findFirst({
      where: {
        id: integrationId,
        workspaceId,
      },
      select: {
        id: true,
        provider: true,
        encryptedCredentials: true,
        iv: true,
        authTag: true,
        workspace: {
          select: {
            webhookSigningSecret: true,
          },
        },
      },
    });

    if (!integration) {
      throw new NotFoundException('Integration not found');
    }

    try {
      const credentials = this.decryptIntegrationCredentials(integration);
      const adapter = this.#providerFactory.getProvider(integration.provider);
      const result = await adapter.testConnection(credentials, {
        target: dto?.target,
        workspaceId,
        workspaceSigningSecret: integration.workspace.webhookSigningSecret,
      });

      return {
        ok: true,
        integrationId: integration.id,
        provider: integration.provider,
        statusCode: result.statusCode,
        durationMs: result.durationMs,
      };
    } catch (error: unknown) {
      if (error instanceof ProviderConfigurationError) {
        throw new BadRequestException(error.message);
      }
      if (error instanceof ProviderDeliveryError) {
        throw new BadGatewayException(error.message);
      }
      throw error;
    }
  }
}
