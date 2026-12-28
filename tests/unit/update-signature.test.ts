import { createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  UPDATE_PUBLIC_KEY,
  isValidUpdateSignature,
  sha512File,
  updateMessage,
  verifyDownloadedUpdate,
} from '../../src/main/updater/signature';
// @ts-expect-error -- a plain .mjs script without types
import { fetchPublicKey, githubConfig, signUpdate } from '../../scripts/sign-update.mjs';

const ours = generateKeyPairSync('ed25519');
const theirs = generateKeyPairSync('ed25519');
const spki = (pair: typeof ours) => pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const OUR_KEY = spki(ours);

let dir: string;
let file: string;
let hash: string;
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'nexus-signature-'));
  file = join(dir, 'Nexus-Setup-0.8.0.exe');
  writeFileSync(file, 'the real installer');
  hash = await sha512File(file);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const NAME = 'Nexus-Setup-0.8.0.exe';
const signed = (pair = ours, version = '0.8.0', name = NAME) =>
  sign(null, updateMessage({ version, name, sha512: hash }), pair.privateKey).toString('base64');
const respond = (body: string, status = 200) =>
  vi.fn(async () => new Response(body, { status })) as unknown as typeof fetch;

describe('the key in the app', () => {
  it('is an Ed25519 public key', () => {
    const key = createPublicKey({ key: Buffer.from(UPDATE_PUBLIC_KEY, 'base64'), format: 'der', type: 'spki' });
    expect(key.asymmetricKeyType).toBe('ed25519');
  });
});

describe('verifyDownloadedUpdate', () => {
  const check = (body: string, opts: { version?: string; file?: string; status?: number } = {}) =>
    verifyDownloadedUpdate(
      { version: opts.version ?? '0.8.0', file: opts.file ?? file },
      'ua',
      respond(body, opts.status),
      OUR_KEY,
    );

  it('accepts our signature, read from the release of that version', async () => {
    const fetchImpl = respond(`${signed()}\n`);
    await verifyDownloadedUpdate({ version: '0.8.0', file }, 'ua', fetchImpl, OUR_KEY);
    expect(vi.mocked(fetchImpl).mock.calls[0][0]).toBe(
      'https://github.com/PunterDigital/nexus-ssh/releases/download/v0.8.0/Nexus-Setup-0.8.0.exe.sig',
    );
  });
  it('refuses a changed installer', async () => {
    const changed = join(dir, 'changed.exe');
    writeFileSync(changed, 'the real installer, and something else');
    await expect(check(signed(), { file: changed })).rejects.toThrow(/not signed by/);
  });
  it("refuses someone else's key", async () => {
    await expect(check(signed(theirs))).rejects.toThrow(/not signed by/);
  });
  it('refuses an old installer offered as a newer version', async () => {
    await expect(check(signed(ours, '0.8.0'), { version: '0.9.0' })).rejects.toThrow(/not signed by/);
  });
  it('refuses a signature that was made for a macOS file', async () => {
    await expect(check(signed(ours, '0.8.0', 'Nexus-0.8.0-arm64.dmg'))).rejects.toThrow(/not signed by/);
  });
  it('refuses a missing, empty or damaged signature', async () => {
    await expect(check('Not Found', { status: 404 })).rejects.toThrow(/HTTP 404/);
    await expect(check('')).rejects.toThrow(/not signed by/);
    await expect(check(signed().slice(0, 40))).rejects.toThrow(/not signed by/);
  });
  it('refuses a version that would change the address', async () => {
    await expect(check(signed(), { version: '0.8.0/../../x' })).rejects.toThrow(/version/);
  });
  it('fails closed without a usable key', () => {
    expect(() => isValidUpdateSignature({ version: '0.8.0', name: NAME, sha512: hash }, signed(), '')).toThrow();
  });
});

