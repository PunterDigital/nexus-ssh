import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let idleSeconds = 0;
let unlocked = true;
const send = vi.fn();
const windows = [
  { isDestroyed: () => false, webContents: { send } },
  { isDestroyed: () => true, webContents: { send: () => { throw new Error('destroyed'); } } },
];
vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => windows },
  clipboard: { readText: vi.fn(async () => ''), writeText: vi.fn(async () => {}) },
  powerMonitor: { on: vi.fn(), getSystemIdleTime: vi.fn(() => idleSeconds) },
  ipcMain: { handle: vi.fn(), on: vi.fn(), once: vi.fn() },
}));
// Keep the native SQLCipher module and real connections out of this test.
vi.mock('../../src/main/vault', () => ({
  vaultEngine: {
    requestLock: vi.fn(() => {
      unlocked = false;
    }),
  },
}));
vi.mock('../../src/main/ssh', () => ({ sshManager: { destroyAll: vi.fn() } }));
vi.mock('../../src/main/sftp', () => ({ sftpManager: { destroyAll: vi.fn() } }));

const { securityManager, shouldIdleLock } = await import('../../src/main/security');
const { vaultEngine } = await import('../../src/main/vault');
const { sshManager } = await import('../../src/main/ssh');
const { sftpManager } = await import('../../src/main/sftp');

describe('a page that goes away takes the open vault with it (#7438)', () => {
  const listeners = new Map<string, (details?: unknown) => void>();
  securityManager.lockWithPage({
    on: (event: string, listener: () => void) => listeners.set(event, listener),
  } as never);
  beforeEach(() => vi.clearAllMocks());

  it('locks when the page loads again, its process ends or the window closes', () => {
    listeners.get('did-start-navigation')!({ isMainFrame: true, isSameDocument: false });
    listeners.get('render-process-gone')!();
    listeners.get('destroyed')!();
    expect(vaultEngine.requestLock).toHaveBeenCalledTimes(3);
    expect(sshManager.destroyAll).toHaveBeenCalledTimes(3);
  });

  it('ignores a new hash and anything inside a frame', () => {
    listeners.get('did-start-navigation')!({ isMainFrame: true, isSameDocument: true });
    listeners.get('did-start-navigation')!({ isMainFrame: false, isSameDocument: false });
    expect(vaultEngine.requestLock).not.toHaveBeenCalled();
  });
});

describe('shouldIdleLock', () => {
  it('locks once idle time reaches the timeout', () => {
    expect(shouldIdleLock(899, 15)).toBe(false);
    expect(shouldIdleLock(900, 15)).toBe(true);
    expect(shouldIdleLock(5000, 15)).toBe(true);
  });

  it('never locks when the timeout is 0 (disabled)', () => {
    expect(shouldIdleLock(1_000_000, 0)).toBe(false);
  });
});

describe('idle auto-lock', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    idleSeconds = 0;
    unlocked = true;
    vi.clearAllMocks();
    securityManager.setAutoLockTimeout(15);
  });
  afterEach(() => {
    securityManager.stopIdleMonitoring();
    delete process.env.NEXUS_DISABLE_IDLE_LOCK;
    delete process.env.NEXUS_USER_DATA_DIR;
    vi.useRealTimers();
  });

  it('locks the vault, drops sessions and tells the renderer when idle past the timeout', () => {
    securityManager.init();
    idleSeconds = 14 * 60;
    vi.advanceTimersByTime(30_000);
    expect(send).not.toHaveBeenCalled();

    idleSeconds = 15 * 60;
    vi.advanceTimersByTime(30_000);
    expect(unlocked).toBe(false);
    expect(sshManager.destroyAll).toHaveBeenCalled();
    expect(sftpManager.destroyAll).toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith('security:vault-locked');
  });

  it('drops sessions and tells the windows when the vault is already locked (#7436)', () => {
    // The Lock button (or a sync pull that is swapping the file) already closed the vault.
    unlocked = false;
    securityManager.lockVault();
    expect(vaultEngine.requestLock).toHaveBeenCalledTimes(1);
    expect(sshManager.destroyAll).toHaveBeenCalledTimes(1);
    expect(sftpManager.destroyAll).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('security:vault-locked');
  });

  it('still locks with NEXUS_DISABLE_IDLE_LOCK=1 outside a test profile (#5612)', () => {
    process.env.NEXUS_DISABLE_IDLE_LOCK = '1';
    delete process.env.NEXUS_USER_DATA_DIR;
    securityManager.init();
    idleSeconds = 60 * 60;
    vi.advanceTimersByTime(30_000);
    expect(send).toHaveBeenCalledWith('security:vault-locked');
  });

  it('does not poll idle time when NEXUS_DISABLE_IDLE_LOCK=1 in a test profile', () => {
    process.env.NEXUS_DISABLE_IDLE_LOCK = '1';
    process.env.NEXUS_USER_DATA_DIR = 'test-profile';
    securityManager.init();
    idleSeconds = 60 * 60;
    vi.advanceTimersByTime(120_000);
    expect(unlocked).toBe(true);
    expect(send).not.toHaveBeenCalled();
  });
});
