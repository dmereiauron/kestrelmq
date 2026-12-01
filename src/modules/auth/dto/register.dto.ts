import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsEmail, IsOptional, IsNotEmpty, IsString, MaxLength, MinLength } from 'class-validator';

export class RegisterDto {
  @ApiProperty({
    example: 'ada@kestrelmq.dev',
    maxLength: 255,
    description: 'Unique user email address',
  })
  @IsEmail()
  @MaxLength(255)
  email!: string;

  @ApiProperty({
    example: 'Str0ngPassw0rd!2026',
    minLength: 8,
    maxLength: 128,
    description: 'Plaintext password (hashed with Argon2id before storage)',
  })
  @IsString()
  @MinLength(8)
  @MaxLength(128)
  password!: string;

  @ApiProperty({
    example: 'Ada Lovelace',
    maxLength: 255,
    description: 'User full display name',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  fullName!: string;

  @ApiPropertyOptional({
    maxLength: 2048,
    description: 'Cloudflare Turnstile response token (required when CAPTCHA is enabled server-side)',
  })
  @IsOptional()
  @IsString()
  @MaxLength(2048)
  turnstileToken?: string;
}
