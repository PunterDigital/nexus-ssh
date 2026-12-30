import React, { useRef, useEffect, useCallback, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import type { TerminalTheme } from '../../../shared/types';
import { useSSHData, useSettingsChanged } from '../../hooks/use-ipc';
import {
  cachedTerminalPrefs,
  isTerminalPrefKey,
  readTerminalPref,
  readTerminalPrefs,
  setCachedTerminalPrefs,
  toXtermOptions,
  type TerminalPrefs,
} from '../../lib/terminal-options';
import { installCanvasFontFix } from '../../lib/canvas-font-fix';
import { createResizeSender, type ResizeSender } from '../../lib/resize-sender';
import { preparePaste } from '../../lib/terminal-paste';
import { PasteConfirmDialog } from './PasteConfirmDialog';

// ============================================================
// TerminalInstance — wraps a single xterm.js Terminal
// ============================================================

export interface TerminalInstanceProps {
  sessionId: string;
  isActive: boolean;
  theme: TerminalTheme;
}

function terminalThemeToXterm(theme: TerminalTheme): Record<string, string> {
  return {
    foreground: theme.foreground,
    background: theme.background,
    cursor: theme.cursor,
    cursorAccent: theme.cursorAccent,
    selectionBackground: theme.selection,
    black: theme.black,
    red: theme.red,
    green: theme.green,
    yellow: theme.yellow,
    blue: theme.blue,
    magenta: theme.magenta,
    cyan: theme.cyan,
    white: theme.white,
    brightBlack: theme.brightBlack,
    brightRed: theme.brightRed,
    brightGreen: theme.brightGreen,
    brightYellow: theme.brightYellow,
    brightBlue: theme.brightBlue,
    brightMagenta: theme.brightMagenta,
    brightCyan: theme.brightCyan,
    brightWhite: theme.brightWhite,
  };
}

export const TerminalInstance: React.FC<TerminalInstanceProps> = ({
  sessionId,
  isActive,
  theme,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const resizeObserverRef = useRef<ResizeObserver | null>(null);
  // One ssh:resize per 100 ms at most while the window is dragged (#5663).
  const resizeSenderRef = useRef<ResizeSender | null>(null);
  // Text with line breaks waiting for a yes, because the shell would run it at once (#7452).
  const [pendingPaste, setPendingPaste] = useState<string | null>(null);

  // Apply terminal settings to the open terminal and refit: a new font size changes cols/rows.
  const applyPrefs = useCallback(
    (prefs: TerminalPrefs) => {
      const terminal = terminalRef.current;
      if (!terminal) return;
      const next = toXtermOptions(prefs);
      for (const key of Object.keys(next) as Array<keyof typeof next>) {
        if (terminal.options[key] !== next[key]) terminal.options[key] = next[key] as never;
      }
      try {
        fitAddonRef.current?.fit();
        resizeSenderRef.current?.flush(terminal.cols, terminal.rows);
      } catch {
        // hidden tab: it refits when it becomes active
      }
    },
    [],
  );

  const handleSettingChanged = useCallback(
    (key: string, value: unknown) => {
      if (!isTerminalPrefKey(key)) return;
      const prefs = { ...cachedTerminalPrefs(), [key]: readTerminalPref(key, value) };
      setCachedTerminalPrefs(prefs);
      applyPrefs(prefs);
    },
    [applyPrefs],
  );

  useSettingsChanged(handleSettingChanged);

  // Initialize xterm.js on mount
  useEffect(() => {
    if (!containerRef.current) return;

    // Settings → Terminal (#2662): start with the last values read, then load the current ones.
    const prefs = cachedTerminalPrefs();
    const terminal = new Terminal({
      ...toXtermOptions(prefs),
      allowProposedApi: true,
      theme: terminalThemeToXterm(theme),
    });

    const fitAddon = new FitAddon();
    terminal.loadAddon(fitAddon);

    // Web links addon — clickable URLs
    terminal.loadAddon(new WebLinksAddon());

    // Unicode11 for wider character support
    const unicode11 = new Unicode11Addon();
    terminal.loadAddon(unicode11);
    terminal.unicode.activeVersion = '11';

    // Open the terminal in the container
    terminal.open(containerRef.current);

    // WebGL renderer when GPU acceleration is on; otherwise (or if it fails) xterm's DOM renderer.
    // The addon is its own chunk, loaded only when it is wanted (#2357).
    if (prefs.gpuAcceleration) {
      void import('@xterm/addon-webgl').then(({ WebglAddon }) => {
        // The terminal was disposed (view switch, tab closed) before the chunk arrived.
        if (terminalRef.current !== terminal) return;
        try {
          installCanvasFontFix(); // #5004: the addon's glyph font starts with a space
          const webgl = new WebglAddon();
          webgl.onContextLoss(() => {
            webgl.dispose();
          });
          terminal.loadAddon(webgl);
        } catch {
          // WebGL not available — xterm keeps its DOM renderer
        }
      });
    }

    // Initial fit
    try {
      fitAddon.fit();
    } catch {
      // Container may not have dimensions yet
    }

    terminalRef.current = terminal;
    fitAddonRef.current = fitAddon;
    resizeSenderRef.current = createResizeSender((cols, rows) =>
      window.nexus.ssh.resize(sessionId, cols, rows),
    );

    let disposed = false;
    window.nexus.settings
      .getAll()
      .then((all: unknown) => {
        const current = readTerminalPrefs(all as Record<string, unknown>);
        setCachedTerminalPrefs(current);
        if (!disposed) applyPrefs(current);
      })
      .catch(() => {
        // Vault locked meanwhile: keep what the terminal has
      });

    // User keystrokes -> backend
    const dataDisposable = terminal.onData((data) => {
      window.nexus.ssh.write(sessionId, data);
    });

    // Every paste goes through here (#7452): control characters are removed, and text the shell
    // would run at once is shown first.
    const container = containerRef.current;
    const pasteText = (raw: string) => {
      const { text, needsConfirmation } = preparePaste(raw, terminal.modes.bracketedPasteMode);
      if (!text) return;
      if (needsConfirmation) setPendingPaste(text);
      else terminal.paste(text);
    };

    // Keyboard and menu paste: taken in the capture phase, before xterm's own paste listeners.
    const handlePaste = (e: ClipboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      pasteText(e.clipboardData?.getData('text/plain') ?? '');
    };
    container.addEventListener('paste', handlePaste, true);

    // Right-click to paste clipboard contents
    const handleContextMenu = async (e: MouseEvent) => {
      e.preventDefault();
      // If there's a selection in the terminal, copy it; otherwise paste.
      const selection = terminal.getSelection();
      if (selection) {
        try {
          await navigator.clipboard.writeText(selection);
          terminal.clearSelection();
        } catch {
          // Clipboard write failed — ignore
        }
        return;
      }
      try {
        const text = await navigator.clipboard.readText();
        if (!disposed) pasteText(text);
      } catch {
        // Clipboard read failed — ignore (permissions, no content, etc.)
      }
    };
    container.addEventListener('contextmenu', handleContextMenu);

    // ResizeObserver for auto-fit
    const observer = new ResizeObserver(() => {
      if (!fitAddonRef.current) return;
      // Hidden (another tab or view): nothing to fit to. It refits when it shows again.
      if (container.offsetWidth === 0 || container.offsetHeight === 0) return;
      try {
        fitAddonRef.current.fit();
        resizeSenderRef.current?.request(terminal.cols, terminal.rows);
      } catch {
        // ignore fit errors during transitions
      }
    });
    observer.observe(containerRef.current);
    resizeObserverRef.current = observer;

    return () => {
      disposed = true;
      container.removeEventListener('contextmenu', handleContextMenu);
      container.removeEventListener('paste', handlePaste, true);
      setPendingPaste(null);
      dataDisposable.dispose();
      observer.disconnect();
      resizeSenderRef.current?.dispose();
      resizeSenderRef.current = null;
      terminal.dispose();
      terminalRef.current = null;
      fitAddonRef.current = null;
      resizeObserverRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  // Backend output -> terminal
  const handleSSHData = useCallback((data: string) => {
    terminalRef.current?.write(data);
  }, []);

  // A close is handled app-wide (terminal-store.handleSessionClosed); main writes the
  // "Connection closed / lost / Reconnected" lines into the output stream itself (#4322).
  useSSHData(sessionId, handleSSHData);

  // Signal the main process that the xterm is ready to receive data.
  // This flushes any PTY output that arrived before the terminal mounted
  // (e.g. the MOTD and shell prompt).
  useEffect(() => {
    if (!sessionId) return;
    let cancelled = false;
    window.nexus.ssh.markReady(sessionId).then((buffered: string) => {
      if (cancelled) return;
      if (buffered) {
        terminalRef.current?.write(buffered);
      }
    }).catch(() => {
      // Session may no longer exist — ignore
    });
    return () => { cancelled = true; };
  }, [sessionId]);

  // Update theme when it changes
  useEffect(() => {
    if (terminalRef.current) {
      terminalRef.current.options.theme = terminalThemeToXterm(theme);
    }
  }, [theme]);

  // Handle visibility and fit when becoming active
  useEffect(() => {
    if (isActive && fitAddonRef.current && terminalRef.current) {
      // Small delay to let the container become visible before fitting
      const raf = requestAnimationFrame(() => {
        try {
          fitAddonRef.current?.fit();
          const { cols, rows } = terminalRef.current!;
          resizeSenderRef.current?.flush(cols, rows);
        } catch {
          // ignore
        }
        terminalRef.current?.focus();
      });
      return () => cancelAnimationFrame(raf);
    }
  }, [isActive, sessionId]);

  return (
    <>
      <div
        ref={containerRef}
        className="h-full w-full"
        style={{ display: isActive ? 'block' : 'none' }}
      />
      <PasteConfirmDialog
        text={pendingPaste}
        onCancel={() => setPendingPaste(null)}
        onPaste={() => {
          if (pendingPaste !== null) terminalRef.current?.paste(pendingPaste);
          setPendingPaste(null);
          terminalRef.current?.focus();
        }}
      />
    </>
  );
};
