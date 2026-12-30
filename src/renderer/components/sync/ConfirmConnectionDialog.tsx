import React from 'react';
import { Button, Dialog } from '../ui';
import type { ConnectionWarning } from '../../lib/sync-connection';

// ============================================================
// ConfirmConnectionDialog — asked before a changed sync connection is saved or tested, when the
// saved password would go to another server or encryption is turned off (#7499)
// ============================================================

interface ConfirmConnectionDialogProps {
  /** What to confirm; null keeps the dialog closed. */
  warnings: ConnectionWarning[] | null;
  onCancel: () => void;
  onConfirm: () => void;
}

export function ConfirmConnectionDialog({
  warnings,
  onCancel,
  onConfirm,
}: ConfirmConnectionDialogProps): React.ReactElement {
  return (
    <Dialog
      open={warnings !== null}
      onClose={onCancel}
      size="sm"
      title="Use this connection?"
      footer={
        <>
          <Button variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
          <Button variant="danger" onClick={onConfirm}>
            Use this connection
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3 break-words text-body text-fg-secondary">
        {(warnings ?? []).map((w) =>
          w.kind === 'server-changed' ? (
            <p key={w.kind}>
              The server changes from <strong className="font-semibold text-fg">{w.from}</strong> to{' '}
              <strong className="font-semibold text-fg">{w.to || '(empty)'}</strong>. Your saved
              password will be sent to the new server.
            </p>
          ) : (
            <p key={w.kind}>
              Encryption will be off. Your FTP password and the encrypted vault file are sent
              unprotected, so anyone on the network can read or replace them.
            </p>
          )
        )}
      </div>
    </Dialog>
  );
}
