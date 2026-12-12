import { EventEmitter } from "node:events";
import { isDeepStrictEqual } from "node:util";
import {
  chunkBySection,
  diffTransfer,
  planTransfer,
  scopeOfKey,
  type KeyDiff,
} from "./wing-channel-copy.js";
import {
  SYNC_STRIP_COUNTS,
  SYNC_STRIP_KINDS,
  type SyncDirection,
  type SyncScope,
  type SyncStripKind,
  type WingSyncConfig,
} from "./wing-config.js";
import { findParamMeta, pathToTemplate } from "./wing-param-catalog.js";
import { parseDumpNumber } from "./wing-value-codec.js";

/**
 * Keeps a second WING (console B) in step with this server's console (A), strip by strip and scope by
 * scope. Everything that decides *what* syncs is pure and exported (`resolveStripSync`,
 * `listSyncedStrips`, `parseStripPath`); `WingSyncEngine` only moves values, through endpoints small
 * enough to fake in a test.
 *
 * Live sync rides on the subscriptions: a change pushed by one console, on a synced strip, under a
 * synced scope, in a direction the strip allows, is written to the same key of the other console's
 * mapped strip. Two things keep that from going wrong:
 * - Coalescing: a knob being dragged pushes dozens of values a second; per target strip, changes
 *   are gathered for `debounceMs` and sent as one bulk-set holding only the latest value per key.
 * - Echo guard: the console we write to pushes our own write back. In "both" that echo would be
 *   written back to its source, whose echo comes back again, and so on. Every value written is
 *   remembered while the write is in flight (however long the console's queue holds it) and for
 *   `echoWindowMs` after its ack; a push matching one of them (within the console's quantization,
 *   see `syncEchoMatches`) is ours, not the operator's, and is dropped. A write is echoed once, so
 *   the entry it matched is consumed, with any older one for the same key (the console pushes in
 *   order): an operator who later sets the same value again is not mistaken for an echo. A push
 *   matching none of them drops the acked ones left for that key (their echo is overdue: lost or
 *   coalesced by the console), so they cannot swallow a later operator move.
 * - Conflicts: in "both", the same key moved on both consoles within one debounce window is settled
 *   for the master: the slave's move is dropped instead of being swapped with the master's.
 * - Loop breaker: a key bouncing between the consoles (more than `loopLimit` reversals within a
 *   second, e.g. two consoles that each store a value a little differently) pauses that strip for
 *   `loopPauseMs`, raises a sync-error and asks for a resync.
 * - Shadows: subscribed with "/*s", a console pushes a fader or mute change twice, on the plain
 *   address and on its "$" shadow (the effective value after DCA and mute groups), which the client
 *   reports as `shadow: true` on the plain path. Only the plain value is the strip's own setting; a
 *   shadow copied across would carry one console's DCA offset into the other's fader, and in "both"
 *   bounce between two consoles whose DCAs differ forever. Shadows are dropped.
 *
 * "Already equal" (a write skipped because the other console holds that value) is decided almost
 * exactly (`syncValuesEqual`, 1e-4 relative); only the echo guard uses the console's quantization.
 * What a console is known to hold is only updated from its pushes and from acked writes: while a
 * write to a key is in flight, no write to that key is skipped.
 */

export type SyncSide = "A" | "B";
export type SyncEdge = "A->B" | "B->A";
export type SyncStripDirection = SyncDirection | "off";

export interface SyncStripRef {
  kind: SyncStripKind;
  /** Index on console A. */
  a: number;
}

export interface ResolvedStripSync {
  kind: SyncStripKind;
  a: number;
  b: number;
  /** Whether anything syncs at all: sync on, strip not disabled, a direction, at least one scope. */
  enabled: boolean;
  direction: SyncStripDirection;
  scopes: SyncScope[];
  /** The direction made concrete for the configured master; empty when `enabled` is false. */
  edges: SyncEdge[];
  /** Where the strip's settings came from: its own entry, `syncAll`, or nowhere (not synced). */
  origin: "strip" | "syncAll" | "none";
}

const other = (side: SyncSide): SyncSide => (side === "A" ? "B" : "A");
const edgeFrom = (side: SyncSide): SyncEdge => (side === "A" ? "A->B" : "B->A");

/** "toSlave" with master A is A->B; with master B, B->A. "both" is both edges, master's first. */
export function edgesFor(direction: SyncStripDirection, master: SyncSide): SyncEdge[] {
  const toSlave = edgeFrom(master);
  const toMaster = edgeFrom(other(master));
  switch (direction) {
    case "toSlave":
      return [toSlave];
    case "toMaster":
      return [toMaster];
    case "both":
      return [toSlave, toMaster];
    default:
      return [];
  }
}

/** Kinds `syncAll` covers: the input strips, which two consoles in a rig share most often. */
const SYNC_ALL_KINDS: readonly SyncStripKind[] = ["ch", "aux"];

/** What actually applies to strip `kind a` of console A once the strip's entry and the globals are merged. */
export function resolveStripSync(sync: WingSyncConfig | undefined, strip: SyncStripRef): ResolvedStripSync {
  const entry = sync?.strips.find((s) => s.kind === strip.kind && s.a === strip.a);
  const inSyncAll = !entry && !!sync?.syncAll && SYNC_ALL_KINDS.includes(strip.kind);
  const origin: ResolvedStripSync["origin"] = entry ? "strip" : inSyncAll ? "syncAll" : "none";
  const direction: SyncStripDirection =
    !entry || entry.direction === "inherit" ? (sync?.direction ?? "toSlave") : entry.direction;
  const scopes: SyncScope[] = [...(!entry || entry.scopes === "inherit" ? (sync?.scopes ?? []) : entry.scopes)];
  const enabled =
    !!sync?.enabled && origin !== "none" && entry?.enabled !== false && direction !== "off" && scopes.length > 0;
  return {
    kind: strip.kind,
    a: strip.a,
    b: entry?.b ?? strip.a,
    enabled,
    direction,
    scopes,
    edges: enabled ? edgesFor(direction, sync?.master ?? "A") : [],
    origin,
  };
}

/**
 * Every strip that syncs, entries first, then the `syncAll` channels/auxes no entry covers. A
 * `syncAll` strip whose index on B is already taken by an entry (ch 3 -> ch 5 listed, so B's ch 5
 * is fed by A's ch 3) is left out: one strip of B has one source.
 */
