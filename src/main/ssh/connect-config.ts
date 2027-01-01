// ============================================================
// Nexus SSH Client — how an SSH connection is set up (terminals, SFTP, Test Connection, sync)
// ============================================================

import type { Algorithms, Client, ConnectConfig } from 'ssh2';
import type { ResolvedCredentials } from '../../shared/types';
import { keyboardInteractiveAnswers } from './keyboard-interactive';

const without = <T>(...names: T[]) => ({ append: [], prepend: [], remove: names });

/** The algorithms a connection offers: ssh2's defaults, without the SHA-1 ones unless allowed (#7500). */
export function algorithms(allowOld = false): Algorithms {
  if (allowOld) return {};
  return {
    serverHostKey: without('ssh-rsa'),
    hmac: without('hmac-sha1-etm@openssh.com', 'hmac-sha1'),
  };
}

/** Where allowing SHA-1 can help, and where nothing in Nexus can. */
const OLD_SIGNATURES = /no matching (host key format|\S+ MAC)/i;
const UNSUPPORTED = /no matching (key exchange algorithm|\S+ cipher)/i;

/** A server that only knows methods Nexus doesn't offer: say so, and name the switch if it can help. */
export function explainHandshakeError(err: Error, { allowOld = false, sync = false } = {}): Error {
  if (UNSUPPORTED.test(err.message) || (allowOld && OLD_SIGNATURES.test(err.message))) {
    return new Error(`This server only offers security methods that Nexus doesn't support (${err.message}).`);
  }
  if (!OLD_SIGNATURES.test(err.message)) return err;
  return new Error(
    `This server only offers old security methods (${err.message}). ` +
      (sync
        ? "Vault sync doesn't use those: update the SSH server."
        : 'If you trust it anyway, edit the host and turn on "Allow old security methods" under Advanced.'),
  );
}

/** ssh2's settings for a login, without the host-key check and the timeouts. */
export function loginConfig(credentials: ResolvedCredentials): ConnectConfig {
  const { hostname, port, username, password, privateKey, passphrase, allowOldAlgorithms } = credentials;
  const config: ConnectConfig = {
    host: hostname,
    port,
    username,
    algorithms: algorithms(allowOldAlgorithms),
    // ssh2 attempts the configured methods by itself; see answerPrompts for this one.
    tryKeyboard: true,
  };
  if (privateKey) {
    config.privateKey = privateKey;
    if (passphrase) config.passphrase = passphrase;
  }
  if (password) config.password = password;
  return config;
}

/**
 * The password only answers a single hidden password prompt (#5612); anything else gets empty
 * answers, so ssh2 moves on to the next method instead of hanging.
 */
export function answerPrompts(client: Client, password: string | undefined): void {
  client.on('keyboard-interactive', (_name, _instructions, _lang, prompts, finish) => {
    finish(keyboardInteractiveAnswers(prompts, password));
  });
}
