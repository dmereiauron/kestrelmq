import { Module } from '@nestjs/common';
import { InternalAdminController } from './internal-admin.controller.js';
import { InternalAdminService } from './internal-admin.service.js';
import { InternalSecretGuard } from './internal-secret.guard.js';

@Module({
  controllers: [InternalAdminController],
  providers: [InternalAdminService, InternalSecretGuard],
})
export class InternalAdminModule {}
