/**
 * Checking a pulled vault before it replaces the local one (#5611).
 *
 * Anyone who can write to the sync location (a bucket, a share, an FTP folder, or a
 * man-in-the-middle on plain FTP) can put any file there. They can't make one that opens
 * with the master password, but they could put garbage there (wiping the local vault) or an
 * older genuine copy (bringing back deleted credentials). So a pull:
 *   1. opens the download with the vault's own password first, or with the one the user typed for
 *      it after a change on another device (garbage and foreign files fail),
 *   2. refuses a different vault and an older copy (`sync_generation`, bumped on every push),
 *   3. writes this device's own sync settings, history and security events into the download,
 *      so no step is left after the swap that a lock or a crash could skip (#9073),
 *   4. keeps the local files as `.bak`, renames the download into place, and puts the backup
 *      back if the new file then won't open.
 * No Electron or SQLCipher imports: the vault is reached through `SyncVault`, so this is
 * unit-tested with a fake (tests/unit/sync-pull-check.test.ts).
 */

import { promises as fs } from 'fs';
import {
  confirmedGeneration,
  generationId,
  ownMark,
  type LocalInfo,
  type VaultFileInfo,
} from './sync-record';
import type { DeviceSyncState, PulledState } from '../vault/index';
import { nextSaltOf } from '../vault/password-change';

export type { VaultFileInfo };

/** The parts of the vault engine a pull needs. */
export interface SyncVault {
  /** The master password of the vault open at `dbPath`, or null if it isn't open or has none. */
  passwordFor(dbPath: string): string | null;
  /** The open vault's own info, and a digest of what is in it. */
  localInfo(): Promise<LocalInfo>;
  /**
   * Open a vault file read-only with `password` (without one: with the open vault's key) and read
   * the same of it. Throws if it won't open.
   */
  inspect(
    dbPath: string,
    saltPath: string,
    password: string | null
  ): Promise<VaultFileInfo & { digest: string }>;
  /** This device's own sync settings, history and events, which a pull must not replace. */
  readDevice(): Promise<DeviceSyncState>;
  /** Write them, and the marks of this sync, into a downloaded copy. */
  prepare(dbPath: string, saltPath: string, password: string, state: PulledState): Promise<void>;
  lock(): void;
  unlock(dbPath: string, password: string): Promise<void>;
  /** How many locks the user or the system asked for so far (#7436). */
  lockRequests(): number;
}

export interface PullFiles {
  dbPath: string;
  saltPath: string;
  /** The downloaded files, next to the vault. */
  tmpDb: string;
  tmpSalt: string;
  /** SHA-256 of the synced .db as it was downloaded. */
  remoteHash: string;
  /** What the local vault held when the pull was decided on (#7510). */
  localDigest?: string;
  /** The download's own password, when it was changed on another device (#7449). */
  remotePassword?: string;
}

const UNCHANGED = 'Your local vault was not changed.';

/** Why a pulled vault must not replace the local one, or null if it may. */
export function pullRefusal(local: VaultFileInfo, remote: VaultFileInfo): string | null {
  // A vault that has never synced (generation 0) may adopt the remote one: that is how a
  // second device starts (create a vault, set up sync, pull). It still had to open with
  // this vault's password.
  // An upload that may not have arrived doesn't count as synced.
  const known = confirmedGeneration(local);
  if (known > 0 && local.createdAt && remote.createdAt !== local.createdAt) {
    return (
      `The synced file is a different vault (created ${remote.createdAt ?? 'at an unknown time'}; ` +
      `this one was created ${local.createdAt}).`
    );
  }
  if (remote.generation < known) {
    return (
      `The synced vault is an older copy (sync version ${remote.generation}, this device has ` +
      `${known}). Pulling it would undo later changes.`
    );
  }
  return null;
}

/**
 * Check the downloaded vault and, if it passes, swap it in. Throws with the reason when it
 * refuses; the local vault is then untouched (or restored from `.bak`) and open again.
 * A lock asked for while the file is being swapped wins: the vault then stays locked (#7436).
 */
