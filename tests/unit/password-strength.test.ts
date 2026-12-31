import { describe, expect, it } from 'vitest';
import {
  calculatePasswordStrength,
  isCommonPassword,
  masterPasswordProblem,
} from '../../src/shared/password-strength';

const level = (password: string) => calculatePasswordStrength(password).level;

describe('master password strength', () => {
  it.each(['', 'aB1', 'aB1!', 'aB1!x'])('refuses fewer than 6 characters: "%s"', (password) => {
    expect(masterPasswordProblem(password)).toMatch(/at least 6 characters/);
  });

  it.each(['password', 'P@ssw0rd', 'QWERTY123', 'Correct Horse Battery Staple', 'iloveyou'])(
    'refuses the common password "%s"',
    (password) => {
      expect(isCommonPassword(password)).toBe(true);
      expect(masterPasswordProblem(password)).toMatch(/most common passwords/);
    }
  );

  it.each([
    'Password123!',
    'P@ssw0rd2024!',
    'Welcome123456789!',
    'Qwertyuiop123!',
    'aaaaaaaaaaaaaaaaaaaaaaaa',
    'abcdefghijklmnopqrstuvwxyz',
    '12345678901234567890',
    'horse horse horse horse horse',
    'Summer2026!',
    'xK9#mQ',
  ])('does not accept "%s"', (password) => {
    expect(level(password)).not.toBe('strong');
    expect(masterPasswordProblem(password)).toMatch(/Too weak to use/);
  });

  it.each([
    'lantern gravel oyster window',
    'ziegel wolke fenster kartoffel',
    'xK9#mQ2$vL7!',
    'e2e-Correct-Horse-42!',
    'e2e-Scrollback-63!',
  ])('accepts "%s"', (password) => {
    expect(level(password)).toBe('strong');
    expect(masterPasswordProblem(password)).toBeNull();
  });

  it('refuses something that is not text', () => {
    expect(masterPasswordProblem(undefined)).not.toBeNull();
  });
});
