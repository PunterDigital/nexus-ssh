// ============================================================
// Nexus SSH Client — hardware-key (WebAuthn PRF) options shared by
// the renderer (which runs the ceremony) and main (which stores the
// credential record).
// ============================================================

/**
 * The WebAuthn `userVerification` a credential was enrolled with. Unlock must
 * repeat it: a FIDO2 key's hmac-secret (what WebAuthn PRF reads) returns a
 * different secret with and without user verification (PIN), so asking the
 * other way gives a PRF output that no longer opens the vault.
 */
export type HardwareKeyUserVerification = 'preferred' | 'discouraged';

/** Whether a vault can be opened with a hardware key (#9028). */
export interface HardwareKeyStatus {
  /** `unreadable`: there is a record, but this computer can't read it (any more). */
  state: 'none' | 'ready' | 'unreadable';
  /** The vault has no master password: the key is the only way in. */
  passwordless: boolean;
  /** Found under the name only: it may be for another vault with the same name (#9141). */
  shared: boolean;
  /** Why it can't be read. */
  problem?: string;
}

/**
 * Records written before #6042 have no mode: they were all enrolled with
 * `preferred`, so that is what anything unknown or missing means.
 */
export function normalizeUserVerification(value: unknown): HardwareKeyUserVerification {
  return value === 'discouraged' ? 'discouraged' : 'preferred';
}

export function isMacPlatform(platform: string | undefined): boolean {
  return (platform ?? '').startsWith('Mac');
}

/**
 * Which mode a new enrolment uses (#6042). On macOS, Electron runs the WebAuthn
 * ceremony itself and has no PIN entry, so a key that needs its PIN gets the
 * request cancelled (NotAllowedError). There Nexus asks for a touch only. On
 * Windows the system dialog (Windows Hello) asks for the PIN, so it keeps
 * `preferred`.
 */
export function enrollmentUserVerification(platform: string | undefined): HardwareKeyUserVerification {
  return isMacPlatform(platform) ? 'discouraged' : 'preferred';
}

/**
 * A discoverable (resident) credential needs user verification on a key with a
 * PIN, so a touch-only enrolment asks for a non-resident one. Nexus never needs
 * discovery: unlock passes the credential id in `allowCredentials`.
 */
export function residentKeyFor(
  userVerification: HardwareKeyUserVerification,
): 'preferred' | 'discouraged' {
  return userVerification === 'discouraged' ? 'discouraged' : 'preferred';
}

/**
 * Turns the browser's bare NotAllowedError ("The operation either timed out or
 * was not allowed…") into something the user can act on. Other errors are kept.
 */
export function describeWebAuthnError(err: unknown, platform: string | undefined): Error {
  const name = (err as { name?: unknown } | null)?.name;
  if (name !== 'NotAllowedError') {
    return err instanceof Error ? err : new Error(String(err));
  }
  if (isMacPlatform(platform)) {
    return new Error(
      'The security key did not respond in time, or the request was refused. Insert the key and touch it each time it blinks. ' +
        "Nexus can't ask a key for its PIN on macOS, so a key whose firmware always needs its PIN can't be used on this Mac yet: use a master password here instead.",
    );
  }
  return new Error(
    'The security key request was cancelled or timed out. Insert the key, touch it when it blinks and enter its PIN if asked, then try again.',
  );
}
