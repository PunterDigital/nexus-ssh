import { describe, expect, it } from 'vitest';
import { appMenuTemplate } from '../../src/main/app-menu';

/** Every role in the menu, submenus included. */
function roles(options: Parameters<typeof appMenuTemplate>[0]): string[] {
  return appMenuTemplate(options).flatMap((item) => [
    ...(item.role ? [item.role] : []),
    ...(Array.isArray(item.submenu) ? item.submenu.flatMap((s) => (s.role ? [s.role] : [])) : []),
  ]);
}

describe('app menu (#7438)', () => {
  const developer = ['reload', 'forceReload', 'toggleDevTools'];

  it('has no reload and no developer tools in an installed build', () => {
    for (const platform of ['darwin', 'win32'] as const) {
      const found = roles({ platform, packaged: true });
      for (const role of [...developer, 'viewMenu']) expect(found).not.toContain(role);
      expect(found).toEqual(expect.arrayContaining(['fileMenu', 'editMenu', 'windowMenu']));
    }
    expect(roles({ platform: 'darwin', packaged: true })).toContain('appMenu');
  });

  it('keeps them in development', () => {
    expect(roles({ platform: 'win32', packaged: false })).toEqual(expect.arrayContaining(developer));
  });
});
