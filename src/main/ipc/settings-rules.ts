/**
 * The settings the window may save in the vault, and what each may hold (#7465). The ranges are the
 * ones in SettingsPanel. Values that are already saved are still read as they are.
 */
import type { NexusSettings } from '../../shared/types';
import { isSecurityTimeout, isValidTimeout, SECURITY_TIMEOUTS } from '../../shared/security-timeouts';
import { hasControlChars } from '../../shared/control-chars';

type Key = keyof NexusSettings;

const isBoolean = (v: unknown) => typeof v === 'boolean';
const isName = (v: unknown) => typeof v === 'string' && v.length > 0 && v.length <= 200 && !hasControlChars(v);
const isIntFrom = (min: number, max: number) => (v: unknown) =>
  Number.isInteger(v) && (v as number) >= min && (v as number) <= max;

const RULES: Record<Exclude<Key, 'autoLockTimeout' | 'clipboardClearTimeout' | 'defaultVaultPath'>, (v: unknown) => boolean> = {
  theme: isName,
  terminalFont: isName,
  terminalFontSize: isIntFrom(8, 32),
  scrollbackLines: isIntFrom(1000, 100_000),
  cursorStyle: (v) => v === 'block' || v === 'underline' || v === 'bar',
  cursorBlink: isBoolean,
  sftpConcurrency: isIntFrom(1, 10),
  gpuAcceleration: isBoolean,
  showHiddenFiles: isBoolean,
};

/** Why `value` can't be saved under `key`, or null if it can. */
export async function settingProblem(
  key: string,
  value: unknown,
  isPickedFolder: (dir: string) => Promise<boolean>,
): Promise<string | null> {
  if (isSecurityTimeout(key)) {
    const { min, max } = SECURITY_TIMEOUTS[key];
    return isValidTimeout(key, value) ? null : `Choose a whole number from ${min} to ${max}, or "Never"`;
  }
  if (key === 'defaultVaultPath') {
    if (value === '' || (typeof value === 'string' && (await isPickedFolder(value)))) return null;
    return 'Choose the vault folder with the folder dialog';
  }
  if (!Object.prototype.hasOwnProperty.call(RULES, key)) return `Unknown setting: ${key}`;
  return RULES[key as keyof typeof RULES](value) ? null : `Not a valid value for ${key}`;
}
