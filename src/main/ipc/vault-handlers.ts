// ============================================================
// Nexus SSH Client — Vault IPC Handlers
// ============================================================

import { ipcMain, shell } from 'electron';
import { promises as fs } from 'fs';
import path from 'path';
import { IPC, VAULT_FILE_EXTENSION } from '../../shared/constants';
import { vaultEngine } from '../vault/index';
import { resolveVaultDir } from './fs-handlers';
import { masterPasswordProblem } from '../../shared/password-strength';
import { lockByUser } from '../security/lock-by-user';
import { sessionGuard } from '../security/session-guard';
import { failedUnlocks, recordFailedUnlock, recordSecurityEvent } from '../security/events';
import { testHooks } from '../test-hooks';
import { getStoreDir as hardwareKeyStoreDir, hardwareKeyManager } from '../hardware-key/index';
import { ownOnlyFileName, recordFileNames as hardwareKeyRecordFileNames } from '../hardware-key/record-names';
import { pinStore } from '../vault/pin-unlock';
import { finishPasswordChange } from '../vault/password-change';
import {
  changeMasterPassword,
  settleAfterPasswordUnlock,
  type ChangePasswordParts,
} from '../security/change-password';
import { securityManager } from '../security/index';
import { parseSyncConfig } from '../sync/config';
import { syncEngine } from '../sync/engine';
import * as vaultCrud from '../vault/crud';
import {
  deleteVault,
  renameVault,
  resolveListedVault,
  sanitizeVaultFilename,
  type VaultFileContext,
} from '../vault/manage';

/** Wrap a handler result in a standardised envelope. */
function ok<T>(data: T) {
  return { success: true as const, data };
}

function fail(error: string) {
  return { success: false as const, error };
}

/** VaultEngine.unlock's answer when the key doesn't open the file. */
const isWrongPassword = (err: unknown) => err instanceof Error && err.message === 'Wrong password';

