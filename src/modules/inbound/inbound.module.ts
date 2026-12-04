import { Module } from '@nestjs/common';
import { RateLimitGuard } from '../../common/guards/rate-limit.guard.js';
import { QueueModule } from '../../common/queue/queue.module.js';
import { InboundGatewayController } from './inbound-gateway.controller.js';
import { InboundSourcesController } from './inbound-sources.controller.js';
import { InboundService } from './inbound.service.js';

@Module({
  imports: [QueueModule],
  controllers: [InboundSourcesController, InboundGatewayController],
  providers: [InboundService, RateLimitGuard],
  exports: [InboundService],
})
export class InboundModule {}
