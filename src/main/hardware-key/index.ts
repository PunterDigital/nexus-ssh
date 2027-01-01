// ============================================================
// Nexus SSH Client — Hardware Key (FIDO2/WebAuthn PRF) Manager
//
// The renderer drives the WebAuthn ceremony (since navigator.credentials
// only exists there) and hands us a 32-byte PRF output. We use that
// output as a key-wrapping key (KEK) following the same pattern as
// pin-manager.ts:
//
//   wrappingKey      = random 32 bytes
//   wrappedDbKey     = secretbox(dbKey,        wrappingKey)
//   wrappedWrapKey   = secretbox(wrappingKey,  prfOutput)
//
// Storage layout per vault, encrypted with safeStorage's async API
// (#4377: the sync calls are deprecated in Electron 45 and removed in 46;
// decryptStringAsync also reads files written by the old encryptString):
//   ${userData}/hwkey-store/${recordId}.hwkey
// where recordId is `<vault file name>.<hash of its folder>` since #5902
// (v0.6.0 and earlier: the file name only; see record-names.ts for the
// lookup order and the migrate-on-unlock).
// ============================================================

import { safeStorage, app } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
const sodium = require('libsodium-wrappers-sumo');
import * as kdf from '../kdf';
import { waitForSavedOsKey } from './os-key';
import { HWKEY_EXTENSION, legacyRecordId, ownOnlyFileName, recordCandidates, recordId } from './record-names';
import { VAULT_SALT_EXTENSION } from '../../shared/constants';
import {
  normalizeUserVerification,
  type HardwareKeyUserVerification,
  type HardwareKeyStatus,
} from '../../shared/hardware-key';

export interface HardwareKeyCredentialInfo {
  /** Base64url-encoded WebAuthn credential ID. */
  credentialId: string;
  /** Base64-encoded 32-byte PRF input salt. */
  prfSalt: string;
  /** WebAuthn relying party ID used at registration. */
  rpId: string;
  /** Base64url-encoded WebAuthn user handle. */
  userHandle: string;
  /** Marks vaults that were created without a master password. */
  passwordless: boolean;
  /**
   * The WebAuthn userVerification the credential was enrolled with; unlock repeats it
   * (#6042). Records from before it have none and read back as `preferred`.
   */
  userVerification: HardwareKeyUserVerification;
}

interface StoredHardwareKeyData extends Omit<HardwareKeyCredentialInfo, 'userVerification'> {
  userVerification?: HardwareKeyUserVerification;
  wrappedWrappingKey: { nonce: string; ciphertext: string };
  wrappedDbKey: { nonce: string; ciphertext: string };
  createdAt: string;
}

export function getStoreDir(): string {
  return path.join(app.getPath('userData'), 'hwkey-store');
}

function getFilePath(vaultId: string): string {
  return path.join(getStoreDir(), `${vaultId}${HWKEY_EXTENSION}`);
}

