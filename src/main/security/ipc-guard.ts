/**
 * IPC calls are answered only for the app's own page (#7504). Electron types only: unit-tested in
 * tests/unit/ipc-guard.test.ts.
 */
import type { IpcMain, IpcMainInvokeEvent } from 'electron';

/** True when the call comes from the top frame of a page on `origin`. */
export function isTrustedSender(
  event: Pick<IpcMainInvokeEvent, 'senderFrame'>,
  origin: string | null
): boolean {
  const frame = event.senderFrame; // null once the frame has navigated away or closed
  if (!frame || frame.parent || !origin) return false;
  try {
    return new URL(frame.url).origin === origin;
  } catch {
    return false;
  }
}

/**
 * Makes every handler registered through `ipc.handle` / `handleOnce` after this call refuse other
 * senders. Call it once, before any handler is registered, so a new handler can't be forgotten.
 */
export function guardIpc(
  ipc: Pick<IpcMain, 'handle' | 'handleOnce'>,
  trustedOrigin: () => string | null
): void {
  for (const method of ['handle', 'handleOnce'] as const) {
    const register = ipc[method].bind(ipc);
    ipc[method] = (channel, listener) =>
      register(channel, (event, ...args) => {
        if (!isTrustedSender(event, trustedOrigin()))
          throw new Error(`Refused ${channel}: the call is not from the app's own page.`);
        return listener(event, ...args);
      });
  }
}
