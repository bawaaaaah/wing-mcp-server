/** How long after the finger or button lifts its click may still come. */
const SETTLE_MS = 300;

/**
 * Keeps a press from what it lands on: `down`, a pointerdown heard while it goes down (capture), that
 * only closes a menu. Its touch and mouse events do nothing (no fader taken, no pan moved, no text
 * selected, no scroll) and its click neither, until it is over; what no pointer makes (Enter on a
 * button: a click without `detail`) and any later press are left alone. Followed on the window, the
 * menu being gone by the time the rest of the press comes.
 *
 * A touch is only kept from the page when a non-passive `touchstart` listener was there before it
 * began: the caller has one for as long as its menu is open.
 */
export function swallowPress(down: PointerEvent): void {
  const ended = new AbortController();
  const listen = <K extends keyof WindowEventMap>(type: K, handler: (event: WindowEventMap[K]) => void): void =>
    window.addEventListener(type, handler, { capture: true, passive: false, signal: ended.signal });
  const stop = (event: Event): void => {
    if (event.cancelable) {
      event.preventDefault();
    }
    event.stopPropagation();
  };
  down.stopPropagation();
  let touch = down.pointerType !== "mouse";
  let lifted = false;
  listen("pointerdown", () => {
    // The next press, once this one is over: its own.
    if (lifted) {
      ended.abort();
    }
  });
  listen("touchstart", (event) => {
    // The first one is this press's; a finger put down later is not.
    if (touch) {
      touch = false;
      stop(event);
    }
  });
  listen("mousedown", stop);
  listen("mouseup", stop);
  listen("click", (event) => {
    if (event.detail > 0) {
      stop(event);
      ended.abort();
    }
  });
  const over = (event: PointerEvent): void => {
    if (event.pointerId === down.pointerId) {
      lifted = true;
      event.stopPropagation();
      setTimeout(() => ended.abort(), SETTLE_MS);
    }
  };
  listen("pointerup", over);
  listen("pointercancel", over);
}
