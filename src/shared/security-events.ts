/** What the list under Settings, Security can hold (#7484): only the time and one of these. */
export const SECURITY_EVENTS = {
  unlocked_password: 'Unlocked with the master password',
  unlocked_pin: 'Unlocked with the PIN',
  unlocked_hardware_key: 'Unlocked with a hardware key',
  unlock_failed: 'Failed unlock',
  password_changed: 'Master password changed',
  pin_set: 'PIN unlock turned on or changed',
  pin_removed: 'PIN unlock turned off',
  hardware_key_added: 'Hardware key added',
  hardware_key_removed: 'Hardware key removed',
  server_key_accepted: "A new server's key accepted",
  server_key_change_accepted: "A server's changed key accepted",
  server_key_change_refused: "A server's changed key not accepted",
  server_key_removed: 'A saved server key removed',
  private_key_opened: 'Details of a private key opened',
  secret_copied: 'A private key copied',
  password_shown: 'A saved password shown',
} as const;

export type SecurityEventKind = keyof typeof SECURITY_EVENTS;

export interface SecurityEvent {
  /** ISO time. */
  at: string;
  kind: SecurityEventKind;
}

/** How many events a vault keeps. */
export const MAX_SECURITY_EVENTS = 500;

export function failedUnlocksText(count: number): string {
  return `${count} failed ${count === 1 ? 'unlock' : 'unlocks'} since your last visit. See Settings, Security events.`;
}
