/**
 * One thing a question told the operator a change does, as the server names it for itself: sent back with the
 * yes (`confirmedAsks`), so that what the change does by then is compared with what was told, and only what is
 * new is asked about. Opaque to a client: compared as it is, never shown nor read.
 */
export interface ToldAsk {
  readonly ask: string;
  /** How many connected devices it does it to, where that is told: more of them by then is new. */
  readonly devices?: number | undefined;
}

/** What the operator's yes was given for, as sent with `confirm: true`: each compared with what the change does by then; undefined: not said. */
export interface Confirmation {
  readonly confirm?: boolean | undefined;
  /** How many connected devices they were told are cut off (a 403's `devices`). */
  readonly confirmedDevices?: number | undefined;
  readonly confirmedAsks?: readonly ToldAsk[] | undefined;
}

/**
 * Why a change already confirmed is refused with a 403 again (its `code`): the settings it depends on changed while it
 * waited to be saved; or it does something the yes was not given for, or to more connected devices; or it does what
 * was told, to no more devices, but from another state than the one it was told for (another client changed what the
 * same words stand for: where a console is, who a profile matches...).
 */
export type AskedAgain = "changed_meanwhile" | "more_than_confirmed" | "other_state";

/** How many connected devices a change sends to each console. */
export type MovingDevices = Readonly<Record<"A" | "B", number>>;

/**
 * What a change would do live, as show mode asks about it: answered by a dry run (`asks`), whatever
 * show mode is, so the dashboard asks one question, with all of it in, before anything is saved.
 */
export interface ChangeAsks {
  /** Whether a save of it needs `confirm: true` when there are reasons: show mode is on (or turned on by it). */
  readonly showMode: boolean;
  /** The reasons a 403 would list; empty: nothing to ask about. */
  readonly reasons: readonly string[];
  /**
   * How many connected devices it cuts off, those sent to the other console (`moving`) included: never fewer (a 403's
   * `devices`). Absent: it stops or restarts no listener, moves no console and sends nobody elsewhere.
   */
  readonly devices?: number;
  /** The connected devices that go to the other console, by the one they go to; absent when none does. */
  readonly moving?: MovingDevices;
  /** The same reasons for the server to recognise: a yes to them is sent as `confirm: true` with these as `confirmedAsks`. */
  readonly told: readonly ToldAsk[];
}
