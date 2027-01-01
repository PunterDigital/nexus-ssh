import { createHash } from 'node:crypto';
import fs, {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SyncResult } from '../../src/shared/types';
import type { ChangePasswordParts } from '../../src/main/security/change-password';
import { usePlainSqlcipher } from '../fixtures/plain-sqlcipher';

// #7449: the real vault engine and files, with plain SQLite that remembers its key for SQLCipher and
// a quick key derivation. Real SQLCipher: tests/e2e/vault-change-password.spec.ts.
vi.mock('../../src/main/kdf', async (original) => ({
  ...(await original<object>()),
  deriveKey: async (password: string, salt: Buffer) => createHash('sha256').update(password).update(salt).digest(),
}));
usePlainSqlcipher();
const { vaultEngine } = await import('../../src/main/vault');
const { finishPasswordChange } = await import('../../src/main/vault/password-change');
const { changeMasterPassword, settleAfterPasswordUnlock } = await import('../../src/main/security/change-password');

const OLD = 'old orbit walnut canyon ladder';
const NEW = 'new velvet pigeon harbor lantern';
const PRF = Buffer.alloc(32, 7);
const OTHER_PRF = Buffer.alloc(32, 9);

interface Record {
  key: Buffer;
  prf: Buffer;
  made: Date;
}
let root: string;
let dir: string;
let db: string;
let records: Map<string, Record>;
let ownOnly: Set<string>;
let calls: string[];
let syncs: Array<SyncResult | null | Error>;
let setupFails: boolean;
let storageFails: boolean;
let parts: ChangePasswordParts;

const run = (sql: string) =>
  new Promise<void>((resolve, reject) =>
    vaultEngine.getDb().run(sql, [], (err: Error | null) => (err ? reject(err) : resolve())),
  );
const theme = () =>
  new Promise<string>((resolve, reject) =>
    vaultEngine
      .getDb()
      .get(`SELECT value FROM app_meta WHERE key = 'setting:theme'`, [], (e: Error | null, row: { value: string }) =>
        e ? reject(e) : resolve(row.value),
      ),
  );

/** As the unlock handler does it. */
async function unlock(dbPath: string, password: string): Promise<boolean> {
  vaultEngine.lock();
  await finishPasswordChange(vaultEngine, dbPath, password);
  try {
    await vaultEngine.unlock(dbPath, password);
  } catch (err) {
    expect((err as Error).message).toBe('Wrong password');
    return false;
  }
  await settleAfterPasswordUnlock(parts, dbPath, async (id) => records.get(id)?.made ?? null);
  return true;
}

const filesIn = (folder: string) =>
  Object.fromEntries(readdirSync(folder).sort().map((f) => [f, readFileSync(path.join(folder, f)).toString('hex')]));
const change = (prfOutput?: string) =>
  changeMasterPassword(parts, { oldPassword: OLD, newPassword: NEW, prfOutput });

beforeEach(async () => {
  root = mkdtempSync(path.join(tmpdir(), 'nexus-change-'));
  dir = path.join(root, 'vaults');
  mkdirSync(dir);
  db = path.join(dir, 'work.db');
  records = new Map();
  ownOnly = new Set();
  calls = [];
  syncs = [null, null];
  setupFails = false;
  storageFails = false;
  parts = {
    vault: vaultEngine,
    hardwareKey: {
      ownRecordId: (p) => `own ${p}`,
      findRecord: async (p) => {
        if (records.has(`own ${p}`)) return `own ${p}`;
        return records.has('work') && !ownOnly.has(p) ? 'work' : null;
      },
      getCredentialInfo: async () => ({
        credentialId: 'c',
        prfSalt: 's',
        rpId: 'nexus',
        userHandle: 'u',
        passwordless: false,
        userVerification: 'preferred',
      }),
      unwrapDbKey: async (id, prf) => {
        const record = records.get(id)!;
        if (!record.prf.equals(prf)) throw new Error('Hardware key did not produce the expected secret.');
        return Buffer.from(record.key);
      },
      requireStorage: async () => {
        if (storageFails) throw new Error('no safe storage');
      },
      setup: async ({ vaultId, dbKey, prfOutput }) => {
        calls.push('record stored');
        if (setupFails) throw new Error('no storage');
        records.set(vaultId, { key: Buffer.from(dbKey), prf: Buffer.from(prfOutput), made: new Date() });
      },
      removeForVault: async (p) => {
        ownOnly.add(p);
        records.delete(`own ${p}`);
      },
    },
    clearPin: () => void calls.push('pin off'),
    alone: (task) => task(),
    sync: async (request) => {
      calls.push(`sync ${request}`);
      const next = syncs.shift() ?? null;
      if (next instanceof Error) throw next;
      return next;
    },
    recordEvent: async (kind) => void calls.push(kind),
    recordWrongPassword: async () => void calls.push('wrong password'),
    lockWindow: () => {
      calls.push('window locked');
      vaultEngine.requestLock();
    },
  };
  await vaultEngine.create(db, OLD);
  await run(`INSERT INTO app_meta (key, value) VALUES ('setting:theme', 'mine')`);
  writeFileSync(`${db}.bak`, 'an older copy');
  writeFileSync(`${db}.salt.bak`, 'its salt');
});

