import { useEffect, useRef, type PointerEvent } from "react";

/** How long a finger stays put before it counts as a long press: what the systems use. */
export const HOLD_MS = 500;
/** How long after the finger or pen lifts its touch end or its click may come: neither does, the press is over all the same. */
const SETTLE_MS = 300;
/** A finger moving further than this is scrolling or sliding, not holding. */
export const HOLD_SLOP_PX = 8;

/**
 * A press followed from finger down to finger up. "held": the menu is open, the finger still down;
 * "lifted": the finger is up, its touch end yet to come (the tap the browser would make of it is
 * stopped there); a stylus may send none (it is one on iPadOS, not on Windows), only the click, stopped then.
 */
export type HoldState = { phase: "idle" } | { phase: "waiting"; pointerId: number; x: number; y: number } | { phase: "held"; pointerId: number } | { phase: "lifted" };

export type HoldEvent =
  /** `starts`: a finger or pen, the first one down, on something that takes a long press. */
  | {
      type: "down";
      pointerId: number;
      x: number;
      y: number;
      starts: boolean;
      /** Another finger is down already (not the primary one of its kind). */
      second?: boolean;
    }
  | { type: "move"; pointerId: number; x: number; y: number }
  | { type: "up"; pointerId: number }
  /** The browser took the touch over (a scroll), or the system did. */
  | {
      type: "cancel";
      /** Whose; absent: the whole touch. */
      pointerId?: number;
    }
  | { type: "scroll" }
  /** HOLD_MS went by since the press began. */
  | { type: "elapsed" }
  /** The browser's own `contextmenu` (a right-click, the Menu key, or its long press: Android has one, iOS none). */
  | { type: "contextmenu" }
  /** A finger's touch ended; `last`: none is left down. */
  | { type: "touchend"; last: boolean }
  | { type: "click" }
  /** SETTLE_MS went by since the finger lifted. */
  | { type: "settled" };

export const IDLE: HoldState = { phase: "idle" };

/** The next state, whether the menu opens now, and whether the tap that would follow is to be stopped. */
export function holdStep(state: HoldState, event: HoldEvent): { state: HoldState; open?: true; stopTap?: true } {
  switch (event.type) {
    case "down":
      // The menu is open: another finger changes nothing, the first one's lift is still to be stopped.
      if (state.phase === "held" && event.second) {
        return { state };
      }
      // A second finger (`starts` false) ends the press: a pinch, or two faders at once.
      return { state: event.starts ? { phase: "waiting", pointerId: event.pointerId, x: event.x, y: event.y } : IDLE };
    case "move": {
      const moved = state.phase === "waiting" && event.pointerId === state.pointerId && Math.hypot(event.x - state.x, event.y - state.y) > HOLD_SLOP_PX;
      return { state: moved ? IDLE : state };
    }
    case "up":
      if ((state.phase !== "waiting" && state.phase !== "held") || event.pointerId !== state.pointerId) {
        return { state };
      }
      return { state: state.phase === "held" ? { phase: "lifted" } : IDLE };
    case "cancel":
      return { state: state.phase === "held" && event.pointerId !== undefined && event.pointerId !== state.pointerId ? state : IDLE };
    case "scroll":
      return { state: state.phase === "waiting" ? IDLE : state };
    case "elapsed":
      return state.phase === "waiting" ? { state: { phase: "held", pointerId: state.pointerId }, open: true } : { state };
    case "contextmenu":
      if (state.phase === "held") {
        return { state };
      }
      // Once the finger is up, a contextmenu is another gesture (the Menu key, a right-click), though the
      // touch end never came.
      return { state: state.phase === "waiting" ? { phase: "held", pointerId: state.pointerId } : IDLE, open: true };
    case "touchend":
      if (state.phase === "held") {
        // Another finger's, the first one still down: no tap of it either.
        return { state: event.last ? IDLE : state, stopTap: true };
      }
      return state.phase === "lifted" ? { state: IDLE, stopTap: true } : { state: IDLE };
    case "click":
      return state.phase === "lifted" ? { state: IDLE, stopTap: true } : { state };
    case "settled":
      return { state: state.phase === "lifted" ? IDLE : state };
  }
}

/** Controls that a held finger works (a fader) or that act on a tap: never the start of a long press. */
const CONTROLS = "button, input, select, textarea, a, [role=slider]";

