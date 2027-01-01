import { beforeEach, describe, expect, it, vi } from 'vitest';

// Open sessions belong to the vault they were opened from (#7432).
const fake = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  path: null as string | null,
  key: null as Buffer | null,
  opened: () => {},
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => unknown) => fake.handlers.set(channel, fn),
  },
}));
vi.mock('../../src/main/vault', () => ({
  vaultEngine: {
    onUnlocked: (listener: () => void) => {
      fake.opened = listener;
    },
    getVaultPath: () => fake.path,
    getDbKey: () => fake.key,
  },
}));
const ssh = vi.hoisted(() => ({
  destroyAll: vi.fn(),
  holdOutput: vi.fn(),
  connect: vi.fn(async () => 'new'),
  reconnectTarget: vi.fn(() => ({ hostId: 'h1' })),
  write: vi.fn(),
  resize: vi.fn(),
  disconnect: vi.fn(),
  markRendererReady: vi.fn(() => 'terminal history'),
  listSessions: vi.fn(() => [{ id: 's1' }]),
}));
vi.mock('../../src/main/ssh/index', () => ({ sshManager: ssh, HANDSHAKE_TIMEOUT_MS: 1 }));
vi.mock('../../src/main/ssh/host-key', () => ({
  hostKeyPrompter: { registerHandlers: () => {} },
  createHostVerifier: vi.fn(),
}));
const crud = vi.hoisted(() => ({
  resolveCredentials: vi.fn(async () => ({ hostname: 'web.test', port: 22, username: 'ops' })),
  getHost: vi.fn(async () => ({ id: 'h1', label: 'web', colour: null })),
  updateLastConnected: vi.fn(async () => {}),
}));
vi.mock('../../src/main/vault/crud', () => crud);
const sftp = vi.hoisted(() => ({
  destroyAll: vi.fn(),
  listDirectory: vi.fn(async () => ['file']),
  deleteItem: vi.fn(async () => {}),
}));
vi.mock('../../src/main/sftp/index', () => ({ sftpManager: sftp }));

const { LOCKED_WHILE_CONNECTING } = await import('../../src/main/ipc/ssh-handlers');
const { sessionGuard, SESSIONS_LOCKED } = await import('../../src/main/security/session-guard');
const { registerSSHHandlers } = await import('../../src/main/ipc/ssh-handlers');
const { registerSFTPHandlers } = await import('../../src/main/ipc/sftp-handlers');
const { IPC } = await import('../../src/shared/constants');

sessionGuard.init();
registerSSHHandlers();
registerSFTPHandlers();

const openVault = (path: string, key: string) => {
  fake.path = path;
  fake.key = Buffer.from(key.padEnd(32, '.'));
  fake.opened();
};
const call = (channel: string, ...args: unknown[]) => fake.handlers.get(channel)!(null, ...args);
const refused = { success: false, error: SESSIONS_LOCKED };

beforeEach(() => {
  sessionGuard.closeAll();
  openVault('C:/vaults/work.db', 'work-key');
  vi.clearAllMocks();
});

