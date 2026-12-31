// Minutes of the server's life in a moment: setTimeout, setInterval, Date and performance.now() on one
// clock the test moves, the real sockets (loopback) served between its steps. What goes over them takes no time
// on that clock: no jitter, no packet late or lost is played but those a test makes itself (its console's latency).

import { mock } from "node:test";

/** The clock's step: fine enough for an order kept among what is a few tens of ms apart. */
const STEP_MS = 5;
/** The turns of the event loop a request and its reply on the loopback take, with some to spare. */
const TURNS_PER_STEP = 5;

/** The event loop turns once: sockets are served, no time passes. */
const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

export class VirtualClock implements Disposable {
  private elapsed = 0;

  constructor() {
    mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.now() });
    performance.now = () => this.elapsed;
  }

  /** Since the clock was made. */
  get now(): number {
    return this.elapsed;
  }

  /** `ms` go by, what they make happen included. */
  async pass(ms: number): Promise<void> {
    for (const until = this.elapsed + ms; this.elapsed < until; ) {
      this.elapsed += STEP_MS;
      mock.timers.tick(STEP_MS);
      for (let i = 0; i < TURNS_PER_STEP; i += 1) {
        await turn();
      }
    }
  }

  /** How long `check` takes to hold, `atMost` ms (Infinity: it did not). */
  async until(check: () => boolean, atMost: number): Promise<number> {
    const from = this.elapsed;
    while (!check()) {
      if (this.elapsed - from >= atMost) {
        return Infinity;
      }
      await this.pass(STEP_MS);
    }
    return this.elapsed - from;
  }

  /** `work` done while the clock runs. */
  async during<T>(work: Promise<T>): Promise<T> {
    let done = false;
    const watched = work.finally(() => (done = true));
    // Thrown by the await below, not unhandled meanwhile.
    watched.catch(() => undefined);
    while (!done) {
      await this.pass(STEP_MS);
    }
    return watched;
  }

  [Symbol.dispose](): void {
    // The prototype's own again.
    Reflect.deleteProperty(performance, "now");
    mock.timers.reset();
  }
}
