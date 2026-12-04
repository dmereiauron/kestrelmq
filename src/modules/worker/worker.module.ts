import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { CryptoModule } from '../../common/crypto/crypto.module.js';
import { PrismaModule } from '../../common/prisma/prisma.module.js';
import { QueueModule } from '../../common/queue/queue.module.js';
import { RedisModule } from '../../common/redis/redis.module.js';
import { SecurityModule } from '../../common/security/security.module.js';
import { validateEnv } from '../../config/env.validation.js';
import { AlertProcessor } from '../alerts/alert.processor.js';
import { AlertsModule } from '../alerts/alerts.module.js';
import { IntegrationsModule } from '../integrations/integrations.module.js';
import { ProvidersModule } from '../providers/providers.module.js';
import { RulesModule } from '../rules/rules.module.js';
import { TemplatesModule } from '../templates/templates.module.js';
import { TunnelCoreModule } from '../tunnel/tunnel.module.js';
import { UsageReporterModule } from '../usage-reporter/usage-reporter.module.js';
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
    ProvidersModule,
    IntegrationsModule,
    TemplatesModule,
    RulesModule,
    TunnelCoreModule,
    UsageReporterModule,
    AlertsModule,
  ],
  providers: [DeliveryProcessor, RetentionProcessor, OutboxSweeperProcessor, AlertProcessor],
  exports: [DeliveryProcessor, RetentionProcessor, OutboxSweeperProcessor, AlertProcessor],
})
export class WorkerModule {}