function ensureDir(): void {
  const dir = getStoreDir();
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

/**
 * Write through a temp file and rename, so a crash mid-write can't leave a
 * truncated .hwkey (for a passwordless vault that file is the only way in).
 * `check` gets what is on the disk before it takes the place of the old file.
 */
async function writeAtomic(filePath: string, data: Buffer, check?: (written: Buffer) => Promise<void>): Promise<void> {
  const tmp = `${filePath}.tmp`;
  const handle = await fs.promises.open(tmp, 'w');
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await check?.(await fs.promises.readFile(tmp));
    await fs.promises.rename(tmp, filePath);
  } catch (err) {
    await fs.promises.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

const SYSTEM = process.platform === 'win32' ? 'Windows' : 'The system';

/** Encrypt, and make sure the result can be read again. */
async function encryptChecked(data: string): Promise<Buffer> {
  try {
    const encrypted = await safeStorage.encryptStringAsync(data);
    await requireReadable(encrypted, data);
    return encrypted;
  } catch (err) {
    throw new Error(
      `${SYSTEM} can't protect the hardware key's data right now, so it wasn't stored. Restart Nexus and try again.`,
      { cause: err },
    );
  }
}

async function requireReadable(encrypted: Buffer, data: string): Promise<void> {
  const { result } = await safeStorage.decryptStringAsync(encrypted);
  if (result !== data) throw new Error("The stored hardware-key data doesn't read back.");
}

async function requireStorage(): Promise<void> {
  if (!(await safeStorage.isAsyncEncryptionAvailable())) {
    throw new Error('OS encryption is not available. Cannot store hardware-key data securely.');
  }
  await waitForSavedOsKey(app.getPath('userData'));
  await encryptChecked('check');
}

async function storeEncrypted(vaultId: string, data: string): Promise<void> {
  await requireStorage();
  ensureDir();
  await writeAtomic(getFilePath(vaultId), await encryptChecked(data), (written) => requireReadable(written, data));
}

/** Electron's own text only says that decrypting failed (#9028). */
const UNREADABLE =
  process.platform === 'win32'
    ? "Nexus can't read this vault's hardware key data. Windows protects it for your account on this PC, " +
      'and can lose access to it after a password reset or when the files come from another PC. Nothing was deleted.'
    : "Nexus can't read this vault's hardware key data. It is protected for your account on this computer. Nothing was deleted.";

async function loadEncrypted(vaultId: string): Promise<string | null> {
  const filePath = getFilePath(vaultId);
  if (!fs.existsSync(filePath)) return null;
  if (!(await safeStorage.isAsyncEncryptionAvailable())) {
    throw new Error('OS encryption is not available. Cannot read hardware-key data.');
  }
  const encrypted = await fs.promises.readFile(filePath);
  const { result, shouldReEncrypt } = await safeStorage.decryptStringAsync(encrypted).catch((err: unknown) => {
    throw new Error(UNREADABLE, { cause: err });
  });
  if (shouldReEncrypt) {
    // The OS key was rotated (or a stronger one is available): store the data
    // under the new key. If that fails, the old file still decrypts.
    try {
      await waitForSavedOsKey(app.getPath('userData'));
      await writeAtomic(filePath, await encryptChecked(result), (written) => requireReadable(written, result));
    } catch {
      /* keep the existing file */
    }
  }
  return result;
}

function deleteEncrypted(vaultId: string): void {
  const filePath = getFilePath(vaultId);
  if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
}

export interface SetupHardwareKeyOptions {
  vaultId: string;
  dbKey: Buffer;
  prfOutput: Buffer;
  credentialId: string;
  prfSalt: string;
  rpId: string;
  userHandle: string;
  passwordless: boolean;
  /** Omitted by older callers: stored as `preferred`. */
  userVerification?: HardwareKeyUserVerification;
}

/** The first 16 bytes of a vault's file. */
async function fileMark(vaultPath: string): Promise<string> {
  const handle = await fs.promises.open(vaultPath, 'r');
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(16), 0, 16, 0);
    if (bytesRead !== 16) throw new Error('The vault file is empty.');
    return buffer.toString('hex');
  } finally {
    await handle.close();
  }
}

class HardwareKeyManager {
  /**
   * Throws when a record can't be stored safely. For a passwordless vault the record is the only
   * way in, so check before the vault is made.
   */
  async requireStorage(): Promise<void> {
    await requireStorage();
  }

  /**
   * Wrap the supplied DEK with a hardware-key-derived KEK and persist it.
   * Used both when adding a hardware key to an existing password-protected
   * vault and when bootstrapping a passwordless vault (in which case
   * `passwordless` is true and there is no .salt file on disk).
   */
  async setup(options: SetupHardwareKeyOptions): Promise<void> {
    await kdf.initSodium();

    if (options.prfOutput.length !== 32) {
      throw new Error('PRF output must be 32 bytes');
    }
    if (options.dbKey.length !== 32) {
      throw new Error('DB key must be 32 bytes');
    }

    const wrappingKey = Buffer.from(sodium.randombytes_buf(32));
    try {
      const wrappedDbKey = kdf.wrapKey(options.dbKey, wrappingKey);
      const wrappedWrappingKey = kdf.wrapKey(wrappingKey, options.prfOutput);

      const payload: StoredHardwareKeyData = {
        credentialId: options.credentialId,
        prfSalt: options.prfSalt,
        rpId: options.rpId,
        userHandle: options.userHandle,
        passwordless: options.passwordless,
        userVerification: normalizeUserVerification(options.userVerification),
        wrappedWrappingKey: {
          nonce: wrappedWrappingKey.nonce.toString('base64'),
          ciphertext: wrappedWrappingKey.ciphertext.toString('base64'),
        },
        wrappedDbKey: {
          nonce: wrappedDbKey.nonce.toString('base64'),
          ciphertext: wrappedDbKey.ciphertext.toString('base64'),
        },
        createdAt: new Date().toISOString(),
      };

      await storeEncrypted(options.vaultId, JSON.stringify(payload));
    } finally {
      kdf.zeroBuffer(wrappingKey);
    }
  }

