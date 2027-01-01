// ============================================================
// Nexus SSH Client — Security Manager
// Handles auto-lock on idle/sleep, secure clipboard operations,
// and coordinates vault locking with the renderer.
// ============================================================

import { BrowserWindow, clipboard, ClipboardItem, powerMonitor, type WebContents } from 'electron';
import { vaultEngine } from '../vault';
import { testHooks } from '../test-hooks';
import { sessionGuard } from './session-guard';
import { privateMarks } from './secret-clipboard';
import {
  IPC,
  DEFAULT_AUTO_LOCK_TIMEOUT,
  DEFAULT_CLIPBOARD_CLEAR_TIMEOUT,
} from '../../shared/constants';

/** True when the system has been idle at least `timeoutMinutes` (0 disables auto-lock). */
export function shouldIdleLock(idleSeconds: number, timeoutMinutes: number): boolean {
  const thresholdSeconds = timeoutMinutes * 60;
  return thresholdSeconds > 0 && idleSeconds >= thresholdSeconds;
}

/**
 * Idle auto-lock is off only for an E2E test profile (#5612): `NEXUS_DISABLE_IDLE_LOCK=1` alone
 * isn't enough. A released build has no such switch (#7478).
 */
export function idleLockDisabled(): boolean {
  return !!testHooks().noIdleLock;
}

class SecurityManager {
  private idleTimer: ReturnType<typeof setInterval> | null = null;
  private clipboardTimer: ReturnType<typeof setTimeout> | null = null;
  private autoLockTimeout: number = DEFAULT_AUTO_LOCK_TIMEOUT; // minutes
  private clipboardClearTimeout: number = DEFAULT_CLIPBOARD_CLEAR_TIMEOUT; // seconds
  private lastClipboardText: string | null = null;
  /** Clears that are still running (the clipboard calls are async). */
  private clearing = 0;
  private clearDone: Promise<void> = Promise.resolve();

  // ---------------------------------------------------------------------------
  // Initialise all security monitoring
  // ---------------------------------------------------------------------------

  init(): void {
    // Power-monitor events: lock vault on system sleep / screen lock
    powerMonitor.on('suspend', () => {
      this.lockVault();
    });

    powerMonitor.on('lock-screen', () => {
      this.lockVault();
    });

    powerMonitor.on('resume', () => {
      this.resetIdleTimer();
    });

    powerMonitor.on('unlock-screen', () => {
      this.resetIdleTimer();
    });

    // Start periodic idle-time checking. E2E runs on unattended machines where the OS idle
    // time is already past the threshold, so tests turn it off with NEXUS_DISABLE_IDLE_LOCK=1.
    if (!idleLockDisabled()) {
      this.startIdleMonitoring();
    }
  }

  // ---------------------------------------------------------------------------
  // Idle monitoring — poll system idle time every 30 seconds
  // ---------------------------------------------------------------------------

  startIdleMonitoring(): void {
    this.stopIdleMonitoring();

    this.idleTimer = setInterval(() => {
      // powerMonitor.getSystemIdleTime() returns seconds of idle time
      const idleSeconds = powerMonitor.getSystemIdleTime();

      if (shouldIdleLock(idleSeconds, this.autoLockTimeout)) {
        this.lockVault();
      }
    }, 30_000); // check every 30 seconds
  }

  resetIdleTimer(): void {
    if (idleLockDisabled()) return;
    // Restarting the monitoring resets the check cycle.
    // The actual idle time comes from the OS so we don't need to
    // track it ourselves — we just ensure the interval is running.
    this.startIdleMonitoring();
  }

