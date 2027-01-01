import { createHash } from 'node:crypto';
import fs, { copyFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SecurityEvent } from '../../src/shared/security-events';

// A pull replaces the whole vault file, but each device keeps its own sync settings, sync history and
// security events, also when the vault locks or the app stops halfway (#9073). Real vault engine, sync
// engine and files. Only SQLCipher is replaced, by plain SQLite behind the same calls: CI's Linux job
// can't load the native module. So nothing is encrypted here, and the key derivation is a quick one.
vi.mock('../../src/main/kdf', async (original) => ({
  ...(await original<object>()),
  deriveKey: async (password: string, salt: Buffer) =>
    createHash('sha256').update(password).update(salt).digest(),
}));

type Done = (err: Error | null, result?: unknown) => void;
class PlainDatabase {
  private db!: DatabaseSync;
  constructor(file: string, ...rest: unknown[]) {
    const done = rest.at(-1) as Done;
    queueMicrotask(() => this.answer(done, () => void (this.db = new DatabaseSync(file))));
  }
  run = (sql: string, params: SQLInputValue[], done: Done) =>
    // Without encryption there is no key to set.
    this.answer(done, () => (/^PRAGMA (key|cipher_|kdf_)/.test(sql) ? undefined : this.db.prepare(sql).run(...params)));
  get = (sql: string, params: SQLInputValue[], done: Done) =>
    this.answer(done, () => this.db.prepare(sql).get(...params));
  all = (sql: string, params: SQLInputValue[], done: Done) =>
    this.answer(done, () => this.db.prepare(sql).all(...params));
  exec = (sql: string, done: Done) => this.answer(done, () => this.db.exec(sql));
  close = (done?: Done) => this.answer(done ?? (() => {}), () => this.db.close());
  private answer(done: Done, work: () => unknown): void {
    let result: unknown;
    try {
      result = work();
    } catch (err) {
      done(err as Error);
      return;
    }
    done(null, result);
  }
}
const load = createRequire(import.meta.url);
const sqlcipher = load.resolve('@journeyapps/sqlcipher');
load.cache[sqlcipher] = {
  id: sqlcipher,
  filename: sqlcipher,
  loaded: true,
  exports: { Database: PlainDatabase, OPEN_READONLY: 1 },
} as unknown as NodeJS.Module;

const { vaultEngine } = await import('../../src/main/vault');
const { syncEngine } = await import('../../src/main/sync/engine');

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
  'replacing the salt',
  'replacing the vault',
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

async function open(dbPath: string): Promise<void> {
  vaultEngine.lock();
  await vaultEngine.unlock(dbPath, PASSWORD);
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
      const after = STEPS.indexOf(step as Step) >= STEPS.indexOf('opening again');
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
