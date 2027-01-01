import { beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryVault } from '../fixtures/memory-vault';

const fake = vi.hoisted(() => ({ db: null as unknown }));
vi.mock('../../src/main/vault/index', () => ({ vaultEngine: { getDb: () => fake.db } }));
const crud = await import('../../src/main/vault/crud');

beforeEach(() => {
  fake.db = memoryVault();
});

describe('saved server keys (#7491)', () => {
  const key = (key_type: string, public_key: string, port = 22) => ({
    hostname: 'a.test',
    port,
    key_type,
    public_key,
  });
  const saved = async () =>
    (await crud.listKnownHosts()).map((k) => [k.port, k.key_type, k.public_key, k.trusted]);

  it('a newly accepted key takes the place of every other one of that server', async () => {
    await crud.replaceKnownHost(key('ssh-rsa', 'old'));
    await crud.replaceKnownHost(key('ssh-rsa', 'other-port', 2222));
    await crud.replaceKnownHost(key('ssh-ed25519', 'new'));
    expect(await saved()).toEqual([
      [22, 'ssh-ed25519', 'new', true],
      [2222, 'ssh-rsa', 'other-port', true],
    ]);
  });

  it('accepting one that was distrusted trusts it again', async () => {
    const { id } = await crud.replaceKnownHost(key('ssh-ed25519', 'one'));
    await crud.trustKnownHost(id, false);
    await crud.replaceKnownHost(key('ssh-ed25519', 'two'));
    expect(await saved()).toEqual([[22, 'ssh-ed25519', 'two', true]]);
  });
});