  stopIdleMonitoring(): void {
    if (this.idleTimer !== null) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }
  }

  // ---------------------------------------------------------------------------
  // Lock vault — close DB, zero key, notify renderer
  // ---------------------------------------------------------------------------

  /**
   * The system's lock (idle, sleep, screen lock). Every step runs whatever state the vault is
   * in (#7436): after the Lock button the sessions are still running, and during a sync pull
   * the vault is closed for a moment and would be opened again.
   */
  lockVault(): void {
    // 1. Lock the vault engine (closes DB, zeros key buffer)
    vaultEngine.requestLock();
    // A secret we copied doesn't outlive the vault (#5612).
    void this.clearCopiedSecretNow();

    // 2. Disconnect all SSH and SFTP sessions (best-effort; prevents orphaned connections)
    sessionGuard.closeAll();

    // 3. Every window drops the vault's data and shows the lock screen
    for (const win of BrowserWindow.getAllWindows()) {
      try {
        if (!win.isDestroyed()) win.webContents.send(IPC.SECURITY_VAULT_LOCKED);
      } catch {
        // This window is just being closed: its page is already gone
      }
    }
  }

  /**
   * A new page always starts on the lock screen, so the vault behind it must be locked too
   * (#7438): when the page loads again, when its process ends, and when the window is closed
   * (on macOS the app keeps running without one).
   */
  lockWithPage(contents: WebContents): void {
    contents.on('did-start-navigation', (details) => {
      if (details.isMainFrame && !details.isSameDocument) this.lockVault();
    });
    contents.on('render-process-gone', () => this.lockVault());
    contents.on('destroyed', () => this.lockVault());
  }

  // ---------------------------------------------------------------------------
  // Secure clipboard — copy with auto-clear
  // ---------------------------------------------------------------------------

  // Electron 44's main-process clipboard is async (readText/writeText return Promises).
  /** Resolves to false when clipboard history may keep a copy (the marks couldn't be written). */
  async copyToClipboardSecure(text: string): Promise<boolean> {
    // 1. Write the text to the system clipboard, in one step with the marks that keep it out of
    //    clipboard history (#7453)
    const marks = privateMarks(process.platform);
    let marked = Object.keys(marks).length > 0;
    if (marked) {
      try {
        await clipboard.write([new ClipboardItem({ 'text/plain': text, ...marks })]);
      } catch {
        marked = false;
      }
    }
    if (!marked) await clipboard.writeText(text);

    // 2. Remember what we wrote so we can verify before clearing
    this.lastClipboardText = text;

    // 3. Clear any existing clipboard timer
    this.clearClipboardTimer();

    // A timeout of 0 means "don't auto-clear" (same convention as the auto-lock timeout)
    if (this.clipboardClearTimeout <= 0) {
      this.lastClipboardText = null;
      return marked;
    }

    // 4. Set a new timer to clear the clipboard after the configured timeout
    this.clipboardTimer = setTimeout(() => {
      this.clipboardTimer = null;
      const expected = this.lastClipboardText;
      this.lastClipboardText = null;

      // Only clear if the clipboard still contains our text
      // (user may have copied something else in the meantime)
      void (async () => {
        try {
          if ((await clipboard.readText()) === expected) {
            await clipboard.writeText('');
          }
        } catch {
          // Best-effort; clipboard access can occasionally throw on some platforms
        }
      })();
    }, this.clipboardClearTimeout * 1000);
    return marked;
  }

  /** A secret we copied is still waiting to be cleared, or is being cleared right now. */
  hasCopiedSecret(): boolean {
    return this.lastClipboardText !== null || this.clearing > 0;
  }

  /**
   * Clear a secret we copied now, if the clipboard still holds it (#5612): on lock and before
   * quit, so it doesn't stay behind for the rest of its timeout. With auto-clear off ("0") we
   * keep no record of it, and nothing is cleared, as before.
   */
  async clearCopiedSecretNow(): Promise<void> {
    const expected = this.lastClipboardText;
    this.clearClipboardTimer();
    this.lastClipboardText = null;
    if (expected === null) return this.clearDone;
    this.clearing++;
    this.clearDone = (async () => {
      try {
        if ((await clipboard.readText()) === expected) await clipboard.writeText('');
      } catch {
        // Best-effort, as for the timed clear
      } finally {
        this.clearing--;
      }
    })();
    return this.clearDone;
  }

  clearClipboardTimer(): void {
    if (this.clipboardTimer !== null) {
      clearTimeout(this.clipboardTimer);
      this.clipboardTimer = null;
    }
  }

  // ---------------------------------------------------------------------------
  // Settings updates
  // ---------------------------------------------------------------------------

  setAutoLockTimeout(minutes: number): void {
    this.autoLockTimeout = minutes;
    // Restart monitoring with the new threshold
    if (this.idleTimer !== null) {
      this.startIdleMonitoring();
    }
  }

  setClipboardClearTimeout(seconds: number): void {
    this.clipboardClearTimeout = seconds;
  }

  // ---------------------------------------------------------------------------
  // Cleanup — call on app quit
  // ---------------------------------------------------------------------------

  destroy(): void {
    this.stopIdleMonitoring();
    this.clearClipboardTimer();
    this.lastClipboardText = null;
  }
}

export const securityManager = new SecurityManager();
