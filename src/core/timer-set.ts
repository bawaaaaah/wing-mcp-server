/**
 * The timers and intervals one object owns, so its stop() clears them all in one call instead of
 * keeping a field (or a set) per timer by hand. Every timer is unref'd: a pending heartbeat or retry
 * never keeps the process alive on its own (the sockets that need them do). A timeout leaves the set
 * when it fires, before its callback runs; an interval stays until cleared.
 *
 * Meant for timers whose lifecycle is plain start/stop; one keyed by something (a strip, a path) is
 * better kept in its own map.
 */
export class TimerSet implements Disposable {
  private readonly live = new Set<NodeJS.Timeout>();

  /** Runs `fn` once after `ms`, unless cleared first. */
  timeout(fn: () => void, ms: number): NodeJS.Timeout {
    const timer = setTimeout(() => {
      this.live.delete(timer);
      fn();
    }, ms);
    return this.own(timer);
  }

  /** Runs `fn` every `ms` until cleared. */
  interval(fn: () => void, ms: number): NodeJS.Timeout {
    return this.own(setInterval(fn, ms));
  }

  /** Clears one timer of this set (a timeout or an interval); nothing for null, or one already gone. */
  clear(timer: NodeJS.Timeout | null | undefined): void {
    if (!timer) {
      return;
    }
    clearTimeout(timer);
    this.live.delete(timer);
  }

  /** Clears every timer of this set (the owner's stop()). The set can be used again afterwards. */
  clearAll(): void {
    for (const timer of this.live) {
      clearTimeout(timer);
    }
    this.live.clear();
  }

  /** clearAll(), for a set held by `using`. */
  [Symbol.dispose](): void {
    this.clearAll();
  }

  /** Whether `timer` is pending in this set (a timeout not fired yet, an interval not cleared). */
  has(timer: NodeJS.Timeout | null | undefined): boolean {
    return timer !== null && timer !== undefined && this.live.has(timer);
  }

  /** How many timers are pending. */
  get size(): number {
    return this.live.size;
  }

  private own(timer: NodeJS.Timeout): NodeJS.Timeout {
    timer.unref();
    this.live.add(timer);
    return timer;
  }
}
