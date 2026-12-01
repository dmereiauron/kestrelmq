import { ApiProperty } from '@nestjs/swagger';
import { IsIn } from 'class-validator';
import { SANDBOX_MODES, type SandboxMode } from '../sandbox.service.js';

export class UpdateSandboxConfigDto {
  @ApiProperty({
    enum: SANDBOX_MODES,
    example: '500',
    description:
      "Simulated receiver behaviour: '200' OK, '500' failure (retries + DLQ), '429' rate-limited (Retry-After: 5), 'timeout' (12s delay)",
  })
  @IsIn(SANDBOX_MODES)
  mode!: SandboxMode;
}
