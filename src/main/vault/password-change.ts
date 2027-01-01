// ============================================================
// Nexus SSH Client — the files of a master password change (#7449)
//
// A new password means a new salt and a vault file encrypted again, and those are two files. So the
// open file is never touched: a copy is encrypted again and checked, and then takes its place.
//
//   work.db.new, work.db.salt.new   the new pair, until it is in place
//   work.db.old, work.db.salt.old   the pair from before, until the new one has been opened
//
// Whatever step the app stops at, either the old or the new password opens the vault at the next
// unlock: `finishPasswordChange` looks for the salt that fits, with the typed password only, and
// `settlePasswordChange` clears up once the vault has opened with a password.
// No Electron or SQLCipher imports: unit-tested in tests/unit/password-change.test.ts.
// ============================================================

import { promises as fs } from 'fs';
import path from 'path';
import { VAULT_SALT_EXTENSION } from '../../shared/constants';

/** What the vault engine does with a file that isn't the open vault. */
export interface VaultFileCrypto {
  deriveKey(password: string, salt: Buffer): Promise<Buffer>;
  /** Whether `key` opens the file and every page of it is whole. */
  opensWith(dbPath: string, key: Buffer): Promise<boolean>;
  /** Encrypt a file with another key. Throws unless it holds the same as before afterwards. */
  rekeyFile(dbPath: string, oldKey: Buffer, newKey: Buffer): Promise<void>;
}

/** SQLite's own files next to a database. One that belongs to another file damages it. */
const COMPANIONS = ['-journal', '-wal', '-shm'];
const withCompanions = (file: string) => [file, ...COMPANIONS.map((c) => file + c)];

const filesOf = (dbPath: string) => ({
  salt: dbPath + VAULT_SALT_EXTENSION,
  next: `${dbPath}.new`,
  nextSalt: `${dbPath}${VAULT_SALT_EXTENSION}.new`,
  old: `${dbPath}.old`,
  oldSalt: `${dbPath}${VAULT_SALT_EXTENSION}.old`,
  /** A copy to try a key on. */
  check: `${dbPath}.check`,
});

/** The copies a sync pull keeps of the vault it replaced (#5611). */
export const pullBackups = (dbPath: string) => [`${dbPath}.bak`, `${dbPath}${VAULT_SALT_EXTENSION}.bak`];

/** Where a salt waits for the vault file it belongs to. A pull uses it too, so an unlock can finish that. */
export const nextSaltOf = (dbPath: string) => filesOf(dbPath).nextSalt;

/** Endings of the files above, for a vault that is renamed or deleted (manage.ts). */
export const PASSWORD_CHANGE_FILES = ['.new', `${VAULT_SALT_EXTENSION}.new`, '.old', `${VAULT_SALT_EXTENSION}.old`];

const exists = (file: string) =>
  fs.access(file).then(
    () => true,
    () => false,
  );