describe('scripts/sign-update.mjs', () => {
  const config = { url: 'https://kms.example', keyId: 'key-1', clientId: 'id', clientSecret: 'hush' };
  /** Infisical's three endpoints, signing with a real key. */
  const infisical = (pair = ours) =>
    vi.fn(async (input: URL, init: RequestInit) => {
      const body = init.body ? JSON.parse(init.body as string) : null;
      if (input.pathname === '/api/v1/auth/universal-auth/login') {
        return body.clientSecret === 'hush'
          ? Response.json({ accessToken: 'token' })
          : new Response('wrong secret hush', { status: 401 });
      }
      expect(new Headers(init.headers).get('authorization')).toBe('Bearer token');
      if (input.pathname === '/api/v1/kms/keys/key-1/public-key') return Response.json({ publicKey: spki(pair) });
      expect(input.pathname).toBe('/api/v1/kms/keys/key-1/sign');
      expect(body.signingAlgorithm).toBe('ED25519');
      const signature = sign(null, Buffer.from(body.data, 'base64'), pair.privateKey).toString('base64');
      return Response.json({ signature });
    });

  it('makes a signature the app accepts', async () => {
    const signature = await signUpdate(config, { file, version: '0.8.0' }, infisical(), OUR_KEY);
    await verifyDownloadedUpdate({ version: '0.8.0', file }, 'ua', respond(signature), OUR_KEY);
  });
  it('signs a .dmg under its own name', async () => {
    const dmg = join(dir, 'Nexus-0.8.0-arm64.dmg');
    writeFileSync(dmg, 'a disk image');
    const signature = await signUpdate(config, { file: dmg, version: '0.8.0' }, infisical(), OUR_KEY);
    const sha512 = await sha512File(dmg);
    expect(isValidUpdateSignature({ version: '0.8.0', name: 'Nexus-0.8.0-arm64.dmg', sha512 }, signature, OUR_KEY)).toBe(true);
    expect(isValidUpdateSignature({ version: '0.8.0', name: NAME, sha512 }, signature, OUR_KEY)).toBe(false);
  });
  it("stops when Infisical's key isn't the one in the app", async () => {
    await expect(signUpdate(config, { file, version: '0.8.0' }, infisical(theirs), OUR_KEY)).rejects.toThrow(
      /doesn't match/,
    );
  });
  it("signs from GitHub with the job's identity token, made for Infisical only", async () => {
    const env = {
      INFISICAL_URL: 'https://kms.example',
      INFISICAL_KEY_ID: 'key-1',
      INFISICAL_IDENTITY_ID: 'identity-1',
      ACTIONS_ID_TOKEN_REQUEST_URL: 'https://github.example/token?api-version=2',
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'job',
    };
    const kms = infisical();
    const fetchImpl = vi.fn(async (input: URL, init: RequestInit) => {
      if (input.host === 'github.example') {
        expect(input.search).toBe('?api-version=2&audience=nexus-update-signing');
        expect(new Headers(init.headers).get('authorization')).toBe('Bearer job');
        return Response.json({ value: 'github-jwt' });
      }
      if (input.pathname === '/api/v1/auth/oidc-auth/login') {
        expect(JSON.parse(init.body as string)).toEqual({ identityId: 'identity-1', jwt: 'github-jwt' });
        return Response.json({ accessToken: 'token' });
      }
      return kms(input, init);
    });
    const signature = await signUpdate(githubConfig(env), { file, version: '0.8.0' }, fetchImpl, OUR_KEY);
    await verifyDownloadedUpdate({ version: '0.8.0', file }, 'ua', respond(signature), OUR_KEY);
    expect(() => githubConfig({ ...env, INFISICAL_IDENTITY_ID: '' })).toThrow(/identityId/);
  });
  it('reads the public key', async () => {
    expect(await fetchPublicKey(config, infisical())).toBe(OUR_KEY);
  });
  it('refuses plain http, and keeps the response out of its errors', async () => {
    await expect(fetchPublicKey({ ...config, url: 'http://kms.example' }, infisical())).rejects.toThrow(/https/);
    const wrong = fetchPublicKey({ ...config, clientSecret: 'x' }, infisical());
    await expect(wrong).rejects.toThrow('Infisical, sign-in: HTTP 401');
  });
});
