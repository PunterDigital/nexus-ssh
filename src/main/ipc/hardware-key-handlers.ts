// ============================================================
// Nexus SSH Client — Hardware Key (WebAuthn PRF) IPC Handlers
//
// The renderer drives the WebAuthn ceremony and hands us the resulting
// PRF output (and credential metadata for setup). All cryptographic
// wrapping/unwrapping of the vault DEK happens here in the main process.
// ============================================================

import { ipcMain } from 'electron';
import { promises as fs } from 'fs';
import path from 'path';
const sodium = require('libsodium-wrappers-sumo');
import { IPC, VAULT_FILE_EXTENSION } from '../../shared/constants';
import { normalizeUserVerification } from '../../shared/hardware-key';
import { vaultEngine } from '../vault/index';
import { hardwareKeyManager } from '../hardware-key/index';
import { initSodium, zeroBuffer } from '../kdf';
import { resolveVaultDir } from './fs-handlers';
import * as crud from '../vault/crud';
import { sanitizeVaultFilename } from '../vault/manage';
import { recordFailedUnlock, recordSecurityEvent } from '../security/events';

function ok<T>(data: T) {
  return { success: true as const, data };
}

function fail(error: string) {
  return { success: false as const, error };
}

// Hardware-key records are named by vault path since #5902 (`hardware-key/record-names.ts`):
// new data goes under `hardwareKeyManager.ownRecordId(path)`, lookups go through `findRecord`,
// which also finds a record v0.6.0 wrote under the file name only.