describe('session guard', () => {
  it('refuses every session call after the Lock button, and closes nothing', async () => {
    sessionGuard.hide();
    const calls = Object.entries(IPC).filter(
      ([name, channel]) =>
        fake.handlers.has(channel) && (/^SFTP_/.test(name) || (/^SSH_/.test(name) && name !== 'SSH_TEST_CONNECT')),
    );
    expect(calls.length).toBeGreaterThan(15);
    for (const [, channel] of calls) expect(await call(channel, 's1', 'x')).toEqual(refused);
    expect(ssh.write).not.toHaveBeenCalled();
    expect(ssh.holdOutput).toHaveBeenCalledTimes(1);
    expect(ssh.destroyAll).not.toHaveBeenCalled();
    expect(sftp.destroyAll).not.toHaveBeenCalled();
  });

  it('gives the sessions back once the same vault is open again, under any file name', async () => {
    const epoch = sessionGuard.epoch();
    sessionGuard.hide();
    openVault('C:/vaults/renamed.db', 'work-key');
    expect(await call(IPC.SSH_MARK_READY, 's1')).toEqual({ success: true, data: 'terminal history' });
    expect(await call(IPC.SFTP_LIST, 's1', '/')).toEqual({ success: true, data: ['file'] });
    expect(ssh.destroyAll).not.toHaveBeenCalled();
    expect(sessionGuard.epoch()).toBe(epoch);
  });

  it('closes the sessions when another vault is opened, also one with the same file name', () => {
    for (const path of ['C:/vaults/other.db', 'C:/vaults/work.db']) {
      openVault('C:/vaults/work.db', 'work-key');
      vi.clearAllMocks();
      const epoch = sessionGuard.epoch();
      sessionGuard.hide();
      openVault(path, 'other-key');
      expect(ssh.destroyAll).toHaveBeenCalledTimes(1);
      expect(sftp.destroyAll).toHaveBeenCalledTimes(1);
      expect(sessionGuard.epoch()).toBeGreaterThan(epoch);
    }
  });

  it('closes the sessions when their locked vault is deleted, also after a rename', () => {
    sessionGuard.hide();
    sessionGuard.vaultRenamed('C:/vaults/work.db', 'C:/vaults/old.db');
    sessionGuard.vaultDeleted('C:/vaults/work.db');
    expect(ssh.destroyAll).not.toHaveBeenCalled();
    sessionGuard.vaultDeleted('C:/vaults/old.db');
    expect(ssh.destroyAll).toHaveBeenCalledTimes(1);
  });

  it('keeps the sessions when the app reopens the open vault with a new key', () => {
    openVault('C:/vaults/work.db', 'key-after-password-change');
    expect(ssh.destroyAll).not.toHaveBeenCalled();
    // ...and the new key is the one that brings them back after a lock.
    sessionGuard.hide();
    openVault('C:/vaults/work.db', 'key-after-password-change');
    expect(ssh.destroyAll).not.toHaveBeenCalled();
  });
});

// A lock while a connection is opening (#8331).
describe('a lock while a session connects', () => {
  const during = (what: () => void) =>
    ssh.connect.mockImplementationOnce(async () => {
      what();
      return 'new';
    });
  const closed = { success: false, error: LOCKED_WHILE_CONNECTING };

  it('closes a new session that finishes after the lock', async () => {
    during(() => sessionGuard.hide());
    expect(await call(IPC.SSH_CONNECT, 'h1')).toEqual(closed);
    expect(ssh.disconnect).toHaveBeenCalledTimes(1);
    expect(crud.updateLastConnected).not.toHaveBeenCalled();
  });

  it('keeps it when the same vault is open again by then', async () => {
    during(() => {
      sessionGuard.hide();
      openVault('C:/vaults/work.db', 'work-key');
    });
    expect(await call(IPC.SSH_CONNECT, 'h1')).toMatchObject({ success: true });
    expect(ssh.disconnect).not.toHaveBeenCalled();
  });

  it('closes it when its vault is gone, also if another one is open', async () => {
    const switchVault = () => {
      sessionGuard.hide();
      openVault('C:/vaults/other.db', 'other-key');
    };
    during(switchVault);
    expect(await call(IPC.SSH_CONNECT, 'h1')).toEqual(closed);
    openVault('C:/vaults/work.db', 'work-key');
    during(() => sessionGuard.closeAll());
    openVault('C:/vaults/work.db', 'work-key');
    expect(await call(IPC.SSH_RECONNECT, 's1')).toEqual(closed);
    expect(ssh.disconnect).toHaveBeenCalledTimes(2);
  });

  it('keeps a dropped session that reconnects behind the lock screen: its tab is still there', async () => {
    during(() => sessionGuard.hide());
    crud.updateLastConnected.mockRejectedValueOnce(new Error('Vault is locked'));
    expect(await call(IPC.SSH_RECONNECT, 's1')).toEqual({
      success: true,
      data: { id: 's1', hostname: 'web.test', port: 22, username: 'ops' },
    });
    expect(ssh.disconnect).not.toHaveBeenCalled();
  });
});
