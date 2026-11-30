import { Logger } from '@nestjs/common';

export const BILLING_METER = Symbol('BILLING_METER');

export interface OverageMeterRecord {
  readonly workspaceId: string;
  /** UTC calendar month, `YYYY-MM`. */
  readonly period: string;
  /** Deliveries added beyond the included allowance by this increment. */
  readonly overageDelta: number;
  readonly totalCount: number;
  /** Cumulative overage for the period (`totalCount - included`). */
  readonly overageTotal: number;
}

/**
 * Receives metered overage so it can be billed. The default implementation only writes a structured audit log;
 * a `PolarBillingMeterAdapter` (enabled by `POLAR_ACCESS_TOKEN`) can replace it. Adapters that call external
 * services must enqueue the call to a worker rather than doing network I/O in the request path.
 */
export interface BillingMeterPort {
  recordOverage(record: OverageMeterRecord): Promise<void>;
}

export class LoggingBillingMeter implements BillingMeterPort {
  readonly #logger = new Logger('BillingMeter');

  async recordOverage(record: OverageMeterRecord): Promise<void> {
    this.#logger.log(JSON.stringify({ audit: 'billing.overage_metered', ...record }));
  }
}
