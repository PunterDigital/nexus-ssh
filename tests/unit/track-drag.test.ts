import { describe, expect, it, vi } from 'vitest';
import { trackDrag } from '../../src/renderer/components/ui/track-drag';

class Handle extends EventTarget {
  setPointerCapture = vi.fn();
}

// #9211: a resize drag must end whichever way the pointer is lost.
describe('trackDrag', () => {
  it.each(['pointerup', 'pointercancel', 'lostpointercapture'])(
    'ends once on %s',
    (type) => {
      const handle = new Handle();
      const onMove = vi.fn();
      const onEnd = vi.fn();
      trackDrag(handle, 7, onMove, onEnd);
      expect(handle.setPointerCapture).toHaveBeenCalledWith(7);

      handle.dispatchEvent(new Event('pointermove'));
      expect(onMove).toHaveBeenCalledTimes(1);

      handle.dispatchEvent(new Event(type));
      // The browser sends lostpointercapture after every pointerup.
      handle.dispatchEvent(new Event('lostpointercapture'));
      handle.dispatchEvent(new Event('pointermove'));
      expect(onEnd).toHaveBeenCalledTimes(1);
      expect(onMove).toHaveBeenCalledTimes(1);
    }
  );
});
