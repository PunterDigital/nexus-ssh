import { useMemo } from 'react';
import { useTerminalStore } from '../../stores/terminal-store';
import type { SnippetContext } from './variables';

/** The terminal a snippet runs in: the active session, if it is a connected terminal tab. */
export interface SnippetTarget {
  sessionId: string;
  label: string;
  hostname: string;
  context: SnippetContext;
}

/**
 * The active session counts only when its tab is a terminal and it is connected: an SFTP tab's
 * session has no shell, and a session that is still connecting (or dropped) can't take input.
 * Everything shown is the session's own address: its host may point elsewhere by now (#7496).
 */
export function useSnippetTarget(): SnippetTarget | null {
  const activeSessionId = useTerminalStore((s) => s.activeSessionId);
  const sessions = useTerminalStore((s) => s.sessions);
  const tabs = useTerminalStore((s) => s.tabs);

  return useMemo(() => {
    if (!activeSessionId) return null;
    const session = sessions.find((s) => s.id === activeSessionId);
    if (!session?.connected) return null;
    if (!tabs.some((t) => t.sessionId === activeSessionId && t.type === 'terminal')) return null;
    return {
      sessionId: session.id,
      label: session.label,
      hostname: session.hostname ?? '',
      context: {
        hostname: session.hostname,
        username: session.username || undefined,
        port: session.port,
      },
    };
  }, [activeSessionId, sessions, tabs]);
}
