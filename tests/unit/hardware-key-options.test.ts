import { describe, expect, it } from 'vitest';
import {
  describeWebAuthnError,
  enrollmentUserVerification,
  isMacPlatform,
  normalizeUserVerification,
  residentKeyFor,
} from '../../src/shared/hardware-key';

// #6042: Electron on macOS has no WebAuthn PIN entry, so a key that needs its PIN gets the
// request cancelled. macOS enrols touch-only; Windows keeps asking for the PIN.
const notAllowed = Object.assign(
  new Error('The operation either timed out or was not allowed. See: https://www.w3.org/TR/webauthn-2/#sctn-privacy-considerations-client.'),
  { name: 'NotAllowedError' },
);

describe('hardware-key enrolment options', () => {
  it('enrols touch-only (no PIN) on macOS and keeps user verification elsewhere', () => {
    expect(enrollmentUserVerification('MacIntel')).toBe('discouraged');
    expect(enrollmentUserVerification('Win32')).toBe('preferred');
    expect(enrollmentUserVerification('Linux x86_64')).toBe('preferred');
    expect(enrollmentUserVerification(undefined)).toBe('preferred');
    expect(isMacPlatform('MacIntel')).toBe(true);
    expect(isMacPlatform('Win32')).toBe(false);
  });

  it('asks for a non-resident credential when enrolling touch-only', () => {
    expect(residentKeyFor('discouraged')).toBe('discouraged');
    expect(residentKeyFor('preferred')).toBe('preferred');
  });

  it('reads records without a mode (enrolled before #6042) as preferred', () => {
    expect(normalizeUserVerification(undefined)).toBe('preferred');
    expect(normalizeUserVerification('preferred')).toBe('preferred');
    expect(normalizeUserVerification('discouraged')).toBe('discouraged');
    expect(normalizeUserVerification('required')).toBe('preferred');
    expect(normalizeUserVerification(42)).toBe('preferred');
  });
});

describe('describeWebAuthnError', () => {
  it('replaces the bare NotAllowedError text with steps, and explains the PIN limit on macOS', () => {
    const mac = describeWebAuthnError(notAllowed, 'MacIntel').message;
    expect(mac).not.toContain('w3.org');
    expect(mac).toContain('touch it each time it blinks');
    expect(mac).toContain("can't ask a key for its PIN on macOS");

    const win = describeWebAuthnError(notAllowed, 'Win32').message;
    expect(win).not.toContain('w3.org');
    expect(win).toContain('enter its PIN if asked');
    expect(win).not.toContain('macOS');
  });

  it('keeps other errors as they are', () => {
    const invalid = Object.assign(new Error('The authenticator was previously registered.'), {
      name: 'InvalidStateError',
    });
    expect(describeWebAuthnError(invalid, 'MacIntel')).toBe(invalid);
    expect(describeWebAuthnError('boom', 'Win32').message).toBe('boom');
  });
});
