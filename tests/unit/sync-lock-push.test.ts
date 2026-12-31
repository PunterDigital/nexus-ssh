import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { syncEngine } from '../../src/main/sync/engine';
import type { SyncBackend } from '../../src/main/sync/types';
import { IPC } from '../../src/shared/constants';
import type { BackendConfig } from '../../src/shared/types';

// The upload after a lock: a copy of the vault, sent in the background (#7447).
let localDir: string;
let remoteDir: string;
let dbPath: string;
let config: BackendConfig;
const send = vi.fn();
const originalVault = syncEngine.vault;
const originalLimit = syncEngine.lockPushLimitMs;
const remote = (name: string) => path.join(remoteDir, name);
const results = () => send.mock.calls.filter(([c]) => c === IPC.SYNC_LOCK_RESULT).map(([, e]) => e);

/** A backend whose upload does what `upload` says; everything else works. */
function backendWith(upload: SyncBackend['upload'], connect: SyncBackend['connect'] = async () => {}) {
  const disconnect = vi.fn(async () => {});
  const backend: SyncBackend = {
    type: 'filesystem',
    displayName: 'Fake',
    connect,
    disconnect,
    testConnection: async () => true,
    upload,
    download: async () => {},
    getRemoteMetadata: async () => null,
  };
  vi.spyOn(syncEngine, 'createBackend').mockReturnValue(backend);
  return { disconnect };
}

beforeEach(() => {
  localDir = mkdtempSync(path.join(tmpdir(), 'nexus-lock-local-'));
  remoteDir = mkdtempSync(path.join(tmpdir(), 'nexus-lock-remote-'));
  dbPath = path.join(localDir, 'work.db');
  writeFileSync(dbPath, 'encrypted vault');
  writeFileSync(`${dbPath}.salt`, 'salt');
  config = { type: 'filesystem', directoryPath: remoteDir };
  send.mockClear();
  syncEngine.setMainWindow({ isDestroyed: () => false, webContents: { send } } as never);
  syncEngine.vault = () => ({ bumpGenerationIfOpen: async () => {} }) as never;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await syncEngine.disconnect();
  syncEngine.vault = originalVault;
  syncEngine.lockPushLimitMs = originalLimit;
  rmSync(localDir, { recursive: true, force: true });
  rmSync(remoteDir, { recursive: true, force: true });
});

describe('sync after a lock', () => {
  it('uploads the vault as it was at the lock, then removes the copy', async () => {
    const prepared = (await syncEngine.prepareLockPush(dbPath, config))!;
    writeFileSync(dbPath, 'changed after the lock');
    syncEngine.startLockPush(prepared);
    expect(syncEngine.hasLockPush()).toBe(true);
    await syncEngine.lockPushSettled(5_000);

    expect(readFileSync(remote('work.db'), 'utf8')).toBe('encrypted vault');
    expect(readFileSync(remote('work.db.salt'), 'utf8')).toBe('salt');
    expect(existsSync(prepared.dir)).toBe(false);
    expect(syncEngine.hasLockPush()).toBe(false);
    expect(results()).toEqual([null]);
  });

  it('a later push waits for it, so an older copy never lands on top', async () => {
    const order: string[] = [];
    let finish = () => {};
    const slow = new Promise<void>((resolve) => (finish = resolve));
    backendWith(async (from) => {
      const content = readFileSync(from, 'utf8');
      if (content === 'encrypted vault') await slow;
      order.push(content);
    });
    await syncEngine.configure(config);
    const prepared = (await syncEngine.prepareLockPush(dbPath, config))!;
    writeFileSync(dbPath, 'newer vault');
    syncEngine.startLockPush(prepared);
    const push = syncEngine.push(dbPath);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(order).toEqual([]);
    finish();
    await push;
    expect(order).toEqual(['encrypted vault', 'salt', 'newer vault', 'salt']);
  });

  it('gives up on a location that hangs, cuts it off and says so', async () => {
    syncEngine.lockPushLimitMs = 50;
    const { disconnect } = backendWith(() => new Promise(() => {}));
    const prepared = (await syncEngine.prepareLockPush(dbPath, config))!;
    syncEngine.startLockPush(prepared);
    await syncEngine.lockPushSettled(5_000);
    expect(results()).toEqual([expect.stringMatching(/too long/)]);
    expect(syncEngine.getStatus()).toMatchObject({ syncing: false, lastError: expect.stringMatching(/too long/) });
    expect(disconnect).toHaveBeenCalled();
    expect(existsSync(prepared.dir)).toBe(false);
  });

  it('reports why it failed, and hands the backend the host keys from before the lock', async () => {
    const connect = vi.fn(async () => {
      throw new Error("The SFTP server's host key has changed");
    });
    backendWith(async () => {}, connect);
    const knownHosts = [{ hostname: 'sync.test' }] as never;
    syncEngine.startLockPush((await syncEngine.prepareLockPush(dbPath, config, knownHosts))!);
    await syncEngine.lockPushSettled(5_000);
    expect(connect).toHaveBeenCalledWith(config, { knownHosts });
    expect(results()).toEqual(["The SFTP server's host key has changed"]);
  });
});

describe('configure', () => {
  it('puts a failed connection in the status, and clears it once one works', async () => {
    const connect = vi.fn(async () => {});
    connect.mockRejectedValueOnce(new Error('no route'));
    backendWith(async () => {}, connect);
    await expect(syncEngine.configure(config)).rejects.toThrow('no route');
    expect(syncEngine.getStatus().lastError).toBe('no route');
    expect(send).toHaveBeenCalledWith(
      IPC.SYNC_STATUS_UPDATE,
      expect.objectContaining({ state: 'error', lastError: 'no route' }),
    );
    await syncEngine.configure(config);
    expect(syncEngine.getStatus().lastError).toBeNull();
  });
});
