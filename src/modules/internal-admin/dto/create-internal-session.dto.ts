import { IsEmail, IsOptional, MaxLength } from 'class-validator';

export class CreateInternalSessionDto {
  @IsOptional()
  @IsEmail()
  @MaxLength(255)
  email?: string;
}
