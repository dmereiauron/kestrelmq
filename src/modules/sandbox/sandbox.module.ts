import { Module } from '@nestjs/common';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard.js';
import { RolesGuard } from '../../common/guards/roles.guard.js';
import { SandboxController } from './sandbox.controller.js';
import { SandboxService } from './sandbox.service.js';

@Module({
  controllers: [SandboxController],
  providers: [SandboxService, JwtAuthGuard, RolesGuard],
})
export class SandboxModule {}
