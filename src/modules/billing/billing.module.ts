import { Global, Module } from '@nestjs/common';
import { QueueModule } from '../../common/queue/queue.module.js';
import { BILLING_METER, LoggingBillingMeter } from './billing-meter.port.js';
import { DeliveryQuotaService } from './delivery-quota.service.js';
import { QuotaEvents } from './quota-events.js';

@Global()
@Module({
  imports: [QueueModule],
  providers: [
    QuotaEvents,
    { provide: BILLING_METER, useClass: LoggingBillingMeter },
    DeliveryQuotaService,
  ],
  exports: [DeliveryQuotaService, QuotaEvents, BILLING_METER],
})
export class BillingModule {}
