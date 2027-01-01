import React, { useCallback, useEffect, useState } from 'react';
import { Usb } from 'lucide-react';
import { useUIStore, useVaultStore } from '../../stores';
import { Button, Dialog, Field, PasswordInput } from '../ui';
import type { HardwareKeyStatus } from '../../../shared/hardware-key';
import { UnlockError } from './LockLayout';
import { vaultDisplayName } from './VaultPickerDialogs';

// ============================================================
// Hardware key for a vault with a master password (#9104): Settings → General → Security.
// A vault without one was made with its key (CreateVaultDialog), which can't be removed.
// ============================================================

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** The buttons in the "Hardware key" settings row, and the dialogs they open. */
export function HardwareKeyControls(): React.ReactElement {
  const addNotification = useUIStore((s) => s.addNotification);
  const [vaultPath, setVaultPath] = useState<string | null>(null);
  const [key, setKey] = useState<HardwareKeyStatus | null>(null);
  const [dialog, setDialog] = useState<'add' | 'remove' | null>(null);

  const refresh = useCallback(async () => {
    try {
      const current = await window.nexus.vault.current();
      setVaultPath(current);
      setKey(current ? await window.nexus.hardwareKey.status(current) : null);
    } catch {
      setKey(null);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  if (!key || !vaultPath) return <span className="text-body-sm text-fg-muted">Checking…</span>;
  if (key.passwordless) return <span className="text-body-sm text-fg-muted">The only way to open this vault</span>;

  const done = (text: string) => {
    setDialog(null);
    addNotification('success', text);
    void refresh();
  };

  return (
    <>
      <div className="flex flex-wrap justify-end gap-2">
        {/* A shared key may be another vault's: then this one still needs its own (#9141). */}
        {(key.state !== 'ready' || key.shared) && (
          <Button size="sm" icon={Usb} onClick={() => setDialog('add')}>
            {key.state === 'unreadable' ? 'Add Key Again…' : 'Add Key…'}
          </Button>
        )}
        {key.state === 'ready' && (
          <Button size="sm" onClick={() => setDialog('remove')}>
            Remove Key…
          </Button>
        )}
      </div>
      {dialog === 'add' && (
        <AddHardwareKeyDialog
          vaultPath={vaultPath}
          problem={key.problem}
          onClose={() => setDialog(null)}
          onAdded={() => done('Hardware key added')}
        />
      )}
      {dialog === 'remove' && (
        <RemoveHardwareKeyDialog
          vaultPath={vaultPath}
          onClose={() => setDialog(null)}
          onRemoved={() => done('Hardware key removed')}
        />
      )}
    </>
  );
}

interface AddHardwareKeyDialogProps {
  vaultPath: string;
  /** Why the key that was added before can't be used. */
  problem?: string;
  onClose: () => void;
  onAdded: () => void;
}

function AddHardwareKeyDialog({ vaultPath, problem, onClose, onAdded }: AddHardwareKeyDialogProps): React.ReactElement {
  const enrollHardwareKey = useVaultStore((s) => s.enrollHardwareKey);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const add = async () => {
    setError(null);
    setBusy(true);
    try {
      await enrollHardwareKey(vaultPath, vaultDisplayName(vaultPath));
      onAdded();
    } catch (err) {
      setError(message(err));
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onClose={() => !busy && onClose()}
      size="sm"
      title="Add Hardware Key"
      dismissOnBackdrop={false}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" loading={busy} onClick={() => void add()}>
            {busy ? 'Touch your key…' : 'Add Key'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3 text-body text-fg-secondary">
        {problem && <p>{problem}</p>}
        <p>
          Insert your security key (YubiKey 5 or newer, Trezor Safe or another FIDO2 key) and touch it when it
          blinks. You may be asked more than once.
        </p>
        <p>Your master password keeps working. The key opens this vault on this computer only.</p>
        <UnlockError message={error} />
      </div>
    </Dialog>
  );
}

interface RemoveHardwareKeyDialogProps {
  vaultPath: string;
  onClose: () => void;
  onRemoved: () => void;
}

function RemoveHardwareKeyDialog({ vaultPath, onClose, onRemoved }: RemoveHardwareKeyDialogProps): React.ReactElement {
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const remove = async () => {
    if (!password || busy) return;
    setError(null);
    setBusy(true);
    try {
      await window.nexus.hardwareKey.remove(vaultPath, password);
      onRemoved();
    } catch (err) {
      setError(message(err));
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onClose={() => !busy && onClose()}
      size="sm"
      title="Remove Hardware Key"
      dismissOnBackdrop={false}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="danger" loading={busy} disabled={!password} onClick={() => void remove()}>
            Remove Key
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          void remove();
        }}
      >
        <p className="text-body text-fg-secondary">
          Nexus stops offering the key for this vault. From then on you need your master password, so enter it to
          confirm.
        </p>
        <Field label="Master password">
          <PasswordInput
            value={password}
            disabled={busy}
            autoFocus
            autoComplete="current-password"
            onChange={(e) => setPassword(e.target.value)}
          />
        </Field>
        <UnlockError message={error} />
      </form>
    </Dialog>
  );
}
