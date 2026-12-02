import { Module } from '@nestjs/common';
import { QueueModule } from '../../common/queue/queue.module.js';
import { AlertsService } from './alerts.service.js';

/** Producer side only; `AlertProcessor` is registered by the worker. */
@Module({
  imports: [QueueModule],
  providers: [AlertsService],
  exports: [AlertsService],
})
export class AlertsModule {}
