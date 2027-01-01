import type { AuthMethod } from './types';

/** What a host record says about logging in. */
export interface LoginFields {
  auth_method: AuthMethod | null;
  key_id: string | null;
  identity_id: string | null;
  has_password: boolean;
}

/**
 * The one login a host uses (#7505). Hosts saved before the method was stored have none: a key
 * means SSH key, a password means Password, and anything else an identity, its own or its
 * group's. The same goes for a host that an older version of the app changed on another device:
 * it fills in another login and leaves the stored method as it was.
 */
export function loginMethod(host: LoginFields): AuthMethod {
  const has: Record<AuthMethod, boolean> = {
    key: host.key_id !== null,
    password: host.has_password,
    identity: host.identity_id !== null,
  };
  const nothing = !has.key && !has.password && !has.identity;
  if (host.auth_method && (has[host.auth_method] || nothing)) return host.auth_method;
  return has.key ? 'key' : has.password ? 'password' : 'identity';
}
