import { IsIn, IsInt, Matches, Min, ValidateIf } from 'class-validator';
import { QUOTA_ALERT_TYPES, type QuotaAlertType } from '../../alerts/alert.types.js';

const isQuota = (dto: SendWorkspaceAlertDto): boolean => dto.type !== 'alert.test';

export class SendWorkspaceAlertDto {
  @IsIn([...QUOTA_ALERT_TYPES, 'alert.test'])
  type!: QuotaAlertType | 'alert.test';

  @ValidateIf(isQuota)
  @Matches(/^\d{4}-(0[1-9]|1[0-2])$/)
  periodKey!: string;

  @ValidateIf(isQuota)
  @IsInt()
  @Min(0)
  used!: number;

  @ValidateIf(isQuota)
  @IsInt()
  @Min(1)
  limit!: number;
}
