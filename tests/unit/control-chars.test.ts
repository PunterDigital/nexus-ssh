import { describe, expect, it } from 'vitest';
import {
  hasControlChars,
  hasDirectionChars,
  visibleText,
} from '../../src/shared/control-chars';

describe('control characters in names (#7460)', () => {
  it('finds C0, DEL and C1 controls', () => {
    for (const ch of ['\u0000', '\n', '\u001b', '\u001f', '\u007f', '\u0080', '\u009f'])
      expect(hasControlChars(`a${ch}b`)).toBe(true);
    for (const name of ['report.txt', 'café ✓', 'a\u00a0b', 'x\u202ey'])
      expect(hasControlChars(name)).toBe(false);
  });

  it('finds text-direction controls, not right-to-left letters', () => {
    for (const code of [
      0x061c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068,
      0x2069,
    ])
      expect(hasDirectionChars(`a${String.fromCharCode(code)}b`)).toBe(true);
    expect(hasDirectionChars('שלום مرحبا.txt')).toBe(false);
  });

  it('writes them out for display', () => {
    expect(visibleText('a\nb\u001b\u0085c')).toBe('a[U+000A]b[U+001B][U+0085]c');
    expect(visibleText('invoice\u202etxt.exe')).toBe('invoice[U+202E]txt.exe');
    expect(visibleText('café שלום 🎉.txt')).toBe('café שלום 🎉.txt');
  });
});
