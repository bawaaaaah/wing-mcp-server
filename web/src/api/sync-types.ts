// --- Two-console sync ----------------------------------------------------------------------------
// Mirrors WingSyncConfigSchema (wing-config.ts) and WingSyncStatus / WingSyncReport (wing-sync.ts).

export type SyncScope =
  | "eq" | "dyn" | "gate" | "filters" | "preamp" | "name" | "color" | "icon" | "inserts" | "fader" | "pan" | "mute" | "sends" | "mains";
export type SyncStripKind = "ch" | "aux" | "bus" | "main" | "mtx";
export type SyncDirection = "toSlave" | "toMaster" | "both";
export type SyncStripDirection = SyncDirection | "off";
export type SyncEdge = "A->B" | "B->A";
/** The two consoles: "A" (the server's own) and "B" (the sync peer). */
export type ConsoleId = "A" | "B";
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
  inSync?: number;
  outOfSync?: number;
  differing?: string[];
  error?: string;
}

export interface WingSyncLastError {
  at: string;
  message: string;
  edge?: SyncEdge;
  strip?: string;
  /** Errors of a burst coalesced into this one (this is the latest of that many). */
  repeated?: number;
}

export interface WingSyncPausedKey {
  strip: string;
  key: string;
  until: string;
}

/** Why console B may have drifted (what "Needs resync" is about). */
export type WingSyncResyncReason = "not-compared" | "peer-outage" | "write-failed" | "conflict" | "paused-key" | "console-replaced";

export interface WingSyncStatus {
  enabled: boolean;
  master: SyncSide;
  /** Console B may have drifted (it was unreachable while A changed). */
  needsResync: boolean;
  /** Why a resync is needed; null when none. */
  resyncReason: WingSyncResyncReason | null;
  peer: {
    host: string;
    port: number;
    state: "disabled" | "connecting" | "connected" | "error";
    lastActivityAt: string | null;
    error: string | null;
    /** Console B was unreachable while A changed: it may have drifted; run Compare, then Sync now. */
    needsResync: boolean;
  };
  consoleAttached: boolean;
  peerAttached: boolean;
  counters: WingSyncCounters;
  lastError: WingSyncLastError | null;
  /** Why the stored sync settings were repaired and turned off at boot. Sticky until sync is saved. */
  configIssue: string | null;
  /**
   * Why the last panic OFF could not be saved: sync is off in force, but the saved settings still say
   * on (a restart would turn it back on). Null once a save succeeds.
   */
  offNotSaved: string | null;
  /** A non-blocking remark on the saved settings (e.g. a peerHost that is not a well-formed name). */
  configWarning: string | null;
  /** Keys the loop breaker paused (not synced either way until `until`). */
  pausedKeys: WingSyncPausedKey[];
  /** Per console, how it answers sync's writes (for the first hardware test), and whether sync takes it as down. */
  consoles: Record<SyncSide, WingSyncConsoleEcho>;
  strips: WingSyncStripStatus[];
}

/** Live sync's counters since it last started; mirrors WingSyncCounters in wing-sync.ts. */
export interface WingSyncCounters {
  changesSeen: number;
  writes: number;
  keysWritten: number;
  echoesIgnored: number;
  skippedMatching: number;
  dropped: number;
  conflicts: number;
  errors: number;
}

export interface WingSyncConsoleEcho {
  pushesBack: boolean;
  silent: boolean;
  lastEchoLagMs: number | null;
  lastEchoBeforeAck: boolean | null;
  /** Taken as down by sync (heartbeats missed in a row); false again at its first answer. */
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
  changed: WingSyncKeyDiff[];
  status: string;
  error?: string;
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

