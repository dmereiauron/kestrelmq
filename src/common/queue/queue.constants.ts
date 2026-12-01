export const DELIVERIES_QUEUE = 'deliveries' as const;
export const DELIVERIES_DLQ_QUEUE = 'deliveries-dlq' as const;
export const MAINTENANCE_QUEUE = 'maintenance' as const;
export const QUOTA_ALERTS_QUEUE = 'quota-alerts' as const;
export const OUTBOX_SWEEPER_QUEUE = 'outbox-sweeper' as const;
export const KESTREL_BACKOFF_TYPE = 'kestrel-exponential' as const;

export const DEFAULT_DELIVERY_MAX_ATTEMPTS = 5 as const;

export const DELIVERY_JOB_NAMES = {
  DELIVER_OUTBOUND: 'deliver-outbound',
  DELIVER_INBOUND: 'deliver-inbound',
} as const;

export const DLQ_JOB_NAMES = {
  DEAD_LETTER_DELIVERY: 'dead-letter-delivery',
} as const;

export const MAINTENANCE_JOB_NAMES = {
  CLEANUP_DELIVERY_ATTEMPTS: 'cleanup-delivery-attempts',
} as const;

export const OUTBOX_SWEEPER_JOB_NAMES = {
  SWEEP_PENDING_DELIVERIES: 'sweep-pending-deliveries',
} as const;

export interface OutboxSweepJobPayload {
  readonly nowMs?: number;
  readonly batchSize?: number;
}

export interface CleanupDeliveryAttemptsJobPayload {
  readonly nowMs?: number;
  readonly batchSize?: number;
  readonly maxBatchesPerPlan?: number;
}

export interface DeliveryJobPayload {
  readonly deliveryId: string;
  readonly workspaceId: string;
  readonly eventId: string;
}

export interface DlqJobPayload {
  readonly deliveryId: string;
  readonly workspaceId: string;
  readonly eventId: string;
  readonly errorMessage: string;
  readonly statusCode: number | null;
  readonly attemptsMade: number;
  readonly failedAt: string;
}

export const QUOTA_ALERT_JOB_NAMES = {
  SEND_QUOTA_ALERT: 'send-quota-alert',
} as const;

export const WORKSPACE_ALERT_JOB_NAMES = {
  INTEGRATION_PAUSED: 'integration-paused-alert',
} as const;

export interface IntegrationPausedAlertJobPayload {
  readonly workspaceId: string;
  readonly integrationId: string;
  readonly integrationName: string;
  readonly reason: string;
  readonly consecutiveFailures: number;
  /** ISO timestamp of the pause event (also part of the dedupe `jobId`). */
  readonly pausedAt: string;
}

export type QuotaAlertKind = 'WARNING' | 'LIMIT_REACHED' | 'OVERAGE_STARTED';

export interface QuotaAlertJobPayload {
  readonly workspaceId: string;
  /** UTC calendar month, `YYYY-MM`. */
  readonly period: string;
  readonly threshold: 80 | 100;
  readonly kind: QuotaAlertKind;
  readonly plan: string;
  readonly count: number;
  readonly limit: number;
}
