import { Logger } from '@nestjs/common';

export const MAIL_PROVIDER = Symbol('MAIL_PROVIDER');

export interface MailMessage {
  readonly to: readonly string[];
  readonly subject: string;
  readonly text: string;
}

/**
 * Outbound transactional mail port. Implementations perform network I/O, so they must only be invoked from
 * BullMQ workers, never from HTTP request handlers.
 */
export interface MailProviderPort {
  send(message: MailMessage): Promise<void>;
}

/** Default when `RESEND_API_KEY` is unset: records the notification intent and sends nothing. */
export class NoopMailProvider implements MailProviderPort {
  readonly #logger = new Logger(NoopMailProvider.name);

  async send(message: MailMessage): Promise<void> {
    this.#logger.log(
      JSON.stringify({
        message: 'Mail provider not configured; notification not sent',
        subject: message.subject,
        recipientCount: message.to.length,
      }),
    );
  }
}

const RESEND_ENDPOINT = 'https://api.resend.com/emails';
const RESEND_TIMEOUT_MS = 10_000;

export class ResendMailProvider implements MailProviderPort {
  readonly #apiKey: string;
  readonly #from: string;

  constructor(apiKey: string, from: string) {
    this.#apiKey = apiKey;
    this.#from = from;
  }

  async send(message: MailMessage): Promise<void> {
    if (message.to.length === 0) {
      return;
    }

    const response = await fetch(RESEND_ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.#apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: this.#from,
        to: [...message.to],
        subject: message.subject,
        text: message.text,
      }),
      signal: AbortSignal.timeout(RESEND_TIMEOUT_MS),
    });

    if (!response.ok) {
      throw new Error(`Resend API responded with HTTP ${response.status}`);
    }
  }
}
