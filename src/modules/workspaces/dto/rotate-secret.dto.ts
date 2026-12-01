import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsInt, IsOptional, Max, Min } from 'class-validator';

export const MAX_SECRET_GRACE_PERIOD_HOURS = 720 as const;

export class RotateSecretDto {
  @ApiPropertyOptional({
    minimum: 0,
    maximum: MAX_SECRET_GRACE_PERIOD_HOURS,
    description:
      'Hours the outgoing secret keeps signing alongside the new one (`X-KestrelMQ-Signature: v1=<new>,v1=<old>`). ' +
      'Defaults to SECRET_ROTATION_GRACE_HOURS (24). `0` invalidates the old secret immediately.',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(MAX_SECRET_GRACE_PERIOD_HOURS)
  gracePeriodHours?: number;
}
