// ============================================================
// Nexus SSH Client — changing the master password (#7449)
//
// Around the file steps of vault/password-change.ts: the password check, sync, a lock that comes in
// meanwhile, PIN and hardware key. Old backups are deleted last, once the vault has been saved under
// the new password and that file has been opened with it.
// No Electron imports: what it needs comes in, unit-tested in tests/unit/change-password.test.ts.
// ============================================================

import { promises as fs } from 'fs';
import { VAULT_SALT_EXTENSION } from '../../shared/constants';
import { masterPasswordProblem } from '../../shared/password-strength';
import type { PasswordChangeResult, SyncResult } from '../../shared/types';
import type { HardwareKeyCredentialInfo, SetupHardwareKeyOptions } from '../hardware-key/index';
import { generateSalt, zeroBuffer } from '../kdf';
import type { vaultEngine } from '../vault/index';
import { changeVaultKey, PASSWORD_UNCHANGED, settlePasswordChange } from '../vault/password-change';

export interface ChangePasswordParts {
  vault: typeof vaultEngine;
  hardwareKey: {
    ownRecordId(vaultPath: string): string;
    findRecord(vaultPath: string): Promise<string | null>;
    getCredentialInfo(recordId: string): Promise<HardwareKeyCredentialInfo | null>;
    unwrapDbKey(recordId: string, prfOutput: Buffer): Promise<Buffer>;
    /** Throws when a record can't be stored safely. */
    requireStorage(): Promise<void>;
    setup(options: SetupHardwareKeyOptions): Promise<void>;
    removeForVault(vaultPath: string, recordId: string): Promise<void>;
  };
  clearPin(vaultPath: string): void;
  /** Run while no sync runs. */
  alone<T>(task: () => Promise<T>): Promise<T>;
  /** Sync the open vault, or null when sync isn't set up or is off. */
  sync(request: 'auto' | 'push'): Promise<SyncResult | null>;
  recordEvent(kind: 'password_changed' | 'hardware_key_removed'): Promise<void>;
  /** The current password was wrong. */
  recordWrongPassword(vaultPath: string): Promise<void>;
  /** The vault can't be opened again: lock for real, so the window shows the lock screen. */
  lockWindow(): void;
}

export interface ChangePasswordRequest {
  oldPassword: string;
  newPassword: string;
  /** What the hardware key answered when it was touched (base64), to keep it working. */
  prfOutput?: string;
}

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

export async function changeMasterPassword(
  parts: ChangePasswordParts,
  { oldPassword, newPassword, prfOutput }: ChangePasswordRequest,
): Promise<PasswordChangeResult> {
  const { vault } = parts;
  const vaultPath = vault.getVaultPath();
  if (!vaultPath) throw new Error('Vault is not unlocked');
  const problem = masterPasswordProblem(newPassword);
  if (problem) throw new Error(problem);
  // A hardware-key vault has no salt, and no master password (#5885).
  await fs.access(vaultPath + VAULT_SALT_EXTENSION).catch(() => {
    throw new Error('This vault opens with a hardware key only: it has no master password to change.');
  });
  if (newPassword === oldPassword) throw new Error('Choose a password other than the current one.');

  // What other devices synced is still under the old password: bring it in first. When the sync
  // location can't be reached the change goes on, and the result says what didn't arrive.
  const before = await parts.sync('auto').catch(() => null);
  if (before?.outcome === 'question') {
    throw new Error(
      `This vault and the synced copy both changed. Sync in Settings → Vault Sync first. ${PASSWORD_UNCHANGED}`,
    );
  }

  const result = await parts.alone(() => change(parts, vaultPath, { oldPassword, newPassword, prfOutput }));
  if (result.locked) return result;
  try {
    const pushed = await parts.sync('push');
    if (!pushed) return result;
    const arrived = pushed.outcome === 'pushed' || pushed.outcome === 'unchanged';
    return { ...result, sync: arrived ? 'pushed' : 'failed' };
  } catch (err) {
    return { ...result, sync: 'failed', syncError: messageOf(err) };
  }
}

