import { createHash } from 'node:crypto';
import { randomBytes } from 'node:crypto';
import fs, { copyFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SecurityEvent } from '../../src/shared/security-events';
import { usePlainSqlcipher } from '../fixtures/plain-sqlcipher';

// A pull replaces the whole vault file, but each device keeps its own sync settings, sync history and
// security events, also when the vault locks or the app stops halfway (#9073). Real vault engine, sync
// engine and files. Only SQLCipher is replaced, by plain SQLite behind the same calls: CI's Linux job
// can't load the native module. So nothing is encrypted here, and the key derivation is a quick one.
vi.mock('../../src/main/kdf', async (original) => ({
  ...(await original<object>()),
  deriveKey: async (password: string, salt: Buffer) =>
    createHash('sha256').update(password).update(salt).digest(),
}));

usePlainSqlcipher();
const { vaultEngine } = await import('../../src/main/vault');
const { syncEngine } = await import('../../src/main/sync/engine');
const { changeVaultKey, finishPasswordChange, settlePasswordChange } = await import(
  '../../src/main/vault/password-change'
);

const PASSWORD = 'correct horse';
const event = (minute: number, kind: SecurityEvent['kind']): SecurityEvent => ({
  at: new Date(Date.UTC(2027, 0, 1, 12, minute)).toISOString(),
  kind,
});
const ON_A = [event(1, 'unlocked_password'), event(2, 'private_key_opened')];
const ON_B = [event(3, 'unlocked_pin'), event(4, 'unlock_failed'), event(5, 'password_shown')];

/** The moments of a pull, in order. The first two are before anything is replaced. */
const STEPS = [
  'checking the download',
  'preparing the download',
  'vault closed',
  'backing up the vault',
  'backing up the salt',
  'replacing the vault',
  'replacing the salt',
  'opening again',
  'open again',
] as const;
type Step = (typeof STEPS)[number];

let root: string;
let a: string;
let b: string;
let at: (step: Step) => void;
const realVault = syncEngine.vault;

const run = (sql: string, params: unknown[] = []) =>
  new Promise<void>((resolve, reject) =>
    vaultEngine.getDb().run(sql, params, (err: Error | null) => (err ? reject(err) : resolve())),
  );
const value = (sql: string) =>
  new Promise<string | undefined>((resolve, reject) =>
    vaultEngine
      .getDb()
      .get(sql, [], (err: Error | null, row?: { value: string }) => (err ? reject(err) : resolve(row?.value))),
  );
const setTheme = (name: string) =>
  run(`INSERT OR REPLACE INTO app_meta (key, value) VALUES ('setting:theme', ?)`, [name]);
const theme = () => value(`SELECT value FROM app_meta WHERE key = 'setting:theme'`);

/** As the unlock handler does it. */
async function unlock(dbPath: string, password: string): Promise<void> {
  vaultEngine.lock();
  await finishPasswordChange(vaultEngine, dbPath, password);
  await vaultEngine.unlock(dbPath, password);
  await settlePasswordChange(dbPath);
}

async function open(dbPath: string, password = PASSWORD): Promise<void> {
  await unlock(dbPath, password);
  await syncEngine.disconnect();
  await syncEngine.configure({ type: 'filesystem', directoryPath: path.join(root, 'remote') });
}

/** Sync settings, a line of sync history and security events of one device. */
async function makeOwn(name: string, events: SecurityEvent[]): Promise<void> {
  await run(`DELETE FROM sync_state`);
  await run(
    `INSERT INTO sync_state (id, backend_type, backend_config, created_at, updated_at)
     VALUES ('sync', 'filesystem', ?, '2027-01-01', '2027-01-01')`,
    [`folder of ${name}`],
  );
  await vaultEngine.addSyncHistory([
    { id: name, timestamp: ON_A[0].at, direction: 'push', outcome: 'success', details: `made on ${name}` },
  ]);
  await vaultEngine.addSecurityEvents(events);
}

/** What the open vault holds of one device. */
const own = async () => ({
  folder: await value(`SELECT backend_config AS value FROM sync_state`),
  history: (await vaultEngine.readSyncHistory()).map((e) => e.details).filter((d) => d.startsWith('made on')),
  events: await vaultEngine.listSecurityEvents(),
});
const OF_A = { folder: 'folder of A', history: ['made on A'], events: ON_A };
const OF_B = { folder: 'folder of B', history: ['made on B'], events: ON_B };

