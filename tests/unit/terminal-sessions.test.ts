import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Group, Host, SSHSession, Snippet } from '../../src/shared/types';
import { addressText, hostUsername, wentToHost } from '../../src/renderer/lib/host-address';

// A session keeps the address it connected with, whatever happens to its host (#7496).
const vault = vi.hoisted(() => ({
  hosts: [] as Host[],
  groups: [] as Group[],
  snippets: [] as Snippet[],
}));
vi.mock('../../src/renderer/stores/vault-store', () => ({ useVaultStore: { getState: () => vault } }));
vi.mock('../../src/renderer/stores/ui-store', () => ({
  useUIStore: { getState: () => ({ addNotification: vi.fn() }) },
}));
vi.mock('../../src/renderer/lib/terminal-options', () => ({ setCachedTerminalPrefs: vi.fn() }));

let next = 0;
/** Main connects to where the host points at that moment. */
const address = (id: string) => {
  const host = vault.hosts.find((h) => h.id === 'h1')!;
  return { id, hostname: host.hostname, port: host.port, username: hostUsername(host, vault.groups) ?? '' };
};
const ssh = {
  connect: vi.fn(async () => address(`s${++next}`)),
  reconnect: vi.fn(async (id: string) => address(id)),
  write: vi.fn(async () => {}),
};
vi.stubGlobal('window', { nexus: { ssh } });

const { useTerminalStore } = await import('../../src/renderer/stores/terminal-store');
const store = () => useTerminalStore.getState();
const group = (id: string, parent_id: string | null, default_username: string | null) =>
  ({ id, parent_id, default_username }) as Group;
const host = (change: Partial<Host> = {}) =>
  ({ id: 'h1', label: 'Web', hostname: 'a.test', port: 22, username: 'root', group_id: null, ...change }) as Host;
const connect = async (kind: 'connectSession' | 'openSftpSession' = 'connectSession') => {
  await store()[kind]('h1');
  await vi.waitFor(() => expect(store().sessions.every((s) => s.status === 'connected')).toBe(true));
};

beforeEach(() => {
  store().reset();
  next = 0;
  vi.clearAllMocks();
  Object.assign(vault, { hosts: [host()], groups: [], snippets: [] });
});

describe('sessions and edited hosts', () => {
  it('uses an open session again only while it goes where the host points', async () => {
    await connect();
    await store().connectSession('h1');
    expect(ssh.connect).toHaveBeenCalledTimes(1);

    vault.hosts = [host({ hostname: 'b.test' })];
    await connect();
    expect(ssh.connect).toHaveBeenCalledTimes(2);
    expect(store().sessions.map((s) => s.hostname)).toEqual(['a.test', 'b.test']);

    // Back to the first address: its session is still there
    vault.hosts = [host()];
    await store().connectSession('h1');
    expect(ssh.connect).toHaveBeenCalledTimes(2);
    expect(store().activeSessionId).toBe('s1');
  });

  it('does the same for SFTP', async () => {
    await connect('openSftpSession');
    await store().openSftpSession('h1');
    expect(ssh.connect).toHaveBeenCalledTimes(1);
    vault.hosts = [host({ port: 2222 })];
    await connect('openSftpSession');
    expect(ssh.connect).toHaveBeenCalledTimes(2);
  });

  it('a reconnect takes over the new address', async () => {
    await connect();
    vault.hosts = [host({ hostname: 'b.test', username: 'deploy' })];
    store().handleSessionClosed({ sessionId: 's1', reason: 'dropped' } as never);
    store().reconnectNow('s1');
    await vi.waitFor(() => expect(store().sessions[0].connected).toBe(true));
    expect(store().sessions[0]).toMatchObject({ id: 's1', hostname: 'b.test', username: 'deploy' });
  });

  it('"Run on connect" snippets are filled with the address of the session', async () => {
    vault.snippets = [{ id: 'x', name: 'hi', command: 'echo {{hostname}} {{port}}', run_on_connect: true } as Snippet];
    ssh.connect.mockImplementationOnce(async () => {
      const session = address('s9');
      vault.hosts = [host({ hostname: 'b.test' })]; // saved while it was connecting
      return session;
    });
    await connect();
    await vi.waitFor(() => expect(ssh.write).toHaveBeenCalledWith('s9', 'echo a.test 22\n'));
  });
});

describe('host address', () => {
  const session = { hostname: 'a.test', port: 22, username: 'ops' } as SSHSession;

  it('finds the username up the group tree, also in a loop', () => {
    const groups = [group('child', 'top', null), group('top', null, 'ops'), group('loop', 'loop', null)];
    expect(hostUsername(host({ username: null, group_id: 'child' }), groups)).toBe('ops');
    expect(hostUsername(host({ username: null, group_id: 'loop' }), groups)).toBeNull();
    expect(wentToHost(session, host({ username: null, group_id: 'child' }), groups)).toBe(true);
  });

  it('a username that only the identity knows is not compared', () => {
    expect(wentToHost(session, host({ username: null }), [])).toBe(true);
    expect(wentToHost(session, host({ username: 'root' }), [])).toBe(false);
  });

  it('is shown as user@server:port', () => {
    expect(addressText(session)).toBe('ops@a.test:22');
    expect(addressText({ hostname: 'a.test' })).toBe('a.test');
  });
});
