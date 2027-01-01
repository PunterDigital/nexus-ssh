import { beforeEach, describe, expect, it, vi } from 'vitest';

// The main process checks a new master password itself (#7487), and never an existing one.
// The vault engine and everything around it are faked.
type Result = { success: boolean; error?: string };
const fake = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => Promise<{ success: boolean; error?: string }>>(),
  calls: [] as string[],
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => Promise<Result>) =>
      fake.handlers.set(channel, fn),
  },
  shell: {},
}));
vi.mock('../../src/main/vault/index', () => ({
  vaultEngine: {
    getVaultPath: () => '/vaults/Work.db',
    isUnlocked: () => true,
    getDbKey: () => null,
    create: async () => void fake.calls.push('create'),
    unlock: async (_path: string, password: string) => void fake.calls.push(`unlock ${password}`),
    lock: () => void fake.calls.push('lock'),
  },
}));
vi.mock('../../src/main/ipc/fs-handlers', () => ({ resolveVaultDir: async () => '/vaults' }));
vi.mock('../../src/main/vault/crud', () => ({}));
vi.mock('../../src/main/ssh', () => ({ sshManager: {} }));
vi.mock('../../src/main/sftp', () => ({ sftpManager: {} }));
vi.mock('../../src/main/security', () => ({ securityManager: {} }));
vi.mock('../../src/main/hardware-key/index', () => ({ getStoreDir: () => '/keys', hardwareKeyManager: {} }));
vi.mock('fs', async (original) => {
  const real = await original<typeof import('fs')>();
  return { ...real, promises: { ...real.promises, mkdir: async () => undefined } };
});

const { registerVaultHandlers } = await import('../../src/main/ipc/vault-handlers');
registerVaultHandlers();
const call = (channel: string, ...args: unknown[]) => fake.handlers.get(channel)!({}, ...args);

describe('new master passwords', () => {
  beforeEach(() => {
    fake.calls = [];
  });

  it.each(['abcd', 'P@ssw0rd', 'Summer2026!'])('no vault is created with "%s"', async (password) => {
    const result = await call('vault:create', password, 'Work');
    expect(result).toMatchObject({ success: false, error: expect.stringMatching(/Too weak to use/) });
    expect(fake.calls).toEqual([]);
  });

  it('a strong one creates the vault', async () => {
    await call('vault:create', 'lantern gravel oyster window', 'Work');
    expect(fake.calls).toEqual(['create']);
  });

  it('a password change to a weak one is refused while the vault stays open', async () => {
    const result = await call('vault:change-password', 'abcd', 'abcde');
    expect(result.error).toMatch(/Too weak to use/);
    expect(fake.calls).toEqual([]);
  });

  it('a vault that has a short password still unlocks', async () => {
    expect(await call('vault:unlock', 'abc', '/vaults/Old.db')).toMatchObject({ success: true });
    expect(fake.calls).toEqual(['unlock abc']);
  });
});