export function listSyncedStrips(sync: WingSyncConfig | undefined): ResolvedStripSync[] {
  if (!sync?.enabled) return [];
  const out = sync.strips.map((s) => resolveStripSync(sync, { kind: s.kind, a: s.a }));
  if (sync.syncAll) {
    // Every listed strip of A is out of syncAll (that is how `enabled: false` excludes one), but only
    // an entry that actually syncs takes its strip of B away from syncAll's same-index mapping.
    const listedA = new Set(sync.strips.map((s) => `${s.kind}:${s.a}`));
    const usedB = new Set(out.filter((s) => s.enabled).map((s) => `${s.kind}:${s.b}`));
    for (const kind of SYNC_ALL_KINDS) {
      for (let n = 1; n <= SYNC_STRIP_COUNTS[kind]; n++) {
        if (listedA.has(`${kind}:${n}`) || usedB.has(`${kind}:${n}`)) continue;
        out.push(resolveStripSync(sync, { kind, a: n }));
      }
    }
  }
  return out.filter((s) => s.enabled);
}

const STRIP_PATH_RE = new RegExp(`^/(${SYNC_STRIP_KINDS.join("|")})/(\\d+)/(.+)$`);

/** "/ch/12/eq/1g" -> { kind: "ch", index: 12, key: "eq.1g" } (the key as a dump names it). */
export function parseStripPath(path: string): { kind: SyncStripKind; index: number; key: string } | null {
  const m = STRIP_PATH_RE.exec(path);
  if (!m) return null;
  return { kind: m[1] as SyncStripKind, index: Number(m[2]), key: (m[3] as string).replace(/\//g, ".") };
}

export const stripBase = (kind: SyncStripKind, index: number): string => `/${kind}/${index}`;

/**
 * A key worth copying: not a read-only meter/state leaf, nor a remaining "$" shadow (the client
 * strips the "$" of the last segment only), which the console would refuse with NODE NOT FOUND.
 */
function isWritableKey(path: string, key: string): boolean {
  if (key.includes("$")) return false;
  return !findParamMeta(pathToTemplate(path))?.readOnly;
}

/**
 * Sidechain sources name another channel of the same console ("CH.5"): with a != b the reference
 * would point at the wrong strip on the other console (or, swapped, the strip itself), so they only
 * follow when both consoles use the same index.
 */
const SIDECHAIN_SOURCE_KEYS = new Set(["gatesc.src", "dynsc.src"]);

/** Whether dump key `key` of `strip` may be copied between the consoles at all (scopes aside). */
function isSyncableKey(strip: Pick<ResolvedStripSync, "a" | "b">, key: string): boolean {
  return strip.a === strip.b || !SIDECHAIN_SOURCE_KEYS.has(key);
}

/** Relative difference under which two numbers are the same setting (see `syncValuesEqual`). */
const SYNC_EQUAL_EPSILON = 1e-4;

/**
 * Whether two values are the same setting, almost exactly: equal strings, or numbers (dump
 * shorthand like "1k50" or "-oo" read as numbers) within 1e-4 relative (absolute below 1). Decides
 * whether a write can be skipped, and what the status compare and the initial sync call
 * "differing": tight enough that any step an operator can dial is a difference, loose enough that a
 * console storing 0.3 as 0.3001 is not reported (and rewritten) as differing forever.
 * `syncEchoMatches`'s looser tolerance is only for recognising echoes.
 */
export function syncValuesEqual(a: number | string, b: number | string | null | undefined): boolean {
  if (b === null || b === undefined) return false;
  if (a === b) return true;
  const na = parseDumpNumber(a);
  const nb = parseDumpNumber(b);
  if (na !== null && nb !== null) {
    // The 1e-9 slack keeps a difference of exactly the epsilon (0.3 vs 0.3001) from failing on float rounding.
    return na === nb || Math.abs(na - nb) <= SYNC_EQUAL_EPSILON * Math.max(1, Math.abs(na), Math.abs(nb)) * (1 + 1e-9);
  }
  return String(a) === String(b);
}

/**
 * How far a console's echo may be from the value written and still be that write's echo: half a
 * step of what the console stores, no more, so an operator's nearby move is not swallowed.
 * - Faders: 1024 steps over -144..+10 dB in segments (X32/WING taper): about 0.04 dB a step above
 *   -10 dB, 0.08 dB down to -30, 0.23 dB down to -60, then coarser. The floor of 0.06 dB covers the
 *   top segments; below -30 / -60 dB the tolerance widens to a step there.
 * - Other numbers: gains in dB are stored in steps of a few hundredths (the 0.06 floor), frequencies
 *   and Q on a log scale (100 Hz is stored as 100.2, 0.2%): 0.5% relative covers that, against the
 *   2% `valuesMatch` allows for a plain write's read-back.
 * - Integers (mutes, on/off, modes) and strings: exact.
 */
export function syncEchoMatches(sent: number | string, pushed: number | string, path: string): boolean {
  if (String(sent) === String(pushed)) return true;
  const a = parseDumpNumber(sent);
  const b = parseDumpNumber(pushed);
  if (a === null || b === null) return false;
  if (findParamMeta(pathToTemplate(path))?.type === "int") return a === b;
  let tolerance = Math.max(0.06, Math.abs(a) * 5e-3);
  if (path.endsWith("/fdr")) {
    if (a < -60) tolerance = 1.5;
    else if (a < -30) tolerance = 0.25;
  }
  return Math.abs(a - b) <= tolerance;
}

/** One bulk-set per section, a plugin model (`mdl`) first in its chunk: its parameters only exist once it is set. */
export function orderedChunks(assignments: Record<string, number | string>): Record<string, number | string>[] {
  const isModel = (key: string) => key === "mdl" || key.endsWith(".mdl");
  return chunkBySection(assignments).map((chunk) => {
    const keys = Object.keys(chunk);
    return Object.fromEntries([...keys.filter(isModel), ...keys.filter((k) => !isModel(k))].map((k) => [k, chunk[k] as number | string]));
  });
}

export interface WingSyncChange {
  path: string;
  value: number | string;
  /** Pushed on the "$" shadow address (effective value after DCA/mute groups): ignored by sync. */
  shadow?: boolean;
}

export interface WingSyncSubscription {
  on(event: "change", cb: (change: WingSyncChange) => void): void;
  on(event: "renewal-gap", cb: () => void): void;
  off(event: "change", cb: (change: WingSyncChange) => void): void;
  off(event: "renewal-gap", cb: () => void): void;
  close(): void;
}

/** The part of WingOscClient the engine uses, so a test can stand in for a console. */
export interface WingSyncEndpoint {
  dump(path: string): Promise<Record<string, string | number>>;
  bulkSet(
    base: string,
    assignments: Record<string, number | string>,
    /** `journal: false`: not a tool call's write, never journaled (see WingBulkSetOptions). */
    opts?: { verifyText?: boolean; knownPrevious?: Record<string, number | string | null>; journal?: boolean },
  ): Promise<{ ok: boolean; status: string }>;
  subscribe?(): WingSyncSubscription;
  getLastActivityAt?(): number | null;
}

export type SyncPeerState = "disabled" | "connecting" | "connected" | "error";

export interface WingSyncCounters {
  /** Pushes seen on a synced strip under a synced scope. */
  changesSeen: number;
  /** Bulk-sets sent by live sync. */
  writes: number;
  /** Keys written by live sync. */
  keysWritten: number;
  /** Pushes recognised as the echo of our own write. */
  echoesIgnored: number;
  /** Keys not written because the other console already held that value. */
  skippedMatching: number;
  /** Keys dropped because the other console was not attached, or its strip was paused by the loop breaker. */
  dropped: number;
  /** Keys moved on both consoles within one debounce window, settled for the master (the slave's move dropped). */
  conflicts: number;
  errors: number;
}

export interface WingSyncError {
  at: string;
  message: string;
  edge?: SyncEdge;
  strip?: string;
}

export interface WingSyncStripReport {
  kind: SyncStripKind;
  a: number;
  b: number;
  edge: SyncEdge | null;
  scopes: SyncScope[];
  /** Keys of the target strip that differ (dry run) or were written. */
  changed: KeyDiff[];
  /** "OK", "DRY RUN", "SKIPPED", "ERROR", or the console's own error ack. */
  status: string;
  error?: string;
}

export interface WingSyncReport {
  dryRun: boolean;
  ok: boolean;
  totalChanged: number;
  strips: WingSyncStripReport[];
}

export interface WingSyncInitialOptions {
  /** Force one edge. Strips whose direction does not allow it are SKIPPED. Default: the strip's own, master -> slave for "both". */
  edge?: SyncEdge;
  dryRun?: boolean;
  /** Only these strips (by their index on A). Default: every synced strip. */
  strips?: SyncStripRef[];
}

export interface WingSyncStripStatus {
  kind: SyncStripKind;
  a: number;
  b: number;
  direction: SyncStripDirection;
  edges: SyncEdge[];
  scopes: SyncScope[];
  origin: ResolvedStripSync["origin"];
  /** With `compare`: keys under the strip's scopes that hold the same value on both consoles. */
  inSync?: number;
  outOfSync?: number;
  /** With `compare`: the differing keys (dump names). */
  differing?: string[];
  error?: string;
}

export interface WingSyncStatus {
  enabled: boolean;
  master: SyncSide;
  peer: {
    host: string;
    port: number;
    state: SyncPeerState;
    lastActivityAt: string | null;
    error: string | null;
    /**
     * Console B may differ from what sync carried: it came back after an error, or a write to it
     * failed or was dropped. Cleared like `needsResync`.
     */
    needsResync: boolean;
  };
  /**
   * Either console may hold values sync did not carry: one came back after being unreachable, a
   * live write failed or was dropped, or the loop breaker paused a strip. Cleared by a complete,
   * successful (SKIPPED strips allowed), non-dry-run initial sync, or a compare finding no difference.
   */
  needsResync: boolean;
  consoleAttached: boolean;
  peerAttached: boolean;
  counters: WingSyncCounters;
  lastError: WingSyncError | null;
  strips: WingSyncStripStatus[];
}

export interface WingSyncEngineOptions {
  /** How long changes to one strip are gathered before being written. Default 30 ms. */
  debounceMs?: number;
  /** How long, after its ack, a written value is recognised as our own echo. Default 800 ms. */
  echoWindowMs?: number;
  /** Reversals of one key between the consoles within a second past which its strip is paused. Default 6. */
  loopLimit?: number;
  /** How long the loop breaker pauses a strip. Default 3000 ms. */
  loopPauseMs?: number;
  now?: () => number;
}

/** Consecutive failed heartbeats before a console is taken as down (one miss is often just a busy console). */
export const SYNC_HEARTBEAT_FAILURES_FOR_DOWN = 2;

interface Pending {
  /** Target strip. */
  base: string;
  edge: SyncEdge;
  /** "kind:index" of the strip the changes came from, on the source console. */
  sourceKey: string;
  /** "kind:a": the strip by its index on A, whichever way the write goes. */
  stripId: string;
  assignments: Record<string, number | string>;
  /** Per key, the `changeClock` tick of the source change it carries. */
  ticks: Record<string, number>;
  timer?: ReturnType<typeof setTimeout>;
}

interface WrittenValue {
  value: number | string;
  /** When the write was acked; null while it is in flight (never expires then). */
  at: number | null;
}

interface RememberedWrite {
  path: string;
  entry: WrittenValue;
  /** `changeClock` when the write was sent. */
  tick: number;
}

/** Sets `key` last, so a coalesced map keeps the order the changes arrived in. */
function setLast(map: Record<string, number | string>, key: string, value: number | string): void {
  delete map[key];
  map[key] = value;
}

const emptyCounters = (): WingSyncCounters => ({
  changesSeen: 0,
  writes: 0,
  keysWritten: 0,
  echoesIgnored: 0,
  skippedMatching: 0,
  dropped: 0,
  conflicts: 0,
  errors: 0,
});

const clonePending = (e: Pending): Pending => ({
  base: e.base, edge: e.edge, sourceKey: e.sourceKey, stripId: e.stripId, assignments: { ...e.assignments }, ticks: { ...e.ticks },
});


/**
 * Emits "write" ({ edge, base, assignments }) after each live or initial write and "sync-error"
 * (WingSyncError) on a failed one — not "error", which would throw without a listener.
 */
export class WingSyncEngine extends EventEmitter {
  private sync: WingSyncConfig | undefined;
  private byA = new Map<string, ResolvedStripSync>();
  private byB = new Map<string, ResolvedStripSync>();
  private readonly endpoints: Record<SyncSide, WingSyncEndpoint | null> = { A: null, B: null };
  private readonly subscriptions: Partial<Record<SyncSide, { handle: WingSyncSubscription; onChange: (c: WingSyncChange) => void; onGap: () => void }>> = {};
  /**
   * Last value pushed by each console, or acked by it, per path: lets a write that changes nothing
   * be skipped. Never set from a write still in flight (it may fail).
   */
  private readonly known: Record<SyncSide, Map<string, number | string>> = { A: new Map(), B: new Map() };
  /** Values written to each console, in flight or recently acked, per path — see the class doc. */
  private readonly written: Record<SyncSide, Map<string, WrittenValue[]>> = { A: new Map(), B: new Map() };
  /**
   * When each path last changed by someone else than us (a push that is not an echo), as a tick of
   * `changeClock`: lets an initial sync tell which keys moved after it dumped them, and a live write
   * tell a concurrent move on its target.
   */
  private readonly changedAt: Record<SyncSide, Map<string, number>> = { A: new Map(), B: new Map() };
  /** When each path was last written by sync, as a tick of `changeClock`. */
  private readonly writtenAt: Record<SyncSide, Map<string, number>> = { A: new Map(), B: new Map() };
  private changeClock = 0;
  private readonly pending = new Map<string, Pending>();
  /** Strips ("side|base") an initial sync is writing: their live writes wait in `held` until it is done. */
  private readonly holds = new Map<string, number>();
  private readonly held = new Map<string, Pending>();
  /** Loop breaker: per "stripId|key", the side last written and the recent reversals. */
  private readonly bounces = new Map<string, { side: SyncSide; at: number; reversals: number[] }>();
  /** Loop breaker: strips ("kind:a") paused until the given time. */
  private readonly pausedUntil = new Map<string, number>();
  private counters = emptyCounters();
  private lastError: WingSyncError | null = null;
  private peerState: SyncPeerState = "disabled";
  private peerError: string | null = null;
  /** Per console: it may hold values sync did not carry (see WingSyncStatus.needsResync). */
  private readonly resync: Record<SyncSide, boolean> = { A: false, B: false };
  private readonly heartbeatFailures: Record<SyncSide, number> = { A: 0, B: 0 };
  /** Per console: taken as down by its heartbeat (SYNC_HEARTBEAT_FAILURES_FOR_DOWN misses in a row). */
  private readonly down: Record<SyncSide, boolean> = { A: false, B: false };
  /** Set by stop(): a write still in flight then must not report or publish anything. */
  private stopped = false;
  private readonly debounceMs: number;
  private readonly echoWindowMs: number;
  private readonly loopLimit: number;
  private readonly loopPauseMs: number;
  private readonly now: () => number;

  constructor(opts: WingSyncEngineOptions = {}) {
    super();
    this.debounceMs = opts.debounceMs ?? 30;
    this.echoWindowMs = opts.echoWindowMs ?? 800;
    this.loopLimit = opts.loopLimit ?? 6;
    this.loopPauseMs = opts.loopPauseMs ?? 3000;
    this.now = opts.now ?? Date.now;
  }

  /**
   * Applies new settings. The same settings again (every unrelated config save) change nothing.
   * Otherwise each pending write still allowed by the new rules (same strip mapping, edge and
   * scopes) is sent at once; the rest is dropped.
   */
  configure(sync: WingSyncConfig | undefined): void {
    this.stopped = false;
    if (isDeepStrictEqual(sync, this.sync)) return;
    this.sync = sync;
    const pending = [...this.pending.entries()];
    this.cancelPending();
    this.byA.clear();
    this.byB.clear();
    for (const strip of listSyncedStrips(sync)) {
      this.byA.set(`${strip.kind}:${strip.a}`, strip);
      this.byB.set(`${strip.kind}:${strip.b}`, strip);
    }
    if (!sync?.enabled) {
      this.peerState = "disabled";
      this.clearResync();
    }
    for (const [id, entry] of [...this.held.entries()]) {
      const still = this.revalidate(entry);
      if (still) this.held.set(id, still);
      else this.held.delete(id);
    }
    for (const [id, entry] of pending) {
      const still = this.revalidate(entry);
      if (still) void this.dispatch(id, still);
    }
  }

  getConfig(): WingSyncConfig | undefined {
    return this.sync;
  }

  isEnabled(): boolean {
    return !!this.sync?.enabled;
  }

  /** The strips that currently sync, resolved. */
  syncedStrips(): ResolvedStripSync[] {
    return [...this.byA.values()];
  }

  /**
   * Plugs a console in (or out, with null). With `subscribe`, the engine opens the endpoint's own
   * subscription and listens to it (console B); otherwise the owner feeds pushes through
   * `handleChange` (console A, whose single subscription the plugin already owns).
   */
  attach(side: SyncSide, endpoint: WingSyncEndpoint | null, opts: { subscribe?: boolean } = {}): void {
    this.detachSubscription(side);
    this.endpoints[side] = endpoint;
    this.known[side].clear();
    this.written[side].clear();
    this.changedAt[side].clear();
    this.writtenAt[side].clear();
    this.heartbeatFailures[side] = 0;
    this.down[side] = false;
    if (endpoint && opts.subscribe && endpoint.subscribe) {
      const handle = endpoint.subscribe();
      const onChange = (c: WingSyncChange) => this.handleChange(side, c);
      const onGap = () => this.invalidate(side);
      handle.on("change", onChange);
      handle.on("renewal-gap", onGap);
      this.subscriptions[side] = { handle, onChange, onGap };
    }
  }

  /**
   * Reported in `status()`; the plugin owns console B's connection. B answering again after an
   * error may have missed pushes both ways: see `markDesynced`.
   */
  setPeerState(state: SyncPeerState, error?: string): void {
    if (this.peerState === "error" && state === "connected") this.markDesynced("B");
    this.peerState = state;
    this.peerError = error ?? null;
  }

  /**
   * One heartbeat of a console (the plugin reads a cheap leaf of each regularly). It is taken as
   * down after SYNC_HEARTBEAT_FAILURES_FOR_DOWN failures in a row, not one: a single miss is most
   * often a busy console, and would make the resync flag flap. A console answering again after
   * being down is `markDesynced`. For console B this also drives the peer state.
   */
  noteHeartbeat(side: SyncSide, ok: boolean, error?: string): void {
    if (!ok) {
      this.heartbeatFailures[side]++;
      if (this.heartbeatFailures[side] >= SYNC_HEARTBEAT_FAILURES_FOR_DOWN) {
        this.down[side] = true;
        if (side === "B") this.setPeerState("error", error ?? "console B does not answer");
      }
      return;
    }
    this.heartbeatFailures[side] = 0;
    if (this.down[side]) {
      this.down[side] = false;
      this.markDesynced(side);
    }
    if (side === "B") this.setPeerState("connected");
  }

  /**
   * Console `side` was unreachable for a while (or its pushes were missed): what it was thought to
   * hold is forgotten, and, while sync is on, the status asks for a resync.
   */
  markDesynced(side: SyncSide): void {
    this.invalidate(side);
    this.flagResync(side);
  }

  /** A console's pushes may have been missed (subscription gap): forget what it was thought to hold. */
  invalidate(side: SyncSide): void {
    this.known[side].clear();
  }

  /** Stops everything: pending writes, B's subscription. Endpoints are detached. */
  stop(): void {
    this.stopped = true;
    this.cancelPending();
    this.held.clear();
    this.bounces.clear();
    this.pausedUntil.clear();
    this.attach("A", null);
    this.attach("B", null);
  }

  /** Records a problem outside any write (a stored sync config that had to be disabled): shown as `lastError`. */
  reportIssue(message: string): void {
    this.recordError({ message });
  }

  /** One push from `side`. Cheap and synchronous: anything to write is queued. */
  handleChange(side: SyncSide, change: WingSyncChange): void {
    if (this.stopped || !this.sync?.enabled || change.shadow) return;
    const parsed = parseStripPath(change.path);
    if (!parsed) return;
    const strip = (side === "A" ? this.byA : this.byB).get(`${parsed.kind}:${parsed.index}`);
    if (!strip || !scopeOfKey(parsed.key, strip.scopes) || !isWritableKey(change.path, parsed.key) || !isSyncableKey(strip, parsed.key)) return;
    this.known[side].set(change.path, change.value);
    this.counters.changesSeen++;

    if (this.isEcho(side, change.path, change.value)) {
      this.counters.echoesIgnored++;
      return;
    }
    const tick = ++this.changeClock;
    this.changedAt[side].set(change.path, tick);
    const edge = edgeFrom(side);
    if (!strip.edges.includes(edge)) return;
    if (this.inFlight(side, change.path)) {
      // A move pushed while our write of the key to this console is not acked yet: the console
      // pushes in order, so it applied the move before our write, which then overwrote it. The
      // console holds our value, the other console's: carrying the move would swap the two.
      this.counters.conflicts++;
      return;
    }

    const target = other(side);
    const base = stripBase(strip.kind, target === "A" ? strip.a : strip.b);
    const id = `${target}|${base}`;
    const entry = this.pending.get(id);
    if (entry) {
      // Latest value wins; the window started at the first change, so a long drag still flushes
      // every debounceMs instead of waiting for the knob to stop.
      setLast(entry.assignments, parsed.key, change.value);
      entry.ticks[parsed.key] = tick;
      return;
    }
    const pendingEntry: Pending = {
      base,
      edge,
      sourceKey: `${parsed.kind}:${parsed.index}`,
      stripId: `${strip.kind}:${strip.a}`,
      assignments: { [parsed.key]: change.value },
      ticks: { [parsed.key]: tick },
    };
    pendingEntry.timer = setTimeout(() => {
      this.pending.delete(id);
      void this.dispatch(id, pendingEntry);
    }, this.debounceMs);
    pendingEntry.timer.unref?.();
    this.pending.set(id, pendingEntry);
  }

  /** Writes everything still waiting for its debounce now (tests, shutdown). */
  async flushPending(): Promise<void> {
    const entries = [...this.pending.entries()];
    this.pending.clear();
    await Promise.all(
      entries.map(([id, entry]) => {
        clearTimeout(entry.timer);
        return this.dispatch(id, entry);
      }),
    );
  }

  /**
   * Brings every synced strip (or `opts.strips`) of one console to the other's values for its
   * scopes: dumps both, plans like a channel copy (`planTransfer`), writes only the keys that differ.
   * Only strips that sync (`syncedStrips()`) are touched; any other in `opts.strips` is SKIPPED.
   */
  async initialSync(opts: WingSyncInitialOptions = {}): Promise<WingSyncReport> {
    const dryRun = !!opts.dryRun;
    const master = this.sync?.master ?? "A";
    const targets: { ref: SyncStripRef; strip: ResolvedStripSync | undefined }[] = opts.strips
      ? opts.strips.map((ref) => ({ ref, strip: this.byA.get(`${ref.kind}:${ref.a}`) }))
      : this.syncedStrips().map((strip) => ({ ref: { kind: strip.kind, a: strip.a }, strip }));
    const reports: WingSyncStripReport[] = [];
    for (const { ref, strip } of targets) {
      if (!strip) {
        const b = this.sync?.strips.find((s) => s.kind === ref.kind && s.a === ref.a)?.b ?? ref.a;
        reports.push({ kind: ref.kind, a: ref.a, b, edge: null, scopes: [], changed: [], status: "SKIPPED", error: "not synced" });
        continue;
      }
      const base = { kind: strip.kind, a: strip.a, b: strip.b, scopes: strip.scopes };
      const edge = opts.edge
        ? strip.edges.includes(opts.edge) ? opts.edge : null
        : strip.edges.length > 1 ? edgeFrom(master) : (strip.edges[0] ?? null);
      if (!edge) {
        reports.push({ ...base, edge: null, changed: [], status: "SKIPPED", error: `direction ${strip.direction} does not allow ${opts.edge}` });
        continue;
      }
      reports.push({ ...base, edge, ...(await this.syncStrip(strip, edge, dryRun)) });
    }
    // A SKIPPED strip is one this run was not meant to write (or not synced at all): not a failure.
    if (!dryRun && !opts.strips && !this.stopped && reports.every((r) => r.status === "OK" || r.status === "SKIPPED")) this.clearResync();
    return {
      dryRun,
      ok: reports.every((r) => r.status === "OK" || r.status === "DRY RUN" || r.status === "SKIPPED"),
      totalChanged: reports.reduce((n, r) => n + r.changed.length, 0),
      strips: reports,
    };
  }

  /**
   * Engine state; with `compare` (default true) also dumps both consoles and counts differing keys
   * per strip. A compare of every synced strip that finds no difference clears `needsResync`.
   */
  async status(opts: { compare?: boolean } = {}): Promise<WingSyncStatus> {
    const compare = opts.compare ?? true;
    const strips: WingSyncStripStatus[] = [];
    let comparedClean = compare && this.endpoints.A !== null && this.endpoints.B !== null;
    for (const s of this.syncedStrips()) {
      const row: WingSyncStripStatus = {
        kind: s.kind, a: s.a, b: s.b, direction: s.direction, edges: s.edges, scopes: s.scopes, origin: s.origin,
      };
      const [epA, epB] = [this.endpoints.A, this.endpoints.B];
      if (compare && epA && epB) {
        try {
          const dumpA = await epA.dump(stripBase(s.kind, s.a));
          const dumpB = await epB.dump(stripBase(s.kind, s.b));
          const planned = this.plan(s, dumpA, dumpB);
          const differing = diffTransfer(dumpB, planned, syncValuesEqual).map((d) => d.key);
          row.inSync = Object.keys(planned).length - differing.length;
          row.outOfSync = differing.length;
          row.differing = differing;
          if (differing.length > 0) comparedClean = false;
        } catch (err) {
          row.error = errorMessage(err);
          comparedClean = false;
        }
      }
      strips.push(row);
    }
    if (comparedClean && this.sync?.enabled && !this.stopped) this.clearResync();
    const lastActivity = this.endpoints.B?.getLastActivityAt?.() ?? null;
    return {
      enabled: !!this.sync?.enabled,
      master: this.sync?.master ?? "A",
      peer: {
        host: this.sync?.peerHost ?? "",
        port: this.sync?.peerOscPort ?? 2223,
        state: this.peerState,
        lastActivityAt: lastActivity === null ? null : new Date(lastActivity).toISOString(),
        error: this.peerError,
        needsResync: this.resync.B,
      },
      needsResync: this.resync.A || this.resync.B,
      consoleAttached: this.endpoints.A !== null,
      peerAttached: this.endpoints.B !== null,
      counters: { ...this.counters },
      lastError: this.lastError,
      strips,
    };
  }

  resetCounters(): void {
    this.counters = emptyCounters();
    this.lastError = null;
  }

  private flagResync(side: SyncSide): void {
    if (this.sync?.enabled && !this.stopped) this.resync[side] = true;
  }

  private clearResync(): void {
    this.resync.A = false;
    this.resync.B = false;
  }

  /** What the target strip should hold: the source's keys under the strip's scopes that may cross. */
  private plan(strip: ResolvedStripSync, source: Record<string, number | string>, target: Record<string, number | string>): Record<string, number | string> {
    const planned = planTransfer(source, target, strip.scopes);
    for (const key of Object.keys(planned)) if (!isSyncableKey(strip, key)) delete planned[key];
    return planned;
  }

  /**
   * One strip of the initial sync. Live writes to either side of the strip are held meanwhile (and
   * sent once it is done), so a live write and the initial one cannot interleave; a key that the
   * operator moved after the dump is left out of the initial write, the live sync carries it instead.
   * Each chunk stands alone: a chunk that throws ends the strip, but the chunks written before it
   * are still reported (and published).
   */
  private async syncStrip(
    strip: ResolvedStripSync,
    edge: SyncEdge,
    dryRun: boolean,
  ): Promise<Pick<WingSyncStripReport, "changed" | "status" | "error">> {
    const source: SyncSide = edge === "A->B" ? "A" : "B";
    const target = other(source);
    const [src, dst] = [this.endpoints[source], this.endpoints[target]];
    if (!src || !dst) return { changed: [], status: "ERROR", error: `console ${!src ? source : target} is not connected` };
    const srcBase = stripBase(strip.kind, source === "A" ? strip.a : strip.b);
    const dstBase = stripBase(strip.kind, target === "A" ? strip.a : strip.b);
    const holdIds = dryRun ? [] : [`A|${stripBase(strip.kind, strip.a)}`, `B|${stripBase(strip.kind, strip.b)}`];
    for (const id of holdIds) this.holds.set(id, (this.holds.get(id) ?? 0) + 1);
    // A target-side move only wins over the initial write when it would be carried back live.
    const watchTarget = strip.edges.includes(edgeFrom(target));
    const dumpedAt = this.changeClock;
    const movedSinceDump = (side: SyncSide, base: string, key: string): boolean =>
      (this.changedAt[side].get(`${base}/${key.replace(/\./g, "/")}`) ?? 0) > dumpedAt;
    try {
      let srcDump: Record<string, number | string>;
      let dstDump: Record<string, number | string>;
      try {
        srcDump = await src.dump(srcBase);
        dstDump = await dst.dump(dstBase);
      } catch (err) {
        this.recordError({ message: `initial sync ${dstBase}: ${errorMessage(err)}`, edge, strip: dstBase });
        return { changed: [], status: "ERROR", error: errorMessage(err) };
      }
      const changed = diffTransfer(dstDump, this.plan(strip, srcDump, dstDump), syncValuesEqual);
      if (dryRun) return { changed, status: "DRY RUN" };
      let status = "OK";
      let error: string | undefined;
      const done: KeyDiff[] = [];
      const byKey = new Map(changed.map((c) => [c.key, c]));
      for (const chunk of orderedChunks(Object.fromEntries(changed.map((c) => [c.key, c.next])))) {
        if (this.stopped) {
          status = "ERROR";
          error = "sync stopped";
          break;
        }
        const fresh = Object.fromEntries(
          Object.entries(chunk).filter(([key]) => !movedSinceDump(source, srcBase, key) && !(watchTarget && movedSinceDump(target, dstBase, key))),
        );
        if (Object.keys(fresh).length === 0) continue;
        const knownPrevious = Object.fromEntries(Object.keys(fresh).map((k) => [k, dstDump[k] ?? null]));
        const remembered = this.rememberWrite(target, dstBase, fresh);
        let ack: { ok: boolean; status: string };
        try {
          ack = await dst.bulkSet(dstBase, fresh, { verifyText: false, knownPrevious });
        } catch (err) {
          this.forgetWrite(target, remembered);
          status = "ERROR";
          error = errorMessage(err);
          this.recordError({ message: `initial sync ${dstBase}: ${error}`, edge, strip: dstBase });
          break;
        }
        if (!ack.ok) {
          this.forgetWrite(target, remembered);
          status = ack.status;
          this.recordError({ message: `initial sync ${dstBase}: ${ack.status}`, edge, strip: dstBase });
          continue;
        }
        this.ackWrite(target, remembered);
        for (const key of Object.keys(fresh)) done.push(byKey.get(key) as KeyDiff);
      }
      if (done.length > 0 && !this.stopped) {
        this.emit("write", { edge, base: dstBase, assignments: Object.fromEntries(done.map((c) => [c.key, c.next])) });
      }
      return { changed: done, status, ...(error !== undefined ? { error } : {}) };
    } finally {
      await this.release(holdIds);
    }
  }

  /** Ends an initial sync's hold on its strips and sends what live sync gathered meanwhile. */
  private async release(ids: string[]): Promise<void> {
    const flushes: Promise<void>[] = [];
    for (const id of ids) {
      const left = (this.holds.get(id) ?? 1) - 1;
      if (left > 0) {
        this.holds.set(id, left);
        continue;
      }
      this.holds.delete(id);
      const entry = this.held.get(id);
      if (!entry) continue;
      this.held.delete(id);
      flushes.push(this.dispatch(id, entry));
    }
    await Promise.all(flushes);
  }

  /** Sends a due live write, or parks it while an initial sync holds its strip. */
  private dispatch(id: string, entry: Pending): Promise<void> {
    if (this.holds.has(id)) {
      const parked = this.held.get(id);
      if (!parked) {
        this.held.set(id, clonePending(entry));
      } else {
        for (const [key, value] of Object.entries(entry.assignments)) {
          setLast(parked.assignments, key, value);
          parked.ticks[key] = entry.ticks[key] ?? 0;
        }
      }
      return Promise.resolve();
    }
    return this.flush(id.startsWith("A|") ? "A" : "B", entry);
  }

  /** `entry` reduced to what the current settings still allow, or null when nothing is left. */
  private revalidate(entry: Pending): Pending | null {
    const source: SyncSide = entry.edge === "A->B" ? "A" : "B";
    const strip = (source === "A" ? this.byA : this.byB).get(entry.sourceKey);
    if (!strip || !strip.edges.includes(entry.edge)) return null;
    if (stripBase(strip.kind, source === "A" ? strip.b : strip.a) !== entry.base) return null;
    const keys = Object.keys(entry.assignments).filter((key) => scopeOfKey(key, strip.scopes) && isSyncableKey(strip, key));
    if (keys.length === 0) return null;
    return {
      base: entry.base,
      edge: entry.edge,
      sourceKey: entry.sourceKey,
      stripId: `${strip.kind}:${strip.a}`,
      assignments: Object.fromEntries(keys.map((k) => [k, entry.assignments[k] as number | string])),
      ticks: Object.fromEntries(keys.map((k) => [k, entry.ticks[k] ?? 0])),
    };
  }

  /**
   * Whether `key`, carried from `source` with the change of tick `tick`, was also moved on the
   * target side concurrently: the target changed after the source did, or its own move of the key
   * is still waiting to be sent the other way, or sync wrote the key to the source after its move
   * (that write overrode the move on the source console itself).
   */
  private isConflict(source: SyncSide, srcBase: string, dstBase: string, key: string, tick: number): boolean {
    const target = other(source);
    const rel = key.replace(/\./g, "/");
    if ((this.changedAt[target].get(`${dstBase}/${rel}`) ?? 0) > tick) return true;
    if ((this.writtenAt[source].get(`${srcBase}/${rel}`) ?? 0) > tick) return true;
    const reverseId = `${source}|${srcBase}`;
    return key in (this.pending.get(reverseId)?.assignments ?? {}) || key in (this.held.get(reverseId)?.assignments ?? {});
  }

  /** The master's move of `key` wins: the slave's concurrent move, still waiting to be sent to the master, is dropped. */
  private dropReverse(source: SyncSide, srcBase: string, key: string): void {
    const reverseId = `${source}|${srcBase}`;
    for (const map of [this.pending, this.held]) {
      const entry = map.get(reverseId);
      if (!entry || !(key in entry.assignments)) continue;
      delete entry.assignments[key];
      delete entry.ticks[key];
      this.counters.conflicts++;
      if (Object.keys(entry.assignments).length === 0) {
        clearTimeout(entry.timer);
        map.delete(reverseId);
      }
    }
  }

  /**
   * Loop breaker: notes a write of `key` of strip `stripId` to `target`. Writes of one key that
   * keep changing direction are two consoles bouncing it (each storing it a little differently, or
   * an echo never recognised); past `loopLimit` reversals within a second the strip is paused.
   * Returns whether it is now paused.
   */
  private noteBounce(stripId: string, key: string, target: SyncSide): boolean {
    const now = this.now();
    const id = `${stripId}|${key}`;
    const rec = this.bounces.get(id) ?? { side: target, at: now, reversals: [] };
    if (rec.side !== target && now - rec.at <= 1000) rec.reversals.push(now);
    rec.reversals = rec.reversals.filter((t) => now - t <= 1000);
    rec.side = target;
    rec.at = now;
    this.bounces.set(id, rec);
    if (rec.reversals.length <= this.loopLimit) return false;
    this.pausedUntil.set(stripId, now + this.loopPauseMs);
    for (const bounceId of [...this.bounces.keys()]) if (bounceId.startsWith(`${stripId}|`)) this.bounces.delete(bounceId);
    this.flagResync("A");
    this.flagResync("B");
    this.recordError({
      message: `${stripId.replace(":", " ")} ${key} bounced between the consoles ${rec.reversals.length} times within a second: ` +
        `sync of this strip paused for ${Math.round(this.loopPauseMs / 1000)} s (check that both consoles store this value the same way)`,
      strip: stripId,
    });
    return true;
  }

  private isPaused(stripId: string): boolean {
    const until = this.pausedUntil.get(stripId);
    if (until === undefined) return false;
    if (this.now() < until) return true;
    this.pausedUntil.delete(stripId);
    return false;
  }

  private async flush(target: SyncSide, entry: Pending): Promise<void> {
    if (this.stopped) return;
    const endpoint = this.endpoints[target];
    const keys = Object.keys(entry.assignments);
    if (!endpoint || this.isPaused(entry.stripId)) {
      this.counters.dropped += keys.length;
      this.flagResync(target);
      return;
    }
    const source = other(target);
    const strip = this.byA.get(entry.stripId);
    const twoWay = !!strip && strip.edges.length > 1;
    const master = this.sync?.master ?? "A";
    const srcBase = strip ? stripBase(strip.kind, source === "A" ? strip.a : strip.b) : "";
    const toWrite: Record<string, number | string> = {};
    for (const key of keys) {
      const value = entry.assignments[key] as number | string;
      const path = `${entry.base}/${key.replace(/\./g, "/")}`;
      if (twoWay && this.isConflict(source, srcBase, entry.base, key, entry.ticks[key] ?? 0)) {
        if (source !== master) {
          // The master's own value of the key is, or will be, carried the other way.
          this.counters.conflicts++;
          continue;
        }
        this.dropReverse(source, srcBase, key);
      }
      if (syncValuesEqual(value, this.known[target].get(path)) && !this.inFlight(target, path)) {
        this.counters.skippedMatching++;
        continue;
      }
      toWrite[key] = value;
    }
    for (const key of Object.keys(toWrite)) {
      if (this.noteBounce(entry.stripId, key, target)) {
        this.counters.dropped += Object.keys(toWrite).length;
        return;
      }
    }
    for (const chunk of orderedChunks(toWrite)) {
      if (this.stopped) return;
      // Remembered before sending: the echo can arrive before the ack.
      const remembered = this.rememberWrite(target, entry.base, chunk);
      try {
        // Never journaled: no tool call made this write, whatever async scope it runs in.
        const ack = await endpoint.bulkSet(entry.base, chunk, { verifyText: false, journal: false });
        if (this.stopped) return;
        if (!ack.ok) {
          this.forgetWrite(target, remembered);
          this.flagResync(target);
          this.recordError({ message: `${entry.base}: ${ack.status}`, edge: entry.edge, strip: entry.base });
          continue;
        }
        this.ackWrite(target, remembered);
        this.counters.writes++;
        this.counters.keysWritten += Object.keys(chunk).length;
        this.emit("write", { edge: entry.edge, base: entry.base, assignments: chunk });
      } catch (err) {
        this.forgetWrite(target, remembered);
        if (this.stopped) return;
        this.flagResync(target);
        this.recordError({ message: `${entry.base}: ${errorMessage(err)}`, edge: entry.edge, strip: entry.base });
      }
    }
  }

  /** Whether a write to `path` of `side` is still waiting for its ack. */
  private inFlight(side: SyncSide, path: string): boolean {
    return this.written[side].get(path)?.some((w) => w.at === null) ?? false;
  }

  /** Notes a write about to be sent: in flight (its echo expected, however late) until `ackWrite` or `forgetWrite`. */
  private rememberWrite(target: SyncSide, base: string, assignments: Record<string, number | string>): RememberedWrite[] {
    const now = this.now();
    const tick = ++this.changeClock;
    const out: RememberedWrite[] = [];
    for (const [key, value] of Object.entries(assignments)) {
      const path = `${base}/${key.replace(/\./g, "/")}`;
      // Every value of the window, not just the last: during a drag the echo of an earlier write
      // can land after a later one was sent, and must not be taken for the operator's move.
      const list = (this.written[target].get(path) ?? []).filter((w) => w.at === null || now - w.at <= this.echoWindowMs);
      const entry: WrittenValue = { value, at: null };
      list.push(entry);
      this.written[target].set(path, list);
      this.writtenAt[target].set(path, tick);
      out.push({ path, entry, tick });
    }
    return out;
  }

  /**
   * The console took the write: its echo window starts now (not when it was sent: a busy console's
   * queue may hold a write longer than the window), and it is known to hold the value, unless
   * someone moved the key since the write was sent.
   */
  private ackWrite(target: SyncSide, remembered: RememberedWrite[]): void {
    const now = this.now();
    for (const { path, entry, tick } of remembered) {
      entry.at = now;
      if ((this.changedAt[target].get(path) ?? 0) < tick) this.known[target].set(path, entry.value);
    }
  }

  /** A write that failed changed nothing: no echo of it is to be expected (and it was never known). */
  private forgetWrite(target: SyncSide, remembered: RememberedWrite[]): void {
    for (const { path, entry } of remembered) {
      const list = this.written[target].get(path)?.filter((w) => w !== entry);
      if (list && list.length > 0) this.written[target].set(path, list);
      else this.written[target].delete(path);
    }
  }

  /**
   * Whether a push is the echo of one of our writes; the write it answers (and any older one) is
   * consumed. A push answering none of them drops the acked ones still waiting: the console pushes
   * in order, so their echo is overdue (lost, or coalesced into a later push) and must not swallow
   * a later operator move. Writes still in flight are kept, their echo is yet to come.
   */
  private isEcho(side: SyncSide, path: string, value: number | string): boolean {
    const list = this.written[side].get(path);
    if (!list) return false;
    const now = this.now();
    let live = list.filter((w) => w.at === null || now - w.at <= this.echoWindowMs);
    const index = live.findIndex((w) => syncEchoMatches(w.value, value, path));
    if (index >= 0) live.splice(0, index + 1);
    else live = live.filter((w) => w.at === null);
    if (live.length === 0) this.written[side].delete(path);
    else this.written[side].set(path, live);
    return index >= 0;
  }

  private recordError(e: Omit<WingSyncError, "at">): void {
    if (this.stopped) return;
    this.counters.errors++;
    this.lastError = { at: new Date(this.now()).toISOString(), ...e };
    try {
      this.emit("sync-error", this.lastError);
    } catch (err) {
      console.warn("[wing-sync] a sync-error listener threw:", err);
    }
  }

  private cancelPending(): void {
    for (const entry of this.pending.values()) clearTimeout(entry.timer);
    this.pending.clear();
  }

  private detachSubscription(side: SyncSide): void {
    const sub = this.subscriptions[side];
    if (!sub) return;
    sub.handle.off("change", sub.onChange);
    sub.handle.off("renewal-gap", sub.onGap);
    sub.handle.close();
    delete this.subscriptions[side];
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
