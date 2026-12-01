import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { MailModule } from '../../common/mail/mail.module.js';
import { CryptoModule } from '../../common/crypto/crypto.module.js';
import { PrismaModule } from '../../common/prisma/prisma.module.js';
import { QueueModule } from '../../common/queue/queue.module.js';
import { RedisModule } from '../../common/redis/redis.module.js';
import { SecurityModule } from '../../common/security/security.module.js';
import { validateEnv } from '../../config/env.validation.js';
import { IntegrationsModule } from '../integrations/integrations.module.js';
import { ProvidersModule } from '../providers/providers.module.js';
import { RulesModule } from '../rules/rules.module.js';
import { TemplatesModule } from '../templates/templates.module.js';
import { QuotaAlertProcessor } from './quota-alert.processor.js';
import { DeliveryProcessor } from './delivery.processor.js';
import { OutboxSweeperProcessor } from './outbox-sweeper.processor.js';
import { RetentionProcessor } from './retention.processor.js';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      ignoreEnvFile: process.env['NODE_ENV'] === 'test',
      validate: validateEnv,
    }),
    JwtModule.register({
      global: true,
    }),
    PrismaModule,
    RedisModule,
    QueueModule,
    CryptoModule,
    SecurityModule,
    MailModule,
    ProvidersModule,
    IntegrationsModule,
    TemplatesModule,
    RulesModule,
  ],
  providers: [DeliveryProcessor, RetentionProcessor, QuotaAlertProcessor, OutboxSweeperProcessor],
  exports: [DeliveryProcessor, RetentionProcessor, QuotaAlertProcessor, OutboxSweeperProcessor],
})
export class WorkerModule {}
