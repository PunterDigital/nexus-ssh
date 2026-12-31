import { create } from 'zustand';
import type { NexusTheme } from '../../shared/types';
import { draculaTheme, applyTheme, getThemeById } from '../styles/themes';
import { SIDEBAR_DEFAULT_WIDTH, clampSidebarWidth } from '../components/shell/layout';

// ============================================================
// UI Store — manages application UI state
// ============================================================

export type ViewType = 'connections' | 'terminal' | 'sftp' | 'keychain' | 'snippets' | 'settings';

/** A Settings section that something outside Settings links to. */
export type LinkedSettingsSection = 'sync';

export interface ModalState {
  type: string;
  data?: unknown;
}

export interface UIState {
  sidebarWidth: number;
  sidebarCollapsed: boolean;
  currentView: ViewType;
  /** The section Settings opens on (null: its first one). */
  settingsSection: LinkedSettingsSection | null;
  lockScreenVisible: boolean;
  /** "Switch vault" was chosen; SwitchVaultHost confirms (if sessions are open) and switches. */
  vaultSwitchRequested: boolean;
  /** The next lock screen opens on the vault picker, even with one vault (#2363). */
  vaultPickerRequested: boolean;
  theme: NexusTheme;
  modal: ModalState | null;
  commandPaletteOpen: boolean;
  notifications: NotificationItem[];
  /** Why the sync before the last lock failed (#7447); shown until dismissed. */
  lockSyncError: string | null;
}

export interface NotificationItem {
  id: string;
  type: 'info' | 'success' | 'warning' | 'error';
  message: string;
  timestamp: number;
}

export interface UIActions {
  // Sidebar (width and collapsed state are saved in app settings, like the theme)
  toggleSidebar: () => void;
  /** Set the width while dragging; pass persist to save it (on drag end / key press). */
  setSidebarWidth: (width: number, persist?: boolean) => void;
  setSidebarCollapsed: (collapsed: boolean) => void;
  loadPersistedLayout: () => Promise<void>;

  // Views
  setView: (view: ViewType) => void;
  /** Show Settings on one section. */
  openSettings: (section: LinkedSettingsSection) => void;

  // Lock screen
  setLockScreenVisible: (visible: boolean) => void;
  requestVaultSwitch: () => void;
  cancelVaultSwitch: () => void;
  /** Show the lock screen on the vault picker. */
  showVaultPicker: () => void;

  // Modal
  showModal: (type: string, data?: unknown) => void;
  hideModal: () => void;

  // Theme
  setTheme: (theme: NexusTheme) => void;
  setThemeById: (id: string) => void;
  loadPersistedTheme: () => Promise<void>;

  // Command palette
  toggleCommandPalette: () => void;
  setCommandPaletteOpen: (open: boolean) => void;

  // Notifications
  addNotification: (type: NotificationItem['type'], message: string) => void;
  removeNotification: (id: string) => void;
  clearNotifications: () => void;
  setLockSyncError: (error: string | null) => void;

  // Reset
  reset: () => void;
}

let notifIdCounter = 0;

const initialState: UIState = {
  sidebarWidth: SIDEBAR_DEFAULT_WIDTH,
  sidebarCollapsed: false,
  currentView: 'connections',
  settingsSection: null,
  lockScreenVisible: true,
  vaultSwitchRequested: false,
  vaultPickerRequested: false,
  theme: draculaTheme,
  modal: null,
  commandPaletteOpen: false,
  notifications: [],
  lockSyncError: null,
};

export const useUIStore = create<UIState & UIActions>()((set, get) => ({
  ...initialState,

  // ── Sidebar ────────────────────────────────────────────────

  toggleSidebar: () => get().setSidebarCollapsed(!get().sidebarCollapsed),

  setSidebarWidth: (width, persist = false) => {
    const sidebarWidth = clampSidebarWidth(width);
    set({ sidebarWidth });
    if (persist) window.nexus.appSettings.set('sidebarWidth', sidebarWidth).catch(() => {});
  },

  setSidebarCollapsed: (collapsed) => {
    set({ sidebarCollapsed: collapsed });
    window.nexus.appSettings.set('sidebarCollapsed', collapsed).catch(() => {});
  },

  loadPersistedLayout: async () => {
    try {
      const [width, collapsed] = await Promise.all([
        window.nexus.appSettings.get('sidebarWidth'),
        window.nexus.appSettings.get('sidebarCollapsed'),
      ]);
      set({
        sidebarWidth: width == null ? SIDEBAR_DEFAULT_WIDTH : clampSidebarWidth(width),
        sidebarCollapsed: collapsed === true,
      });
    } catch {
      // Ignore: keep the defaults
    }
  },

  // ── Views ──────────────────────────────────────────────────

  setView: (view) => set({ currentView: view, settingsSection: null }),

  openSettings: (section) => set({ currentView: 'settings', settingsSection: section }),

  // ── Lock screen ────────────────────────────────────────────

  // Leaving the lock screen ends a picker request (read by LockScreen without clearing it,
  // so React StrictMode's double-run effects both see it).
  setLockScreenVisible: (visible) =>
    set(visible ? { lockScreenVisible: true } : { lockScreenVisible: false, vaultPickerRequested: false }),

  requestVaultSwitch: () => set({ vaultSwitchRequested: true }),

  cancelVaultSwitch: () => set({ vaultSwitchRequested: false }),

  showVaultPicker: () =>
    set({ vaultSwitchRequested: false, vaultPickerRequested: true, lockScreenVisible: true }),

  // ── Modal ──────────────────────────────────────────────────

  showModal: (type, data) => set({ modal: { type, data } }),

  hideModal: () => set({ modal: null }),

  // ── Theme ──────────────────────────────────────────────────

  setTheme: (theme) => {
    applyTheme(theme);
    set({ theme });
    // Persist to app-level settings (outside the vault) so it's shared
    // across vaults and available before unlock.
    window.nexus.appSettings.set('theme', theme.id).catch(() => {});
  },

  setThemeById: (id) => {
    const theme = getThemeById(id);
    applyTheme(theme);
    set({ theme });
    window.nexus.appSettings.set('theme', id).catch(() => {});
  },

  loadPersistedTheme: async () => {
    try {
      const id = (await window.nexus.appSettings.get('theme')) as string | null;
      if (id) {
        const theme = getThemeById(id);
        applyTheme(theme);
        set({ theme });
      }
    } catch {
      // Ignore — fall back to default theme
    }
  },

  // ── Command palette ────────────────────────────────────────

  toggleCommandPalette: () =>
    set((state) => ({ commandPaletteOpen: !state.commandPaletteOpen })),

  setCommandPaletteOpen: (open) => set({ commandPaletteOpen: open }),

  // ── Notifications ──────────────────────────────────────────

  addNotification: (type, message) => {
    notifIdCounter += 1;
    const notification: NotificationItem = {
      id: `notif-${Date.now()}-${notifIdCounter}`,
      type,
      message,
      timestamp: Date.now(),
    };
    set((state) => ({
      notifications: [...state.notifications, notification],
    }));

    // Auto-remove after 5 seconds
    setTimeout(() => {
      get().removeNotification(notification.id);
    }, 5000);
  },

  removeNotification: (id) =>
    set((state) => ({
      notifications: state.notifications.filter((n) => n.id !== id),
    })),

  clearNotifications: () => set({ notifications: [] }),

  setLockSyncError: (error) => set({ lockSyncError: error }),

  // ── Reset ──────────────────────────────────────────────────

  reset: () => set(initialState),
}));
