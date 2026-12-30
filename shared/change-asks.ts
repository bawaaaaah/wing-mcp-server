/**
 * What a change would do live, as show mode asks about it: answered by a dry run (`asks`), whatever
 * show mode is, so the dashboard asks one question, with all of it in, before anything is saved.
 */
export interface ChangeAsks {
  /** Whether a save of it needs `confirm: true` when there are reasons: show mode is on (or turned on by it). */
  readonly showMode: boolean;
  /** The reasons a 403 would list; empty: nothing to ask about. */
  readonly reasons: readonly string[];
  /** How many connected devices it cuts off, where it stops or restarts a listener (a 403's `devices`). */
  readonly devices?: number;
}
