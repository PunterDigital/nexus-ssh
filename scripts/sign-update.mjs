// Signs the files of a release (Windows installer, macOS .dmg files) with the key in Infisical KMS (#7473).
//
//   node scripts/sign-update.mjs public-key                 print the public key for signature.ts
//   node scripts/sign-update.mjs check                      can this Mac sign, and with the app's key?
//   node scripts/sign-update.mjs sign <version> <file>...   write <file>.sig next to each file
//
// The private key never leaves Infisical; whoever signs may use the key, not read it.
// - In the Release workflow: GitHub's own short-lived identity token, which Infisical only takes from
//   this repo's "release" environment (v* tags only). Nothing secret is stored on GitHub.
// - On the Mac (backup, scripts/release-mac.sh): four items in the login keychain, service
//   "nexus-update-signing", accounts url, key-id, client-id and client-secret.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  UPDATE_PUBLIC_KEY,
  isValidUpdateSignature,
  sha512File,
  updateMessage,
} from '../src/main/updater/signature.ts';

function fromKeychain(account) {
  try {
    return execFileSync(
      'security',
      ['find-generic-password', '-s', 'nexus-update-signing', '-a', account, '-w'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
  } catch {
    throw new Error(`Not in the keychain: service nexus-update-signing, account ${account}`);
  }
}

export function keychainConfig() {
  return {
    url: fromKeychain('url'),
    keyId: fromKeychain('key-id'),
    clientId: fromKeychain('client-id'),
    clientSecret: fromKeychain('client-secret'),
  };
}

/** The audience Infisical expects, so a token made for another service is of no use here. */
const AUDIENCE = 'nexus-update-signing';

export function githubConfig(env = process.env) {
  const config = {
    url: env.INFISICAL_URL,
    keyId: env.INFISICAL_KEY_ID,
    identityId: env.INFISICAL_IDENTITY_ID,
    tokenUrl: env.ACTIONS_ID_TOKEN_REQUEST_URL,
    tokenRequestToken: env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
  };
  for (const [name, value] of Object.entries(config)) {
    if (!value) throw new Error(`The release job has no ${name}: check the "release" environment and id-token: write`);
  }
  return config;
}

const readConfig = () => (process.env.GITHUB_ACTIONS === 'true' ? githubConfig() : keychainConfig());

async function githubToken(config, fetchImpl) {
  const url = new URL(config.tokenUrl);
  url.searchParams.set('audience', AUDIENCE);
  const res = await fetchImpl(url, {
    headers: { Authorization: `Bearer ${config.tokenRequestToken}` },
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`GitHub identity token: HTTP ${res.status}`);
  return (await res.json()).value;
}

/** Errors name the step and the status only: a response body could repeat what was sent. */
async function request(config, step, path, { body, token }, fetchImpl) {
  const url = new URL(path, config.url);
  if (url.protocol !== 'https:') throw new Error('Infisical has to be reached over https');
  const res = await fetchImpl(url, {
    method: body ? 'POST' : 'GET',
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    // A redirect would take the credentials to another address.
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`Infisical, ${step}: HTTP ${res.status}`);
  return res.json();
}

async function login(config, fetchImpl) {
  if (config.identityId) {
    const { accessToken } = await request(config, 'sign-in from GitHub', '/api/v1/auth/oidc-auth/login', {
      body: { identityId: config.identityId, jwt: await githubToken(config, fetchImpl) },
    }, fetchImpl);
    return accessToken;
  }
  const { accessToken } = await request(config, 'sign-in', '/api/v1/auth/universal-auth/login', {
    body: { clientId: config.clientId, clientSecret: config.clientSecret },
  }, fetchImpl);
  return accessToken;
}

const keyPath = (config) => `/api/v1/kms/keys/${encodeURIComponent(config.keyId)}`;

export async function fetchPublicKey(config, fetchImpl = fetch) {
  const token = await login(config, fetchImpl);
  const { publicKey } = await request(config, 'public key', `${keyPath(config)}/public-key`, { token }, fetchImpl);
  return publicKey;
}

/** The signature as Base64, already checked against the public key the app ships with. */
export async function signUpdate(config, { file, version }, fetchImpl = fetch, publicKey = UPDATE_PUBLIC_KEY) {
  const releaseFile = { version, name: basename(file), sha512: await sha512File(file) };
  const token = await login(config, fetchImpl);
  const { signature } = await request(config, 'sign', `${keyPath(config)}/sign`, {
    token,
    body: { data: updateMessage(releaseFile).toString('base64'), signingAlgorithm: 'ED25519' },
  }, fetchImpl);
  if (!isValidUpdateSignature(releaseFile, signature, publicKey)) {
    throw new Error("The signature doesn't match the app's public key: installed apps would refuse this update");
  }
  return signature;
}

async function main([command, version, ...paths]) {
  if (command === 'public-key') {
    console.log(await fetchPublicKey(readConfig()));
  } else if (command === 'check') {
    // Signs this script as version 0.0.0, which no app would take as an update.
    await signUpdate(readConfig(), { file: process.argv[1], version: '0.0.0' });
    console.log('Infisical can sign, and the key is the one in the app.');
  } else if (command === 'sign' && version && paths.length > 0) {
    const names = [`Nexus-Setup-${version}.exe`, `Nexus-${version}-arm64.dmg`, `Nexus-${version}-x64.dmg`];
    for (const file of paths) {
      if (!names.includes(basename(file))) throw new Error(`${file} isn't a file of version ${version}`);
    }
    const config = readConfig();
    for (const file of paths) {
      writeFileSync(`${file}.sig`, `${await signUpdate(config, { file, version })}\n`);
      console.log(`Signed ${basename(file)}`);
    }
  } else {
    throw new Error('Usage: node scripts/sign-update.mjs public-key | check | sign <version> <file>...');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