export async function verifyAndSwap(vault: SyncVault, files: PullFiles): Promise<void> {
  const { dbPath, saltPath, tmpDb, tmpSalt } = files;
  const lockMark = vault.lockRequests();
  const lockRequested = () => vault.lockRequests() !== lockMark;
  /** Open the vault again after the swap, unless a lock was asked for in the meantime. */
  const reopen = async (password: string): Promise<void> => {
    if (lockRequested()) return;
    try {
      await vault.unlock(dbPath, password);
    } catch (err) {
      if (!lockRequested()) throw err;
    }
  };

  const password = vault.passwordFor(dbPath);
  if (!password) {
    throw new Error(
      'Pull needs this vault unlocked with its master password, so the download can be ' +
        `checked before it replaces anything. ${UNCHANGED}`
    );
  }

  const newPassword = files.remotePassword ?? password;
  let remote: VaultFileInfo & { digest: string };
  try {
    remote = await vault.inspect(tmpDb, tmpSalt, newPassword);
  } catch {
    throw new Error(
      "The synced vault doesn't open with this vault's password: it is damaged or not this " +
        `vault. ${UNCHANGED}`
    );
  }

  const stillOpen = () => {
    if (lockRequested()) throw new Error(`The vault was locked before the pull finished. ${UNCHANGED}`);
  };
  stillOpen();
  const refusal = pullRefusal(await vault.localInfo(), remote);
  if (refusal) throw new Error(`${refusal} ${UNCHANGED}`);

  const { generation, digest } = remote;
  const id = ownMark(remote)?.id ?? generationId(generation);
  const record = { base: { id, generation, digest, hash: files.remoteHash }, sent: [] };
  const readDevice = async () => {
    stillOpen();
    return vault.readDevice();
  };
  let device = await readDevice();
  for (;;) {
    stillOpen();
    await vault.prepare(tmpDb, tmpSalt, newPassword, { record, generation, device });
    // Something may have been added here in the meantime: take that along too.
    const now = await readDevice();
    if (JSON.stringify(now) === JSON.stringify(device)) break;
    device = now;
  }

  // Last, so nothing can be edited between this look and the swap.
  stillOpen();
  const local = await vault.localInfo();
  if (files.localDigest && files.localDigest !== local.digest) {
    throw new Error(`The vault was edited while the synced copy was checked. Sync again. ${UNCHANGED}`);
  }

  stillOpen();

  // An open SQLCipher handle keeps the file locked on Windows: close it for the swap.
  vault.lock();
  const bakDb = dbPath + '.bak';
  const bakSalt = saltPath + '.bak';
  const nextSalt = nextSaltOf(dbPath);
  // Either side may have no .salt (a hardware-key vault has none, #5885): only what exists
  // is backed up, swapped and restored.
  const localSalt = await exists(saltPath);
  const remoteSalt = await exists(tmpSalt);
  try {
    await fs.copyFile(dbPath, bakDb);
    if (localSalt) await fs.copyFile(saltPath, bakSalt);
  } catch (err) {
    await reopen(password);
    throw new Error(`Couldn't back up the local vault (${message(err)}). ${UNCHANGED}`);
  }

  try {
    // rename() replaces the target in one step; the old files stay in .bak. The new salt waits next
    // to the vault: stopped in between, the next unlock finds the one that fits (#7449).
    if (remoteSalt) await fs.rename(tmpSalt, nextSalt);
    await fs.rename(tmpDb, dbPath);
    if (remoteSalt) await fs.rename(nextSalt, saltPath);
    await reopen(newPassword);
  } catch (err) {
    await fs.copyFile(bakDb, dbPath);
    await fs.rm(nextSalt, { force: true });
    if (localSalt) await fs.copyFile(bakSalt, saltPath);
    else await fs.rm(saltPath, { force: true });
    await reopen(password);
    throw new Error(
      `The synced vault couldn't be opened after the swap (${message(err)}). ` +
        'Your local vault was restored from its backup.'
    );
  }
}

async function exists(file: string): Promise<boolean> {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
