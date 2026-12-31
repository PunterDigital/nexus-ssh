// ============================================================
// Unencrypted sync connections (#7492): used only when the user chose one. The backends refuse
// before anything is sent, and the window shows the same text, so sync never stops in silence.
// ============================================================

import type { BackendConfig } from './types';

export const FTP_UNDECIDED =
  "Sync is paused: this FTP connection isn't encrypted. Turn on FTPS, or confirm plain FTP, " +
  'in Settings → Vault Sync.';

export const S3_HTTP_REFUSED =
  "Sync is paused: this S3 address isn't encrypted. Use an https:// address, or confirm http, " +
  'in Settings → Vault Sync.';

/** True for an http address on another computer. An address on this one never leaves it. */
export function isRemoteHttp(endpoint: string | undefined): boolean {
  let url: URL;
  try {
    url = new URL((endpoint ?? '').trim());
  } catch {
    return false; // Not an address yet: the S3 client refuses it itself.
  }
  if (url.protocol !== 'http:') return false;
  const host = url.hostname;
  return !(
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '[::1]' ||
    /^127\.\d+\.\d+\.\d+$/.test(host)
  );
}

/** Why sync must not use this connection yet, or null when it may. */
export function syncSafetyProblem(config: BackendConfig): string | null {
  // No value: saved before v0.6.0, when the app didn't ask. false: the user chose plain FTP.
  if (config.type === 'ftp' && typeof config.ftpTls !== 'boolean') return FTP_UNDECIDED;
  if (config.type === 's3' && isRemoteHttp(config.endpoint) && config.allowHttp !== true) {
    return S3_HTTP_REFUSED;
  }
  return null;
}
