import type {
  EventDirection,
  IntegrationChannel,
  IntegrationProvider,
} from '../../../generated/prisma/enums.js';
import type { ProviderCredentials } from '../schemas/provider-credentials.schema.js';

export const DEFAULT_PROVIDER_TIMEOUT_MS = 10_000 as const;

export const NOTIFICATION_PROVIDERS = Symbol('NOTIFICATION_PROVIDERS');

export interface ProviderContent {
  readonly subject?: string;
  readonly body: string;
  readonly html?: string;
  readonly text?: string;
}

export interface SignedRequest {
  readonly headers: Readonly<Record<string, string>>;
  readonly rawBody: string;
}

export interface ProviderSendMetadata {
  readonly eventId?: string;
  readonly eventName?: string;
  readonly deliveryId?: string;
  readonly direction?: EventDirection;
  /** Owning tenant; scopes the sandbox sink SSRF exemption. */
  readonly workspaceId?: string;
  /** Called with the signature headers and exact body of a signed webhook, before it is sent. */
  readonly onSigned?: (signed: SignedRequest) => void;
  readonly workspaceSigningSecret?: string;
  /** Rotated-out secret still inside its grace window; adds a second `v1=` entry to the signature header. */
  readonly previousSigningSecret?: string;
  readonly timestampSec?: number;
}

export interface ProviderSendRequest {
  readonly credentials: ProviderCredentials;
  readonly target?: string;
  readonly content: ProviderContent;
  readonly metadata?: ProviderSendMetadata;
}

export interface ProviderTestContext {
  readonly target?: string;
  readonly workspaceId?: string;
  readonly workspaceSigningSecret?: string;
}

export interface ProviderSendResult {
  readonly provider: IntegrationProvider;
  readonly statusCode: number;
  readonly responseBody: string;
  readonly durationMs: number;
}

export abstract class NotificationProvider {
  abstract readonly provider: IntegrationProvider;
  abstract readonly channel: IntegrationChannel;

  abstract send(request: ProviderSendRequest): Promise<ProviderSendResult>;

  abstract testConnection(
    credentials: ProviderCredentials,
    context: ProviderTestContext,
  ): Promise<ProviderSendResult>;
}
