/**
 * Clipboard text on its way into a terminal (#7452). Every paste (keyboard, menu, right-click)
 * goes through `preparePaste`. Unit-tested in tests/unit/terminal-paste.test.ts.
 */

/** Control characters except tab, line feed and carriage return. */
// eslint-disable-next-line no-control-regex
const UNWANTED = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;

export interface PreparedPaste {
  /** The text to send: no control characters except tabs and line breaks. */
  text: string;
  /**
   * True when the shell would run a line of the text as soon as it arrives: it has a line break
   * and the shell doesn't use bracketed paste.
   */
  needsConfirmation: boolean;
}

export function preparePaste(raw: string, bracketedPasteMode: boolean): PreparedPaste {
  const text = raw.replace(UNWANTED, '');
  return { text, needsConfirmation: !bracketedPasteMode && /[\r\n]/.test(text) };
}

/** How many lines (commands) the text holds; a line break at the end doesn't start another. */
export function countLines(text: string): number {
  return text.replace(/(\r\n|\r|\n)$/, '').split(/\r\n|\r|\n/).length;
}
