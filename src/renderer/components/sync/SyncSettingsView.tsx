import React, { useState, useEffect, useCallback, useId, useRef } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Check,
  CircleCheck,
  CircleX,
  LoaderCircle,
  PlugZap,
  Save,
  TriangleAlert,
} from 'lucide-react';
import { SyncBackendForm } from './SyncBackendForm';
import { ConfirmConnectionDialog } from './ConfirmConnectionDialog';
import { SyncQuestionDialog } from './SyncQuestionDialog';
import { SyncHistoryLog } from './SyncHistoryLog';
import { useVaultStore } from '../../stores/vault-store';
import { useUIStore } from '../../stores/ui-store';
import { useSyncStatus } from '../../hooks/use-ipc';
import type {
  BackendConfig,
  ConflictResolution,
  SyncBackendType,
  SyncHistoryEvent,
  SyncInterval,
  SyncAnswer,
  SyncQuestion,
  SyncResult,
} from '../../../shared/types';
import { Icon } from '../common/Icon';
import { Button, Card, Field, RadioGroup, Select, Switch } from '../ui';
import type { RadioOption, SelectOption } from '../ui';
import {
  connectionWarnings,
  sameConnection,
  type ConnectionWarning,
} from '../../lib/sync-connection';

// ============================================================
// SyncSettingsView — per-vault sync settings (design system: #2367)
//
// Embedded in Settings → Vault Sync. Four cards: Connection (backend, its fields, Test
// Connection), Schedule (interval, sync on lock / launch, conflicts), Sync now (Push / Pull) and
// History. The schedule auto-saves (debounced); the line at the top says when it has. The
// connection is only saved with "Save connection" or after a successful Test Connection (#7499),
// so a half-typed address is never used.
// ============================================================

const BACKEND_OPTIONS: Array<SelectOption & { value: SyncBackendType; description: string }> = [
  { value: 'sftp', label: 'SFTP', description: 'Sync via SSH file transfer protocol.' },
  { value: 'ftp', label: 'FTP', description: 'Sync via FTP with optional TLS.' },
  { value: 's3', label: 'S3', description: 'Amazon S3, MinIO, B2, R2 compatible.' },
  { value: 'filesystem', label: 'Local Filesystem', description: 'Sync to a local or network-mounted directory.' },
];

const SYNC_INTERVAL_OPTIONS: Array<{ value: SyncInterval; label: string }> = [
  { value: 60, label: 'Every minute' },
  { value: 300, label: 'Every 5 minutes' },
  { value: 900, label: 'Every 15 minutes' },
  { value: 1800, label: 'Every 30 minutes' },
  { value: 0, label: 'Manual only' },
];

const CONFLICT_OPTIONS: RadioOption<ConflictResolution>[] = [
  { value: 'ask', label: 'Ask every time', description: 'Prompt when conflicts are detected' },
  { value: 'keep_local', label: 'Always keep local', description: 'Local changes take priority' },
  { value: 'keep_remote', label: 'Always keep remote', description: 'Remote changes take priority' },
];

/** The toast for a push or pull that ended without a question. */
function syncedMessage(
  result: SyncResult,
  direction: 'push' | 'pull'
): ['success' | 'info', string] {
  switch (result.outcome) {
    case 'pushed':
      return ['success', 'Sync push completed'];
    case 'pulled':
      return ['success', 'Sync pull completed'];
    case 'kept':
      return ['info', "Nothing was pulled: your setting keeps this vault's own changes."];
    default:
      return ['success', direction === 'push' ? 'Nothing new to push' : 'Nothing new to pull'];
  }
}

