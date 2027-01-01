import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Syncs that run by themselves follow the saved settings and the vault (#7444).
const fake = vi.hoisted(() => ({
  open: null as string | null,
  state: null as Record<string, unknown> | null,
  unlocked: () => {},
  busy: false,
  syncs: [] as unknown[][],
}));
vi.mock('../../src/main/vault/index', () => ({
  vaultEngine: {
    isUnlocked: () => fake.open !== null,
    getVaultPath: () => fake.open,
    onUnlocked: (listener: () => void) => {
      fake.unlocked = listener;
    },
  },
}));
vi.mock('../../src/main/vault/crud', () => ({ getSyncState: async () => fake.state }));
vi.mock('../../src/main/sync/engine', () => ({
  syncEngine: {
    isBusy: () => fake.busy,
    flushHistory: async () => {},
    sync: async (...args: unknown[]) => void fake.syncs.push(args),
  },
}));

const { initSyncSchedule, refreshSyncSchedule, stopSyncSchedule } = await import('../../src/main/sync/schedule');
initSyncSchedule();

const backendConfig = { type: 'filesystem', directoryPath: 'D:/sync' };
const settings = (extra: object = {}, interval = 300, enabled = true) => ({
  backend_config: JSON.stringify({ backendConfig, conflictResolution: 'keep_local', ...extra }),
  sync_interval: interval,
  enabled,
});
const unlock = async (path = 'a.db') => {
  fake.open = path;
  fake.unlocked();
  await vi.advanceTimersByTimeAsync(0);
};
const requests = () => fake.syncs.map(([request]) => request);

beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(fake, { open: null, state: settings(), busy: false, syncs: [] });
});
afterEach(() => {
  stopSyncSchedule();
  vi.useRealTimers();
});

describe('sync schedule', () => {
  it('brings changes in once after an unlock, then syncs at the interval', async () => {
    await unlock();
    await vi.advanceTimersByTimeAsync(601_000);
    expect(fake.syncs).toEqual([
      ['launch', 'a.db', { config: backendConfig, policy: 'keep_local' }],
      ['auto', 'a.db', { config: backendConfig, policy: 'keep_local' }],
      ['auto', 'a.db', { config: backendConfig, policy: 'keep_local' }],
    ]);
  });

  it('follows settings saved while the vault is open', async () => {
    fake.state = settings({ syncOnLaunch: false }, 0);
    await unlock();
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(fake.syncs).toEqual([]);

    fake.state = settings({}, 60);
    await refreshSyncSchedule();
    await vi.advanceTimersByTimeAsync(121_000);
    expect(requests()).toEqual(['auto', 'auto']);

    fake.state = settings({}, 60, false);
    await refreshSyncSchedule();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(requests()).toHaveLength(2);
  });

  it('ends with the vault, and another vault gets its own timer', async () => {
    await unlock();
    fake.open = null;
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(fake.syncs).toEqual([]);
    await unlock('b.db');
    await vi.advanceTimersByTimeAsync(301_000);
    expect(fake.syncs.map(([, path]) => path)).toEqual(['b.db', 'b.db']);
  });

  it('a pull that opens the vault again is not a launch, and a running sync is not doubled', async () => {
    fake.busy = true;
    await unlock();
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(fake.syncs).toEqual([]);
  });
});