async function getDefaultVaultDir(): Promise<string> {
  const dir = await resolveVaultDir();
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

interface SetupPayload {
  /** The vault the key was touched for. */
  vaultPath?: string;
  credentialId: string;
  prfSalt: string;
  prfOutput: string; // base64
  rpId: string;
  userHandle: string;
  /** How the credential was enrolled (#6042); unlock repeats it. */
  userVerification?: string;
}

interface CreatePasswordlessPayload extends SetupPayload {
  name?: string;
}

interface UnlockPayload {
  vaultPath: string;
  prfOutput: string; // base64
}

export function registerHardwareKeyHandlers(): void {
  // ── HWKEY_HAS ───────────────────────────────────────────────
  ipcMain.handle(IPC.HWKEY_HAS, async (_event, vaultPath: string) => {
    try {
      if (!vaultPath) return ok(false);
      return ok((await hardwareKeyManager.findRecord(vaultPath)) !== null);
    } catch (err: unknown) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  });

  // ── HWKEY_STATUS ── also says so when there is a record that can't be read (#9028)
  ipcMain.handle(IPC.HWKEY_STATUS, async (_event, vaultPath: string) => {
    try {
      return ok(await hardwareKeyManager.status(vaultPath));
    } catch (err: unknown) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  });

  // ── HWKEY_GET_INFO ──────────────────────────────────────────
  // Returns credentialId/prfSalt/rpId so the renderer can perform the
  // WebAuthn assertion (credentialId in allowCredentials, salt as PRF input).
  ipcMain.handle(IPC.HWKEY_GET_INFO, async (_event, vaultPath: string) => {
    try {
      const recordId = await hardwareKeyManager.findRecord(vaultPath);
      const info = recordId ? await hardwareKeyManager.getCredentialInfo(recordId) : null;
      if (!info) throw new Error('Hardware key is not set up for this vault.');
      return ok(info);
    } catch (err: unknown) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  });

  // ── HWKEY_SETUP ─────────────────────────────────────────────
  // Add a hardware key to an already-unlocked, password-protected vault.
  // Wraps the live DEK from the vault engine.
  ipcMain.handle(IPC.HWKEY_SETUP, async (_event, payload: SetupPayload) => {
    let dbKey: Buffer | null = null;
    try {
      if (!vaultEngine.isUnlocked()) {
        throw new Error('Vault must be unlocked before adding a hardware key.');
      }
      const asked = payload.vaultPath ?? vaultEngine.getVaultPath();
      // This can take some seconds, and the vault can be locked or its key changed meanwhile.
      await hardwareKeyManager.requireStorage();
      const vaultPath = vaultEngine.getVaultPath();
      const openKey = vaultEngine.getDbKey();
      if (!vaultPath || !openKey || vaultPath !== asked) {
        throw new Error('The vault was locked. No hardware key was added.');
      }
      // Its record is the only way into a vault without a master password: never replace that one.
      if (!hardwareKeyManager.hasPassword(vaultPath)) {
        throw new Error("This vault opens with a hardware key only, so another one can't be added.");
      }
      dbKey = Buffer.from(openKey);

      const prfOutput = Buffer.from(payload.prfOutput, 'base64');
      try {
        await hardwareKeyManager.setup({
          vaultId: hardwareKeyManager.ownRecordId(vaultPath),
          dbKey,
          prfOutput,
          credentialId: payload.credentialId,
          prfSalt: payload.prfSalt,
          rpId: payload.rpId,
          userHandle: payload.userHandle,
          userVerification: normalizeUserVerification(payload.userVerification),
          passwordless: false,
        });
      } finally {
        zeroBuffer(prfOutput);
      }
      await recordSecurityEvent('hardware_key_added');
      return ok(null);
    } catch (err: unknown) {
      return fail(err instanceof Error ? err.message : String(err));
    } finally {
      if (dbKey) zeroBuffer(dbKey);
    }
  });

  // ── HWKEY_CREATE_PASSWORDLESS ───────────────────────────────
  // Create a brand-new vault that has NO master password — the only way
  // in is via the supplied hardware-key credential.
  ipcMain.handle(
    IPC.HWKEY_CREATE_PASSWORDLESS,
    async (_event, payload: CreatePasswordlessPayload) => {
      let dbKey: Buffer | null = null;
      const prfOutput = Buffer.from(payload.prfOutput, 'base64');

      try {
        await initSodium();
        await hardwareKeyManager.requireStorage();

        const dir = await getDefaultVaultDir();
        const base = sanitizeVaultFilename(payload.name ?? 'vault');

        let vaultPath = path.join(dir, `${base}${VAULT_FILE_EXTENSION}`);
        let suffix = 2;
        while (true) {
          try {
            await fs.access(vaultPath);
            vaultPath = path.join(dir, `${base} (${suffix})${VAULT_FILE_EXTENSION}`);
            suffix++;
          } catch {
            break;
          }
        }

        dbKey = Buffer.from(sodium.randombytes_buf(32));

        await vaultEngine.createWithKey(vaultPath, dbKey);
        await crud.createVault({ name: payload.name ?? 'Default' });

        await hardwareKeyManager.setup({
          vaultId: hardwareKeyManager.ownRecordId(vaultPath),
          dbKey,
          prfOutput,
          credentialId: payload.credentialId,
          prfSalt: payload.prfSalt,
          rpId: payload.rpId,
          userHandle: payload.userHandle,
          userVerification: normalizeUserVerification(payload.userVerification),
          passwordless: true,
        });

        return ok(vaultPath);
      } catch (err: unknown) {
        return fail(err instanceof Error ? err.message : String(err));
      } finally {
        if (dbKey) zeroBuffer(dbKey);
        zeroBuffer(prfOutput);
      }
    },
  );

  // ── HWKEY_UNLOCK ────────────────────────────────────────────
  ipcMain.handle(IPC.HWKEY_UNLOCK, async (_event, payload: UnlockPayload) => {
    let dbKey: Buffer | null = null;
    const prfOutput = Buffer.from(payload.prfOutput, 'base64');

    try {
      const recordId = await hardwareKeyManager.findRecord(payload.vaultPath);
      if (!recordId) throw new Error('Hardware key is not set up for this vault.');
      dbKey = await hardwareKeyManager.unwrapDbKey(recordId, prfOutput);
      await vaultEngine.unlockWithKey(payload.vaultPath, dbKey);
      // Only now that the record has opened the vault: copy an old-named record to the
      // vault's own name, or drop the old one once the copy has worked (#5902).
      await hardwareKeyManager.settleAfterUnlock(payload.vaultPath, recordId);
      await recordSecurityEvent('unlocked_hardware_key');
      return ok(payload.vaultPath);
    } catch (err: unknown) {
      const text = err instanceof Error ? err.message : String(err);
      // Another key, or a record that doesn't fit this vault
      if (text.startsWith('Hardware key did not')) await recordFailedUnlock(payload.vaultPath);
      return fail(text);
    } finally {
      if (dbKey) zeroBuffer(dbKey);
      zeroBuffer(prfOutput);
    }
  });

  // ── HWKEY_REMOVE ────────────────────────────────────────────
  // Only from the open vault, and only with the master password: that is what has to open it
  // from then on, and it may have been opened with the key or a PIN.
  ipcMain.handle(IPC.HWKEY_REMOVE, async (_event, vaultPath: string, password: string) => {
    try {
      if ((await hardwareKeyManager.findRecord(vaultPath)) === null) return ok(null);
      if (!hardwareKeyManager.hasPassword(vaultPath)) {
        throw new Error(
          'Cannot remove the hardware key from a passwordless vault — there would be no way left to unlock it. Set a master password first.',
        );
      }
      if (vaultEngine.getVaultPath() !== vaultPath) throw new Error('Unlock the vault before removing its hardware key.');
      const fits = await vaultEngine.isPassword(String(password ?? ''));
      if (vaultEngine.getVaultPath() !== vaultPath) throw new Error('The vault was locked. The hardware key was not removed.');
      if (!fits) {
        await recordFailedUnlock(vaultPath);
        throw new Error('The master password is wrong.');
      }
      await hardwareKeyManager.removeForVault(vaultPath);
      await recordSecurityEvent('hardware_key_removed');
      return ok(null);
    } catch (err: unknown) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  });
}
