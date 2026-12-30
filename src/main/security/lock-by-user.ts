// ============================================================
// Nexus SSH Client — Lock button and Switch vault (#7447)
// ============================================================

import { vaultEngine } from '../vault/index';
import * as crud from '../vault/crud';
import { syncEngine, type LockPush } from '../sync/engine';
import { withTimeLimit } from '../sync/time-limit';
import { securityManager } from './index';
import { sessionGuard } from './session-guard';

/** Copying the vault file is local and quick; a drive that hangs must not hold up the lock. */
const PREPARE_LIMIT_MS = 3_000;

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** The upload to make after this lock, or null when sync on lock is off or not set up. */
async function prepareSync(): Promise<LockPush | null> {
  const vaultPath = vaultEngine.getVaultPath();
  if (!vaultPath || !vaultEngine.isUnlocked()) return null;

  const state = await crud.getSyncState();
  if (!state?.backend_config) return null;
  const parsed = JSON.parse(state.backend_config);
  const config = parsed?.backendConfig ?? parsed;
  if (parsed?.syncOnLock === false || !config?.type) return null;

  // Same defaults as the SFTP backend
  const knownHosts =
    config.type === 'sftp'
      ? await crud.findKnownHost(config.host ?? 'localhost', config.port ?? 22)
      : [];
  return syncEngine.prepareLockPush(vaultPath, config, knownHosts);
}

/**
 * Lock the vault now. Only the local copy for the sync comes first, with a short limit; whatever
 * happens there, the vault is locked when this resolves. The upload follows in the background.
 */
export async function lockByUser(options: { closeSessions: boolean }): Promise<void> {
  if (options.closeSessions) sessionGuard.closeAll();
  else sessionGuard.hide();

  let prepared: LockPush | null = null;
  let failure: string | null = null;
  const preparing = prepareSync();
  try {
    prepared = await withTimeLimit(
      preparing,
      PREPARE_LIMIT_MS,
      "The vault file couldn't be read in time",
      // Too late: nothing will upload that copy
      () => void preparing.then((late) => late && syncEngine.discardLockPush(late), () => {}),
    );
  } catch (err: unknown) {
    failure = message(err);
  } finally {
    vaultEngine.requestLock();
  }

  if (prepared) syncEngine.startLockPush(prepared);
  else if (failure) syncEngine.reportLockPush(failure);
  await securityManager.clearCopiedSecretNow(); // #5612
}
