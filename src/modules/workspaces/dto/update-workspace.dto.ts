import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsNotEmpty, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { SELECTABLE_WORKSPACE_PLANS } from '../../../common/billing/plan-entitlements.js';
import type { WorkspacePlan } from '../../../generated/prisma/enums.js';

export class UpdateWorkspaceDto {
  @ApiPropertyOptional({
    example: 'Acme Commerce',
    minLength: 2,
    maxLength: 100,
    description: 'Human-readable workspace name',
  })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MinLength(2)
  @MaxLength(100)
  name?: string;

  @ApiPropertyOptional({
    enum: SELECTABLE_WORKSPACE_PLANS,
    enumName: 'WorkspacePlan',
    example: 'PRO',
    description:
      'Workspace plan tier. Self-managed only when BILLING_MODE=self-hosted; rejected with 403 in cloud mode.',
  })
  @IsOptional()
  @IsIn(SELECTABLE_WORKSPACE_PLANS)
  plan?: WorkspacePlan;
}
