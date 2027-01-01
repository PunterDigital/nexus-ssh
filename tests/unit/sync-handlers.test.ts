import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BackendConfig } from '../../src/shared/types';

// Which sync calls connect to the server (#7499). The engine, the vault and IPC are faked.
const fake = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => Promise<{ success: boolean; error?: string }>>(),
  state: null as Record<string, unknown> | null,
  sync(direction: string, options: Record<string, unknown>) {
    this.calls.push([direction, options]);
    return { outcome: direction === 'push' ? 'pushed' : 'pulled' };
  },
  calls: [] as Array<[string, Record<string, unknown>]>,
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => Promise<{ success: boolean }>) =>
      fake.handlers.set(channel, fn),
  },
}));
vi.mock('../../src/main/vault/index', () => ({
  vaultEngine: { getVaultPath: () => '/vaults/Work.db', isUnlocked: () => false },
}));
vi.mock('../../src/main/vault/crud', () => ({
  getSyncState: async () => fake.state,
  upsertSyncState: async (state: Record<string, unknown>) => {
    fake.state = state;
  },
}));
vi.mock('../../src/main/sync/engine', () => ({
  syncEngine: {
    isBusy: () => false,
    push: async (_path: string, options: Record<string, unknown>) => fake.sync('push', options),
    pull: async (_path: string, options: Record<string, unknown>) => fake.sync('pull', options),
  },
}));

const { registerSyncHandlers } = await import('../../src/main/ipc/sync-handlers');
registerSyncHandlers();
const call = (channel: string, ...args: unknown[]) => fake.handlers.get(channel)!({}, ...args);

const config: BackendConfig = {
  type: 'ftp',
  host: 'files.example.com',
  username: 'syncer',
  password: 'made-up-pass',
  ftpTls: true,
};

describe('sync IPC handlers', () => {
  beforeEach(() => {
    fake.calls = [];
    fake.state = null;
  });

  it('saving the settings stores them without connecting', async () => {
    const result = await call('sync:configure', { backendType: 'ftp', backendConfig: config });
    expect(result.success).toBe(true);
    expect(fake.calls).toEqual([]);
    expect(JSON.parse(fake.state!.backend_config as string).backendConfig).toEqual(config);
  });

  it.each(['push', 'pull'])('sync:%s uses the saved settings, and the answer to a question', async (direction) => {
    await call('sync:configure', { backendType: 'ftp', backendConfig: config, conflictResolution: 'keep_remote' });
    const answer = { token: 't', keep: 'local' };
    expect((await call(`sync:${direction}`, answer)).success).toBe(true);
    expect((await call(`sync:${direction}`, { token: 't', keep: 'both' })).success).toBe(true);
    const options = { config, policy: 'keep_remote' };
    expect(fake.calls).toEqual([
      [direction, { ...options, answer }],
      [direction, { ...options, answer: undefined }],
    ]);
  });
});
