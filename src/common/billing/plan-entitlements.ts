import type { ConfigService } from '@nestjs/config';
import type { BillingMode, EnvConfig } from '../../config/env.validation.js';
import { WorkspacePlan } from '../../generated/prisma/enums.js';

export interface PlanLimits {
  readonly rateLimitPerMinute: number;
  readonly monthlyDeliveries: number;
  readonly retentionDays: number;
}

/** Tier defaults for the 2-tier pricing model (`FREE`, `PRO`). */
export const DEFAULT_PLAN_LIMITS: Readonly<Record<WorkspacePlan, PlanLimits>> = {
  [WorkspacePlan.FREE]: {
    rateLimitPerMinute: 60,
    monthlyDeliveries: 10_000,
    retentionDays: 7,
  },
  [WorkspacePlan.PRO]: {
    rateLimitPerMinute: 3_000,
    monthlyDeliveries: 500_000,
    retentionDays: 30,
  },
};

export const SELECTABLE_WORKSPACE_PLANS: readonly WorkspacePlan[] = [
  WorkspacePlan.FREE,
  WorkspacePlan.PRO,
];

/** Retired tiers and the tier they map to. */
const LEGACY_PLAN_ALIASES: ReadonlyMap<string, WorkspacePlan> = new Map([
  ['ENTERPRISE', WorkspacePlan.PRO],
]);

export function isWorkspacePlan(value: string): value is WorkspacePlan {
  return value === WorkspacePlan.FREE || value === WorkspacePlan.PRO;
}

/**
 * Resolves a stored or cached plan string to a supported tier. Legacy `ENTERPRISE`
 * maps to `PRO`; unrecognised values return `null`.
 */
export function parseWorkspacePlan(value: string): WorkspacePlan | null {
  if (isWorkspacePlan(value)) {
    return value;
  }
  return LEGACY_PLAN_ALIASES.get(value) ?? null;
}

export interface PlanRateLimitConfig {
  readonly windowMs: number;
  readonly maxRequestsByPlan: Readonly<Record<WorkspacePlan, number>>;
}

/**
 * Reads the effective per-window quota for each plan. `RATE_LIMIT_<PLAN>_MAX` env vars
 * act as explicit (self-hosted) overrides of the tier defaults.
 */
export function readPlanRateLimitConfig(
  configService: ConfigService<EnvConfig, true>,
): PlanRateLimitConfig {
  return {
    windowMs: configService.get('RATE_LIMIT_WINDOW_MS', { infer: true }),
    maxRequestsByPlan: {
      [WorkspacePlan.FREE]: configService.get('RATE_LIMIT_FREE_MAX', { infer: true }),
      [WorkspacePlan.PRO]: configService.get('RATE_LIMIT_PRO_MAX', { infer: true }),
    },
  };
}

/** Effective limits for a plan, with the configured request quota normalised to req/min. */
export function resolvePlanLimits(plan: WorkspacePlan, config: PlanRateLimitConfig): PlanLimits {
  const defaults = DEFAULT_PLAN_LIMITS[plan];
  const maxRequests = config.maxRequestsByPlan[plan];
  const rateLimitPerMinute = Math.max(1, Math.floor((maxRequests * 60_000) / config.windowMs));

  return {
    rateLimitPerMinute,
    monthlyDeliveries: defaults.monthlyDeliveries,
    retentionDays: defaults.retentionDays,
  };
}

export function canSelfManagePlan(billingMode: BillingMode): boolean {
  return billingMode === 'self-hosted';
}