/** Return the configured vault directory, creating it if necessary. */
async function getDefaultVaultDir(): Promise<string> {
  const dir = await resolveVaultDir();
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

/**
 * Move a file to the OS Recycle Bin / Trash. A test profile can set NEXUS_TRASH_DIR so E2E runs
 * check what was thrown away without filling the real Recycle Bin.
 */
async function trash(file: string): Promise<void> {
  const testTrash = testHooks().trashDir;
  if (!testTrash) {
    await shell.trashItem(file);
    return;
  }
  await fs.mkdir(testTrash, { recursive: true });
  await fs.rename(file, path.join(testTrash, `${Date.now()}-${path.basename(file)}`));
}

/** What rename / delete / show-in-folder need to know about the vault picker's folder. */
async function vaultFileContext(): Promise<VaultFileContext> {
  return {
    vaultDir: await getDefaultVaultDir(),
    // Hardware-key records (#5902): the vault's own path-named record, and the file-name record
    // v0.6.0 wrote, which a same-named vault in another folder may share.
    sideStores: [
      {
        dir: hardwareKeyStoreDir(),
        fileNames: (vaultPath) => {
          const [own, legacy] = hardwareKeyRecordFileNames(vaultPath);
          return [
            { name: own, trashStale: true },
            { name: legacy, trashStale: false },
            { name: ownOnlyFileName(vaultPath), trashStale: true },
          ];
        },
      },
    ],
    openVaultPath: vaultEngine.isUnlocked() ? vaultEngine.getVaultPath() : null,
    trash,
  };
}

/** What changing the master password needs from the rest of the app (#7449). */
const changePasswordParts: ChangePasswordParts = {
  vault: vaultEngine,
  hardwareKey: hardwareKeyManager,
  clearPin: (vaultPath) => pinStore.clear(vaultPath),
  alone: (task) => syncEngine.alone(task),
  sync: async (request) => {
    const config = parseSyncConfig(await vaultCrud.getSyncState());
    if (!config) return null;
    if (!config.enabled) throw new Error('Sync is turned off.');
    const vaultPath = vaultEngine.getVaultPath();
    if (!vaultPath) throw new Error('Vault is not unlocked');
    return syncEngine.sync(request, vaultPath, {
      config: config.backendConfig,
      // The upload after the change never replaces what another device synced without asking.
      policy: request === 'push' ? 'ask' : config.conflictResolution,
    });
  },
  recordEvent: recordSecurityEvent,
  recordWrongPassword: recordFailedUnlock,
  lockWindow: () => securityManager.lockVault(),
};

export function registerVaultHandlers(): void {
  // ── VAULT_CREATE ────────────────────────────────────────────
  ipcMain.handle(IPC.VAULT_CREATE, async (_event, password: string, name?: string) => {
    try {
      const problem = masterPasswordProblem(password);
      if (problem) throw new Error(problem);

      const dir = await getDefaultVaultDir();
      const base = sanitizeVaultFilename(name ?? 'vault');

      // Pick a filename that doesn't already exist
      let vaultPath = path.join(dir, `${base}${VAULT_FILE_EXTENSION}`);
      let suffix = 2;
      while (true) {
        try {
          await fs.access(vaultPath);
          vaultPath = path.join(dir, `${base} (${suffix})${VAULT_FILE_EXTENSION}`);
          suffix++;
        } catch {
          break; // not found — use this path
        }
      }

      await vaultEngine.create(vaultPath, password);

      // Create a default vault container so hosts have somewhere to live
      const crud = require('../vault/crud');
      await crud.createVault({ name: name ?? 'Default', description: null });

      return ok(vaultPath);
    } catch (err: unknown) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  });

  // ── VAULT_UNLOCK ────────────────────────────────────────────
  ipcMain.handle(
    IPC.VAULT_UNLOCK,
    async (_event, password: string, vaultPath?: string) => {
      let target = vaultPath;
      try {
        if (!target) {
          // Fall back to the first .db in the default dir
          const dir = await getDefaultVaultDir();
          const entries = await fs.readdir(dir);
          const dbFiles = entries.filter((f) => f.endsWith(VAULT_FILE_EXTENSION));
          if (dbFiles.length === 0) {
            throw new Error('No vault file found');
          }
          target = path.join(dir, dbFiles[0]);
        }
        await finishPasswordChange(vaultEngine, target, password);
        await vaultEngine.unlock(target, password);
        await settleAfterPasswordUnlock(changePasswordParts, target, (id) =>
          hardwareKeyManager.recordTime(id),
        ).catch(() => {}); // tried again at the next unlock
        await recordSecurityEvent('unlocked_password');
        return ok(target);
      } catch (err: unknown) {
        if (target && isWrongPassword(err)) await recordFailedUnlock(target);
        return fail(err instanceof Error ? err.message : String(err));
      }
    },
  );

  // ── VAULT_LOCK ──────────────────────────────────────────────
  // The sessions keep running, but out of reach until the same vault is open again (#7432).
  ipcMain.handle(IPC.VAULT_LOCK, async () => {
    try {
      await lockByUser({ closeSessions: false });
      return ok(null);
    } catch (err: unknown) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  });

  // ── VAULT_SWITCH ────────────────────────────────────────────
  // Same as a lock, but the sessions belong to the vault being left, so they are closed too
  // (a plain lock keeps them; the idle/OS lock in src/main/security closes them).
  ipcMain.handle(IPC.VAULT_SWITCH, async () => {
    try {
      await lockByUser({ closeSessions: true });
      return ok(null);
    } catch (err: unknown) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  });

  // ── VAULT_CURRENT ───────────────────────────────────────────
  ipcMain.handle(IPC.VAULT_CURRENT, async () => {
    try {
      return ok(vaultEngine.isUnlocked() ? vaultEngine.getVaultPath() : null);
    } catch (err: unknown) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  });

  // ── VAULT_SESSION_EPOCH ─────────────────────────────────────
  // Changes when main closed the sessions, so the window drops tabs that are gone (#7432).
  ipcMain.handle(IPC.VAULT_SESSION_EPOCH, async () => ok(sessionGuard.epoch()));

  // ── VAULT_EXISTS ────────────────────────────────────────────
  ipcMain.handle(IPC.VAULT_EXISTS, async () => {
    try {
      const dir = await getDefaultVaultDir();
      const vaultPath = path.join(dir, `vault${VAULT_FILE_EXTENSION}`);
      try {
        await fs.access(vaultPath);
        return ok(true);
      } catch {
        return ok(false);
      }
    } catch (err: unknown) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  });

  // ── VAULT_CHANGE_PASSWORD ───────────────────────────────────
  ipcMain.handle(
    IPC.VAULT_CHANGE_PASSWORD,
    async (_event, oldPassword: string, newPassword: string, prfOutput?: string) => {
      try {
        return ok(
          await changeMasterPassword(changePasswordParts, {
            oldPassword: String(oldPassword ?? ''),
            newPassword,
            prfOutput: typeof prfOutput === 'string' ? prfOutput : undefined,
          }),
        );
      } catch (err: unknown) {
        return fail(err instanceof Error ? err.message : String(err));
      }
    },
  );

  // ── VAULT_RENAME / VAULT_DELETE / VAULT_SHOW_IN_FOLDER (#2646) ──
  // Vault picker actions. Only for vaults in the picker's folder, and never the open vault.
  ipcMain.handle(IPC.VAULT_RENAME, async (_event, vaultPath: string, newName: string) => {
    try {
      const renamed = await renameVault(vaultPath, newName, await vaultFileContext());
      pinStore.rename(vaultPath, renamed);
      await failedUnlocks.rename(vaultPath, renamed).catch(() => {});
      sessionGuard.vaultRenamed(vaultPath, renamed);
      return ok(renamed);
    } catch (err: unknown) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  });

  ipcMain.handle(IPC.VAULT_DELETE, async (_event, vaultPath: string) => {
    try {
      await deleteVault(vaultPath, await vaultFileContext());
      pinStore.clear(vaultPath);
      await failedUnlocks.remove(vaultPath).catch(() => {});
      sessionGuard.vaultDeleted(vaultPath);
      return ok(null);
    } catch (err: unknown) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  });

  ipcMain.handle(IPC.VAULT_SHOW_IN_FOLDER, async (_event, vaultPath: string) => {
    try {
      shell.showItemInFolder(await resolveListedVault(vaultPath, await vaultFileContext()));
      return ok(null);
    } catch (err: unknown) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  });

  // ── VAULT_LIST ──────────────────────────────────────────────
  ipcMain.handle(IPC.VAULT_LIST, async () => {
    try {
      const dir = await getDefaultVaultDir();
      const entries = await fs.readdir(dir);
      const dbFiles = entries.filter((f) => f.endsWith(VAULT_FILE_EXTENSION));
      return ok(dbFiles.map((f) => path.join(dir, f)));
    } catch (err: unknown) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  });
}
