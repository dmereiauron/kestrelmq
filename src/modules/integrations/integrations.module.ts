import { Module } from '@nestjs/common';
import { QueueModule } from '../../common/queue/queue.module.js';
import { ProvidersModule } from '../providers/providers.module.js';
import { CircuitBreakerService } from './circuit-breaker.service.js';
import { IntegrationsController } from './integrations.controller.js';
import { IntegrationsService } from './integrations.service.js';

@Module({
  imports: [ProvidersModule, QueueModule],
  controllers: [IntegrationsController],
  providers: [IntegrationsService, CircuitBreakerService],
  exports: [IntegrationsService, CircuitBreakerService],
})
export class IntegrationsModule {}
