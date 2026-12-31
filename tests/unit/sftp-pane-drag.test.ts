import { beforeEach, describe, expect, it } from 'vitest';
import { useSFTPStore } from '../../src/renderer/stores/sftp-store';

// #7466: a drop between the file panes uses the paths the app remembered, not the drag data.
describe('drag between the file panes', () => {
  const store = () => useSFTPStore.getState();
  beforeEach(() => store().reset());

  it('hands out the paths once, for the id of the current drag', () => {
    const id = store().startPaneDrag('local', ['/home/me/a.txt', '/home/me/b.txt']);
    expect(id).not.toContain('a.txt');
    expect(store().takePaneDrag('local', id)).toEqual(['/home/me/a.txt', '/home/me/b.txt']);
    expect(store().takePaneDrag('local', id)).toEqual([]);
  });

  it('gives nothing for another id, another side or a path list', () => {
    const id = store().startPaneDrag('local', ['/home/me/a.txt']);
    expect(store().takePaneDrag('local', '')).toEqual([]);
    expect(store().takePaneDrag('local', '["/home/me/other.txt"]')).toEqual([]);
    expect(store().takePaneDrag('remote', id)).toEqual([]);
    expect(store().takePaneDrag('local', id)).toEqual(['/home/me/a.txt']);
  });

  it('gives nothing when no drag is under way', () => {
    expect(store().takePaneDrag('local', '')).toEqual([]);
    const first = store().startPaneDrag('remote', ['/srv/a']);
    const second = store().startPaneDrag('remote', ['/srv/b']);
    expect(second).not.toBe(first);
    expect(store().takePaneDrag('remote', first)).toEqual([]);
    store().endPaneDrag();
    expect(store().takePaneDrag('remote', second)).toEqual([]);
  });
});
