import type { BackendConfig } from '../../shared/types';

// ============================================================
// The sync connection being edited, compared with the saved one (#7499). The connection fields
// are only used once the user saves or tests them, so these helpers decide whether there is
// something to save and what to ask first. No React here: tests/unit/sync-connection.test.ts.
// ============================================================

/** A field left empty and a field never filled in are the same thing. */
function filled(config: BackendConfig): [string, unknown][] {
  return Object.entries(config).filter(([, value]) => value !== undefined && value !== '');
}

export function sameConnection(a: BackendConfig, b: BackendConfig): boolean {
  const left = filled(a);
  const right = new Map(filled(b));
  return left.length === right.size && left.every(([key, value]) => right.get(key) === value);
}

export type ConnectionWarning =
  | { kind: 'server-changed'; from: string; to: string }
  | { kind: 'encryption-off' };

const hostName = (host: string | undefined) => (host ?? '').trim().toLowerCase();

/** What the user must confirm before `draft` is saved or connected to. */
export function connectionWarnings(saved: BackendConfig, draft: BackendConfig): ConnectionWarning[] {
  const warnings: ConnectionWarning[] = [];

  const keepsPassword = Boolean(saved.password) && draft.password === saved.password;
  if (
    keepsPassword &&
    saved.type === draft.type &&
    hostName(saved.host) !== '' &&
    hostName(saved.host) !== hostName(draft.host)
  ) {
    warnings.push({ kind: 'server-changed', from: saved.host ?? '', to: draft.host ?? '' });
  }

  const wasPlain = saved.type === 'ftp' && saved.ftpTls === false;
  if (draft.type === 'ftp' && draft.ftpTls === false && !wasPlain) {
    warnings.push({ kind: 'encryption-off' });
  }
  return warnings;
}
