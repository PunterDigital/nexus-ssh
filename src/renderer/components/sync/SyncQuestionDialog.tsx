import React, { useEffect, useState } from 'react';
import type { SyncQuestion } from '../../../shared/types';
import { Button, Dialog, Field, PasswordInput } from '../ui';

// ============================================================
// SyncQuestionDialog — asked when a push or pull would replace changes (#7510)
// ============================================================

interface SyncQuestionDialogProps {
  /** What to decide; null keeps the dialog closed. */
  question: SyncQuestion | null;
  /** The synced copy has another password than this vault, which was typed just before. */
  passwordChanged: boolean;
  onCancel: () => void;
  onKeep: (keep: 'local' | 'remote', password?: string) => void;
}

/** What is going on, in one or two sentences. */
function explain({ remote, localChanged }: SyncQuestion): string {
  switch (remote) {
    case 'same':
      return 'This vault has changes that were never pushed. The synced copy is the one from before them.';
    case 'changed':
      return localChanged
        ? 'Another device changed the synced copy, and this vault has changes of its own.'
        : "Another device changed the synced copy, and this vault doesn't have those changes yet.";
    case 'different':
      return 'The sync location holds a different vault with the same file name.';
    case 'unreadable':
      return (
        "The synced copy doesn't open with this vault's password. Either the password was changed on " +
        'another device, or the copy is damaged or another vault.'
      );
  }
}

export function SyncQuestionDialog({
  question,
  passwordChanged,
  onCancel,
  onKeep,
}: SyncQuestionDialogProps): React.ReactElement {
  const [password, setPassword] = useState('');
  useEffect(() => setPassword(''), [question]);

  const canUseSynced = question?.canUseSynced ?? false;
  const canEnterPassword = question?.canEnterPassword ?? false;
  const takeSynced = () => {
    if (password) onKeep('remote', password);
  };
  return (
    <Dialog
      open={question !== null}
      onClose={onCancel}
      size="md"
      title="Which version do you want to keep?"
      footer={
        <>
          <Button variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
          {canUseSynced && <Button onClick={() => onKeep('remote')}>Use the synced copy</Button>}
          <Button variant={canEnterPassword ? 'secondary' : 'primary'} onClick={() => onKeep('local')}>
            Keep this vault
          </Button>
          {canEnterPassword && (
            <Button variant="primary" disabled={!password} onClick={takeSynced}>
              Use the synced copy
            </Button>
          )}
        </>
      }
    >
      <div className="flex flex-col gap-3 break-words text-body text-fg-secondary">
        <p>{question && explain(question)}</p>
        {canEnterPassword && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              takeSynced();
            }}
          >
            <Field
              label="New password from the other device"
              hint="This vault then gets that password too. PIN and hardware key unlock stop working here until you set them up again."
            >
              <PasswordInput
                value={password}
                autoComplete="off"
                onChange={(e) => setPassword(e.target.value)}
              />
            </Field>
          </form>
        )}
        <p>
          <strong className="font-semibold text-fg">Keep this vault</strong> uploads it over the
          synced copy. What only the synced copy has is gone
          {canEnterPassword || passwordChanged ? ', and so is a password changed on another device' : ''}.
        </p>
        {(canUseSynced || canEnterPassword) && (
          <p>
            <strong className="font-semibold text-fg">Use the synced copy</strong> replaces this
            vault. {canEnterPassword ? "You're asked first if this vault has changes of its own." : 'What only this vault has is gone, apart from a backup file next to it.'}
          </p>
        )}
      </div>
    </Dialog>
  );
}
