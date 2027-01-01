// ============================================================
// Nexus SSH Client — SSH IPC Handlers
// ============================================================

import { ipcMain } from 'electron';
import { v4 as uuidv4 } from 'uuid';
import { IPC } from '../../shared/constants';
import type { ConnectedSession, HostLoginDraft, ResolvedCredentials } from '../../shared/types';
import { Client } from 'ssh2';
import { answerPrompts, explainHandshakeError, loginConfig } from '../ssh/connect-config';
import { sshManager, HANDSHAKE_TIMEOUT_MS } from '../ssh/index';
import { createHostVerifier, hostKeyPrompter } from '../ssh/host-key';
import * as crud from '../vault/crud';
import { handleSessionCall, sessionGuard } from '../security/session-guard';

/** Wrap a handler result in a standardised envelope. */
function ok<T>(data: T) {
  return { success: true as const, data };
}

function fail(error: string) {
  return { success: false as const, error };
}

export const LOCKED_WHILE_CONNECTING =
  'The vault was locked while this connection was opening, so it was closed. Connect again.';

/** What the window keeps of a session: its id and the address it really went to (#7496). */
const connected = (id: string, { hostname, port, username }: ResolvedCredentials): ConnectedSession => ({
  id,
  hostname,
  port,
  username,
});

/** Note the connection on the host. A vault that was locked meanwhile can't be written. */
async function noteConnected(hostId: string): Promise<void> {
  await crud.updateLastConnected(hostId).catch((err: unknown) => {
    console.warn('[ssh] last-connected time not saved:', err instanceof Error ? err.message : err);
  });
}

