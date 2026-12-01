import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { RedisService } from '../redis/redis.service.js';
import {
  WORKSPACE_STATE_TTL_SEC,
  WorkspaceStateService,
  workspaceStateKey,
} from './workspace-state.service.js';
import { WorkspaceSuspendedException } from './workspace-suspended.exception.js';

const WORKSPACE_ID = '7b0e7a4e-2f44-4a3d-8f3b-0a1b2c3d4e5f';

function build(options: { cached?: string | null; db?: { isSuspended: boolean; suspendedReason: string | null } | null }) {
  const get = vi.fn().mockResolvedValue(options.cached ?? null);
  const setEx = vi.fn().mockResolvedValue(undefined);
  const del = vi.fn().mockResolvedValue(1);
  const findUnique = vi.fn().mockResolvedValue(options.db ?? null);
  const service = new WorkspaceStateService(
    { workspace: { findUnique } } as unknown as PrismaService,
    { get, setEx, del } as unknown as RedisService,
  );
  return { service, get, setEx, del, findUnique };
}

describe('WorkspaceStateService', () => {
  it('uses the workspace:{id}:state cache key', () => {
    expect(workspaceStateKey(WORKSPACE_ID)).toBe(`workspace:${WORKSPACE_ID}:state`);
  });

  it('rejects a suspended workspace from Redis alone (O(1), no database read)', async () => {
    const { service, findUnique, get } = build({
      cached: JSON.stringify({ isSuspended: true, suspendedReason: 'Payment overdue' }),
    });

    const error = await service.assertNotSuspended(WORKSPACE_ID).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(WorkspaceSuspendedException);
    expect(error).toMatchObject({ status: 402, reason: 'Payment overdue' });
    expect((error as WorkspaceSuspendedException).getResponse()).toEqual({
      code: 'WORKSPACE_SUSPENDED',
      message: 'Workspace ingestion is suspended',
      reason: 'Payment overdue',
    });
    expect(get).toHaveBeenCalledWith(workspaceStateKey(WORKSPACE_ID));
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('allows an active workspace from the cache without a database read', async () => {
    const { service, findUnique } = build({
      cached: JSON.stringify({ isSuspended: false, suspendedReason: null }),
    });

    await expect(service.assertNotSuspended(WORKSPACE_ID)).resolves.toBeUndefined();
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('falls back to PostgreSQL on a cache miss and populates the cache with a TTL', async () => {
    const { service, findUnique, setEx } = build({
      db: { isSuspended: true, suspendedReason: null },
    });

    await expect(service.assertNotSuspended(WORKSPACE_ID)).rejects.toMatchObject({
      status: 402,
      reason: null,
    });

    expect(findUnique).toHaveBeenCalledWith({
      where: { id: WORKSPACE_ID },
      select: { isSuspended: true, suspendedReason: true },
    });
    expect(setEx).toHaveBeenCalledWith(
      workspaceStateKey(WORKSPACE_ID),
      WORKSPACE_STATE_TTL_SEC,
      JSON.stringify({ isSuspended: true, suspendedReason: null }),
    );
  });

  it('treats a corrupt cache entry as a miss and re-reads PostgreSQL', async () => {
    const { service, findUnique } = build({
      cached: '{not json',
      db: { isSuspended: false, suspendedReason: null },
    });

    await expect(service.assertNotSuspended(WORKSPACE_ID)).resolves.toBeUndefined();
    expect(findUnique).toHaveBeenCalledTimes(1);
  });

  it('does not cache or block an unknown workspace', async () => {
    const { service, setEx } = build({ db: null });

    await expect(service.getState(WORKSPACE_ID)).resolves.toEqual({
      isSuspended: false,
      suspendedReason: null,
    });
    expect(setEx).not.toHaveBeenCalled();
  });

  it('keeps enforcing from PostgreSQL when Redis is unavailable', async () => {
    const { service, get, setEx } = build({ db: { isSuspended: true, suspendedReason: 'x' } });
    get.mockRejectedValue(new Error('redis down'));
    setEx.mockRejectedValue(new Error('redis down'));

    await expect(service.assertNotSuspended(WORKSPACE_ID)).rejects.toBeInstanceOf(
      WorkspaceSuspendedException,
    );
  });

  it('writes and clears the cached state', async () => {
    const { service, setEx, del } = build({});

    await service.setCachedState(WORKSPACE_ID, { isSuspended: false, suspendedReason: null });
    await service.clearCachedState(WORKSPACE_ID);

    expect(setEx).toHaveBeenCalledWith(
      workspaceStateKey(WORKSPACE_ID),
      WORKSPACE_STATE_TTL_SEC,
      JSON.stringify({ isSuspended: false, suspendedReason: null }),
    );
    expect(del).toHaveBeenCalledWith(workspaceStateKey(WORKSPACE_ID));
  });
});
