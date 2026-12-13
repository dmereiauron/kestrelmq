import { IsISO8601, Matches, MaxLength, ValidateIf } from 'class-validator';

export class ReplayFailedDto {
  @ValidateIf((_, value) => value !== undefined)
  @MaxLength(128)
  @Matches(/^(?:[a-zA-Z0-9_.:-]+\*?|\*)$/)
  eventName?: string;

  @ValidateIf((_, value) => value !== undefined)
  @IsISO8601({ strict: true })
  from?: string;

  @ValidateIf((_, value) => value !== undefined)
  @IsISO8601({ strict: true })
  to?: string;
}
