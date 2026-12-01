import { Module } from '@nestjs/common';
import { UsageReporterService } from './usage-reporter.service.js';

@Module({
  providers: [UsageReporterService],
  exports: [UsageReporterService],
})
export class UsageReporterModule {}
