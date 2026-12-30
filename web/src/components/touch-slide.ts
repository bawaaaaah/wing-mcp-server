import { useRef, type KeyboardEvent, type PointerEvent } from "react";

/** How far a finger goes, in px, before its direction is told (a tap trembles by less). */
const SLOP = 8;

/** How long after such a finger leaves the slider still hears nothing (what the browser sets as it lifts), in ms. */
const SETTLED_MS = 300;

/**
 * A finger on a slider: not told yet what it wants ("undecided"), sliding it, or scrolling the page
 * ("other": nothing it does is the slider's, until a moment after it has left).
 */
type Finger = { id: number; x: number; y: number; wants: "undecided" | "slide" | "other"; held: number | null };

export interface TouchSlide {
  /** The slider's value as the browser changes it. */
  onValue: (value: number) => void;
  handlers: {
    onPointerDown: (event: PointerEvent) => void;
    onPointerMove: (event: PointerEvent) => void;
    onPointerUp: (event: PointerEvent) => void;
    onLostPointerCapture: (event: PointerEvent) => void;
    onPointerCancel: (event: PointerEvent) => void;
    onKeyDown: (event: KeyboardEvent) => void;
  };
}

/**
 * A slider a page is scrolled over by touch: `onChange` hears a value only once the finger that sets it
 * is seen to be on the slider's business, a move clearly along it or a tap completed. Some browsers set the
 * value where a finger lands, before it is known to be the start of a scroll: a fader brushed by a swipe
 * down the mixer was sent to the console. What is held back is not shown either (the slider is
 * controlled), so a scroll leaves nothing to undo. A mouse, a pen and the keyboard are not held back.
 * The page scrolls by the styles' `touch-action: pan-y`, which also ends such a touch by a pointercancel.
 */
export function useTouchSlide(onChange: (value: number) => void): TouchSlide {
  const finger = useRef<Finger | null>(null);

  const release = (held: number | null): void => {
    finger.current = null;
    if (held !== null) {
      onChange(held);
    }
  };
  /** `at` has left without being the slider's: what changes it later (VoiceOver's own gestures send no touch) is heard. */
  const settle = (at: Finger): void => {
    setTimeout(() => {
      if (finger.current === at) {
        finger.current = null;
      }
    }, SETTLED_MS);
  };
  const drop = (at: Finger): void => {
    at.wants = "other";
    at.held = null;
    settle(at);
  };
  const lifted = (event: PointerEvent): void => {
    const at = mine(event);
    if (at?.wants === "other") {
      settle(at);
    } else if (at) {
      // A tap: what it set, or will (a browser that sets the value at the click that follows).
      release(at.wants === "undecided" ? at.held : null);
    }
  };
  const mine = (event: PointerEvent): Finger | null => (finger.current?.id === event.pointerId ? finger.current : null);

  return {
    onValue: (value) => {
      const at = finger.current;
      if (at === null || at.wants === "slide") {
        onChange(value);
      } else if (at.wants === "undecided") {
        at.held = value;
      }
    },
    handlers: {
      onPointerDown: (event) => {
        if (event.pointerType !== "touch") {
          finger.current = null;
        } else if (event.isPrimary || finger.current === null || finger.current.wants === "other") {
          // A primary touch is the only one down: the finger still held here left without a word (its pointerup
          // lost to a dialog, a page put aside), and would keep the slider deaf to this one.
          finger.current = { id: event.pointerId, x: event.clientX, y: event.clientY, wants: "undecided", held: null };
        }
      },
      onPointerMove: (event) => {
        const at = mine(event);
        if (at?.wants !== "undecided") {
          return;
        }
        const along = Math.abs(event.clientX - at.x);
        const across = Math.abs(event.clientY - at.y);
        if (Math.max(along, across) < SLOP) {
          return;
        }
        at.wants = along > across ? "slide" : "other";
        if (at.wants === "slide" && at.held !== null) {
          onChange(at.held);
        }
      },
      onPointerUp: lifted,
      // Follows every pointerup (nothing is left to do then); alone, it is all that says the finger has gone. Not
      // that it tapped: what it set before it was told is dropped, not sent.
      onLostPointerCapture: (event) => {
        const at = mine(event);
        if (at?.wants === "slide") {
          release(null);
        } else if (at) {
          drop(at);
        }
      },
      onPointerCancel: (event) => {
        const at = mine(event);
        if (at) {
          drop(at);
        }
      },
      onKeyDown: () => {
        finger.current = null;
      },
    },
  };
}
