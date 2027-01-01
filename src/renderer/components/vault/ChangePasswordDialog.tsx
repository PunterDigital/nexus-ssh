import React, { useEffect, useState } from 'react';
import { KeyRound } from 'lucide-react';
import { useUIStore } from '../../stores';
import { Button, Checkbox, Dialog, Field, PasswordInput } from '../ui';
import { calculatePasswordStrength, masterPasswordProblem } from '../../../shared/password-strength';
import type { PasswordChangeResult } from '../../../shared/types';
import { StrengthMeter } from './CreateVaultDialog';
import { UnlockError } from './LockLayout';
import * as webauthnPrf from '../../lib/webauthn-prf';

// ============================================================
// Change the master password (#7449): Settings → General → Security.
// ============================================================

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

type HardwareKeyState = 'none' | 'set-up' | 'only-way-in';

/** The button in the "Master password" settings row, and the dialog it opens. */
export function ChangePasswordControl(): React.ReactElement {
  const [vaultPath, setVaultPath] = useState<string | null>(null);
  const [hardwareKey, setHardwareKey] = useState<HardwareKeyState | null>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    let gone = false;
    void (async () => {
      const current = await window.nexus.vault.current();
      let state: HardwareKeyState = 'none';
      if (current && (await window.nexus.hardwareKey.has(current))) {
        const info = await window.nexus.hardwareKey.getInfo(current);
        state = info.passwordless ? 'only-way-in' : 'set-up';
      }
      if (gone) return;
      setVaultPath(current);
      setHardwareKey(state);
    })().catch(() => {
      // Its record can't be read: the key can't be kept, and the dialog says so.
      if (!gone) setHardwareKey('set-up');
    });
    return () => {
      gone = true;
    };
  }, [open]);

  if (hardwareKey === 'only-way-in') {
    return <span className="text-body-sm text-fg-muted">None: opens with a hardware key</span>;
  }
  return (
    <>
      <Button size="sm" icon={KeyRound} disabled={hardwareKey === null} onClick={() => setOpen(true)}>
        Change Password…
      </Button>
      {open && (
        <ChangePasswordDialog
          vaultPath={vaultPath}
          hasHardwareKey={hardwareKey === 'set-up'}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

/** What the user has to know or do after the change, if anything. */
function notesOn({ hardwareKey, oldBackupsLeft, sync, syncError }: PasswordChangeResult): string[] {
  const notes: string[] = [];
  if (sync === 'failed') {
    notes.push(
      'The synced copy still has the old password, because the upload failed' +
        `${syncError ? ` (${syncError.replace(/\.$/, '')})` : ''}. Open Settings → Vault Sync and push.`,
    );
  }
  if (oldBackupsLeft) {
    notes.push("Some old backups couldn't be deleted. Nexus tries again the next time you unlock with your password.");
  }
  if (hardwareKey === 'failed') {
    notes.push("Your hardware key couldn't be set up for the new password, so hardware key unlock is off.");
  }
  return notes;
}

interface ChangePasswordDialogProps {
  vaultPath: string | null;
  hasHardwareKey: boolean;
  onClose: () => void;
}

export function ChangePasswordDialog({
  vaultPath,
  hasHardwareKey,
  onClose,
}: ChangePasswordDialogProps): React.ReactElement {
  const addNotification = useUIStore((s) => s.addNotification);
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [keepKey, setKeepKey] = useState(false);
  const [busy, setBusy] = useState<'key' | 'saving' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notes, setNotes] = useState<string[] | null>(null);

  const problem = next ? masterPasswordProblem(next) : null;
  const canSubmit = Boolean(current && next && !problem && confirm === next && !busy);

  const submit = async () => {
    if (!canSubmit) return;
    setError(null);
    try {
      let prfOutput: string | undefined;
      if (keepKey && vaultPath) {
        // Before anything changes: cancelling here leaves all as it was.
        setBusy('key');
        const info = await window.nexus.hardwareKey.getInfo(vaultPath);
        prfOutput = (await webauthnPrf.assertWithCredential(info)).prfOutput;
      }
      setBusy('saving');
      const result = await window.nexus.vault.changePassword(current, next, prfOutput);
      const after = notesOn(result);
      if (after.length > 0) {
        setNotes(after);
        setBusy(null);
        return;
      }
      addNotification('success', 'Master password changed');
      onClose();
    } catch (err) {
      setError(message(err));
      setBusy(null);
    }
  };

  if (notes) {
    return (
      <Dialog
        open
        onClose={onClose}
        size="md"
        title="Master Password Changed"
        dismissOnBackdrop={false}
        footer={
          <Button variant="primary" onClick={onClose}>
            Close
          </Button>
        }
      >
        <div className="flex flex-col gap-3 break-words text-body text-fg-secondary">
          <p>Your new password is in use.</p>
          {notes.map((note) => (
            <p key={note}>{note}</p>
          ))}
        </div>
      </Dialog>
    );
  }

  const field = (value: string, set: (v: string) => void, autoComplete: string) => (
    <PasswordInput
      value={value}
      disabled={busy !== null}
      autoComplete={autoComplete}
      onChange={(e) => set(e.target.value)}
    />
  );

  return (
    <Dialog
      open
      onClose={() => !busy && onClose()}
      size="md"
      title="Change Master Password"
      dismissOnBackdrop={false}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy !== null}>
            Cancel
          </Button>
          <Button variant="primary" loading={busy !== null} disabled={!canSubmit} onClick={() => void submit()}>
            {busy === 'key' ? 'Touch your key…' : 'Delete Old Backups and Change'}
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div className="flex flex-col gap-2 rounded-md bg-surface-sunken px-3 py-2 text-body-sm text-fg-secondary">
          <p>
            <strong className="font-semibold text-fg">This vault's old backups are deleted</strong> and
            can't be brought back, because the old password still opens them. Copies you made yourself
            stay, and still open with the old password.
          </p>
          {hasHardwareKey && (
            <p>
              <strong className="font-semibold text-fg">Hardware key unlock is turned off</strong>, unless
              you touch the key during the change.
            </p>
          )}
          <p>PIN unlock is turned off too. You can set it up again.</p>
        </div>
        <Field label="Current password">{field(current, setCurrent, 'current-password')}</Field>
        <Field label="New password" hint={problem ?? 'You need it to open the vault. It cannot be recovered.'}>
          {field(next, setNext, 'new-password')}
        </Field>
        {next && <StrengthMeter strength={calculatePasswordStrength(next)} />}
        <Field
          label="Confirm new password"
          error={confirm && confirm !== next ? 'Passwords do not match' : undefined}
        >
          {field(confirm, setConfirm, 'new-password')}
        </Field>
        {hasHardwareKey && (
          <Checkbox
            checked={keepKey}
            disabled={busy !== null}
            onChange={(e) => setKeepKey(e.target.checked)}
            label="Keep hardware key unlock"
            description="You're asked to touch your key when you confirm."
          />
        )}
        <UnlockError message={error} />
      </form>
    </Dialog>
  );
}
