import React from 'react';
import type { SyncQuestion } from '../../../shared/types';
import { Button, Dialog } from '../ui';

// ============================================================
// SyncQuestionDialog — asked when a push or pull would replace changes (#7510)
// ============================================================

interface SyncQuestionDialogProps {
  /** What to decide; null keeps the dialog closed. */
  question: SyncQuestion | null;
  onCancel: () => void;
  onKeep: (keep: 'local' | 'remote') => void;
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
      return "The synced copy doesn't open with this vault's password: it is damaged or another vault.";
  }
}

export function SyncQuestionDialog({
  question,
  onCancel,
  onKeep,
}: SyncQuestionDialogProps): React.ReactElement {
  const canUseSynced = question?.canUseSynced ?? false;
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
          <Button variant="primary" onClick={() => onKeep('local')}>
            Keep this vault
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3 break-words text-body text-fg-secondary">
        <p>{question && explain(question)}</p>
        <p>
          <strong className="font-semibold text-fg">Keep this vault</strong> uploads it over the
          synced copy. What only the synced copy has is gone.
        </p>
        {canUseSynced && (
          <p>
            <strong className="font-semibold text-fg">Use the synced copy</strong> replaces this
            vault. What only this vault has is gone, apart from a backup file next to it.
          </p>
        )}
      </div>
    </Dialog>
  );
}
