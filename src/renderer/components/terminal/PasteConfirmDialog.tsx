import React from 'react';
import { visibleText } from '../../../shared/control-chars';
import { countLines } from '../../lib/terminal-paste';
import { Button, Dialog } from '../ui';

// ============================================================
// PasteConfirmDialog — asks before pasting text with line breaks into a shell without bracketed
// paste, which runs each line as it arrives (#7452). Shows the whole text.
// ============================================================

interface PasteConfirmDialogProps {
  /** The text waiting to be pasted, or null when there is none. */
  text: string | null;
  onPaste: () => void;
  onCancel: () => void;
}

export const PasteConfirmDialog: React.FC<PasteConfirmDialogProps> = ({
  text,
  onPaste,
  onCancel,
}) => {
  const lines = text === null ? 0 : countLines(text);
  return (
    <Dialog
      open={text !== null}
      onClose={onCancel}
      title={lines === 1 ? 'Paste and run this line?' : `Paste ${lines} lines?`}
      description="This shell runs each line as soon as it is pasted."
      footer={
        <>
          <Button variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
          <Button variant="primary" onClick={onPaste}>
            Paste
          </Button>
        </>
      }
    >
      {text !== null && (
        <pre
          aria-label="Text to paste"
          tabIndex={0}
          className="max-h-60 overflow-auto rounded-md border border-line bg-surface-sunken p-3 font-code text-body-sm break-all whitespace-pre-wrap select-text focus-ring-inset"
        >
          {text
            .split(/\r\n|\r|\n/)
            .map((line) => line.split('\t').map(visibleText).join('\t'))
            .join('\n')}
        </pre>
      )}
    </Dialog>
  );
};
