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
 * began: the caller has one for as long as its menu is open. One the browser does not let be kept (it
 * lands while the page still scrolls: not cancelable) moves the slider under it by itself: that slider
 * is put back at each move, its events kept from the page.
 *
 * A finger dragged outside the menu to scroll the page only closes the menu: that drag scrolls nothing,
 * the next one does. Accepted: whether a touch will scroll or move a fader is not known when it begins,
 * the only moment it can be kept from the page.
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
  listen("pointerdown", (event) => {
    // The next press, once this one is over: its own. The same pointer down again was lifted without a
    // word (no pointerup nor pointercancel came: let go outside the window, taken by a dialog).
    if (lifted || event.pointerId === down.pointerId) {
      ended.abort();
    }
  });
  // Not followed once the window is left. (Its own blur: heard in capture, the fields' would come too.)
  window.addEventListener("blur", () => ended.abort(), { signal: ended.signal });
  const slider = down.target instanceof HTMLInputElement && down.target.type === "range" ? down.target : null;
  if (slider) {
    const { value } = slider;
    const putBack = (event: Event): void => {
      if (event.target === slider) {
        event.stopPropagation();
        slider.value = value;
      }
    };
    listen("input", putBack);
    listen("change", putBack);
  }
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

/**
 * A press that asks for the menu of what is under it: the right button or, on a Mac, Ctrl+click.
 * Elsewhere Ctrl+click is a click.
 */
export function asksForMenu({ button, ctrlKey }: PointerEvent): boolean {
  return button === 2 || (button === 0 && ctrlKey && /Mac/.test(navigator.userAgent));
}
