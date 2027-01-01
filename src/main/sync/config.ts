// ============================================================
// Nexus SSH Client — the sync settings as the vault stores them
// ============================================================

import type { BackendConfig, ConflictResolution, SyncState } from '../../shared/types';

export interface SyncConfig {
  backendConfig: BackendConfig;
  /** Seconds; 0 is "only by hand". */
  syncInterval: number;
  syncOnLock: boolean;
  syncOnLaunch: boolean;
  conflictResolution: ConflictResolution;
  enabled: boolean;
}

const POLICIES: ConflictResolution[] = ['ask', 'keep_local', 'keep_remote'];

/** Null when nothing is set up. Throws when what is stored can't be used. */
export function parseSyncConfig(state: SyncState | null | undefined): SyncConfig | null {
  if (!state?.backend_config) return null;
  let parsed: Record<string, unknown> | null;
  try {
    parsed = JSON.parse(state.backend_config);
  } catch {
    throw new Error('Sync configuration is corrupted. Please reconfigure.');
  }
  // Legacy format: the whole blob was a BackendConfig
  const backendConfig = (parsed?.backendConfig ?? parsed) as BackendConfig | null;
  if (!backendConfig?.type) throw new Error('Sync backend type is missing. Please reconfigure.');
  const policy = parsed?.conflictResolution as ConflictResolution;
  return {
    backendConfig,
    syncInterval: state.sync_interval,
    syncOnLock: parsed?.syncOnLock !== false,
    syncOnLaunch: parsed?.syncOnLaunch !== false,
    conflictResolution: POLICIES.includes(policy) ? policy : 'ask',
    enabled: state.enabled,
  };
}