  /**
   * Unwrap and return the vault DEK using a PRF output produced by the
   * hardware key. Caller is responsible for zeroing the returned buffer
   * once the vault has been opened.
   */
  async unwrapDbKey(vaultId: string, prfOutput: Buffer): Promise<Buffer> {
    await kdf.initSodium();

    const raw = await loadEncrypted(vaultId);
    if (!raw) {
      throw new Error('Hardware key is not set up for this vault.');
    }

    let stored: StoredHardwareKeyData;
    try {
      stored = JSON.parse(raw) as StoredHardwareKeyData;
    } catch {
      throw new Error('Stored hardware-key data is corrupted.');
    }

    let wrappingKey: Buffer;
    try {
      wrappingKey = kdf.unwrapKey(
        Buffer.from(stored.wrappedWrappingKey.ciphertext, 'base64'),
        Buffer.from(stored.wrappedWrappingKey.nonce, 'base64'),
        prfOutput,
      );
    } catch {
      throw new Error('Hardware key did not produce the expected secret. Wrong key, or the credential has been reset.');
    }

    try {
      const dbKey = kdf.unwrapKey(
        Buffer.from(stored.wrappedDbKey.ciphertext, 'base64'),
        Buffer.from(stored.wrappedDbKey.nonce, 'base64'),
        wrappingKey,
      );
      return dbKey;
    } finally {
      kdf.zeroBuffer(wrappingKey);
    }
  }

  /** When a record was made, or null when that isn't known. */
  async recordTime(vaultId: string): Promise<Date | null> {
    const raw = await loadEncrypted(vaultId).catch(() => null);
    try {
      const made = new Date((JSON.parse(raw ?? '') as StoredHardwareKeyData).createdAt);
      return Number.isNaN(made.getTime()) ? null : made;
    } catch {
      return null;
    }
  }

  isSetup(vaultId: string): boolean {
    return fs.existsSync(getFilePath(vaultId));
  }

  /**
   * Public credential metadata required by the renderer to perform the
   * WebAuthn assertion (allowCredentials, PRF salt, RP id).
   */
  async getCredentialInfo(vaultId: string): Promise<HardwareKeyCredentialInfo | null> {
    const raw = await loadEncrypted(vaultId);
    if (!raw) return null;
    let stored: StoredHardwareKeyData;
    try {
      stored = JSON.parse(raw) as StoredHardwareKeyData;
    } catch {
      return null;
    }
    return {
      credentialId: stored.credentialId,
      prfSalt: stored.prfSalt,
      rpId: stored.rpId,
      userHandle: stored.userHandle,
      passwordless: stored.passwordless,
      userVerification: normalizeUserVerification(stored.userVerification),
    };
  }

  clear(vaultId: string): void {
    deleteEncrypted(vaultId);
  }

  // ── Records by vault path (#5902) ─────────────────────────────
  // The IPC handlers work with vault paths; record-names.ts decides which file belongs to one.

  /** The record id new hardware-key data for this vault is written under. */
  ownRecordId(vaultPath: string): string {
    return recordId(vaultPath);
  }

  /**
   * The record that unlocks this vault: its own path-named one, else the v0.6.0 file-name one,
   * else the only path-named one for this file name in another folder. Null when there is none.
   * A vault with a master password whose key was removed looks for its own record only (#9105).
   */
  async findRecord(vaultPath: string): Promise<string | null> {
    let files: string[];
    try {
      files = await fs.promises.readdir(getStoreDir());
    } catch {
      return null;
    }
    const found = recordCandidates(vaultPath, files)[0] ?? null;
    if (found === null || found === recordId(vaultPath)) return found;
    // Without a master password a record is the only way in, so then every one is offered.
    return this.hasPassword(vaultPath) && (await this.isOwnOnly(vaultPath)) ? null : found;
  }

