import { randomBytes } from 'crypto';
import { describe, expect, it } from 'vitest';
import { PinStore, PinUnlockError } from '../../src/main/vault/pin-unlock';
import { PIN_MAX_ATTEMPTS } from '../../src/shared/constants';

const VAULT = '/vaults/Work.db';

async function storeWithPin(password: string | null = 'master pass') {
  const store = new PinStore();
  const dbKey = randomBytes(32);
  await store.setup(VAULT, '1234', dbKey, password);
  return { store, dbKey };
}

async function wrongPin(store: PinStore): Promise<PinUnlockError> {
  const err = await store.unlock(VAULT, '9999').catch((e: unknown) => e);
  expect(err).toBeInstanceOf(PinUnlockError);
  return err as PinUnlockError;
}

describe('PinStore', () => {
  it('allows five wrong tries', () => {
    expect(PIN_MAX_ATTEMPTS).toBe(5);
  });

  it('is off until a PIN is set up', async () => {
    const store = new PinStore();
    expect(store.status(VAULT)).toEqual({ enabled: false, attemptsLeft: 0 });
    await expect(store.unlock(VAULT, '1234')).rejects.toThrow(/not set up/);
  });

  it('returns the vault key and password for the right PIN', async () => {
    const { store, dbKey } = await storeWithPin();
    expect(store.status(VAULT)).toEqual({ enabled: true, attemptsLeft: PIN_MAX_ATTEMPTS });
    const secrets = await store.unlock(VAULT, '1234');
    expect(secrets.dbKey.equals(dbKey)).toBe(true);
    expect(secrets.password).toBe('master pass');
  });

  it('works for a vault opened without a password (hardware key)', async () => {
    const { store } = await storeWithPin(null);
    expect((await store.unlock(VAULT, '1234')).password).toBeNull();
  });

  it('keeps its own copy of the key, so zeroing the caller buffer is safe', async () => {
    const { store, dbKey } = await storeWithPin();
    const copy = Buffer.from(dbKey);
    dbKey.fill(0);
    expect((await store.unlock(VAULT, '1234')).dbKey.equals(copy)).toBe(true);
  });

  it('only accepts 4 to 8 digits', async () => {
    const store = new PinStore();
    for (const pin of ['123', '123456789', '12a4', '', ' 1234']) {
      await expect(store.setup(VAULT, pin, randomBytes(32), null)).rejects.toThrow(/4 to 8 digits/);
    }
    await store.setup(VAULT, '12345678', randomBytes(32), null);
    expect(store.status(VAULT).enabled).toBe(true);
  });

  it('counts wrong PINs and turns PIN unlock off after the last one', async () => {
    const { store } = await storeWithPin();
    for (let left = PIN_MAX_ATTEMPTS - 1; left > 0; left--) {
      const err = await wrongPin(store);
      expect(err.attemptsLeft).toBe(left);
      expect(err.message).toBe(`Wrong PIN. ${left} ${left === 1 ? 'attempt' : 'attempts'} left.`);
      expect(store.status(VAULT)).toEqual({ enabled: true, attemptsLeft: left });
    }
    const last = await wrongPin(store);
    expect(last.attemptsLeft).toBe(0);
    expect(last.message).toMatch(/Too many wrong PINs/);
    expect(store.status(VAULT).enabled).toBe(false);
    // Even the right PIN does nothing now
    await expect(store.unlock(VAULT, '1234')).rejects.toThrow(/not set up/);
  });

  it('keeps the limit when tries arrive at the same time', async () => {
    const { store } = await storeWithPin();
    const pins = [...Array.from({ length: 30 }, (_, i) => String(5000 + i)), '1234'];
    const results = await Promise.allSettled(pins.map((pin) => store.unlock(VAULT, pin)));
    // The right PIN came after more than five wrong ones, so it opens nothing.
    expect(results.filter((r) => r.status === 'fulfilled')).toEqual([]);
    const messages = results.map((r) => (r as PromiseRejectedResult).reason.message as string);
    expect(messages.filter((m) => m.startsWith('Wrong PIN.'))).toHaveLength(PIN_MAX_ATTEMPTS - 1);
    expect(messages[PIN_MAX_ATTEMPTS - 1]).toMatch(/Too many wrong PINs/);
    expect(messages.slice(PIN_MAX_ATTEMPTS).every((m) => /not set up/.test(m))).toBe(true);
    expect(store.status(VAULT)).toEqual({ enabled: false, attemptsLeft: 0 });
  });

  it('a right PIN within the limit still opens the vault when sent together with wrong ones', async () => {
    const { store, dbKey } = await storeWithPin();
    const [a, b, right] = await Promise.allSettled(
      ['9999', '8888', '1234'].map((pin) => store.unlock(VAULT, pin)),
    );
    expect([a.status, b.status]).toEqual(['rejected', 'rejected']);
    expect(right.status === 'fulfilled' && right.value.dbKey.equals(dbKey)).toBe(true);
    expect(store.status(VAULT).attemptsLeft).toBe(PIN_MAX_ATTEMPTS);
  });

  it('counts a try as soon as it starts, before the key derivation is done', async () => {
    const { store } = await storeWithPin();
    const attempt = store.unlock(VAULT, '9999').catch(() => {});
    await Promise.resolve();
    expect(store.status(VAULT).attemptsLeft).toBe(PIN_MAX_ATTEMPTS - 1);
    await attempt;
    expect(store.status(VAULT).attemptsLeft).toBe(PIN_MAX_ATTEMPTS - 1);
  });

  it('a try that is running when the PIN is turned off gets nothing', async () => {
    const { store } = await storeWithPin();
    const attempt = store.unlock(VAULT, '1234');
    await Promise.resolve();
    store.clear(VAULT);
    await expect(attempt).rejects.toThrow(/not set up/);
  });

  it('a rename while tries are running does not bring the PIN back after the last one', async () => {
    const { store } = await storeWithPin();
    const tries = Array.from({ length: PIN_MAX_ATTEMPTS }, () => store.unlock(VAULT, '9999'));
    store.rename(VAULT, '/vaults/Client.db');
    await Promise.allSettled(tries);
    expect(store.status('/vaults/Client.db').enabled).toBe(false);
  });

  it('resets the count after a right PIN', async () => {
    const { store } = await storeWithPin();
    await wrongPin(store);
    await wrongPin(store);
    await store.unlock(VAULT, '1234');
    expect(store.status(VAULT).attemptsLeft).toBe(PIN_MAX_ATTEMPTS);
  });

  it('changing the PIN replaces the old one and resets the count', async () => {
    const { store, dbKey } = await storeWithPin();
    await wrongPin(store);
    await store.setup(VAULT, '55667788', dbKey, 'master pass');
    expect(store.status(VAULT).attemptsLeft).toBe(PIN_MAX_ATTEMPTS);
    // The old PIN is wrong now
    await expect(store.unlock(VAULT, '1234')).rejects.toBeInstanceOf(PinUnlockError);
    expect((await store.unlock(VAULT, '55667788')).dbKey.equals(dbKey)).toBe(true);
  });

  it('keeps PINs per vault', async () => {
    const { store } = await storeWithPin();
    expect(store.status('/vaults/Home.db').enabled).toBe(false);
    await store.setup('/vaults/Home.db', '4321', randomBytes(32), null);
    await wrongPin(store);
    expect(store.status('/vaults/Home.db').attemptsLeft).toBe(PIN_MAX_ATTEMPTS);
  });

  it('clear turns it off; rename keeps it under the new path', async () => {
    const { store, dbKey } = await storeWithPin();
    store.rename(VAULT, '/vaults/Client.db');
    expect(store.status(VAULT).enabled).toBe(false);
    expect((await store.unlock('/vaults/Client.db', '1234')).dbKey.equals(dbKey)).toBe(true);
    store.clear('/vaults/Client.db');
    expect(store.status('/vaults/Client.db').enabled).toBe(false);
  });

  it('a new store (a restart) knows no PINs', async () => {
    await storeWithPin();
    expect(new PinStore().status(VAULT).enabled).toBe(false);
  });
});
