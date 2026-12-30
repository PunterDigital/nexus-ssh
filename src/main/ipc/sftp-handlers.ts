// ============================================================
// Nexus SSH Client — SFTP IPC Handlers
// ============================================================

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
      _event,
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
        const result = await sftpManager.download(sessionId, remotePath, localDir, onExists);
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
