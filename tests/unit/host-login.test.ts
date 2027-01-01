import { beforeEach, describe, expect, it, vi } from 'vitest';
import { VAULT_SCHEMA } from '../../src/main/vault/schema';
import { runMigrations } from '../../src/main/vault/migrations';
import { readContent } from '../../src/main/vault/content-digest';
import { loginMethod } from '../../src/shared/login-method';
import { IPC } from '../../src/shared/constants';
import type { Database } from '@journeyapps/sqlcipher';
import { memoryVault } from '../fixtures/memory-vault';

// Which login a host uses (#7505), and what the window gets to see of it (#7488), on the vault's
// real tables.

const fake = vi.hoisted(() => ({
  db: null as unknown,
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
}));
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => unknown) => fake.handlers.set(channel, fn),
  },
}));
vi.mock('../../src/main/vault/index', () => ({ vaultEngine: { getDb: () => fake.db } }));
const crud = await import('../../src/main/vault/crud');
const { registerCrudHandlers } = await import('../../src/main/ipc/crud-handlers');
registerCrudHandlers();

const call = async (channel: string, ...args: unknown[]) => {
  const result = (await fake.handlers.get(channel)!({}, ...args)) as { success: boolean; data: unknown };
  expect(result.success).toBe(true);
  return result.data;
};

let vaultId: string;
let keys: { own: string; shared: string };
let identity: string;
let group: string;

const addKey = async (name: string) => {
  await crud.saveSSHKey({
    id: name,
    vault_id: vaultId,
    name,
    key_type: 'ed25519',
    bits: null,
    fingerprint: name,
    public_key: `${name}-public`,
    private_key: `${name}-private`,
    passphrase: null,
    created_at: '',
    updated_at: '',
  });
  return name;
};

beforeEach(async () => {
  fake.db = memoryVault();
  vaultId = (await crud.createVault({ name: 'v' })).id;
  keys = { own: await addKey('own'), shared: await addKey('shared') };
  identity = (
    await crud.createIdentity({
      vault_id: vaultId,
      name: 'team',
      username: 'team',
      password: 'team-password',
      key_id: keys.shared,
    })
  ).id;
  group = (await crud.createGroup({ vault_id: vaultId, name: 'g' })).id;
  await crud.updateGroup(group, { default_identity_id: identity });
});

const addHost = (login: Partial<Parameters<typeof crud.createHost>[0]>) =>
  crud.createHost({ vault_id: vaultId, group_id: group, label: 'h', hostname: 'h.test', username: 'me', ...login });
const loginOf = async (login: Parameters<typeof addHost>[0]) => {
  const { password, privateKey } = await crud.resolveCredentials((await addHost(login)).id);
  return { password, privateKey };
};
const team = { password: 'team-password', privateKey: 'shared-private' };

describe('the login of a host', () => {
  it('SSH key and Password use only the host’s own', async () => {
    expect(await loginOf({ auth_method: 'key', key_id: keys.own })).toEqual({
      password: undefined,
      privateKey: 'own-private',
    });
    expect(await loginOf({ auth_method: 'password', password: 'mine' })).toEqual({
      password: 'mine',
      privateKey: undefined,
    });
  });

  it('a method without anything filled in sends nothing', async () => {
    const none = { password: undefined, privateKey: undefined };
    expect(await loginOf({ auth_method: 'key' })).toEqual(none);
    expect(await loginOf({ auth_method: 'password' })).toEqual(none);
  });

  it('Identity uses its own, or the one of its group', async () => {
    expect(await loginOf({ auth_method: 'identity' })).toEqual(team);
    expect(await loginOf({ auth_method: 'identity', identity_id: identity, group_id: undefined })).toEqual(team);
  });

  it('a host from before the method was saved goes by what it has', async () => {
    expect(await loginOf({ key_id: keys.own })).toEqual({ password: undefined, privateKey: 'own-private' });
    expect(await loginOf({ password: 'mine' })).toEqual({ password: 'mine', privateKey: undefined });
    expect(await loginOf({})).toEqual(team);
  });

  it('an older version on another device can change the login without knowing the method', () => {
    const host = { auth_method: 'key' as const, key_id: null, identity_id: null, has_password: true };
    expect(loginMethod(host)).toBe('password');
    expect(loginMethod({ ...host, has_password: false })).toBe('key');
  });

  it('username and port still come from the group, and a loop of groups ends', async () => {
    const parent = (await crud.createGroup({ vault_id: vaultId, name: 'p' })).id;
    await crud.updateGroup(parent, { default_username: 'from-parent', parent_id: group });
    await crud.updateGroup(group, { parent_id: parent });
    const host = await addHost({ username: undefined, password: 'mine', auth_method: 'password' });
    expect(await crud.resolveCredentials(host.id)).toEqual({
      hostname: 'h.test',
      port: 22,
      username: 'from-parent',
      password: 'mine',
    });
  });
});

