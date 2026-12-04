import { Global, Module } from '@nestjs/common';
import { TunnelGateway } from './tunnel.gateway.js';
import { TunnelService } from './tunnel.service.js';

@Global()
@Module({
  providers: [TunnelService],
  exports: [TunnelService],
})
export class TunnelCoreModule {}

@Module({
  imports: [TunnelCoreModule],
  providers: [TunnelGateway],
  exports: [TunnelCoreModule, TunnelGateway],
})
export class TunnelModule {}
