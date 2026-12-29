import { useEffect, useRef, type PointerEvent, type TouchEvent } from "react";

/** How long a finger stays put before it counts as a long press: what the systems use. */
export const HOLD_MS = 500;
/** A finger moving further than this is scrolling or sliding, not holding. */
export const HOLD_SLOP_PX = 8;

/**
 * A press followed from finger down to finger up. `held` lasts until the touch ends, so that the tap
 * the browser would make of it can be stopped.
 */
export type HoldState = { phase: "idle" } | { phase: "waiting"; pointerId: number; x: number; y: number } | { phase: "held" };

export type HoldEvent =
  /** `starts`: a finger or pen, the first one down, on something that takes a long press. */
  | { type: "down"; pointerId: number; x: number; y: number; starts: boolean }
  | { type: "move"; pointerId: number; x: number; y: number }
  | { type: "up"; pointerId: number }
  | { type: "cancel"; pointerId: number }
  | { type: "scroll" }
  /** HOLD_MS went by since the press began. */
  | { type: "elapsed" }
  /** The browser's own `contextmenu` (a right-click, or its long press: Android has one, iOS none). */
  | { type: "contextmenu" }
  | { type: "touchend" };

export const IDLE: HoldState = { phase: "idle" };

/** The next state, whether the menu opens now, and whether the tap that would follow is to be stopped. */
export function holdStep(state: HoldState, event: HoldEvent): { state: HoldState; open?: true; stopTap?: true } {
  switch (event.type) {
    case "down":
      // A second finger (`starts` false) ends the press: a pinch, or two faders at once.
      return { state: event.starts ? { phase: "waiting", pointerId: event.pointerId, x: event.x, y: event.y } : IDLE };
    case "move": {
      const moved = state.phase === "waiting" && event.pointerId === state.pointerId && Math.hypot(event.x - state.x, event.y - state.y) > HOLD_SLOP_PX;
      return { state: moved ? IDLE : state };
    }
    case "up":
      return { state: state.phase === "waiting" && event.pointerId === state.pointerId ? IDLE : state };
    case "cancel":
      return { state: IDLE };
    case "scroll":
      return { state: state.phase === "waiting" ? IDLE : state };
    case "elapsed":
      return state.phase === "waiting" ? { state: { phase: "held" }, open: true } : { state };
    case "contextmenu":
      if (state.phase === "held") {
        return { state };
      }
      return { state: state.phase === "waiting" ? { phase: "held" } : state, open: true };
    case "touchend":
      return state.phase === "held" ? { state: IDLE, stopTap: true } : { state: IDLE };
  }
}

/** Controls that a held finger works (a fader) or that act on a tap: never the start of a long press. */
const CONTROLS = "button, input, select, textarea, a, [role=slider]";

export interface LongPressHandlers {
  onPointerDown: (event: PointerEvent<HTMLElement>) => void;
  onPointerMove: (event: PointerEvent<HTMLElement>) => void;
  onPointerUp: (event: PointerEvent<HTMLElement>) => void;
  onPointerCancel: (event: PointerEvent<HTMLElement>) => void;
  onTouchEnd: (event: TouchEvent<HTMLElement>) => void;
}

/**
 * A long press on an element's own surface (not on its controls), for a menu that a right-click also
 * opens: Safari on iOS sends no `contextmenu`. `handlers` go on the element; its own contextmenu
 * handler asks `browserMenu()` first: false when the long press has opened the menu already.
 */
export function useLongPress(onLongPress: (at: { x: number; y: number }) => void): { handlers: LongPressHandlers; browserMenu: () => boolean } {
  const state = useRef<HoldState>(IDLE);
  const stopWaiting = useRef<(() => void) | null>(null);
  const callback = useRef(onLongPress);
  callback.current = onLongPress;
  useEffect(() => () => stopWaiting.current?.(), []);

  function send(event: HoldEvent): ReturnType<typeof holdStep> {
    const before = state.current;
    const result = holdStep(before, event);
    state.current = result.state;
    if (result.state !== before) {
      stopWaiting.current?.();
      stopWaiting.current = null;
      if (result.state.phase === "waiting") {
        stopWaiting.current = wait(result.state);
      }
    }
    return result;
  }

  /** The timer and the scroll listener of a press being waited on; returns what ends both. */
  function wait(at: { x: number; y: number }): () => void {
    const { x, y } = at;
    const timer = setTimeout(() => {
      if (send({ type: "elapsed" }).open) {
        callback.current({ x, y });
      }
    }, HOLD_MS);
    const onScroll = () => void send({ type: "scroll" });
    window.addEventListener("scroll", onScroll, true);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("scroll", onScroll, true);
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
          // `contains`: a menu drawn in a portal sends its events here through React, though it is elsewhere.
          starts: event.pointerType !== "mouse" && event.isPrimary && event.currentTarget.contains(target) && !target.closest(CONTROLS),
        });
      },
      onPointerMove: (event) => void send({ type: "move", pointerId: event.pointerId, x: event.clientX, y: event.clientY }),
      onPointerUp: (event) => void send({ type: "up", pointerId: event.pointerId }),
      onPointerCancel: (event) => void send({ type: "cancel", pointerId: event.pointerId }),
      onTouchEnd: (event) => {
        // The finger lifting off would tap what is now under it: the menu's first item.
        if (send({ type: "touchend" }).stopTap) {
          event.preventDefault();
        }
      },
    },
    browserMenu: () => send({ type: "contextmenu" }).open === true,
  };
}