beforeEach(async () => {
  root = mkdtempSync(path.join(tmpdir(), 'nexus-device-'));
  for (const dir of ['a', 'b', 'remote']) mkdirSync(path.join(root, dir));
  a = path.join(root, 'a', 'work.db');
  b = path.join(root, 'b', 'work.db');
  at = () => {};
  const openAt = (dbPath: string) => vaultEngine.isUnlocked() && vaultEngine.getVaultPath() === dbPath;
  // engine.ts's own adapter, which loads the vault with require(): vitest can't follow that.
  syncEngine.vault = () => ({
    passwordFor: (dbPath) => (openAt(dbPath) ? vaultEngine.getCurrentPassword() : null),
    localInfo: async () => ({ ...(await vaultEngine.readSyncInfo()), ...(await vaultEngine.readContent()) }),
    inspect: async (dbPath, saltPath, password) => {
      const info = await vaultEngine.inspectFile(dbPath, saltPath, password);
      at('checking the download');
      return info;
    },
    prepare: async (dbPath, saltPath, password, state) => {
      const done = vaultEngine.prepareFile(dbPath, saltPath, password, state);
      at('preparing the download');
      await done;
    },
    lock: () => {
      vaultEngine.lock();
      at('vault closed');
    },
    unlock: async (dbPath, password) => {
      const done = vaultEngine.unlock(dbPath, password);
      at('opening again');
      await done;
      at('open again');
    },
    lockRequests: () => vaultEngine.lockRequests(),
    isOpen: openAt,
    writeRecord: (record, generation) => vaultEngine.writeSyncRecord(record, generation),
    addHistory: (events) => vaultEngine.addSyncHistory(events),
    readDevice: () => vaultEngine.readDeviceSyncState(),
  });

  // Two devices with the same vault: B started from a copy of A's.
  await vaultEngine.create(a, PASSWORD);
  vaultEngine.lock();
  copyFileSync(a, b);
  copyFileSync(`${a}.salt`, `${b}.salt`);

  // A changed something and pushed it; B is open with data of its own.
  await open(a);
  await makeOwn('A', ON_A);
  await setTheme('from-a');
  await syncEngine.push(a);
  await open(b);
  await makeOwn('B', ON_B);

  const { copyFile, rename } = fs.promises;
  vi.spyOn(fs.promises, 'copyFile').mockImplementation(async (from, to, mode) => {
    if (to === `${b}.bak`) at('backing up the vault');
    if (to === `${b}.salt.bak`) at('backing up the salt');
    return copyFile(from, to, mode);
  });
  vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
    if (to === `${b}.salt`) at('replacing the salt');
    if (to === b) at('replacing the vault');
    return rename(from, to);
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await syncEngine.disconnect();
  vaultEngine.lock();
  syncEngine.vault = realVault;
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

describe('what a device keeps for itself when it pulls (#9073)', { timeout: 30_000 }, () => {
  it('a pull brings the data, keeps what is its own and takes over nothing', async () => {
    expect(await syncEngine.pull(b)).toEqual({ outcome: 'pulled' });
    expect(await theme()).toBe('from-a');
    expect(await own()).toEqual(OF_B);
    // Nothing new to sync, also after opening it again.
    await open(b);
    expect(await own()).toEqual(OF_B);
    expect(await syncEngine.sync('auto', b)).toEqual({ outcome: 'unchanged' });
    await open(a);
    expect(await own()).toEqual(OF_A);
  });

  it('and back again: A pulls what B changed and keeps its own', async () => {
    await syncEngine.pull(b);
    await setTheme('from-b');
    expect(await syncEngine.push(b)).toEqual({ outcome: 'pushed' });
    await open(a);
    expect(await syncEngine.pull(a)).toEqual({ outcome: 'pulled' });
    expect(await theme()).toBe('from-b');
    expect(await own()).toEqual(OF_A);
  });

  for (const [i, step] of STEPS.entries()) {
    const replaced = i >= STEPS.indexOf('vault closed');
    it(`a lock while ${step}`, async () => {
      let locked = 0;
      at = (now) => {
        if (now === step && locked++ === 0) vaultEngine.requestLock();
      };
      const pull = syncEngine.pull(b);
      if (replaced) await pull;
      else await expect(pull).rejects.toThrow(/locked/);
      expect(locked).toBe(1);
      expect(vaultEngine.isUnlocked()).toBe(false);
      expect(readdirSync(path.dirname(b)).filter((f) => f.startsWith('.sync_'))).toEqual([]);

      at = () => {};
      await open(b);
      expect(await theme()).toBe(replaced ? 'from-a' : undefined);
      expect(await own()).toEqual(OF_B);
    });
  }

  it('the app stopped at any step: the vault opens, with what is its own', async () => {
    // What is on disk at each step is what a stopped app leaves behind.
    const left = new Map<string, string>();
    at = (step) => {
      if (left.has(step)) return;
      const dir = path.join(root, `stopped-${left.size}`);
      cpSync(path.dirname(b), dir, { recursive: true });
      left.set(step, path.join(dir, 'work.db'));
    };
    await syncEngine.pull(b);
    at = () => {};
    expect([...left.keys()]).toEqual(STEPS);
    for (const [step, dbPath] of left) {
      await open(dbPath);
      const after = STEPS.indexOf(step as Step) >= STEPS.indexOf('replacing the salt');
      expect(await theme(), step).toBe(after ? 'from-a' : undefined);
      expect(await own(), step).toEqual(OF_B);
    }
  });

  it('what is added while the download is prepared comes along', async () => {
    const added = event(6, 'pin_set');
    let adding: Promise<void> | null = null;
    at = (step) => {
      if (step === 'preparing the download') adding ??= vaultEngine.addSecurityEvents([added]);
    };
    await syncEngine.pull(b);
    expect((await own()).events).toEqual([...ON_B, added]);
  });

  it('an edit while the download is prepared is not lost', async () => {
    let editing: Promise<void> | null = null;
    at = (step) => {
      if (step === 'preparing the download') editing ??= setTheme('edited here');
    };
    await expect(syncEngine.pull(b)).rejects.toThrow(/was edited/);
    expect(await theme()).toBe('edited here');
    expect(await own()).toEqual(OF_B);
  });

  it('a new event is not a change that sync acts on (#7484)', async () => {
    const { digest } = await vaultEngine.readContent();
    await vaultEngine.addSecurityEvents(ON_A);
    expect((await vaultEngine.readContent()).digest).toBe(digest);
  });
});

describe('the master password was changed on another device (#7449)', { timeout: 30_000 }, () => {
  const NEW = 'battery staple';
  const question = async (password?: string, token = '') => {
    const result = await syncEngine.pull(b, password ? { answer: { token, keep: 'remote', password } } : {});
    if (result.outcome !== 'question') throw new Error(result.outcome);
    return result.question;
  };
  const opens = (dbPath: string, password: string) =>
    unlock(dbPath, password).then(
      () => true,
      () => false,
    );

  beforeEach(async () => {
    await syncEngine.pull(b);
    await open(a);
    const salt = randomBytes(16);
    const newKey = await vaultEngine.deriveKey(NEW, salt);
    const oldKey = await vaultEngine.closeWithKey();
    await changeVaultKey(vaultEngine, a, { oldKey, newKey, newSalt: salt.toString('base64'), mayGoOn: () => {} });
    await open(a, NEW);
    await setTheme('after the change');
    expect(await syncEngine.push(a)).toEqual({ outcome: 'pushed' });
    await open(b);
  });

  it('asks for the new password, and then has the vault under it', async () => {
    const asked = await question();
    expect(asked).toMatchObject({ remote: 'unreadable', canUseSynced: false, canEnterPassword: true });
    await expect(question('not it', asked.token)).rejects.toThrow(/doesn't open with that password/);
    expect(vaultEngine.getCurrentPassword()).toBe(PASSWORD);

    const answer = { token: asked.token, keep: 'remote' as const, password: NEW };
    expect(await syncEngine.pull(b, { answer })).toEqual({ outcome: 'pulled' });
    expect(vaultEngine.getCurrentPassword()).toBe(NEW);
    expect(await theme()).toBe('after the change');
    expect(await own()).toEqual(OF_B);
    expect(await opens(b, PASSWORD)).toBe(false);
    await open(b, NEW);
    expect(await syncEngine.sync('auto', b)).toEqual({ outcome: 'unchanged' });
  });

  it('asks again when this vault has changes of its own, whatever the setting', async () => {
    await setTheme('only here');
    const first = await question();
    const answer = { token: first.token, keep: 'remote' as const, password: NEW };
    const second = await syncEngine.pull(b, { answer, policy: 'keep_remote' });
    expect(second).toMatchObject({
      outcome: 'question',
      question: { remote: 'changed', localChanged: true, canUseSynced: true, canEnterPassword: false },
    });
    expect(await theme()).toBe('only here');
    const { token } = (second as { question: { token: string } }).question;
    expect(await syncEngine.pull(b, { answer: { ...answer, token } })).toEqual({ outcome: 'pulled' });
    expect(await theme()).toBe('after the change');
  });

  it('a different vault stays refused, with its right password too', async () => {
    const remote = path.join(root, 'remote', 'work.db');
    const other = path.join(root, 'other.db');
    vaultEngine.lock();
    await vaultEngine.create(other, NEW);
    vaultEngine.lock();
    copyFileSync(other, remote);
    copyFileSync(`${other}.salt`, `${remote}.salt`);
    await open(b);
    const { token } = await question();
    await expect(question(NEW, token)).rejects.toThrow(/different vault/);
    expect(vaultEngine.getCurrentPassword()).toBe(PASSWORD);
  });

  it('the app stopped at any step of that pull: one of the two passwords opens the vault', async () => {
    const { token } = await question();
    const left: Array<[string, string]> = [];
    at = (step) => {
      const dir = path.join(root, `stopped-${left.length}`);
      cpSync(path.dirname(b), dir, { recursive: true });
      left.push([step, path.join(dir, 'work.db')]);
    };
    await syncEngine.pull(b, { answer: { token, keep: 'remote', password: NEW } });
    at = () => {};
    const openedWith = new Set<string>();
    for (const [step, dbPath] of left) {
      const works: string[] = [];
      for (const password of [PASSWORD, NEW]) if (await opens(dbPath, password)) works.push(password);
      expect(works, step).toHaveLength(1);
      openedWith.add(works[0]);
      await open(dbPath, works[0]);
      expect(await theme(), step).toBe(works[0] === NEW ? 'after the change' : 'from-a');
      expect(await own(), step).toEqual(OF_B);
    }
    expect(openedWith.size).toBe(2);
  });
});
