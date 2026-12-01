import { Global, Module } from '@nestjs/common';
import { PinnedHttpClient } from './pinned-http.client.js';
import { SsrfGuard } from './ssrf-guard.js';
import { TurnstileService } from './turnstile.service.js';

@Global()
@Module({
  providers: [SsrfGuard, PinnedHttpClient, TurnstileService],
  exports: [SsrfGuard, PinnedHttpClient, TurnstileService],
})
export class SecurityModule {}
