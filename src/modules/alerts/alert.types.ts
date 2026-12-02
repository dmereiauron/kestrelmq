export const MAX_ALERT_URL_LENGTH = 2048 as const;
export const MAX_ALERT_ERROR_CHARS = 500 as const;

export const QUOTA_ALERT_TYPES = ['quota.warning', 'quota.exceeded', 'quota.overage'] as const;
export type QuotaAlertType = (typeof QUOTA_ALERT_TYPES)[number];

export interface DlqAlertEvent {
  readonly type: 'dlq.threshold';
  readonly workspaceId: string;
  readonly deliveryId: string;
  readonly eventName: string;
  readonly error: string;
  readonly timestamp: string;
}

export interface QuotaAlertEvent {
  readonly type: QuotaAlertType;
  readonly workspaceId: string;
  /** UTC month, `YYYY-MM`. */
  readonly periodKey: string;
  readonly used: number;
  readonly limit: number;
  readonly timestamp: string;
}

export interface TestAlertEvent {
  readonly type: 'alert.test';
  readonly workspaceId: string;
  readonly timestamp: string;
}

export type AlertEvent = DlqAlertEvent | QuotaAlertEvent | TestAlertEvent;

/** The destination URL is deliberately not part of the job; the worker reads the current one. */
export interface AlertJobPayload {
  readonly event: AlertEvent;
}
