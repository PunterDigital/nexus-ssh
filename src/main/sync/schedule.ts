// ============================================================
// Nexus SSH Client — syncs that run by themselves (#7444)
// ============================================================
//
// The timer follows the saved settings and the vault: it starts when a vault is opened or its
// sync settings are saved, and it ends with the vault. Sync on app launch runs once after an
// unlock, and only brings changes in. (Sync on lock is in security/lock-by-user.ts.)

import { vaultEngine } from '../vault/index';
import * as crud from '../vault/crud';
import { syncEngine } from './engine';
import { parseSyncConfig, type SyncConfig } from './config';
import type { SyncRequest } from './sync-record';

/** Lets the window load its lists first: a pull closes the vault for a moment. */
const LAUNCH_DELAY_MS = 1_500;

let interval: NodeJS.Timeout | null = null;
let launch: NodeJS.Timeout | null = null;
/** Counts the changes, so a slow read of older settings doesn't start an older timer. */
let version = 0;

const openVault = () => (vaultEngine.isUnlocked() ? vaultEngine.getVaultPath() : null);

async function readConfig(): Promise<SyncConfig | null> {
  const config = parseSyncConfig(await crud.getSyncState());
  return config?.enabled ? config : null;
}

/** One sync by itself. What goes wrong is in the sync status and the history. */
async function syncByItself(request: SyncRequest, vaultPath: string): Promise<void> {
  if (syncEngine.isBusy()) return;
  if (openVault() !== vaultPath) return stopSyncSchedule();
  try {
    const config = await readConfig();
    if (!config) return;
    await syncEngine.sync(request, vaultPath, {
      config: config.backendConfig,
      policy: config.conflictResolution,
    });
  } catch {
    // Reported by the engine
  }
}

export function stopSyncSchedule(): void {
  version++;
  if (interval) clearInterval(interval);
  if (launch) clearTimeout(launch);
  interval = null;
  launch = null;
}

/** Start the timer the open vault's settings ask for, in place of the running one. */
export async function refreshSyncSchedule({ launched = false } = {}): Promise<void> {
  stopSyncSchedule();
  const mine = version;
  const vaultPath = openVault();
  if (!vaultPath) return;
  const config = await readConfig().catch(() => null);
  if (mine !== version || !config) return;
  if (config.syncInterval > 0) {
    interval = setInterval(() => void syncByItself('auto', vaultPath), config.syncInterval * 1000);
  }
  if (launched && config.syncOnLaunch) {
    launch = setTimeout(() => void syncByItself('launch', vaultPath), LAUNCH_DELAY_MS);
  }
}

export function initSyncSchedule(): void {
  vaultEngine.onUnlocked(() => {
    // A pull opens the vault again itself: that isn't a launch.
    if (syncEngine.isBusy()) return;
    const vaultPath = openVault();
    if (!vaultPath) return;
    void syncEngine.flushHistory(vaultPath);
    void refreshSyncSchedule({ launched: true });
  });
}
