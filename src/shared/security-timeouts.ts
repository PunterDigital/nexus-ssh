import { DEFAULT_AUTO_LOCK_TIMEOUT, DEFAULT_CLIPBOARD_CLEAR_TIMEOUT } from './constants';

/** The two security timeouts (#7459). 0 is "never"; anything else is a whole number in the range. */
export const SECURITY_TIMEOUTS = {
  autoLockTimeout: { min: 1, max: 1440, fallback: DEFAULT_AUTO_LOCK_TIMEOUT },
  clipboardClearTimeout: { min: 1, max: 3600, fallback: DEFAULT_CLIPBOARD_CLEAR_TIMEOUT },
} as const;

export type SecurityTimeout = keyof typeof SECURITY_TIMEOUTS;

export function isSecurityTimeout(key: string): key is SecurityTimeout {
  return Object.prototype.hasOwnProperty.call(SECURITY_TIMEOUTS, key);
}

export function isValidTimeout(key: SecurityTimeout, value: unknown): value is number {
  const { min, max } = SECURITY_TIMEOUTS[key];
  return Number.isInteger(value) && (value === 0 || ((value as number) >= min && (value as number) <= max));
}

/** What a typed timeout means: a number in the range, or null when it says nothing usable. */
export function timeoutFromText(key: SecurityTimeout, text: string): number | null {
  if (!/^\d+$/.test(text.trim())) return null;
  const value = Number(text);
  // "Never" is its own choice: a typed 0 doesn't turn the protection off.
  return value === 0 ? null : Math.min(SECURITY_TIMEOUTS[key].max, value);
}