afterEach(() => {
  vi.restoreAllMocks();
  vaultEngine.lock();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

const OPERATIONS = ['copyFile', 'writeFile', 'rename', 'rm'] as const;
/** Call `at` before every change to a file, with what it writes to. */
function watchFiles(at: (n: number, name: string, target: string) => void): void {
  let n = 0;
  for (const name of OPERATIONS) {
    const real = fs.promises[name] as (...args: unknown[]) => Promise<unknown>;
    vi.spyOn(fs.promises, name).mockImplementation((async (...args: unknown[]) => {
      at(n++, name, String(name === 'copyFile' || name === 'rename' ? args[1] : args[0]));
      return real(...args);
    }) as never);
  }
}

describe('changing the master password (#7449)', { timeout: 120_000 }, () => {
  it('the new password opens the vault, the old one does not, and the old backups are gone', async () => {
    expect(await change()).toEqual({ locked: false, hardwareKey: 'none', oldBackupsLeft: false, sync: 'off' });
    expect(vaultEngine.getCurrentPassword()).toBe(NEW);
    expect(await theme()).toBe('mine');
    expect(readdirSync(dir).sort()).toEqual(['work.db', 'work.db.salt']);
    expect(calls).toEqual(['sync auto', 'pin off', 'password_changed', 'sync push']);
    expect(await unlock(db, OLD)).toBe(false);
    expect(await unlock(db, NEW)).toBe(true);
    expect(await theme()).toBe('mine');
  });

  it('touches nothing but this vault, whatever the other files are called', async () => {
    const others = [
      'work2.db', 'work2.db.bak', 'work2.db.salt', 'work2.db.salt.bak', 'work.db.bak2', 'work.db.bak.zip',
      'work (1).db.bak', 'work.bak', 'my work.db.bak', 'work.db.old.txt', 'work.db.backup', 'notes.txt',
    ];
    for (const name of others) writeFileSync(path.join(dir, name), `content of ${name}`);
    await change();
    for (const name of others) expect(readFileSync(path.join(dir, name), 'utf8')).toBe(`content of ${name}`);
    expect(readdirSync(dir).sort()).toEqual([...others, 'work.db', 'work.db.salt'].sort());
  });

  it('a wrong current password, a weak or the same new one: nothing changes', async () => {
    const before = filesIn(dir);
    const ask = (oldPassword: string, newPassword: string) => changeMasterPassword(parts, { oldPassword, newPassword });
    await expect(ask('something else', NEW)).rejects.toThrow('The current password is wrong.');
    await expect(ask(OLD, 'password123')).rejects.toThrow(/Too weak/);
    await expect(ask(OLD, OLD)).rejects.toThrow(/other than/);
    expect(calls.filter((c) => c === 'wrong password')).toHaveLength(1);
    expect(filesIn(dir)).toEqual(before);
    expect(vaultEngine.isUnlocked()).toBe(true);
  });

  it('a vault without a master password has nothing to change', async () => {
    rmSync(`${db}.salt`);
    await expect(change()).rejects.toThrow(/hardware key only/);
  });

  it('when any file step fails, the vault and all its backups are as before, or the change is complete', async () => {
    const failAt = async (fail: number) => {
      const start = path.join(root, `fail-${fail}`);
      vaultEngine.lock();
      cpSync(path.join(root, 'start'), start, { recursive: true });
      const vault = path.join(start, 'work.db');
      await vaultEngine.unlock(vault, OLD);
      const before = filesIn(start);
      let hit = '';
      let backupsGoneFrom = -1;
      watchFiles((n, name, target) => {
        if (name === 'rm' && target === `${vault}.bak`) backupsGoneFrom = n;
        if (n !== fail) return;
        hit = `${name} ${path.basename(target)}`;
        throw new Error('disk error');
      });
      const outcome = await change().catch((err: Error) => err);
      vi.restoreAllMocks();
      if (outcome instanceof Error) {
        expect(outcome.message, hit).toMatch(/not changed/);
        expect(vaultEngine.getCurrentPassword(), hit).toBe(OLD);
        // Opening a vault writes nothing, so its files are the same to the byte.
        for (const [name, bytes] of Object.entries(before)) expect(filesIn(start)[name], `${hit}: ${name}`).toBe(bytes);
        expect(backupsGoneFrom, hit).toBe(-1);
      } else {
        expect(vaultEngine.getCurrentPassword(), hit).toBe(NEW);
        expect(await unlock(vault, NEW), hit).toBe(true);
        expect(readdirSync(start).sort(), hit).toEqual(['work.db', 'work.db.salt']);
      }
      expect(await theme(), hit).toBe('mine');
      return hit;
    };
    vaultEngine.lock();
    cpSync(dir, path.join(root, 'start'), { recursive: true });
    const steps: string[] = [];
    for (let n = 0; ; n++) {
      const hit = await failAt(n);
      if (!hit) break;
      steps.push(hit);
    }
    expect(steps).toContain('rename work.db');
    expect(steps).toContain('rename work.db.salt');
    expect(steps).toContain('rm work.db.bak');
  });

  it('the app stopped at any file step: one of the two passwords opens the vault, with all that is in it', async () => {
    const left: Array<{ step: string; folder: string }> = [];
    const keep = (step: string, half?: string) => {
      const folder = path.join(root, `stopped-${left.length}`);
      cpSync(dir, folder, { recursive: true });
      if (half) {
        const file = path.join(folder, path.basename(half));
        cpSync(path.join(folder, 'work.db'), file);
        truncateSync(file, 1000);
      }
      left.push({ step, folder });
    };
    watchFiles((_n, name, target) => {
      const step = `${name} ${path.basename(target)}`;
      keep(step);
      // Stopped halfway through writing it.
      if (name === 'copyFile' || name === 'writeFile') keep(`${step}, half`, target);
    });
    await change();
    vi.restoreAllMocks();
    keep('done');

    const passwords = new Set<string>();
    for (const { step, folder } of left) {
      const vault = path.join(folder, 'work.db');
      const before = filesIn(folder);
      expect(await unlock(vault, 'neither of them'), step).toBe(false);
      expect(filesIn(folder), step).toEqual(before);

      const opened: string[] = [];
      for (const password of [OLD, NEW]) if (await unlock(vault, password)) opened.push(password);
      expect(opened, step).toHaveLength(1);
      passwords.add(opened[0]);
      expect(await unlock(vault, opened[0]), step).toBe(true);
      expect(await theme(), step).toBe('mine');
      // Earlier backups go only when the new password is the one in use.
      const expected = ['work.db', 'work.db.salt'];
      if (opened[0] === OLD) expected.push('work.db.bak', 'work.db.salt.bak');
      expect(readdirSync(folder).sort(), step).toEqual(expected.sort());
    }
    expect(passwords.size).toBe(2);
  });

  it('stopped again while the next unlock finishes the change: the new password still opens the vault', async () => {
    const stops: string[] = [];
    const keep = (from: string, half?: string) => {
      const folder = path.join(root, `again-${stops.length}`);
      cpSync(from, folder, { recursive: true });
      if (half && existsSync(path.join(folder, path.basename(half)))) truncateSync(path.join(folder, path.basename(half)), 5);
      stops.push(folder);
    };
    const first = path.join(root, 'first');
    watchFiles((_n, name, target) => {
      if (name === 'rename' && target === `${db}.salt`) cpSync(dir, first, { recursive: true });
    });
    await change();
    vi.restoreAllMocks();
    watchFiles((_n, name, target) => {
      keep(first);
      if (name === 'copyFile' || name === 'writeFile') keep(first, target);
    });
    expect(await unlock(path.join(first, 'work.db'), NEW)).toBe(true);
    vi.restoreAllMocks();
    expect(stops.length).toBeGreaterThan(3);
    for (const folder of stops) {
      expect(await unlock(path.join(folder, 'work.db'), NEW), folder).toBe(true);
      expect(await theme()).toBe('mine');
      expect(readdirSync(folder).sort()).toEqual(['work.db', 'work.db.salt']);
    }
  });

  for (const companion of ['-journal', '-wal', '-shm']) {
    it(`stops when the vault still has a ${companion} file, and recovery gets past a foreign one`, async () => {
      const close = vaultEngine.closeWithKey.bind(vaultEngine);
      vi.spyOn(vaultEngine, 'closeWithKey').mockImplementation(async () => {
        const key = await close();
        writeFileSync(db + companion, '');
        return key;
      });
      await expect(change()).rejects.toThrow(/still in use.*not changed/);
      vi.restoreAllMocks();
      rmSync(db + companion, { force: true });
      expect(await unlock(db, OLD)).toBe(true);

      // Cut off between the two renames, with a file next to it that isn't the new vault's.
      const folder = path.join(root, 'stopped');
      watchFiles((_n, name, target) => {
        if (name === 'rename' && target === `${db}.salt`) cpSync(dir, folder, { recursive: true });
      });
      await change();
      vi.restoreAllMocks();
      const vault = path.join(folder, 'work.db');
      writeFileSync(vault + companion, Buffer.alloc(4096, 1));
      expect(await unlock(vault, NEW)).toBe(true);
      expect(await theme()).toBe('mine');
    });
  }

  it('a lock before the swap stops the change, and the vault stays locked', async () => {
    watchFiles((_n, name, target) => {
      if (name === 'copyFile' && target === `${db}.old`) vaultEngine.requestLock();
    });
    await expect(change()).rejects.toThrow('The vault was locked. Your master password was not changed.');
    expect(vaultEngine.isUnlocked()).toBe(false);
    expect(existsSync(`${db}.bak`)).toBe(true);
    expect(await unlock(db, OLD)).toBe(true);
  });

  it('a lock during the swap: the change is finished and the vault stays locked', async () => {
    watchFiles((_n, name, target) => {
      if (name === 'rename' && target === `${db}.salt`) vaultEngine.requestLock();
    });
    expect(await change()).toMatchObject({ locked: true });
    expect(vaultEngine.isUnlocked()).toBe(false);
    expect(calls).not.toContain('sync push');
    expect(await unlock(db, NEW)).toBe(true);
  });

  it('the window locks when the vault cannot be opened again', async () => {
    vi.spyOn(vaultEngine, 'unlock').mockRejectedValue(new Error('file is busy'));
    expect(await change()).toMatchObject({ locked: true });
    expect(calls).toContain('window locked');
  });

  it('a backup that cannot be deleted is reported, and tried again at the next unlock', async () => {
    watchFiles((_n, name, target) => {
      if (name === 'rm' && target === `${db}.bak`) throw new Error('in use');
    });
    expect(await change()).toMatchObject({ locked: false, oldBackupsLeft: true });
    vi.restoreAllMocks();
    expect(existsSync(`${db}.bak`)).toBe(true);
    expect(await unlock(db, NEW)).toBe(true);
    expect(readdirSync(dir).sort()).toEqual(['work.db', 'work.db.salt']);
  });

  describe('hardware key', () => {
    const own = () => `own ${db}`;
    beforeEach(() => {
      records.set(own(), { key: Buffer.from(vaultEngine.getDbKey()!), prf: PRF, made: new Date(Date.now() - 60_000) });
    });

    it('not touched: it goes off', async () => {
      expect(await change()).toMatchObject({ hardwareKey: 'off' });
      expect(records.size).toBe(0);
      expect(calls).toContain('hardware_key_removed');
    });

    it('touched: it opens the vault under the new password', async () => {
      expect(await change(PRF.toString('base64'))).toMatchObject({ hardwareKey: 'on' });
      expect(records.get(own())!.key.equals(vaultEngine.getDbKey()!)).toBe(true);
      expect(calls).not.toContain('hardware_key_removed');
    });

    it('another key, or a record of another vault: nothing changes', async () => {
      const before = filesIn(dir);
      await expect(change(OTHER_PRF.toString('base64'))).rejects.toThrow(/expected secret/);
      records.get(own())!.key = Buffer.alloc(32, 1);
      await expect(change(PRF.toString('base64'))).rejects.toThrow(/doesn't belong to this vault/);
      expect(filesIn(dir)).toEqual(before);
      expect(records.size).toBe(1);
      expect(vaultEngine.isUnlocked()).toBe(true);
    });

    it('touched, but it cannot be stored: the change stands, and it is off', async () => {
      setupFails = true;
      expect(await change(PRF.toString('base64'))).toMatchObject({ hardwareKey: 'failed' });
      expect(records.size).toBe(0);
    });

    it('touched, but nothing can be stored safely now: nothing changes', async () => {
      const before = filesIn(dir);
      storageFails = true;
      await expect(change(PRF.toString('base64'))).rejects.toThrow('no safe storage');
      expect(filesIn(dir)).toEqual(before);
      expect(records.size).toBe(1);
    });

    it('a record under a name other vaults share stays, and is off for this vault (#9105)', async () => {
      records.set('work', records.get(own())!);
      records.delete(own());
      expect(await change()).toMatchObject({ hardwareKey: 'off' });
      expect([...records.keys()]).toEqual(['work']);
      expect(await parts.hardwareKey.findRecord(db)).toBeNull();
      expect(await parts.hardwareKey.findRecord(path.join(root, 'other', 'work.db'))).toBe('work');
    });

    it('after a stop, the next unlock turns an old record off and keeps a new one', async () => {
      for (const made of ['before', 'after'] as const) {
        const folder = path.join(root, `stopped-${made}`);
        const vault = path.join(folder, 'work.db');
        if (made === 'before') {
          watchFiles((_n, name, target) => {
            if (name === 'rm' && target === `${db}.bak`) cpSync(dir, folder, { recursive: true, preserveTimestamps: true });
          });
          await change();
          vi.restoreAllMocks();
          cpSync(folder, path.join(root, 'stopped-after'), { recursive: true, preserveTimestamps: true });
        }
        const when = made === 'before' ? new Date(Date.now() - 60_000) : new Date(Date.now() + 60_000);
        records.set(`own ${vault}`, { key: Buffer.alloc(32), prf: PRF, made: when });
        expect(await unlock(vault, NEW)).toBe(true);
        expect(records.has(`own ${vault}`), made).toBe(made === 'after');

        // The same for a shared record, which stays for the others.
        if (made === 'before') {
          cpSync(path.join(root, 'stopped-after'), path.join(root, 'stopped-shared'), { recursive: true, preserveTimestamps: true });
          const shared = path.join(root, 'stopped-shared', 'work.db');
          records.set('work', { key: Buffer.alloc(32), prf: PRF, made: when });
          expect(await parts.hardwareKey.findRecord(shared)).toBe('work');
          expect(await unlock(shared, NEW)).toBe(true);
          expect(await parts.hardwareKey.findRecord(shared)).toBeNull();
          expect(records.has('work')).toBe(true);
        }
      }
    });
  });

  describe('sync', () => {
    it('brings in what other devices synced first, and uploads afterwards', async () => {
      syncs = [{ outcome: 'pulled' }, { outcome: 'pushed' }];
      expect(await change()).toMatchObject({ sync: 'pushed' });
      expect(calls[0]).toBe('sync auto');
      expect(calls.at(-1)).toBe('sync push');
    });

    it('an open question comes first: nothing changes', async () => {
      const before = filesIn(dir);
      syncs = [{ outcome: 'question', question: {} as never }];
      await expect(change()).rejects.toThrow(/Sync in Settings.*not changed/);
      expect(filesIn(dir)).toEqual(before);
    });

    it('a failed upload is said, and the old backups still go', async () => {
      syncs = [new Error('offline'), new Error('offline')];
      expect(await change()).toMatchObject({ sync: 'failed', syncError: 'offline', oldBackupsLeft: false });
      expect(readdirSync(dir).sort()).toEqual(['work.db', 'work.db.salt']);
    });
  });
});
