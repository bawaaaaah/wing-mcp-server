import { neverSent } from "./wing-errors.js";

/** The heartbeats in a row never sent that count as the console silent. */
const UNSENT_IN_DOUBT = 3;

/**
 * Which failed heartbeats of one OSC client say its console is silent.
 *
 * One never sent (this server's queue full, or waited in too long) says this server is busy, not that the
 * console went away: counted, the next one answered would drop the state cache, and every right read from the
 * console, for nothing. But a console gone while others keep asking makes the queue pile up just the same, each
 * request a second to time out: no heartbeat is ever sent then, and the outage never seen. So the third in a row
 * counts, and those after it. The price, taken knowingly: a queue that does not move on for some twenty seconds
 * with the console there has everything read again once; and an outage under that load is seen in some thirty
 * seconds rather than ten.
 */
export class HeartbeatFailures {
  private unsent = 0;

  /** A heartbeat was answered, or its client replaced. */
  reset(): void {
    this.unsent = 0;
  }

  /** Whether a heartbeat that failed with `err` is one the console missed. */
  isMiss(err: unknown): boolean {
    this.unsent = neverSent(err) ? this.unsent + 1 : 0;
    return !neverSent(err) || this.unsent >= UNSENT_IN_DOUBT;
  }
}
