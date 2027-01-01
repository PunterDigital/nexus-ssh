import { Client, utils, type Algorithms } from 'ssh2';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { explainHandshakeError, loginConfig } from '../../src/main/ssh/connect-config';
import { startTestServer } from '../fixtures/ssh-server';

// Which algorithms a connection offers (#7500), over real handshakes with a local server.
const root = mkdtempSync(path.join(tmpdir(), 'nexus-algorithms-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

async function connect(oldAlgorithms: Algorithms | undefined, allowOldAlgorithms: boolean): Promise<string> {
  const server = await startTestServer({ root, oldAlgorithms });
  const client = new Client();
  try {
    return await new Promise((resolve) => {
      client.on('ready', () => resolve('ready'));
      client.on('error', (err) => resolve(explainHandshakeError(err, { allowOld: allowOldAlgorithms }).message));
      client.connect(
        loginConfig({
          hostname: server.host,
          port: server.port,
          username: server.username,
          password: server.password,
          allowOldAlgorithms,
        }),
      );
    });
  } finally {
    client.end();
    await server.close();
  }
}

describe('SHA-1', () => {
  const signature: Algorithms = { serverHostKey: ['ssh-rsa'] };
  const mac: Algorithms = { hmac: ['hmac-sha1'], cipher: ['aes128-ctr'] };

  it.each([
    ['host key signatures', signature],
    ['MACs', mac],
  ])('%s are refused, and the error names the switch that allows them', async (_name, old) => {
    expect(await connect(old, false)).toMatch(/old security methods.*"Allow old security methods"/);
    expect(await connect(old, true)).toBe('ready');
  });

  it('an RSA host key with newer signatures is fine, and so is a modern server', async () => {
    expect(await connect({ serverHostKey: ['rsa-sha2-256'] }, false)).toBe('ready');
    expect(await connect(undefined, false)).toBe('ready');
  });

  it('the switch isn’t named when it can’t help', async () => {
    const kex: Algorithms = { kex: ['diffie-hellman-group14-sha1'] };
    for (const allowed of [false, true]) {
      expect(await connect(kex, allowed)).toMatch(/doesn't support/);
    }
  });

  it('sync has no switch, so its message doesn’t point at one', () => {
    const err = new Error('Handshake failed: no matching host key format');
    expect(explainHandshakeError(err, { sync: true }).message).toMatch(/update the SSH server/);
    const other = new Error('All configured authentication methods failed');
    expect(explainHandshakeError(other)).toBe(other);
  });

  it('a key and its passphrase reach ssh2', () => {
    const { private: privateKey } = utils.generateKeyPairSync('ed25519');
    expect(loginConfig({ hostname: 'h', port: 1, username: 'u', privateKey, passphrase: 'p' })).toMatchObject({
      privateKey,
      passphrase: 'p',
    });
  });
});
