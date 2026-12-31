/**
 * Characters that act instead of showing: control codes and text-direction controls (#7452, #7460).
 * Remote servers choose file names and web pages choose clipboard text, so both can hold them.
 * Used by main and the renderer; no imports. Unit-tested in tests/unit/control-chars.test.ts.
 */

/** C0 controls, DEL and the C1 controls. */
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/** Marks, embeddings, overrides and isolates that change the direction text is shown in. */
const DIRECTION = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;

const INVISIBLE = new RegExp(`${CONTROL.source}|${DIRECTION.source}`, 'g');

export const hasControlChars = (text: string): boolean => CONTROL.test(text);

export const hasDirectionChars = (text: string): boolean => DIRECTION.test(text);

/**
 * `text` with each of these characters written out, e.g. `[U+202E]`, for showing it on screen.
 * Only for display: never use the result as a path.
 */
export function visibleText(text: string): string {
  return text.replace(
    INVISIBLE,
    (ch) => `[U+${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}]`
  );
}