async function change(
  parts: ChangePasswordParts,
  vaultPath: string,
  { oldPassword, newPassword, prfOutput }: ChangePasswordRequest,
): Promise<PasswordChangeResult> {
  const { vault, hardwareKey } = parts;
  const lockMark = vault.lockRequests();
  const isLocked = () => vault.lockRequests() !== lockMark;
  const mayGoOn = () => {
    if (isLocked()) throw new Error('The vault was locked.');
  };
  if (vault.getVaultPath() !== vaultPath) throw new Error(`The vault was locked. ${PASSWORD_UNCHANGED}`);

  if (!(await vault.isPassword(oldPassword))) {
    if (!isLocked()) await parts.recordWrongPassword(vaultPath);
    throw new Error(isLocked() ? `The vault was locked. ${PASSWORD_UNCHANGED}` : 'The current password is wrong.');
  }

  // Check the touched key against the vault before anything changes.
  const recordId = await hardwareKey.findRecord(vaultPath);
  const credential = recordId && prfOutput ? await hardwareKey.getCredentialInfo(recordId) : null;
  const prf = Buffer.from(prfOutput ?? '', 'base64');
  let oldKey: Buffer | null = null;
  let newKey: Buffer | null = null;
  try {
    if (recordId && credential) {
      const wrapped = await hardwareKey.unwrapDbKey(recordId, prf);
      const fits = vault.getDbKey()?.equals(wrapped);
      zeroBuffer(wrapped);
      if (!fits) throw new Error(`That hardware key doesn't belong to this vault. ${PASSWORD_UNCHANGED}`);
      await hardwareKey.requireStorage();
    }

    const salt = generateSalt();
    newKey = await vault.deriveKey(newPassword, salt);
    const newSalt = salt.toString('base64');
    if (isLocked()) throw new Error(`The vault was locked. ${PASSWORD_UNCHANGED}`);

    oldKey = await vault.closeWithKey();
    try {
      await changeVaultKey(vault, vaultPath, { oldKey, newKey, newSalt, mayGoOn });
    } catch (err) {
      await reopen(parts, vaultPath, oldPassword, lockMark);
      throw err;
    }

    // From here the new password is the vault's, whatever else goes wrong.
    parts.clearPin(vaultPath);
    const kept = await updateHardwareKey(parts, vaultPath, recordId, credential, prf, newKey);
    await reopen(parts, vaultPath, newPassword, lockMark, { key: newKey, salt: newSalt });
    const settled = await settlePasswordChange(vaultPath).catch(() => null);

    if (!isLocked()) {
      await parts.recordEvent('password_changed');
      if (kept === 'off') await parts.recordEvent('hardware_key_removed');
    }
    return {
      locked: !vault.isUnlocked(),
      hardwareKey: kept,
      // Without an answer the clean-up itself failed: it runs again at the next unlock.
      oldBackupsLeft: settled ? settled.left.length > 0 : true,
      sync: 'off',
    };
  } finally {
    zeroBuffer(prf);
    if (oldKey) zeroBuffer(oldKey);
    if (newKey) zeroBuffer(newKey);
  }
}

/** Open the vault again, unless it was locked meanwhile. If that fails, the window locks too. */
async function reopen(
  { vault, lockWindow }: ChangePasswordParts,
  vaultPath: string,
  password: string,
  lockMark: number,
  held?: { key: Buffer; salt: string },
): Promise<void> {
  if (vault.lockRequests() !== lockMark) return;
  try {
    await vault.unlock(vaultPath, password, held, lockMark);
  } catch {
    if (vault.lockRequests() === lockMark) lockWindow();
  }
}

/** The stored record opens the old file only. Store a new one if the key was touched. */
async function updateHardwareKey(
  { hardwareKey }: ChangePasswordParts,
  vaultPath: string,
  recordId: string | null,
  credential: HardwareKeyCredentialInfo | null,
  prfOutput: Buffer,
  dbKey: Buffer,
): Promise<PasswordChangeResult['hardwareKey']> {
  const own = hardwareKey.ownRecordId(vaultPath);
  if (!recordId) return 'none';
  let kept: PasswordChangeResult['hardwareKey'] = 'off';
  if (credential) {
    try {
      await hardwareKey.setup({ ...credential, vaultId: own, dbKey, prfOutput, passwordless: false });
      return 'on';
    } catch {
      kept = 'failed';
    }
  }
  // A record under another name may be the only way into another vault of that name (#5902).
  if (recordId === own) await hardwareKey.removeForVault(vaultPath, recordId).catch(() => {});
  return kept;
}

/**
 * After a vault opened with its password: finish the clean-up of a change that was cut off. The
 * hardware key goes off too, unless its record was made after that change.
 */
export async function settleAfterPasswordUnlock(
  { hardwareKey }: Pick<ChangePasswordParts, 'hardwareKey'>,
  vaultPath: string,
  recordTime: (recordId: string) => Promise<Date | null>,
): Promise<void> {
  const settled = await settlePasswordChange(vaultPath);
  if (!settled?.changedAt) return;
  const own = hardwareKey.ownRecordId(vaultPath);
  if ((await hardwareKey.findRecord(vaultPath)) !== own) return;
  const made = await recordTime(own);
  if (made && made < settled.changedAt) await hardwareKey.removeForVault(vaultPath, own);
}
