import { useSFTPStore } from '../stores/sftp-store';
import { useTerminalStore } from '../stores/terminal-store';
import { useUIStore } from '../stores/ui-store';

/** Stands in for a sync error whose details belong to a vault that isn't open. */
const LOCK_SYNC_NO_DETAILS = 'Push the vault from Settings → Vault Sync to see why.';

let known: number | null = null;

/**
 * A vault was just opened. The tabs from before the lock stay only if main kept their sessions
 * (the same vault was unlocked again); otherwise main closed them and the tabs go too (#7432).
 * Call it before the app leaves the lock screen.
 */
export async function dropClosedSessions(): Promise<void> {
  const epoch = await window.nexus.vault.sessionEpoch().catch(() => null);
  const unchanged = epoch !== null && epoch === known;
  known = epoch;
  if (unchanged) return;
  useTerminalStore.getState().reset();
  useSFTPStore.getState().reset();
  const ui = useUIStore.getState();
  ui.setView('connections');
  // The reason names the sync server of the vault that was locked: not for another vault.
  if (ui.lockSyncError) ui.setLockSyncError(LOCK_SYNC_NO_DETAILS);
}
