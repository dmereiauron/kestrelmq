import { BadRequestException, ConflictException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { randomBytes } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../../common/prisma/prisma.service.js';
import type { RedisService } from '../../common/redis/redis.service.js';
import type { BillingMode, EnvConfig } from '../../config/env.validation.js';
import { AuthService } from './auth.service.js';

interface Row {
  id: string;
  email: string;
  normalizedEmail: string | null;
}

describe('AuthService.register anti-abuse (BILLING_MODE=cloud)', () => {
  let rows: Row[];
  let createMock: ReturnType<typeof vi.fn>;

  const build = (billingMode: BillingMode): AuthService => {
    rows = [];
    createMock = vi.fn(async ({ data }: { data: { email: string; normalizedEmail: string | null; fullName: string } }) => {
      const row: Row = { id: `u${rows.length + 1}`, email: data.email, normalizedEmail: data.normalizedEmail };
      rows.push(row);
      return { id: row.id, email: row.email, fullName: data.fullName, createdAt: new Date() };
    });
    const prisma = {
      user: {
        findUnique: vi.fn(async ({ where }: { where: { email?: string; normalizedEmail?: string } }) =>
          rows.find(
            (r) =>
              (where.email !== undefined && r.email === where.email) ||
              (where.normalizedEmail !== undefined && r.normalizedEmail === where.normalizedEmail),
          ) ?? null,
        ),
        create: createMock,
      },
    } as unknown as PrismaService;
    const redis = { setEx: vi.fn().mockResolvedValue(undefined) } as unknown as RedisService;
    const config: Record<string, unknown> = {
      JWT_ACCESS_SECRET: randomBytes(32).toString('hex'),
      JWT_REFRESH_SECRET: randomBytes(32).toString('hex'),
      JWT_ACCESS_TTL_SEC: 900,
      JWT_REFRESH_TTL_SEC: 604800,
      BILLING_MODE: billingMode,
    };
    const configService = { get: (key: string): unknown => config[key] } as unknown as ConfigService<EnvConfig, true>;
    return new AuthService(prisma, redis, new JwtService(), configService);
  };

  const password = randomBytes(12).toString('hex');
  let service: AuthService;

  describe('cloud', () => {
    beforeEach(() => {
      service = build('cloud');
    });

    it('rejects gmail dot / +tag / googlemail aliases of an existing account with 409', async () => {
      await service.register({ email: 'john.doe@gmail.com', password, fullName: 'John' });
      expect(rows[0]?.normalizedEmail).toBe('johndoe@gmail.com');

      for (const alias of ['johndoe+1@gmail.com', 'j.o.h.n.d.o.e@gmail.com', 'JohnDoe@googlemail.com']) {
        await expect(service.register({ email: alias, password, fullName: 'Dupe' })).rejects.toBeInstanceOf(
          ConflictException,
        );
      }
      expect(rows).toHaveLength(1);
    });

    it('rejects disposable domains with 400 before touching the database', async () => {
      for (const email of ['a@mailinator.com', 'b@10minutemail.com', 'c@yopmail.com', 'd@guerrillamail.com']) {
        await expect(service.register({ email, password, fullName: 'Spam' })).rejects.toBeInstanceOf(
          BadRequestException,
        );
      }
      expect(createMock).not.toHaveBeenCalled();
    });

    it('still accepts distinct non-gmail addresses', async () => {
      await service.register({ email: 'a+1@example.com', password, fullName: 'A' });
      await service.register({ email: 'a+2@example.com', password, fullName: 'A2' });
      expect(rows).toHaveLength(2);
    });
  });

  describe('self-hosted', () => {
    it('does not normalize or block disposable domains', async () => {
      service = build('self-hosted');
      await service.register({ email: 'x+1@gmail.com', password, fullName: 'X' });
      await service.register({ email: 'x+2@gmail.com', password, fullName: 'X2' });
      await service.register({ email: 'y@mailinator.com', password, fullName: 'Y' });
      expect(rows.map((r) => r.normalizedEmail)).toEqual([null, null, null]);
    });
  });
});
