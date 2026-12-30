// Two-console sync's payloads (GET/PUT /api/plugins/wing/sync…). The status and the report are what the
// engine answers (src/plugins/wing/wing-sync.ts declares it returns these very types). The settings
// are written out here and parsed by zod on the server (WingSyncConfigSchema, wing-config.ts):
// test/web/sync-contract.types.ts checks both agree.

import type { ConsoleFailure } from "./console-failure.js";
import type { ConsoleId } from "./console-id.js";

export type SyncScope =
  | "eq" | "dyn" | "gate" | "filters" | "preamp" | "name" | "color" | "icon" | "inserts" | "fader" | "pan" | "mute" | "sends" | "mains";
export type SyncStripKind = "ch" | "aux" | "bus" | "main" | "mtx";
export type SyncDirection = "toSlave" | "toMaster" | "both";
export type SyncStripDirection = SyncDirection | "off";
export type SyncEdge = "A->B" | "B->A";
export type SyncSide = ConsoleId;

export interface WingSyncStrip {
  kind: SyncStripKind;
  a: number;
  b?: number;
  enabled?: boolean;
  direction: "inherit" | SyncStripDirection;
  scopes: "inherit" | SyncScope[];
}

export interface WingSyncConfig {
  enabled: boolean;
  peerHost: string;
  peerOscPort: number;
  master: SyncSide;
  direction: SyncDirection;
  scopes: SyncScope[];
  syncAll: boolean;
  strips: WingSyncStrip[];
}

/**
 * The settings without `enabled`: what the Sync tab's Save sends (the server keeps sync on or off as
 * it is). `enabled` is typed absent so a request's `config.enabled` reads undefined, not an error.
 */
export type WingSyncSettings = Omit<WingSyncConfig, "enabled"> & { enabled?: undefined };

export interface WingSyncStripStatus {
  kind: SyncStripKind;
  a: number;
  b: number;
  direction: SyncStripDirection;
  edges: SyncEdge[];
  scopes: SyncScope[];
  origin: "strip" | "syncAll" | "none";
  /** With `compare`: keys under the strip's scopes that hold the same value on both consoles. */
  inSync?: number;
  outOfSync?: number;
  /** With `compare`: the differing keys (dump names). */
  differing?: string[];
  error?: string;
  /** `error` as a code, when a console could not be asked. */
  failure?: ConsoleFailure;
}

export interface WingSyncLastError {
  at: string;
  message: string;
  /** `message` as a code, when a console could not be asked. */
  failure?: ConsoleFailure;
  edge?: SyncEdge;
  /** "ch 1": the strip by its index on A (`stripLabel`), whichever console the write went to. */
  strip?: string;
  /**
   * Set on an error emitted for a burst: how many more errors (this one the latest) followed the
   * previous emitted one within SYNC_ERROR_COALESCE_MS and were not emitted one by one.
   */
  repeated?: number;
}

export interface WingSyncPausedKey {
  /** "ch 1": the strip by its index on A (`stripLabel`), as in `WingSyncLastError.strip`. */
  strip: string;
  /** Dump key, e.g. "eq.1g". */
  key: string;
  until: string;
}

/**
 * Why `needsResync` is set (WingSyncStatus.resyncReason): the most severe reason since the flag was
 * last cleared, the most recent among equals. From most to least severe:
 * - "console-replaced": another console (or a new connection to it) took one side's place.
 * - "peer-outage": a console was unreachable (heartbeat, peer error) or not attached when a write was due.
 * - "not-compared": sync was just turned on, pointed at another peer, or restarted: nothing compared yet.
 * - "write-failed": a sync write threw, timed out, was refused, or never got an answer.
 * - "paused-key": the loop breaker paused a key (moves of it are dropped while paused).
 * - "conflict": a move was dropped (both consoles moved a key at once, or sync overwrote it first).
 */
export type WingSyncResyncReason = "not-compared" | "peer-outage" | "write-failed" | "conflict" | "paused-key" | "console-replaced";

export type SyncPeerState = "disabled" | "connecting" | "connected" | "error";

