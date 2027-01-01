// ============================================================
// Nexus SSH Client — SFTP IPC Handlers
// ============================================================

import { app, BrowserWindow, dialog, type WebContents } from 'electron';
import path from 'path';
import { mayReplace } from '../fs/replace-guard';
import { handleSessionCall } from '../security/session-guard';
import { IPC } from '../../shared/constants';
import { sftpManager } from '../sftp/index';
import type { DownloadConflictChoice } from '../../shared/types';

/** Wrap a handler result in a standardised envelope. */
function ok<T>(data: T) {
  return { success: true as const, data };
}

function fail(error: string) {
  return { success: false as const, error };
}

/** Main's own question before a download replaces a file in a folder the user didn't pick (#7465). */
async function askToReplace(sender: WebContents, file: string): Promise<boolean> {
  const options = {
    type: 'warning' as const,
    title: 'Replace files?',
    message: `Replace "${path.basename(file)}" with the downloaded file?`,
    detail: `Folder: ${path.dirname(file)}\n\nIf you choose Replace, Nexus won't ask again for this folder until it quits.`,
    buttons: ['Cancel', 'Replace'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };
  const win = BrowserWindow.fromWebContents(sender);
  const { response } = win ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options);
  return response === 1;
}

export function registerSFTPHandlers(): void {
  // ── SFTP_LIST ───────────────────────────────────────────────
  handleSessionCall(IPC.SFTP_LIST, async (_event, sessionId: string, remotePath: string) => {
    try {
      const entries = await sftpManager.listDirectory(sessionId, remotePath);
      return ok(entries);
    } catch (err: unknown) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  });

  // ── SFTP_UPLOAD ─────────────────────────────────────────────
  handleSessionCall(
    IPC.SFTP_UPLOAD,
    async (_event, sessionId: string, localPath: string, remotePath: string) => {
      try {
        const transferId = await sftpManager.upload(sessionId, localPath, remotePath);
        return ok(transferId);
      } catch (err: unknown) {
        return fail(err instanceof Error ? err.message : String(err));
      }
    },
  );

  // ── SFTP_DOWNLOAD ───────────────────────────────────────────
  handleSessionCall(
    IPC.SFTP_DOWNLOAD,
    async (
      event,
      sessionId: string,
      remotePath: string,
      localDir: string,
      onExists?: DownloadConflictChoice,
    ) => {
      try {
        if (typeof remotePath !== 'string' || typeof localDir !== 'string') {
          return fail('Invalid download request');
        }
        if (onExists !== undefined && onExists !== 'overwrite' && onExists !== 'keep-both') {
          return fail('Invalid download choice');
        }
        const result = await sftpManager.download(sessionId, remotePath, localDir, onExists, (file) =>
          mayReplace(file, app.getPath('home'), (f) => askToReplace(event.sender, f)),
        );
        return ok(result);
      } catch (err: unknown) {
        return fail(err instanceof Error ? err.message : String(err));
      }
    },
  );

  // ── SFTP_MKDIR ──────────────────────────────────────────────
  handleSessionCall(IPC.SFTP_MKDIR, async (_event, sessionId: string, remotePath: string) => {
    try {
      await sftpManager.mkdir(sessionId, remotePath);
      return ok(null);
    } catch (err: unknown) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  });

  // ── SFTP_DELETE ─────────────────────────────────────────────
  handleSessionCall(
    IPC.SFTP_DELETE,
    async (_event, sessionId: string, remotePath: string, isDirectory?: boolean) => {
      try {
        await sftpManager.deleteItem(sessionId, remotePath, isDirectory ?? false);
        return ok(null);
      } catch (err: unknown) {
        return fail(err instanceof Error ? err.message : String(err));
      }
    },
  );

  // ── SFTP_RENAME ─────────────────────────────────────────────
  handleSessionCall(
    IPC.SFTP_RENAME,
    async (_event, sessionId: string, oldPath: string, newPath: string) => {
      try {
        await sftpManager.rename(sessionId, oldPath, newPath);
        return ok(null);
      } catch (err: unknown) {
        return fail(err instanceof Error ? err.message : String(err));
      }
    },
  );

  // ── SFTP_STAT ───────────────────────────────────────────────
  handleSessionCall(IPC.SFTP_STAT, async (_event, sessionId: string, remotePath: string) => {
    try {
      const stat = await sftpManager.stat(sessionId, remotePath);
      return ok(stat);
    } catch (err: unknown) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  });

  // ── SFTP_CHMOD ──────────────────────────────────────────────
  handleSessionCall(
    IPC.SFTP_CHMOD,
    async (_event, sessionId: string, remotePath: string, mode: string) => {
      try {
        // mode comes as a string from the renderer (e.g. "755"), parse to octal number
        const numericMode = parseInt(mode, 8);
        await sftpManager.chmod(sessionId, remotePath, numericMode);
        return ok(null);
      } catch (err: unknown) {
        return fail(err instanceof Error ? err.message : String(err));
      }
    },
  );

  // ── SFTP_TRANSFER_PAUSE ─────────────────────────────────────
  handleSessionCall(IPC.SFTP_TRANSFER_PAUSE, async (_event, transferId: string) => {
    try {
      sftpManager.pauseTransfer(transferId);
      return ok(null);
    } catch (err: unknown) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  });

  // ── SFTP_TRANSFER_RESUME ────────────────────────────────────
  handleSessionCall(IPC.SFTP_TRANSFER_RESUME, async (_event, transferId: string) => {
    try {
      sftpManager.resumeTransfer(transferId);
      return ok(null);
    } catch (err: unknown) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  });

  // ── SFTP_TRANSFER_CANCEL ────────────────────────────────────
  handleSessionCall(IPC.SFTP_TRANSFER_CANCEL, async (_event, transferId: string) => {
    try {
      sftpManager.cancelTransfer(transferId);
      return ok(null);
    } catch (err: unknown) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  });
}
