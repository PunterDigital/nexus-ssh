import { useSFTPStore } from '../stores/sftp-store';
import { useTerminalStore } from '../stores/terminal-store';
import { useUIStore } from '../stores/ui-store';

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
  useUIStore.getState().setView('connections');
}