export function registerSSHHandlers(): void {
  // Answers from the host-key prompt (SSH_HOST_KEY_RESPONSE)
  hostKeyPrompter.registerHandlers();

  // ── SSH_CONNECT ─────────────────────────────────────────────
  handleSessionCall(IPC.SSH_CONNECT, async (_event, hostId: string) => {
    const epoch = sessionGuard.epoch();
    try {
      // 1. Resolve credentials from the vault (walks group inheritance)
      const credentials = await crud.resolveCredentials(hostId);

      // 2. Load host metadata for label/colour
      const host = await crud.getHost(hostId);
      if (!host) throw new Error(`Host not found: ${hostId}`);

      // 3. Generate a unique session ID
      const sessionId = uuidv4();

      // 4. Connect (verifies the host key against known_hosts / asks the user)
      await sshManager.connect({
        sessionId,
        hostId,
        label: host.label,
        colour: host.colour,
        credentials,
        cols: 80,
        rows: 24,
      });

      // 5. Check for a lock that came in while it was connecting (#8331): every session has
      //    a tab. After an unlock in the meantime it simply carries on.
      if (!sessionGuard.isOpen() || sessionGuard.epoch() !== epoch) {
        sshManager.disconnect(sessionId);
        return fail(LOCKED_WHILE_CONNECTING);
      }

      // 6. Update last_connected timestamp
      await noteConnected(hostId);

      return ok(connected(sessionId, credentials));
    } catch (err: unknown) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  });

  // ── SSH_RECONNECT ───────────────────────────────────────────
  // A dropped terminal session connects again under the same id, so its tab and output stay
  // (#4322). The host comes from main's record of the session, not from the renderer.
  handleSessionCall(IPC.SSH_RECONNECT, async (_event, sessionId: string) => {
    const epoch = sessionGuard.epoch();
    try {
      const target = sshManager.reconnectTarget(sessionId);
      if (!target) throw new Error('This session can no longer reconnect');

      const credentials = await crud.resolveCredentials(target.hostId);
      const host = await crud.getHost(target.hostId);
      if (!host) throw new Error('The host was deleted');

      await sshManager.connect({
        sessionId,
        hostId: target.hostId,
        label: host.label,
        colour: host.colour,
        credentials,
        cols: 80,
        rows: 24,
        reconnect: true,
      });
      // Its tab is still there after the Lock button, so the session stays; once the sessions
      // were closed (system lock, another vault) it goes too (#8331).
      if (sessionGuard.epoch() !== epoch) {
        sshManager.disconnect(sessionId);
        return fail(LOCKED_WHILE_CONNECTING);
      }
      await noteConnected(target.hostId);
      return ok(connected(sessionId, credentials));
    } catch (err: unknown) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  });

  // ── SSH_TEST_CONNECT ────────────────────────────────────────
  // Tries the login of a host as the form has it now, with the same rules as a saved one (#7505)
  ipcMain.handle(
    IPC.SSH_TEST_CONNECT,
    async (_event, { hostId, password, ...draft }: HostLoginDraft) => {
      let credentials: ResolvedCredentials;
      try {
        credentials = await crud.resolveCredentials({
          ...draft,
          // Left out: the saved one, which the window doesn't have (#7488).
          password:
            password === undefined && hostId ? await crud.getSavedPassword('host', hostId) : (password ?? null),
        });
      } catch (err: unknown) {
        return fail(err instanceof Error ? err.message : String(err));
      }

      return new Promise((resolve) => {
        const client = new Client();
        const hostKey = createHostVerifier(credentials.hostname, credentials.port);
        const timer = setTimeout(() => {
          hostKey.dismiss();
          try { client.end(); } catch { /* ignore */ }
          resolve(fail('Connection timed out'));
        }, HANDSHAKE_TIMEOUT_MS);

        client.on('ready', () => {
          clearTimeout(timer);
          client.end();
          resolve(ok('Connection successful'));
        });

        client.on('error', (err: Error) => {
          clearTimeout(timer);
          hostKey.dismiss();
          resolve(
            fail(
              hostKey.rejected
                ? 'Host key was not trusted'
                : explainHandshakeError(err, { allowOld: credentials.allowOldAlgorithms }).message,
            ),
          );
        });

        answerPrompts(client, credentials.password);

        try {
          client.connect({
            ...loginConfig(credentials),
            readyTimeout: HANDSHAKE_TIMEOUT_MS,
            hostVerifier: hostKey.hostVerifier,
          });
        } catch (err: unknown) {
          clearTimeout(timer);
          resolve(fail(err instanceof Error ? err.message : String(err)));
        }
      });
    },
  );

  // ── SSH_DISCONNECT ──────────────────────────────────────────
  handleSessionCall(IPC.SSH_DISCONNECT, async (_event, sessionId: string) => {
    try {
      sshManager.disconnect(sessionId);
      return ok(null);
    } catch (err: unknown) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  });

  // ── SSH_WRITE ───────────────────────────────────────────────
  handleSessionCall(IPC.SSH_WRITE, async (_event, sessionId: string, data: string) => {
    try {
      sshManager.write(sessionId, data);
      return ok(null);
    } catch (err: unknown) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  });

  // ── SSH_RESIZE ──────────────────────────────────────────────
  handleSessionCall(IPC.SSH_RESIZE, async (_event, sessionId: string, cols: number, rows: number) => {
    try {
      sshManager.resize(sessionId, cols, rows);
      return ok(null);
    } catch (err: unknown) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  });

  // ── SSH_MARK_READY ──────────────────────────────────────────
  // Renderer calls this once the xterm instance has mounted so that
  // any buffered PTY output gets flushed back.
  handleSessionCall(IPC.SSH_MARK_READY, async (_event, sessionId: string) => {
    try {
      const buffered = sshManager.markRendererReady(sessionId);
      return ok(buffered);
    } catch (err: unknown) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  });

  // ── SSH_LIST_SESSIONS ───────────────────────────────────────
  handleSessionCall(IPC.SSH_LIST_SESSIONS, async () => {
    try {
      return ok(sshManager.listSessions());
    } catch (err: unknown) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  });
}
