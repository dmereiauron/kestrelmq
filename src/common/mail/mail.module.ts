import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { EnvConfig } from '../../config/env.validation.js';
import { MAIL_PROVIDER, type MailProviderPort, NoopMailProvider, ResendMailProvider } from './mail.port.js';

@Global()
@Module({
  providers: [
    {
      provide: MAIL_PROVIDER,
      inject: [ConfigService],
      useFactory: (configService: ConfigService<EnvConfig, true>): MailProviderPort => {
        const apiKey = configService.get('RESEND_API_KEY', { infer: true });
        const from = configService.get('MAIL_FROM', { infer: true });
        return apiKey !== undefined && from !== undefined
          ? new ResendMailProvider(apiKey, from)
          : new NoopMailProvider();
      },
    },
  ],
  exports: [MAIL_PROVIDER],
})
export class MailModule {}
