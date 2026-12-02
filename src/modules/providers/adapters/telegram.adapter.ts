import { Injectable } from '@nestjs/common';
import { PinnedHttpClient } from '../../../common/security/pinned-http.client.js';
import { SsrfGuard } from '../../../common/security/ssrf-guard.js';
import { IntegrationChannel, IntegrationProvider } from '../../../generated/prisma/enums.js';
import { ProviderConfigurationError } from '../errors/provider-delivery.error.js';
import {
  NotificationProvider,
  type ProviderSendRequest,
  type ProviderSendResult,
  type ProviderTestContext,
} from '../interfaces/notification-provider.interface.js';
import {
  parseTelegramCredentials,
  type ProviderCredentials,
} from '../schemas/provider-credentials.schema.js';
import { sendPinnedProviderRequest } from './pinned-provider-request.js';

const DEFAULT_TELEGRAM_BASE_URL = 'https://api.telegram.org' as const;

@Injectable()
export class TelegramAdapter extends NotificationProvider {
  override readonly provider = IntegrationProvider.TELEGRAM_BOT;
  override readonly channel = IntegrationChannel.TELEGRAM;

  readonly #ssrfGuard: SsrfGuard;
  readonly #httpClient: PinnedHttpClient;

  constructor(ssrfGuard: SsrfGuard, httpClient: PinnedHttpClient) {
    super();
    this.#ssrfGuard = ssrfGuard;
    this.#httpClient = httpClient;
  }

  override async send(request: ProviderSendRequest): Promise<ProviderSendResult> {
    const credentials = parseTelegramCredentials(request.credentials);
    const chatId =
      request.target && request.target.trim().length > 0
        ? request.target.trim()
        : credentials.defaultChatId?.trim();

    if (!chatId) {
      throw new ProviderConfigurationError(
        this.provider,
        'Telegram chatId is required via target or credentials.defaultChatId',
      );
    }

    if (request.content.body.trim().length === 0) {
      throw new ProviderConfigurationError(
        this.provider,
        'Telegram message body must be a non-empty string',
      );
    }

    const baseUrl = (credentials.baseUrl ?? DEFAULT_TELEGRAM_BASE_URL).replace(/\/+$/, '');
    const endpoint = `${baseUrl}/bot${credentials.botToken}/sendMessage`;
    const body = JSON.stringify({
      chat_id: chatId,
      text: request.content.body,
      parse_mode: 'HTML',
    });

    return this.#executeTelegramRequest(
      endpoint,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body,
      },
      credentials.botToken,
    );
  }

  override async testConnection(
    credentials: ProviderCredentials,
    context: ProviderTestContext,
  ): Promise<ProviderSendResult> {
    const parsed = parseTelegramCredentials(credentials);
    const effectiveChatId =
      context.target && context.target.trim().length > 0
        ? context.target.trim()
        : parsed.defaultChatId?.trim();

    if (effectiveChatId) {
      return this.send({
        credentials: parsed,
        target: effectiveChatId,
        content: {
          body: '<b>KestrelMQ</b> connectivity verification ping succeeded.',
        },
      });
    }

    const baseUrl = (parsed.baseUrl ?? DEFAULT_TELEGRAM_BASE_URL).replace(/\/+$/, '');
    const endpoint = `${baseUrl}/bot${parsed.botToken}/getMe`;

    return this.#executeTelegramRequest(endpoint, { method: 'GET' }, parsed.botToken);
  }

  async #executeTelegramRequest(
    endpoint: string,
    init: { method: 'GET' | 'POST'; headers?: Record<string, string>; body?: string },
    botToken: string,
  ): Promise<ProviderSendResult> {
    return sendPinnedProviderRequest(this.#ssrfGuard, this.#httpClient, {
      provider: this.provider,
      label: 'Telegram Bot API',
      endpoint,
      ...init,
      secret: botToken,
    });
  }
}
