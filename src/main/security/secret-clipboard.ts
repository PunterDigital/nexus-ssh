/**
 * Marks that ask clipboard tools not to keep or send a copied secret (#7453). Without them, Windows'
 * clipboard history (Win+V) still has the secret after we cleared the clipboard, and can sync it to
 * other devices.
 */

const raw = (format: string) => `electron application/osclipboard;format="${format}"`;

/** A Windows DWORD with the value 0: "no". */
const NO = new Uint8Array(4);

/** The marks for this system, by clipboard format. Empty where there are none (Linux). */
export function privateMarks(platform: NodeJS.Platform): Record<string, Blob> {
  if (platform === 'win32') {
    return {
      // Any content will do: other clipboard tools look whether it is there.
      [raw('ExcludeClipboardContentFromMonitorProcessing')]: new Blob([NO]),
      [raw('CanIncludeInClipboardHistory')]: new Blob([NO]),
      [raw('CanUploadToCloudClipboard')]: new Blob([NO]),
    };
  }
  // macOS has no history of its own; clipboard managers follow this one (nspasteboard.org).
  if (platform === 'darwin') return { [raw('org.nspasteboard.ConcealedType')]: new Blob([NO]) };
  return {};
}
