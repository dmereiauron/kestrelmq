import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { RedisService } from '../redis/redis.service.js';
import { WorkspaceSuspendedException } from './workspace-suspended.exception.js';

export interface WorkspaceState {
  readonly isSuspended: boolean;
  readonly suspendedReason: string | null;
}

export const WORKSPACE_STATE_TTL_SEC = 86_400;

export function workspaceStateKey(workspaceId: string): string {
  return `workspace:${workspaceId}:state`;
}

function parseState(raw: string): WorkspaceState | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) {
      return null;
    }
    const record = parsed as Record<string, unknown>;
    if (typeof record['isSuspended'] !== 'boolean') {
      return null;
    }
    return {
      isSuspended: record['isSuspended'],
      suspendedReason: typeof record['suspendedReason'] === 'string' ? record['suspendedReason'] : null,
    };
  } catch {
    return null;
  }
}

/**
 * Redis-cached workspace suspension state (`workspace:{id}:state`). Reads are O(1); a cache miss falls back to
 * PostgreSQL and repopulates the cache. The Internal Admin API writes the cache synchronously on every change.
 */
@Injectable()
export class WorkspaceStateService {
  readonly #logger = new Logger(WorkspaceStateService.name);
  readonly #prismaService: PrismaService;
  readonly #redisService: RedisService;

  constructor(prismaService: PrismaService, redisService: RedisService) {
    this.#prismaService = prismaService;
    this.#redisService = redisService;
  }

  async setCachedState(workspaceId: string, state: WorkspaceState): Promise<void> {
    await this.#redisService.setEx(
      workspaceStateKey(workspaceId),
      WORKSPACE_STATE_TTL_SEC,
      JSON.stringify(state),
    );
  }

  async clearCachedState(workspaceId: string): Promise<void> {
    await this.#redisService.del(workspaceStateKey(workspaceId));
  }

  async getState(workspaceId: string): Promise<WorkspaceState> {
    const cached = await this.#readCache(workspaceId);
    if (cached !== null) {
      return cached;
    }

    const workspace = await this.#prismaService.workspace.findUnique({
      where: { id: workspaceId },
      select: { isSuspended: true, suspendedReason: true },
    });
    // An unknown workspace cannot ingest anyway (auth rejects it); do not cache a state for it.
    if (!workspace) {
      return { isSuspended: false, suspendedReason: null };
    }

    const state: WorkspaceState = {
      isSuspended: workspace.isSuspended,
      suspendedReason: workspace.suspendedReason,
    };
    try {
      await this.setCachedState(workspaceId, state);
    } catch (error: unknown) {
      this.#logger.warn(`Failed to populate workspace state cache: ${describe(error)}`);
    }
    return state;
  }

  /** Throws `402 WORKSPACE_SUSPENDED` when the workspace is suspended. */
  async assertNotSuspended(workspaceId: string): Promise<void> {
    const state = await this.getState(workspaceId);
    if (state.isSuspended) {
      throw new WorkspaceSuspendedException(state.suspendedReason);
    }
  }

  async #readCache(workspaceId: string): Promise<WorkspaceState | null> {
    try {
      const raw = await this.#redisService.get(workspaceStateKey(workspaceId));
      return raw === null ? null : parseState(raw);
    } catch (error: unknown) {
      this.#logger.warn(`Workspace state cache read failed, using database: ${describe(error)}`);
      return null;
    }
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error';
}
