import 'reflect-metadata';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import { AppModule } from './app.module.js';
import { setupSwagger } from './common/swagger/swagger.config.js';
import type { EnvConfig } from './config/env.validation.js';
import { MCP_HTTP_PATH } from './modules/mcp/mcp.constants.js';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    rawBody: true,
  });

  const configService = app.get<ConfigService<EnvConfig, true>>(ConfigService);
  if (configService.get('TRUST_PROXY', { infer: true })) {
    app.set('trust proxy', 1);
  }
  const rawCorsOrigins = configService.get('CORS_ORIGINS', { infer: true });
  const corsOrigins = rawCorsOrigins
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);

  app.enableCors({
    origin: corsOrigins.includes('*') ? true : corsOrigins,
    credentials: true,
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'Idempotency-Key',
      'X-Request-Id',
      'X-Workspace-Id',
      'X-API-Key',
      'X-KestrelMQ-Client',
    ],
    exposedHeaders: [
      'X-RateLimit-Limit',
      'X-RateLimit-Remaining',
      'X-RateLimit-Reset',
      'Retry-After',
      'X-Request-Id',
    ],
  });

  app.useBodyParser('json', { limit: '256kb' });
  app.use(cookieParser());
  app.enableShutdownHooks();
  app.setGlobalPrefix('v1', {
    exclude: [MCP_HTTP_PATH, 'internal/{*path}', 'health/live', 'health/ready'],
  });
  setupSwagger(app);

  const port = configService.get('PORT', { infer: true });

  await app.listen(port, '0.0.0.0');
}

void bootstrap();
