import { Injectable, OnApplicationShutdown, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import type { EnvConfig } from '../../config/env.validation.js';
import { PrismaClient } from '../../generated/prisma/client.js';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnApplicationShutdown {
  readonly #pool: pg.Pool;

  constructor(configService: ConfigService<EnvConfig, true>) {
    const connectionString = configService.get('POSTGRES_URL', { infer: true });
    const pool = new pg.Pool({ connectionString });
    const adapter = new PrismaPg(pool);
    super({ adapter });
    this.#pool = pool;
  }

  async onModuleInit(): Promise<void> {
    await this.$connect();
  }

  /** Runs after the HTTP server has closed, so in-flight requests keep their connections. */
  async onApplicationShutdown(): Promise<void> {
    await this.$disconnect();
    await this.#pool.end();
  }
}
