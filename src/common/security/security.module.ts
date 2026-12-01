import { Global, Module } from '@nestjs/common';
import { PinnedHttpClient } from './pinned-http.client.js';
import { SsrfGuard } from './ssrf-guard.js';

@Global()
@Module({
  providers: [SsrfGuard, PinnedHttpClient],
  exports: [SsrfGuard, PinnedHttpClient],
})
export class SecurityModule {}