  /**
   * Remember that no record but its own can be for this vault: it was just made with a master
   * password, or its key was removed. Kept for this very file, by its first bytes (a random salt
   * that SQLCipher never changes), so another vault moved to the same path still finds its key.
   */
  async noteOwnOnly(vaultPath: string): Promise<void> {
    ensureDir();
    await fs.promises.writeFile(path.join(getStoreDir(), ownOnlyFileName(vaultPath)), await fileMark(vaultPath));
  }

  private async isOwnOnly(vaultPath: string): Promise<boolean> {
    try {
      const noted = await fs.promises.readFile(path.join(getStoreDir(), ownOnlyFileName(vaultPath)), 'utf8');
      return noted === (await fileMark(vaultPath));
    } catch {
      return false;
    }
  }

  /** A vault without a salt has no master password: it opens with the hardware key only. */
  hasPassword(vaultPath: string): boolean {
    return fs.existsSync(vaultPath + VAULT_SALT_EXTENSION);
  }

  /** What the lock screen and Settings need to know. Never throws for a record that can't be read. */
  async status(vaultPath: string): Promise<HardwareKeyStatus> {
    const id = await this.findRecord(vaultPath);
    if (!id) return { state: 'none', passwordless: false, shared: false };
    const shared = id !== recordId(vaultPath);
    // Not from the record: a shared one can be of another vault, and some can't be read.
    const passwordless = !this.hasPassword(vaultPath);
    try {
      if (!(await this.getCredentialInfo(id))) throw new Error('Stored hardware-key data is corrupted.');
      return { state: 'ready', passwordless, shared };
    } catch (err) {
      return { state: 'unreadable', passwordless, shared, problem: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * Called after record `usedId` has unlocked the vault at `vaultPath`.
   * - A record found under another name is copied to the vault's own name. The original stays,
   *   so a failed or interrupted copy loses nothing.
   * - Once the vault's own record has unlocked it, the old file-name record is deleted if it
   *   holds the same data (it was the source of that copy). One with different data may belong
   *   to another vault of the same name, so it stays. Records from other folders always stay:
   *   they may belong to a copy of this vault there.
   * Never throws: the vault is already open, and the old record still works next time.
   */
  async settleAfterUnlock(vaultPath: string, usedId: string): Promise<void> {
    const own = recordId(vaultPath);
    try {
      if (usedId !== own) {
        ensureDir();
        await writeAtomic(getFilePath(own), await fs.promises.readFile(getFilePath(usedId)));
        return;
      }
      const legacy = legacyRecordId(vaultPath);
      if (legacy === own || !fs.existsSync(getFilePath(legacy))) return;
      const [ownData, legacyData] = await Promise.all([loadEncrypted(own), loadEncrypted(legacy)]);
      if (ownData !== null && ownData === legacyData) deleteEncrypted(legacy);
    } catch {
      /* best effort: try again on the next unlock */
    }
  }

  /**
   * For a rename in the vault picker. A vault that unlocks with a record other vaults may share
   * gets a copy under its new name, and that record stays where it is (#9140).
   */
  async beforeRename(vaultPath: string): Promise<(renamed: string) => Promise<void>> {
    const found = await this.findRecord(vaultPath);
    if (found === recordId(vaultPath)) return async () => {};
    // No key under this name, so a record that happens to have the new one isn't for it (#9141).
    if (found === null) return (renamed) => this.noteOwnOnly(renamed).catch(() => {});
    const data = await fs.promises.readFile(getFilePath(found));
    return (renamed) => writeAtomic(getFilePath(recordId(renamed)), data);
  }

  /**
   * Remove the hardware key from a vault with a master password: its own record. Any other record
   * may be the only way into another vault of the same name, also one with the same data (a rename
   * copies it), so it stays, and this vault no longer looks at it (#9105, #9140).
   */
  async removeForVault(vaultPath: string): Promise<void> {
    const own = recordId(vaultPath);
    const noted = this.noteOwnOnly(vaultPath);
    if (!this.isSetup(own)) return noted;
    await noted.catch(() => {}); // the own record goes either way
    deleteEncrypted(own);
  }
}

export const hardwareKeyManager = new HardwareKeyManager();
