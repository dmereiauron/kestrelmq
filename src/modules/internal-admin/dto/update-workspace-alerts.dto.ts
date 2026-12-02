import { IsBoolean, IsOptional, IsString, MaxLength, ValidateIf } from 'class-validator';
import { MAX_ALERT_URL_LENGTH } from '../../alerts/alert.types.js';

export class UpdateWorkspaceAlertsDto {
  /** `null` or `""` removes the destination. */
  @IsOptional()
  @IsString()
  @MaxLength(MAX_ALERT_URL_LENGTH)
  alertWebhookUrl?: string | null;

  @ValidateIf((_dto, value) => value !== undefined)
  @IsBoolean()
  dlqAlertsEnabled?: boolean;
}
