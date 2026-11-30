import type { ConfigService } from '@nestjs/config';
import { describe, expect, it } from 'vitest';
import type { EnvConfig } from '../../config/env.validation.js';
import { WorkspacePlan } from '../../generated/prisma/enums.js';
import {
  canSelfManagePlan,
  DEFAULT_PLAN_LIMITS,
  isWorkspacePlan,
  parseWorkspacePlan,
  readPlanRateLimitConfig,
  resolvePlanLimits,
  SELECTABLE_WORKSPACE_PLANS,
} from './plan-entitlements.js';

describe('plan-entitlements', () => {
  it('defines the 2-tier FREE/PRO pricing defaults', () => {
    expect(SELECTABLE_WORKSPACE_PLANS).toEqual([WorkspacePlan.FREE, WorkspacePlan.PRO]);
    expect(DEFAULT_PLAN_LIMITS).toEqual({
      FREE: { rateLimitPerMinute: 60, monthlyDeliveries: 10_000, retentionDays: 7 },
      PRO: { rateLimitPerMinute: 3_000, monthlyDeliveries: 500_000, retentionDays: 30 },
    });
  });

  it('parses supported plans, maps legacy ENTERPRISE to PRO, and rejects unknown values', () => {
    expect(isWorkspacePlan('FREE')).toBe(true);
    expect(isWorkspacePlan('ENTERPRISE')).toBe(false);
    expect(parseWorkspacePlan('FREE')).toBe(WorkspacePlan.FREE);
    expect(parseWorkspacePlan('PRO')).toBe(WorkspacePlan.PRO);
    expect(parseWorkspacePlan('ENTERPRISE')).toBe(WorkspacePlan.PRO);
    expect(parseWorkspacePlan('pro')).toBeNull();
    expect(parseWorkspacePlan('__proto__')).toBeNull();
  });

  it('reads env quotas and normalises them to requests per minute', () => {
    const env: Record<string, number> = {
      RATE_LIMIT_WINDOW_MS: 60_000,
      RATE_LIMIT_FREE_MAX: 60,
      RATE_LIMIT_PRO_MAX: 3_000,
    };
    const configService = {
      get: (key: string) => env[key],
    } as unknown as ConfigService<EnvConfig, true>;

    const config = readPlanRateLimitConfig(configService);
    expect(config).toEqual({ windowMs: 60_000, maxRequestsByPlan: { FREE: 60, PRO: 3_000 } });
    expect(resolvePlanLimits(WorkspacePlan.FREE, config)).toEqual(DEFAULT_PLAN_LIMITS.FREE);
    expect(resolvePlanLimits(WorkspacePlan.PRO, config)).toEqual(DEFAULT_PLAN_LIMITS.PRO);

    const tenSecondWindow = { windowMs: 10_000, maxRequestsByPlan: { FREE: 5, PRO: 100 } };
    expect(resolvePlanLimits(WorkspacePlan.FREE, tenSecondWindow).rateLimitPerMinute).toBe(30);
    expect(resolvePlanLimits(WorkspacePlan.PRO, tenSecondWindow).rateLimitPerMinute).toBe(600);

    const hourWindow = { windowMs: 3_600_000, maxRequestsByPlan: { FREE: 1, PRO: 1 } };
    expect(resolvePlanLimits(WorkspacePlan.FREE, hourWindow).rateLimitPerMinute).toBe(1);
  });

  it('allows self-managed plan changes only in self-hosted billing mode', () => {
    expect(canSelfManagePlan('self-hosted')).toBe(true);
    expect(canSelfManagePlan('cloud')).toBe(false);
  });
});
