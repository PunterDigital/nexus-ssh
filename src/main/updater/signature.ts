// ============================================================
// Nexus SSH Client — Update signatures (#7473)
// Every Windows installer and macOS .dmg is signed with our own Ed25519 key, kept in Infisical KMS
// and never on GitHub. On Windows the app refuses an update without a valid signature, so write
// access to the GitHub releases alone can't push code to installed apps. On macOS the app only links
// to the downloads page, so nothing checks the .dmg signatures by itself yet.
// scripts/sign-update.mjs imports this file as it is (Node strips the types): only node: imports,
// and no TypeScript syntax that needs compiling.
// ============================================================

import { createHash, createPublicKey, verify } from 'node:crypto';
import { createReadStream } from 'node:fs';

/** The signing key's public half (SPKI, DER, Base64). From: node scripts/sign-update.mjs public-key */
export const UPDATE_PUBLIC_KEY = 'MCowBQYDK2VwAyEAn5Py/N+Gza+0PAZKcCpv6SuEBgNeT9fwKGRzgJ07nT8=';

const RELEASES_URL = 'https://github.com/PunterDigital/nexus-ssh/releases/download';

function assertVersion(version: string): void {
  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/.test(version)) {
    throw new Error('The update has no valid version number');
  }
}

export interface ReleaseFile {
  version: string;
  /** The file's name on the GitHub release. */
  name: string;
  /** SHA-512 of its content, in hex. */
  sha512: string;
}

/**
 * What gets signed. Version and name are part of it, so an old installer can't be offered again as
 * a newer version, nor a macOS file as the Windows installer, with a signature that is real.
 */
export function updateMessage({ version, name, sha512 }: ReleaseFile): Buffer {
  assertVersion(version);
  return Buffer.from(`nexus-ssh release file\nname=${name}\nversion=${version}\nsha512=${sha512}\n`);
}

export function windowsInstallerName(version: string): string {
  assertVersion(version);
  return `Nexus-Setup-${version}.exe`;
}

export async function sha512File(file: string): Promise<string> {
  const hash = createHash('sha512');
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/** True only for a valid Ed25519 signature (Base64) of exactly this file. */
export function isValidUpdateSignature(
  file: ReleaseFile,
  signature: string,
  publicKey: string = UPDATE_PUBLIC_KEY,
): boolean {
  // 64 bytes in Base64. Buffer.from() would skip characters that don't belong there.
  if (!/^[A-Za-z0-9+/]{86}==$/.test(signature)) return false;
  const key = createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' });
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('The update key is not an Ed25519 key');
  return verify(null, updateMessage(file), key, Buffer.from(signature, 'base64'));
}

/** Throws unless the downloaded installer carries our signature for this version. */
export async function verifyDownloadedUpdate(
  update: { version: string; file: string },
  userAgent: string,
  fetchImpl: typeof fetch = fetch,
  publicKey: string = UPDATE_PUBLIC_KEY,
): Promise<void> {
  const { version, file } = update;
  const name = windowsInstallerName(version);
  const res = await fetchImpl(`${RELEASES_URL}/v${version}/${name}.sig`, {
    headers: { 'User-Agent': userAgent },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`The update's signature could not be loaded: HTTP ${res.status}`);
  const signature = (await res.text()).trim();
  if (!isValidUpdateSignature({ version, name, sha512: await sha512File(file) }, signature, publicKey)) {
    throw new Error('The update is not signed by Punter Digital, so Nexus will not install it');
  }
}
