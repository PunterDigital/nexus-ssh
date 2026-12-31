import { beforeEach, describe, expect, it, vi } from 'vitest';

// The Lock button locks at once, whatever the sync location does (#7447).
const fake = vi.hoisted(() => ({
  log: [] as string[],
  unlocked: true,
  syncState: null as { backend_config: string } | null,
  prepare: (async () => ({ dir: 'copy' })) as () => Promise<unknown>,
}));
const log = (entry: string) => () => void fake.log.push(entry);

vi.mock('../../src/main/vault/index', () => ({
  vaultEngine: {
    isUnlocked: () => fake.unlocked,
    getVaultPath: () => (fake.unlocked ? 'C:/vaults/work.db' : null),
    requestLock: () => {
      fake.unlocked = false;
      fake.log.push('locked');
    },
  },
}));
vi.mock('../../src/main/vault/crud', () => ({
  getSyncState: async () => fake.syncState,
  findKnownHost: vi.fn(async () => [{ hostname: 'sync.test', port: 22, public_key: 'k' }]),
}));
const engine = vi.hoisted(() => ({
  prepareLockPush: vi.fn(),
  startLockPush: vi.fn(),
  discardLockPush: vi.fn(async () => {}),
  reportLockPush: vi.fn(),
}));
vi.mock('../../src/main/sync/engine', () => ({ syncEngine: engine }));
vi.mock('../../src/main/security/index', () => ({
  securityManager: { clearCopiedSecretNow: async () => {} },
}));
vi.mock('../../src/main/security/session-guard', () => ({
  sessionGuard: { hide: log('hidden'), closeAll: log('closed') },
}));

const { lockByUser } = await import('../../src/main/security/lock-by-user');

const stateFor = (extra: object = {}) => ({
  backend_config: JSON.stringify({
    backendConfig: { type: 'sftp', host: 'sync.test' },
    syncOnLock: true,
    ...extra,
  }),
});

beforeEach(() => {
  vi.clearAllMocks();
  fake.log = [];
  fake.unlocked = true;
  fake.syncState = stateFor();
  fake.prepare = async () => ({ dir: 'copy' });
  engine.prepareLockPush.mockImplementation(() => fake.prepare());
  engine.startLockPush.mockImplementation(log('upload'));
});

describe('lockByUser', () => {
  it('hides the sessions, locks, and only then uploads the copy', async () => {
    await lockByUser({ closeSessions: false });
    expect(fake.log).toEqual(['hidden', 'locked', 'upload']);
    // The trusted host keys go along: the locked vault can't be asked for them.
    expect(engine.prepareLockPush.mock.calls[0][2]).toEqual([
      expect.objectContaining({ hostname: 'sync.test' }),
    ]);
  });

  it('closes the sessions for a vault switch', async () => {
    await lockByUser({ closeSessions: true });
    expect(fake.log).toEqual(['closed', 'locked', 'upload']);
  });

  it('locks without an upload when sync on lock is off or not set up', async () => {
    for (const state of [null, stateFor({ syncOnLock: false })]) {
      fake.unlocked = true;
      fake.syncState = state;
      await lockByUser({ closeSessions: false });
      expect(fake.unlocked).toBe(false);
    }
    expect(engine.startLockPush).not.toHaveBeenCalled();
    expect(engine.reportLockPush).not.toHaveBeenCalled();
  });

  it('locks and reports when the copy fails', async () => {
    fake.prepare = async () => {
      throw new Error('disk full');
    };
    await lockByUser({ closeSessions: false });
    expect(fake.unlocked).toBe(false);
    expect(engine.reportLockPush).toHaveBeenCalledWith('disk full');
  });

  it('locks after a few seconds when the copy hangs, and throws a late copy away', async () => {
    vi.useFakeTimers();
    try {
      let finish: (copy: unknown) => void = () => {};
      fake.prepare = () => new Promise((resolve) => (finish = resolve));
      const locking = lockByUser({ closeSessions: false });
      await vi.advanceTimersByTimeAsync(3_000);
      await locking;
      expect(fake.unlocked).toBe(false);
      expect(engine.startLockPush).not.toHaveBeenCalled();
      expect(engine.reportLockPush).toHaveBeenCalledWith(expect.stringMatching(/in time/));

      finish({ dir: 'late' });
      await vi.advanceTimersByTimeAsync(0);
      expect(engine.discardLockPush).toHaveBeenCalledWith({ dir: 'late' });
    } finally {
      vi.useRealTimers();
    }
  });
});
