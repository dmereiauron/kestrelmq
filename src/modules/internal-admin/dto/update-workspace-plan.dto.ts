import { IsIn, IsInt, IsOptional, Max, Min } from 'class-validator';

export const PLAN_RETENTION_DAYS = { FREE: 7, PRO: 30 } as const;

export class UpdateWorkspacePlanDto {
  @IsIn(Object.keys(PLAN_RETENTION_DAYS))
  plan!: keyof typeof PLAN_RETENTION_DAYS;

  /** Overrides the plan default. */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(3650)
  retentionDays?: number;
}
