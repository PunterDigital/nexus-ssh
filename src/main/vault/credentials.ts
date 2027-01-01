// ============================================================
// Nexus SSH Client — which login a host uses (#7505)
// ============================================================
//
// Saved hosts and Test Connection both come through here, so a test tries exactly what a
// connection would use. Only the login that is picked is sent: "SSH key" and "Password" use the
// host's own, and "Identity" the host's or else the one of its groups.

import { DEFAULT_SSH_PORT } from '../../shared/constants';
import { loginMethod } from '../../shared/login-method';
import type { Group, ResolvedCredentials, SSHKey, StoredHost, StoredIdentity } from '../../shared/types';

/** The fields of a host that decide where it connects to, and as whom. */
export type LoginHost = Pick<
  StoredHost,
  'hostname' | 'username' | 'password' | 'group_id' | 'auth_method' | 'identity_id' | 'key_id' | 'allow_old_algorithms'
> & { port: number | null };

export interface LoginLookup {
  group(id: string): Promise<Group | undefined>;
  identity(id: string): Promise<StoredIdentity | undefined>;
  sshKey(id: string): Promise<SSHKey | undefined>;
}

export async function resolveLogin(host: LoginHost, find: LoginLookup): Promise<ResolvedCredentials> {
  const method = loginMethod({ ...host, has_password: !!host.password });
  let { port, username } = host;
  let identityId = method === 'identity' ? host.identity_id : null;

  // Walk up the group chain for what the host leaves open.
  const seen = new Set<string>();
  for (let groupId = host.group_id; groupId && !seen.has(groupId); ) {
    seen.add(groupId);
    const group = await find.group(groupId);
    if (!group) break;
    username ??= group.default_username;
    port ??= group.default_port;
    if (method === 'identity') identityId ??= group.default_identity_id;
    groupId = group.parent_id;
  }

  const identity = identityId ? await find.identity(identityId) : undefined;
  username ??= identity?.username ?? null;
  const password = method === 'password' ? host.password : identity?.password;
  const keyId = method === 'key' ? host.key_id : identity?.key_id;
  const key = keyId ? await find.sshKey(keyId) : undefined;

  const result: ResolvedCredentials = {
    hostname: host.hostname,
    port: port ?? DEFAULT_SSH_PORT,
    username: username ?? '',
  };
  if (password) result.password = password;
  if (key) {
    result.privateKey = key.private_key;
    if (key.passphrase) result.passphrase = key.passphrase;
  }
  if (host.allow_old_algorithms) result.allowOldAlgorithms = true;
  return result;
}