describe('saved passwords and the window (#7488)', () => {
  it('no host or identity result has a password, only that there is one', async () => {
    const data = { vault_id: vaultId, label: 'h', hostname: 'h.test', password: 'mine' };
    const created = (await call(IPC.HOSTS_CREATE, data)) as { id: string };
    const results = [
      created,
      await call(IPC.HOSTS_GET, created.id),
      await call(IPC.HOSTS_UPDATE, created.id, { label: 'h2' }),
      ...((await call(IPC.HOSTS_LIST, vaultId)) as unknown[]),
      await call(IPC.IDENTITIES_CREATE, { vault_id: vaultId, name: 'i', password: 'mine' }),
      await call(IPC.IDENTITIES_UPDATE, identity, { name: 'team 2' }),
      ...((await call(IPC.IDENTITIES_LIST, vaultId)) as unknown[]),
    ];
    expect(results).toHaveLength(8);
    for (const result of results) {
      expect(result).toMatchObject({ has_password: true });
      expect(result).not.toHaveProperty('password');
    }
    expect(await call(IPC.SAVED_PASSWORD, 'host', created.id)).toBe('mine');
    expect(await call(IPC.SAVED_PASSWORD, 'identity', identity)).toBe('team-password');
  });

  it('saving without a password keeps it, null removes it', async () => {
    const { id } = await addHost({ password: 'mine' });
    await call(IPC.HOSTS_UPDATE, id, { label: 'renamed', password: undefined });
    expect(await crud.getSavedPassword('host', id)).toBe('mine');
    expect(await call(IPC.HOSTS_UPDATE, id, { password: null })).toMatchObject({ has_password: false });
    expect(await crud.getSavedPassword('host', id)).toBeNull();
  });
});

describe('the new columns', () => {
  const oldSchema = VAULT_SCHEMA.replace(/^ *(auth_method|allow_old_algorithms) .*\n/gm, '');

  it('are added to an older vault once, without counting as a change to it', async () => {
    expect(oldSchema).not.toMatch(/auth_method|allow_old_algorithms/);
    const old = memoryVault(oldSchema);
    const now = '2026-01-01';
    old.raw.exec(`INSERT INTO vaults VALUES ('v','v',NULL,NULL,0,'${now}','${now}');
      INSERT INTO hosts (id, vault_id, label, hostname, password, created_at, updated_at)
      VALUES ('h','v','Old','old.test','mine','${now}','${now}');`);
    const digest = async () =>
      (await readContent(async (sql) => old.raw.prepare(sql).all() as Record<string, unknown>[], 'salt')).digest;
    const before = await digest();
    const db = old as unknown as Database;
    await runMigrations(db);
    await runMigrations(db);
    expect(await digest()).toBe(before);

    fake.db = old;
    expect(await crud.getHost('h')).toMatchObject({ auth_method: null, allow_old_algorithms: false });
    await crud.updateHost('h', { allow_old_algorithms: true });
    expect(await crud.resolveCredentials('h')).toMatchObject({ allowOldAlgorithms: true, password: 'mine' });
    // Off again is as it was: nothing for sync to bring over.
    await crud.updateHost('h', { allow_old_algorithms: false });
    expect(await digest()).toBe(before);
  });
});
