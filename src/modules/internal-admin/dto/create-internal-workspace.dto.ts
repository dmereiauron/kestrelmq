import { IsNotEmpty, IsString, MaxLength, MinLength } from 'class-validator';

export class CreateInternalWorkspaceDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  externalRef!: string;

  @IsString()
  @IsNotEmpty()
  @MinLength(2)
  @MaxLength(100)
  name!: string;
}
