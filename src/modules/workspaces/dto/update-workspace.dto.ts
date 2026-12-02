import { ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
  ValidateIf,
} from 'class-validator';
import { MAX_ALERT_URL_LENGTH } from '../../alerts/alert.types.js';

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
    type: String,
    nullable: true,
    maxLength: MAX_ALERT_URL_LENGTH,
    description:
      'Slack, Discord, Telegram `sendMessage?chat_id=` or custom webhook URL for operator alerts. `null` or `""` removes it.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(MAX_ALERT_URL_LENGTH)
  alertWebhookUrl?: string | null;

  @ApiPropertyOptional({ description: 'Alert when a delivery is dead-lettered' })
  @ValidateIf((_dto, value) => value !== undefined)
  @IsBoolean()
  dlqAlertsEnabled?: boolean;
}
