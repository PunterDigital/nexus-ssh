import type { Group, Host, SSHSession } from '../../shared/types';

// ============================================================
// Where a host points and where a session went (#7496). A host can be edited while its session
// is open, so anything about a running session uses the address that session connected with.
// ============================================================

/** The username a host connects with; null when its identity decides that. */
export function hostUsername(host: Host, groups: readonly Group[]): string | null {
  if (host.username) return host.username;
  let group = groups.find((g) => g.id === host.group_id);
  for (const seen = new Set<string>(); group && !seen.has(group.id); ) {
    if (group.default_username) return group.default_username;
    seen.add(group.id);
    const parent: string | null = group.parent_id;
    group = groups.find((g) => g.id === parent);
  }
  return null;
}

type SessionAddress = Pick<SSHSession, 'hostname' | 'port' | 'username'>;

/** Whether a session went to the address its host has now. */
export function wentToHost(session: SessionAddress, host: Host, groups: readonly Group[]): boolean {
  const username = hostUsername(host, groups);
  return (
    session.hostname === host.hostname &&
    session.port === host.port &&
    (username === null || session.username === username)
  );
}

/** `user@server:22`, as it is shown for a session. */
export const addressText = ({ hostname, port, username }: SessionAddress): string =>
  `${username ? `${username}@` : ''}${hostname}${port === undefined ? '' : `:${port}`}`;
