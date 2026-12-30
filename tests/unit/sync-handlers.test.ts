import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BackendConfig } from '../../src/shared/types';

// Which sync calls connect to the server (#7499). The engine, the vault and IPC are faked.
const fake = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => Promise<{ success: boolean; error?: string }>>(),
  connected: [] as unknown[],
  state: null as Record<string, unknown> | null,
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => Promise<{ success: boolean }>) =>
      fake.handlers.set(channel, fn),
  },
}));
vi.mock('../../src/main/vault/index', () => ({
  vaultEngine: { getVaultPath: () => '/vaults/Work.db', isUnlocked: () => true },
}));
vi.mock('../../src/main/vault/crud', () => ({
  getSyncState: async () => fake.state,
  upsertSyncState: async (state: Record<string, unknown>) => {
    fake.state = state;
  },
}));
vi.mock('../../src/main/sync/engine', () => ({
  syncEngine: {
    configure: async (config: unknown) => {
      fake.connected.push(config);
    },
    push: async () => {},
    pull: async () => {},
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
    fake.connected = [];
    fake.state = null;
  });

  it('saving the settings stores them without connecting', async () => {
    const result = await call('sync:configure', { backendType: 'ftp', backendConfig: config });
    expect(result.success).toBe(true);
    expect(fake.connected).toEqual([]);
    expect(JSON.parse(fake.state!.backend_config as string).backendConfig).toEqual(config);
  });

  it.each(['sync:push', 'sync:pull'])('%s connects with the saved settings', async (channel) => {
    await call('sync:configure', { backendType: 'ftp', backendConfig: config });
    expect((await call(channel)).success).toBe(true);
    expect(fake.connected).toEqual([config]);
  });
});