export interface LongPressHandlers {
  onPointerDown: (event: PointerEvent<HTMLElement>) => void;
}

/**
 * A long press on an element's own surface (not on its controls), for a menu that a right-click also
 * opens: Safari on iOS sends no `contextmenu`. `handlers` go on the element; its own contextmenu
 * handler asks `browserMenu()` first: `opens` false when the long press has opened the menu already,
 * `held` when a finger still down opened it. Everything after the press begins is followed on the
 * window: a second finger lands anywhere, and the finger may lift off where the element is no longer.
 */
export function useLongPress(onLongPress: (at: { x: number; y: number }) => void): { handlers: LongPressHandlers; browserMenu: () => { opens: boolean; held: boolean } } {
  const state = useRef<HoldState>(IDLE);
  const stopFollowing = useRef<(() => void) | null>(null);
  const callback = useRef(onLongPress);
  callback.current = onLongPress;
  useEffect(() => () => stopFollowing.current?.(), []);

  function send(event: HoldEvent): ReturnType<typeof holdStep> {
    const result = holdStep(state.current, event);
    state.current = result.state;
    if (result.state.phase === "idle") {
      stopFollowing.current?.();
      stopFollowing.current = null;
    }
    if (event.type === "down" && result.state.phase === "waiting") {
      stopFollowing.current?.();
      stopFollowing.current = follow(result.state);
    }
    return result;
  }

  /** The timer and the window's listeners of a press; returns what ends them all. */
  function follow({ pointerId, x, y }: { pointerId: number; x: number; y: number }): () => void {
    const timer = setTimeout(() => {
      if (send({ type: "elapsed" }).open) {
        callback.current({ x, y });
      }
    }, HOLD_MS);
    let settling: ReturnType<typeof setTimeout> | undefined;
    const ended = new AbortController();
    const listen = <K extends keyof WindowEventMap>(type: K, handler: (event: WindowEventMap[K]) => void): void =>
      window.addEventListener(type, handler, { capture: true, passive: false, signal: ended.signal });
    listen("scroll", () => void send({ type: "scroll" }));
    listen("pointerdown", (event) => {
      if (event.pointerId !== pointerId || state.current.phase !== "waiting") {
        send({ type: "down", pointerId: event.pointerId, x: event.clientX, y: event.clientY, starts: false, second: !event.isPrimary });
      }
    });
    listen("pointermove", (event) => void send({ type: "move", pointerId: event.pointerId, x: event.clientX, y: event.clientY }));
    listen("pointerup", (event) => {
      if (send({ type: "up", pointerId: event.pointerId }).state.phase === "lifted") {
        clearTimeout(settling);
        settling = setTimeout(() => void send({ type: "settled" }), SETTLE_MS);
      }
    });
    listen("pointercancel", (event) => void send({ type: "cancel", pointerId: event.pointerId }));
    listen("touchcancel", () => void send({ type: "cancel" }));
    listen("touchmove", (event) => {
      // The menu is open: the finger drifting under it does not scroll the page away.
      if (state.current.phase === "held" && event.cancelable) {
        event.preventDefault();
      }
    });
    listen("touchend", (event) => {
      // The finger lifting off would tap what is now under it: the menu's first item. Not cancelable: no
      // tap follows it (the browser was scrolling).
      if (send({ type: "touchend", last: event.touches.length === 0 }).stopTap && event.cancelable) {
        event.preventDefault();
      }
    });
    listen("click", (event) => {
      // A stylus lifting off without touch events: the same tap, not to be stopped before it is a click.
      if (send({ type: "click" }).stopTap) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    });
    return () => {
      clearTimeout(timer);
      clearTimeout(settling);
      ended.abort();
    };
  }

  return {
    handlers: {
      onPointerDown: (event) => {
        const target = event.target as HTMLElement;
        send({
          type: "down",
          pointerId: event.pointerId,
          x: event.clientX,
          y: event.clientY,
          second: !event.isPrimary,
          // `contains`: a menu drawn in a portal sends its events here through React, though it is elsewhere.
          starts: event.pointerType !== "mouse" && event.isPrimary && event.currentTarget.contains(target) && !target.closest(CONTROLS),
        });
      },
    },
    browserMenu: () => {
      const { open, state: after } = send({ type: "contextmenu" });
      return { opens: open === true, held: after.phase === "held" };
    },
  };
}
