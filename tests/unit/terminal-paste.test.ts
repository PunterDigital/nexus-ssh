import { describe, expect, it } from 'vitest';
import { countLines, preparePaste } from '../../src/renderer/lib/terminal-paste';

describe('preparePaste (#7452)', () => {
  it('removes escape sequences, so the text cannot end bracketed paste', () => {
    const { text } = preparePaste('one\u001b[201~\ntwo\u009b201~', true);
    expect(text).toBe('one[201~\ntwo201~');
  });

  it('removes every control character except tab and line breaks', () => {
    const all = Array.from({ length: 0xa1 }, (_, i) => String.fromCharCode(i)).join('');
    const printable = Array.from({ length: 95 }, (_, i) => String.fromCharCode(0x20 + i)).join('');
    expect(preparePaste(all, true).text).toBe(`\t\n\r${printable}\u00a0`);
  });

  it('leaves ordinary text alone', () => {
    const text = 'echo "café ✓ 🎉"\tשלום';
    expect(preparePaste(text, false)).toEqual({ text, needsConfirmation: false });
  });

  it('asks about line breaks only when the shell does not use bracketed paste', () => {
    expect(preparePaste('a\nb', false).needsConfirmation).toBe(true);
    expect(preparePaste('a\r', false).needsConfirmation).toBe(true);
    expect(preparePaste('a\nb', true).needsConfirmation).toBe(false);
  });

  it('counts lines, not counting a line break at the end', () => {
    expect(countLines('a')).toBe(1);
    expect(countLines('a\r\n')).toBe(1);
    expect(countLines('a\r\nb\rc\nd\n')).toBe(4);
  });
});
