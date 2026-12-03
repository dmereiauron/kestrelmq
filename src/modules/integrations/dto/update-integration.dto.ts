import { ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsInt,
  IsNotEmptyObject,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

export class UpdateIntegrationDto {
  @ApiPropertyOptional({
    format: 'uuid',
    description: 'Optional workspace UUID fallback when x-workspace-id header is omitted',
  })
  @IsOptional()
  @IsUUID()
  workspaceId?: string;

  @ApiPropertyOptional({ minLength: 1, maxLength: 120, description: 'Human-readable integration name' })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  name?: string;

  @ApiPropertyOptional({
    type: 'object',
    additionalProperties: true,
    description: 'Replacement provider credentials (re-validated and re-encrypted)',
  })
  @IsOptional()
  @IsObject()
  @IsNotEmptyObject()
  credentials?: Record<string, unknown>;

  @ApiPropertyOptional({ description: 'Whether this integration is active for routing' })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @ApiPropertyOptional({
    example: 5,
    minimum: 1,
    maximum: 50,
    description: 'Maximum concurrent in-flight deliveries for this integration (1..50)',
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(50)
  maxConcurrency?: number;
}
