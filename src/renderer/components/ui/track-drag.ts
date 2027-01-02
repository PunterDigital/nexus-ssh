/** The part of an element that a pointer drag needs (so it can be tested without a DOM). */
export interface DragHandle {
  setPointerCapture(pointerId: number): void;
  addEventListener(type: string, listener: (e: Event) => void): void;
  removeEventListener(type: string, listener: (e: Event) => void): void;
}

// The browser can take the capture away in the middle of a drag, without a pointerup or a
// pointercancel on the handle: when Windows reports a mouse move with no button pressed, for
// example because another window opened or closed over the app (#9211). Without
// lostpointercapture the drag would never end.
const END_EVENTS = ['pointerup', 'pointercancel', 'lostpointercapture'];

/** Follow one pointer from pointerdown on a resize handle until the drag ends. */
export function trackDrag(
  handle: DragHandle,
  pointerId: number,
  onMove: (e: PointerEvent) => void,
  onEnd: () => void
): void {
  const move = (e: Event) => onMove(e as PointerEvent);
  const end = () => {
    handle.removeEventListener('pointermove', move);
    for (const type of END_EVENTS) handle.removeEventListener(type, end);
    onEnd();
  };
  handle.setPointerCapture(pointerId);
  handle.addEventListener('pointermove', move);
  for (const type of END_EVENTS) handle.addEventListener(type, end);
}