const readText = (file: string) => fs.readFile(file, 'utf-8').catch(() => null);
const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Wait until a file is on the disk itself. */
async function flush(file: string): Promise<void> {
  const handle = await fs.open(file, 'r+');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** The same for renames in a folder. Windows can't, and doesn't need it. */
async function flushFolder(file: string): Promise<void> {
  if (process.platform === 'win32') return;
  const handle = await fs.open(path.dirname(file), 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function copyFlushed(from: string, to: string): Promise<void> {
  await fs.copyFile(from, to);
  await flush(to);
}

async function writeFlushed(file: string, text: string): Promise<void> {
  await fs.writeFile(file, text, 'utf-8');
  await flush(file);
}

/** Delete files. Returns the ones that are still there. */
async function remove(files: string[]): Promise<string[]> {
  const left: string[] = [];
  for (const file of files) {
    await fs.rm(file, { force: true }).catch(() => left.push(file));
  }
  return left;
}

export const PASSWORD_UNCHANGED = 'Your master password was not changed.';

/** The copy, its journal while it is encrypted again, and the backup. */
async function requireSpace(dbPath: string): Promise<void> {
  const { size } = await fs.stat(dbPath);
  const disk = await fs.statfs(path.dirname(dbPath));
  const needed = size * 3 + 1024 * 1024;
  if (disk.bavail * disk.bsize < needed) {
    throw new Error(`There isn't enough free space: about ${Math.ceil(needed / 1024 / 1024)} MB is needed.`);
  }
}

async function requireNoCompanions(dbPath: string): Promise<void> {
  for (const c of COMPANIONS) {
    if (await exists(dbPath + c)) throw new Error('The vault file is still in use.');
  }
}

export interface PasswordChange {
  oldKey: Buffer;
  newKey: Buffer;
  newSalt: string;
  /** Throws when the change must stop (the vault was locked). Asked last before the swap. */
  mayGoOn(): void;
}

/**
 * Put the vault, which must be closed, under a new key. Resolves once the files in place have been
 * opened with it. Rejects with the vault as it was; only if that fails too are the files left for
 * `finishPasswordChange`.
 */
export async function changeVaultKey(
  crypto: VaultFileCrypto,
  dbPath: string,
  { oldKey, newKey, newSalt, mayGoOn }: PasswordChange,
): Promise<void> {
  const f = filesOf(dbPath);
  let swapping = false;
  try {
    await requireNoCompanions(dbPath);
    await requireSpace(dbPath);
    await remove(withCompanions(f.next));

    await copyFlushed(dbPath, f.next);
    await crypto.rekeyFile(f.next, oldKey, newKey);
    await requireNoCompanions(f.next);
    await flush(f.next);

    await copyFlushed(dbPath, f.old);
    // Renamed into place: a half-written one would look like a change that went through.
    await writeFlushed(f.nextSalt, await fs.readFile(f.salt, 'utf-8'));
    await fs.rename(f.nextSalt, f.oldSalt);
    await writeFlushed(f.nextSalt, newSalt);

    await requireNoCompanions(dbPath);
    mayGoOn();
    swapping = true;
    await fs.rename(f.next, dbPath);
    await fs.rename(f.nextSalt, f.salt);
    await flushFolder(dbPath);

    const sameSalt = (await readText(f.salt)) === newSalt;
    if (!sameSalt || !(await crypto.opensWith(dbPath, newKey))) {
      throw new Error("The vault didn't open with the new password.");
    }
  } catch (err) {
    if (swapping) await restore(crypto, dbPath, oldKey, err);
    await remove([...withCompanions(f.next), f.nextSalt, f.old, f.oldSalt]);
    throw new Error(`${messageOf(err)} ${PASSWORD_UNCHANGED}`, { cause: err });
  }
}

/** Put the pair from before back in place. */
async function restore(
  crypto: VaultFileCrypto,
  dbPath: string,
  oldKey: Buffer,
  reason: unknown,
): Promise<void> {
  const f = filesOf(dbPath);
  try {
    await copyFlushed(f.old, f.next);
    await fs.rename(f.next, dbPath);
    await writeFlushed(f.nextSalt, await fs.readFile(f.oldSalt, 'utf-8'));
    await fs.rename(f.nextSalt, f.salt);
    await flushFolder(dbPath);
    if (!(await crypto.opensWith(dbPath, oldKey))) throw new Error("the backup didn't open");
  } catch (err) {
    throw new Error(
      `The change didn't finish (${messageOf(reason)}), and putting the vault back failed too ` +
        `(${messageOf(err)}). Nothing was deleted: unlock with your old password, or with the new one.`,
      { cause: err },
    );
  }
}

/** Something a password change left behind is next to the vault. */
async function hasLeftovers(dbPath: string): Promise<boolean> {
  const { next, nextSalt, old, oldSalt } = filesOf(dbPath);
  for (const file of [next, nextSalt, old, oldSalt]) if (await exists(file)) return true;
  return false;
}

/**
 * Before an unlock: when a password change (or a pull of one) was cut off, put the salt in place that makes `password`
 * open the vault. A password that fits nothing changes nothing.
 */
export async function finishPasswordChange(
  crypto: VaultFileCrypto,
  dbPath: string,
  password: string,
): Promise<void> {
  if (!(await hasLeftovers(dbPath))) return;
  const f = filesOf(dbPath);
  const companions = [];
  for (const c of COMPANIONS) if (await exists(dbPath + c)) companions.push(c);

  /** Try a key, on a copy when SQLite's own files are there: with them next to it or without. */
  const opens = async (key: Buffer, taken: string[]) => {
    if (companions.length === 0) return crypto.opensWith(dbPath, key);
    await remove(withCompanions(f.check));
    try {
      await fs.copyFile(dbPath, f.check);
      for (const c of taken) await fs.copyFile(dbPath + c, f.check + c);
      return await crypto.opensWith(f.check, key);
    } finally {
      await remove(withCompanions(f.check));
    }
  };

  const tried = new Set<string>();
  for (const file of [f.salt, f.nextSalt, f.oldSalt]) {
    const salt = await readText(file);
    if (!salt || tried.has(salt)) continue;
    tried.add(salt);
    const key = await crypto.deriveKey(password, Buffer.from(salt, 'base64'));
    try {
      let stale: string[] = [];
      if (!(await opens(key, companions))) {
        if (companions.length === 0 || !(await opens(key, []))) continue;
        stale = companions; // they belong to the file from before
      }
      for (const c of stale) await fs.rm(dbPath + c, { force: true });
      if (file !== f.salt) {
        // Never written over when it is the one that fits: it can be the only copy.
        if (file !== f.nextSalt) await writeFlushed(f.nextSalt, salt);
        await fs.rename(f.nextSalt, f.salt);
        await flushFolder(dbPath);
      }
      return;
    } finally {
      key.fill(0);
    }
  }
}

export interface Settled {
  /** When the password was changed, or null if that change never happened. */
  changedAt: Date | null;
  /** Old backups that couldn't be deleted. They are tried again at the next unlock. */
  left: string[];
}

/**
 * Clear up after a password change. Only call this once the vault in place has been opened with a
 * password: then the files from before are no longer needed. After a change that went through, the
 * backups of earlier pulls go too, since the old password still opens them.
 * These are fixed names for this one vault: nothing is looked up or matched.
 */
export async function settlePasswordChange(dbPath: string): Promise<Settled | null> {
  if (!(await hasLeftovers(dbPath))) return null;
  const f = filesOf(dbPath);
  const oldSalt = await readText(f.oldSalt);
  const changed = oldSalt !== null && oldSalt !== (await readText(f.salt));
  const changedAt = changed ? (await fs.stat(f.oldSalt)).mtime : null;

  const left = await remove([
    ...withCompanions(f.next),
    f.nextSalt,
    ...withCompanions(f.check),
    ...(changed ? pullBackups(dbPath) : []),
    f.old,
  ]);
  // Last: it is what tells the next unlock that there is still something to delete.
  if (left.length === 0) left.push(...(await remove([f.oldSalt])));
  return { changedAt, left };
}