/** A labelled on/off row: the label and description on the left, the switch on the right. */
function SwitchRow({
  label,
  description,
  checked,
  onChange,
}: {
  label: string;
  description: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  const id = useId();
  return (
    <div className="flex items-start justify-between gap-4">
      <div className="flex min-w-0 flex-col">
        <label htmlFor={id} className="cursor-pointer text-body font-medium text-fg">
          {label}
        </label>
        <p id={`${id}-description`} className="text-body-sm text-fg-muted">
          {description}
        </p>
      </div>
      <Switch
        id={id}
        checked={checked}
        onChange={onChange}
        aria-describedby={`${id}-description`}
        className="mt-0.5"
      />
    </div>
  );
}

export const SyncSettingsView: React.FC = () => {
  const keys = useVaultStore((s) => s.keys);
  const addNotification = useUIStore((s) => s.addNotification);

  // Backend selection
  // The connection as edited in the form, and as last saved.
  const [backendConfig, setBackendConfig] = useState<BackendConfig>({ type: 'sftp' });
  const [savedConnection, setSavedConnection] = useState<BackendConfig>({ type: 'sftp' });
  const selectedBackend = backendConfig.type;
  const connectionDirty = !sameConnection(backendConfig, savedConnection);
  const [savingConnection, setSavingConnection] = useState(false);
  // What the user must confirm before saving or testing, and which of the two was asked for.
  const [confirming, setConfirming] = useState<{
    warnings: ConnectionWarning[];
    proceed: () => void;
  } | null>(null);

  // Connection test
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<'success' | 'fail' | null>(null);
  const [testError, setTestError] = useState<string | null>(null);

  // Sync settings
  const [syncInterval, setSyncInterval] = useState<SyncInterval>(300);
  const [syncOnLock, setSyncOnLock] = useState(true);
  const [syncOnLaunch, setSyncOnLaunch] = useState(true);
  const [conflictResolution, setConflictResolution] = useState<ConflictResolution>('ask');

  // Sync status / history
  const [syncing, setSyncing] = useState(false);
  // Which button started the running sync (for its spinner); null for a background sync.
  const [manualDirection, setManualDirection] = useState<'push' | 'pull' | null>(null);
  const [syncHistory, setSyncHistory] = useState<SyncHistoryEvent[]>([]);
  // Asked before a push or pull replaces changes (#7510).
  const [question, setQuestion] = useState<SyncQuestion | null>(null);
  // Typed for the synced copy, kept only while there is a question about it (#7449).
  const [syncedPassword, setSyncedPassword] = useState<string | undefined>();
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved'>('idle');

  // Track whether initial load is complete so we don't auto-save on mount
  const loadedRef = useRef(false);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The saved connection, for the auto-save of the other settings (which must not write the draft).
  const savedConnectionRef = useRef<BackendConfig>({ type: 'sftp' });

  // Listen for sync status updates
  const handleSyncStatus = useCallback((status: unknown) => {
    const data = status as { state?: string; event?: SyncHistoryEvent };
    if (data.state) setSyncing(data.state === 'syncing');
    if (data.event) {
      setSyncHistory((prev) => [data.event!, ...prev].slice(0, 20));
    }
  }, []);

  useSyncStatus(handleSyncStatus);

  // Load existing config on mount
  useEffect(() => {
    (async () => {
      try {
        const config = await window.nexus.sync.getConfig();
        if (config) {
          const parsed = config as {
            backendType?: SyncBackendType;
            backendConfig?: BackendConfig;
            syncInterval?: SyncInterval;
            syncOnLock?: boolean;
            syncOnLaunch?: boolean;
            conflictResolution?: ConflictResolution;
            history?: SyncHistoryEvent[];
          };
          const connection =
            parsed.backendConfig ?? (parsed.backendType ? { type: parsed.backendType } : null);
          if (connection) {
            setBackendConfig(connection);
            setSavedConnection(connection);
            savedConnectionRef.current = connection;
          }
          if (parsed.syncInterval !== undefined) setSyncInterval(parsed.syncInterval);
          if (parsed.syncOnLock !== undefined) setSyncOnLock(parsed.syncOnLock);
          if (parsed.syncOnLaunch !== undefined) setSyncOnLaunch(parsed.syncOnLaunch);
          if (parsed.conflictResolution) setConflictResolution(parsed.conflictResolution);
          if (parsed.history) setSyncHistory(parsed.history);
        }
      } catch {
        // No config yet — use defaults
      } finally {
        // Mark loaded so auto-save can kick in from here
        loadedRef.current = true;
      }
    })();
  }, []);

  // Writes the settings with the saved connection, or with a new one the user chose to save.
  const saveConfig = useCallback(
    async (newConnection?: BackendConfig): Promise<boolean> => {
      const connection = newConnection ?? savedConnectionRef.current;
      try {
        await window.nexus.sync.configure({
          backendType: connection.type,
          backendConfig: connection,
          syncInterval,
          syncOnLock,
          syncOnLaunch,
          conflictResolution,
        });
        if (newConnection) {
          savedConnectionRef.current = newConnection;
          setSavedConnection(newConnection);
        }
        setSaveState('saved');
        setTimeout(() => setSaveState('idle'), 1500);
        return true;
      } catch (err) {
        setSaveState('idle');
        addNotification('error', `Failed to save: ${(err as Error).message}`);
        return false;
      }
    },
    [syncInterval, syncOnLock, syncOnLaunch, conflictResolution, addNotification]
  );

  // The latest saveConfig, for the unmount flush below.
  const saveConfigRef = useRef(saveConfig);
  useEffect(() => {
    saveConfigRef.current = saveConfig;
  }, [saveConfig]);

  // Leaving with an unsaved connection: it isn't saved, and says so.
  const connectionDirtyRef = useRef(false);
  useEffect(() => {
    connectionDirtyRef.current = connectionDirty;
  }, [connectionDirty]);

  // Debounced auto-save whenever a schedule setting changes
  useEffect(() => {
    if (!loadedRef.current) return;
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);

    setSaveState('saving');
    saveTimerRef.current = setTimeout(() => {
      saveTimerRef.current = null;
      void saveConfig();
    }, 400);
  }, [saveConfig]);

  // On unmount, flush any pending debounced save so we don't lose changes when the user
  // navigates away from the sync settings quickly. Runs on unmount only: as a cleanup of an
  // effect on [saveConfig] it also fired on every edit and saved the previous values at once.
  useEffect(() => {
    return () => {
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
        // Fire and forget — can't await in cleanup
        void saveConfigRef.current();
      }
      if (connectionDirtyRef.current) {
        useUIStore
          .getState()
          .addNotification(
            'warning',
            "Your changes to the sync connection weren't saved. Sync keeps using the saved one."
          );
      }
    };
  }, []);

  const editConnection = (config: BackendConfig) => {
    setBackendConfig(config);
    // The last test was of other settings.
    setTestResult(null);
    setTestError(null);
  };

  const handleBackendChange = (type: SyncBackendType) => {
    if (type === savedConnection.type) {
      editConnection(savedConnection);
      return;
    }
    // A new FTP config starts on FTPS; plain FTP is an explicit choice (#5611).
    editConnection(type === 'ftp' ? { type, ftpTls: true } : { type });
  };

  /** Ask first when the saved password would go to another server or encryption is turned off. */
  const askFirst = (proceed: () => void) => {
    const warnings = connectionWarnings(savedConnection, backendConfig);
    if (warnings.length > 0) setConfirming({ warnings, proceed });
    else proceed();
  };

  const saveConnection = async (connection: BackendConfig) => {
    setSavingConnection(true);
    // This writes the schedule too, so a waiting auto-save has nothing left to do.
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    await saveConfig(connection);
    setSavingConnection(false);
  };

  const testConnection = async (connection: BackendConfig) => {
    setTesting(true);
    setTestResult(null);
    setTestError(null);
    try {
      const result = await window.nexus.sync.testConnection(connection);
      setTestResult(result ? 'success' : 'fail');
      if (result && !sameConnection(connection, savedConnectionRef.current)) {
        await saveConnection(connection);
      }
    } catch (err) {
      setTestResult('fail');
      // e.g. a rejected or changed SFTP host key: say why, not just "failed".
      setTestError((err as Error).message || null);
    } finally {
      setTesting(false);
    }
  };

  const handleSyncNow = async (
    direction: 'push' | 'pull',
    answer?: SyncAnswer
  ) => {
    setSyncing(true);
    setManualDirection(direction);
    try {
      // An edit made in the last 400 ms is still waiting to be saved: save it first.
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
        await saveConfig();
      }
      const result = await window.nexus.sync[direction](answer);
      if (result.outcome === 'question') {
        setQuestion(result.question);
        setSyncedPassword(answer?.password);
      } else addNotification(...syncedMessage(result, direction));
    } catch (err) {
      addNotification('error', `Sync ${direction} failed: ${(err as Error).message}`);
    } finally {
      setSyncing(false);
      setManualDirection(null);
    }
  };

  const sshKeyList = keys.map((k) => ({ id: k.id, name: k.name }));
  const backend = BACKEND_OPTIONS.find((o) => o.value === selectedBackend);

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {/* Auto-save indicator */}
      <div aria-live="polite" className="flex min-h-4 items-center justify-end gap-1.5 text-caption text-fg-muted">
        {saveState === 'saving' && (
          <>
            <Icon icon={LoaderCircle} size={12} className="animate-spin" />
            <span>Saving...</span>
          </>
        )}
        {saveState === 'saved' && (
          <span className="flex items-center gap-1.5 text-success">
            <Icon icon={Check} size={12} />
            Saved
          </span>
        )}
        {saveState === 'idle' && <span>The schedule saves automatically</span>}
      </div>

      <Card title="Connection" description="Where this vault's encrypted copy is stored.">
        <div className="flex flex-col gap-4">
          <Field label="Backend" hint={backend?.description}>
            <Select
              value={selectedBackend}
              onChange={(e) => handleBackendChange(e.target.value as SyncBackendType)}
              options={BACKEND_OPTIONS.map(({ value, label }) => ({ value, label }))}
            />
          </Field>

          <SyncBackendForm
            backendType={selectedBackend}
            config={backendConfig}
            onChange={editConnection}
            sshKeys={sshKeyList}
          />

          <div className="flex flex-col gap-3 border-t border-line pt-4">
            {connectionDirty && (
              <p role="note" className="flex items-start gap-2 text-body-sm text-fg-secondary">
                <Icon icon={TriangleAlert} size={14} className="mt-0.5 text-warning" />
                Unsaved changes. Sync keeps using the saved connection until you save this one. A
                successful test saves it too.
              </p>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="primary"
                icon={Save}
                loading={savingConnection}
                disabled={!connectionDirty || testing}
                onClick={() => askFirst(() => void saveConnection(backendConfig))}
              >
                Save connection
              </Button>
              <Button
                icon={PlugZap}
                loading={testing}
                onClick={() => askFirst(() => void testConnection(backendConfig))}
              >
                Test Connection
              </Button>
            </div>
            <div aria-live="polite">
              {testResult === 'success' && (
                <p className="flex items-center gap-2 rounded-md bg-success-soft px-3 py-2 text-body-sm text-success">
                  <Icon icon={CircleCheck} size={14} />
                  Connection successful
                </p>
              )}
              {testResult === 'fail' && (
                <p className="flex items-start gap-2 rounded-md bg-danger-soft px-3 py-2 text-body-sm text-danger">
                  <Icon icon={CircleX} size={14} className="mt-0.5" />
                  <span className="min-w-0 break-words">
                    {testError ? `Connection failed: ${testError}` : 'Connection failed'}
                  </span>
                </p>
              )}
            </div>
          </div>
        </div>
      </Card>

      <Card title="Schedule" description="When this vault syncs on its own, and what wins when both sides changed.">
        <div className="flex flex-col gap-4">
          <Field label="Sync interval">
            <Select
              value={String(syncInterval)}
              onChange={(e) => setSyncInterval(Number(e.target.value) as SyncInterval)}
              options={SYNC_INTERVAL_OPTIONS.map((o) => ({ value: String(o.value), label: o.label }))}
            />
          </Field>

          <SwitchRow
            label="Sync on vault lock"
            description="Automatically push changes when locking the vault"
            checked={syncOnLock}
            onChange={setSyncOnLock}
          />
          <SwitchRow
            label="Sync on app launch"
            description="Automatically pull remote changes at startup"
            checked={syncOnLaunch}
            onChange={setSyncOnLaunch}
          />

          <RadioGroup
            label="Conflict resolution"
            showLabel
            variant="list"
            value={conflictResolution}
            onChange={setConflictResolution}
            options={CONFLICT_OPTIONS}
          />
        </div>
      </Card>

      <Card title="Sync now" description="Push uploads this vault to the backend. Pull downloads the copy stored there.">
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="primary"
            icon={ArrowUp}
            loading={manualDirection === 'push'}
            disabled={syncing || connectionDirty}
            onClick={() => handleSyncNow('push')}
          >
            Push
          </Button>
          <Button
            icon={ArrowDown}
            loading={manualDirection === 'pull'}
            disabled={syncing || connectionDirty}
            onClick={() => handleSyncNow('pull')}
          >
            Pull
          </Button>
          <span aria-live="polite" className="flex items-center gap-1.5 text-body-sm text-fg-muted">
            {syncing && (
              <>
                <Icon icon={LoaderCircle} size={12} className="animate-spin" />
                Syncing...
              </>
            )}
            {!syncing && connectionDirty && 'Save the connection first.'}
          </span>
        </div>
      </Card>

      <Card title="History" description="The latest syncs of this vault, newest first.">
        <div className="-mx-4 -mb-4 border-t border-line">
          <SyncHistoryLog events={syncHistory} />
        </div>
      </Card>

      <SyncQuestionDialog
        question={question}
        passwordChanged={syncedPassword !== undefined}
        onCancel={() => {
          setQuestion(null);
          setSyncedPassword(undefined);
        }}
        onKeep={(keep, typed) => {
          setQuestion(null);
          setSyncedPassword(undefined);
          if (!question) return;
          // With a password, the synced copy is meant to come in, whichever button was used first.
          const password = keep === 'remote' ? (typed ?? syncedPassword) : undefined;
          void handleSyncNow(password ? 'pull' : question.direction, { token: question.token, keep, password });
        }}
      />

      <ConfirmConnectionDialog
        warnings={confirming?.warnings ?? null}
        onCancel={() => setConfirming(null)}
        onConfirm={() => {
          setConfirming(null);
          confirming?.proceed();
        }}
      />
    </div>
  );
};
