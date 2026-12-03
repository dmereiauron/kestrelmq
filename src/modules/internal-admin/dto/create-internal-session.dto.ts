import { IsEmail, IsIn, IsOptional, MaxLength } from 'class-validator';

export const INTERNAL_SESSION_ROLES = ['OWNER', 'ADMIN', 'MEMBER'] as const;
export type InternalSessionRole = (typeof INTERNAL_SESSION_ROLES)[number];

export class CreateInternalSessionDto {
  @IsOptional()
  @IsEmail()
  @MaxLength(255)
  email?: string;

  @IsOptional()
  @IsIn(INTERNAL_SESSION_ROLES)
  role?: InternalSessionRole;
}
