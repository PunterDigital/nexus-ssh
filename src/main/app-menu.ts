import type { MenuItemConstructorOptions } from 'electron';

/**
 * The app's menu (#7438): Electron's own one without Reload and the developer tools, which only
 * a development build has. The Edit and Window items stay, because on macOS their shortcuts
 * (Copy, Paste, Quit, Minimise) only work through a menu.
 */
export function appMenuTemplate(options: {
  platform: NodeJS.Platform;
  /** An installed build, not one started from the source folder. */
  packaged: boolean;
}): MenuItemConstructorOptions[] {
  const { platform, packaged } = options;
  const developer: MenuItemConstructorOptions[] = packaged
    ? []
    : [
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
      ];
  return [
    ...(platform === 'darwin' ? [{ role: 'appMenu' } as const] : []),
    { role: 'fileMenu' },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        ...developer,
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    { role: 'windowMenu' },
  ];
}