export interface WingSyncStatus {
  enabled: boolean;
  master: SyncSide;
  peer: {
    host: string;
    port: number;
    state: SyncPeerState;
    lastActivityAt: string | null;
    error: string | null;
    /** `error` as a code, when it is that console B could not be asked. */
    failure: ConsoleFailure | null;
    /**
     * Console B may differ from what sync carried: it came back after an error, or a write to it
     * failed or was dropped. Cleared like `needsResync`.
     */
    needsResync: boolean;
  };
  /**
   * Either console may hold values sync did not carry: sync was just turned on or pointed at another
   * peer, console A was replaced (host changed), one console came back after being unreachable, a
   * live write failed, timed out or was dropped, a move was dropped as a conflict, or the loop
   * breaker paused a key. Cleared only by a
   * check that verified something: a complete, real initial sync of every synced strip in which at
   * least one strip was OK and none was SKIPPED or failed, or a status compare of at least one
   * strip finding no difference; and never when the settings changed, or another resync reason
   * came up, while that check ran.
   */
  needsResync: boolean;
  /** Why `needsResync` is set (null when it is not): see WingSyncResyncReason. */
  resyncReason: WingSyncResyncReason | null;
  /**
   * Why the saved sync settings could not be used as they are (repaired, sync turned off, at boot).
   * Sticky: not cleared by `resetCounters` or by later errors, only once the sync settings are saved.
   */
  configIssue: string | null;
  /**
   * Why the last panic OFF could not be saved (its write failed, twice): sync is off, in force, but
   * the stored settings still say on, so a restart would turn it back on. Null once a save succeeds
   * (any setting: it saves the settings in force, off), and while nothing is pending.
   */
  offNotSaved: string | null;
  /**
   * A non-blocking remark on the current settings (today: a saved peerHost that is not a well-formed
   * hostname or IP). Sync works as saved; this only says what to look at. Follows the settings.
   */
  configWarning: string | null;
  consoleAttached: boolean;
  peerAttached: boolean;
  counters: WingSyncCounters;
  lastError: WingSyncLastError | null;
  /** Keys the loop breaker paused: not synced either way until `until`. */
  pausedKeys: WingSyncPausedKey[];
  /** Per console, how it answers our writes: for the first hardware test (docs/sync.md). */
  consoles: Record<SyncSide, WingSyncConsoleEcho>;
  strips: WingSyncStripStatus[];
}

export interface WingSyncCounters {
  /** Pushes seen on a synced strip under a synced scope. */
  changesSeen: number;
  /** Bulk-sets sent by live sync. */
  writes: number;
  /** Keys written by live sync. */
  keysWritten: number;
  /** Pushes recognised as the echo of our own write, or as the console's own way of storing it (a reaction). */
  echoesIgnored: number;
  /** Keys not written because the other console already held that value. */
  skippedMatching: number;
  /** Keys dropped because the other console was not attached, or the key was paused by the loop breaker. */
  dropped: number;
  /** Keys moved on both consoles within one debounce window, settled for the master (the slave's move dropped). */
  conflicts: number;
  errors: number;
}

/** What sync has seen one console do with our writes (learned again whenever it is attached). */
export interface WingSyncConsoleEcho {
  /** Seen to push our writes back (an echo, or its own take on one): see the class doc. */
  pushesBack: boolean;
  /** Seen to leave one of our writes unanswered (no push of its key by SYNC_UNANSWERED_MS after its ack). */
  silent: boolean;
  /**
   * The last push taken for the echo of our write: how long after the write's ack it came, or,
   * when it came before the ack (`lastEchoBeforeAck`), how long after the write was sent. Null: none yet.
   */
  lastEchoLagMs: number | null;
  lastEchoBeforeAck: boolean | null;
  /**
   * Taken as down: SYNC_HEARTBEAT_FAILURES_FOR_DOWN heartbeats missed in a row (console B's also sets
   * `peer.state` to "error"). False again at its first answer.
   */
  down: boolean;
}

export interface WingSyncOverview {
  config: WingSyncConfig | null;
  status: WingSyncStatus;
}

export interface WingSyncKeyDiff {
  key: string;
  current: number | string | null;
  next: number | string;
}

export interface WingSyncStripReport {
  kind: SyncStripKind;
  a: number;
  b: number;
  edge: SyncEdge | null;
  scopes: SyncScope[];
  /** Keys of the target strip that differ (dry run) or were written. */
  changed: WingSyncKeyDiff[];
  /** "OK", "DRY RUN", "SKIPPED", "ERROR", or the console's own error ack. */
  status: string;
  error?: string;
  /** `error` as a code, when a console could not be asked. */
  failure?: ConsoleFailure;
  /**
   * The keys of the writes the console refused (`status` is its last refusal), none of them in `changed`: it
   * stops at the one it refuses and says no more, so those before it may be written all the same.
   */
  refused?: string[];
}

export interface WingSyncReport {
  dryRun: boolean;
  ok: boolean;
  totalChanged: number;
  strips: WingSyncStripReport[];
}

export interface WingSyncNowRequest {
  edge?: SyncEdge;
  dryRun?: boolean;
  strips?: { kind: SyncStripKind; a: number }[];
  confirm?: boolean;
}
