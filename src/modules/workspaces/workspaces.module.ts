import { Module } from '@nestjs/common';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard.js';
import { RolesGuard } from '../../common/guards/roles.guard.js';
import { AlertsModule } from '../alerts/alerts.module.js';
import { ApiKeysService } from './api-keys.service.js';
import { WorkspacesController } from './workspaces.controller.js';
import { WorkspacesService } from './workspaces.service.js';

@Module({
  imports: [AlertsModule],
  controllers: [WorkspacesController],
  providers: [WorkspacesService, ApiKeysService, JwtAuthGuard, RolesGuard],
  exports: [WorkspacesService],
})
export class WorkspacesModule {}
