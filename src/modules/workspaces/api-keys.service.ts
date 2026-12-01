import { Injectable, NotFoundException } from '@nestjs/common';
import { apiKeyCacheKey } from '../../common/guards/api-key.guard.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { RedisService } from '../../common/redis/redis.service.js';

@Injectable()
export class ApiKeysService {
  readonly #prismaService: PrismaService;
  readonly #redisService: RedisService;

  constructor(prismaService: PrismaService, redisService: RedisService) {
    this.#prismaService = prismaService;
    this.#redisService = redisService;
  }

  /** Marks the key revoked, then purges its auth cache entry so it is rejected immediately. */
  async revoke(workspaceId: string, keyId: string): Promise<void> {
    const key = await this.#findKey(workspaceId, keyId);
    await this.#prismaService.apiKey.updateMany({
      where: { id: key.id, workspaceId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    await this.#redisService.del(apiKeyCacheKey(key.keyHash));
  }

  /** Hard-deletes the key, then purges its auth cache entry. */
  async delete(workspaceId: string, keyId: string): Promise<void> {
    const key = await this.#findKey(workspaceId, keyId);
    await this.#prismaService.apiKey.deleteMany({ where: { id: key.id, workspaceId } });
    await this.#redisService.del(apiKeyCacheKey(key.keyHash));
  }

  async #findKey(workspaceId: string, keyId: string): Promise<{ id: string; keyHash: string }> {
    const key = await this.#prismaService.apiKey.findFirst({
      where: { id: keyId, workspaceId },
      select: { id: true, keyHash: true },
    });
    if (!key) {
      throw new NotFoundException('API key not found');
    }
    return key;
  }
}
