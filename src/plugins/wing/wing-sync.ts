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
  type ConsoleId,
  type SyncDirection,
  type SyncScope,
  type SyncStripKind,
  type WingSyncConfig,
  peerHostFormatProblem,
} from "./wing-config.js";
import { errorMessage, exhaustive, WingQueueOverflowError, WingQueueWaitTimeoutError, WingTimeoutError } from "./wing-errors.js";
import { consoleAddress } from "./wing-console-address.js";
import { findParamMeta, pathToTemplate, type WingParamMeta } from "./wing-param-catalog.js";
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
 * - One lane per target strip: a strip's writes are sent one flush at a time, in order. Changes
 *   arriving while a flush is out keep merging into the next one (latest value per key), so a slow
 *   console never gets an older value after a newer one, and holds at most one sync request per
 *   strip in its queue (a scene recall on 48 strips cannot overflow the client's queue). A flush
 *   of several sections sends one chunk per section; the keys of the chunks not sent yet count as
 *   on their way for the conflict rule, and each chunk is checked again before it goes. A write or
 *   dump not answered within `inFlightMaxMs` (SYNC_IN_FLIGHT_MAX_MS) is given up on (uncertain), so a
 *   console that never answers cannot hold a lane, or an initial sync waiting on it, forever.
 * - Echo guard: the console we write to pushes our own write back. In "both" that echo would be
 *   written back to its source, whose echo comes back again, and so on. Every value written is
 *   remembered while the write is in flight (bounded by SYNC_IN_FLIGHT_MAX_MS) and for
 *   `echoWindowMs` after its ack; a push matching one of them (exactly, or within less than half a
 *   console step, see `syncEchoMatches`) is ours, not the operator's, and is dropped. A write is
 *   echoed once, so the entry it matched is consumed, with any older one for the same key (the
 *   console pushes in order), and newer acked ones are given SYNC_ECHO_SETTLE_MS left: an operator
 *   who later sets the same value again is not mistaken for an echo. A push matching none of them
 *   drops the acked ones left for that key (their echo is overdue: lost, coalesced, or the console
 *   does not echo to the sender at all). Whether a WING echoes a write back to its sender, and
 *   whether before or after the ack, is not known: a push matching only a *stale* entry (a newer
 *   write of the key was acked since) is ambiguous, either that write's late echo or the operator
 *   going back to that value. It is held for SYNC_ECHO_SETTLE_MS: if the newer write's echo follows,
 *   it was an echo; otherwise it is carried as the operator's move.
 * - Reactions: two consoles may store one value differently (-5 dB kept as -4.975). A push matching
 *   no write, but coming while our write of the key is in flight or at most SYNC_NEAR_REACTION_MS
 *   after its ack, with a value near it (`nearValue`: 2 fader steps, a hair otherwise), is how the
 *   console stored our write (never carried back, never a conflict), but only on a console SEEN to
 *   push our writes back (`pushesBack`, learned per endpoint: a prompt echo, two such reactions to
 *   different writes, or a loop-breaker trip). A console that does not echo cannot react either:
 *   there, such a push (and one only within echo tolerance) is held SYNC_REACTION_HOLD_MS, then
 *   carried as the operator's move, or, pushed while a write of the key was in flight, counted as a
 *   conflict (as is a held push that a write of the key landed over meanwhile). There, a write is
 *   answered once (a second push for it is a move), a match is an echo or a reaction only as soon as
 *   one comes, and an echo of a switch or a choice (a mute) teaches nothing. A console seen to leave a
 *   write unanswered (weighed SYNC_UNANSWERED_MS after its ack) does not push back, whatever was
 *   learned: if pushes were not carried on the strength of it since the last verified check, a
 *   resync is asked for.
 *   A push taken for a reaction while our write is in flight never sets what the console holds.
 * - Writes that throw (timeout, socket) may still have been applied: their values stay echo
 *   candidates (for `uncertainEchoMs`, until the console pushes a move of the key), what the console
 *   holds is no longer assumed, and a resync is asked for. An explicit error ack, or a request the
 *   client refused before sending it (queue full, waited too long in it), means "changed nothing".
 * - Conflicts: in "both", the same key moved on both consoles within one debounce window (or while
 *   the other's write of it is on its way) is settled for the master: the slave's move is dropped
 *   instead of being swapped with the master's (and a resync is asked for). A move that sync itself
 *   overwrote on its own console before carrying it (an initial sync, forced edge or not) is
 *   dropped, whoever the master is.
 * - Loop breaker: a key bouncing between the consoles (each hop being the console's immediate
 *   reaction to our write, more than `loopLimit` reversals in a row within `loopWindowMs`, e.g. two
 *   consoles that each store a value a little differently) pauses that KEY for `loopPauseMs`,
 *   raises a sync-error and asks for a resync. When the pause ends the master's value of the key is
 *   written to the slave once (if the settings still carry it). The key is remembered for
 *   SYNC_TRIPPED_MEMORY_MS: on a console seen to push back, its fast reaction (within
 *   `loopReactionMs`) to our write of it is accepted whatever its value, so the next move does not
 *   start the loop again. Near reactions (above) never loop.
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

export type SyncSide = ConsoleId;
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
    case "off":
      return [];
    default: {
      // Compile-time exhaustiveness: a new direction fails the build here. At run time, as before, none.
      exhaustive(direction);
      return [];
    }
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
  if (!sync?.enabled) {
    return [];
  }
  const out = sync.strips.map((s) => resolveStripSync(sync, { kind: s.kind, a: s.a }));
  if (sync.syncAll) {
    // Every listed strip of A is out of syncAll (that is how `enabled: false` excludes one), but only
    // an entry that actually syncs takes its strip of B away from syncAll's same-index mapping.
    const listedA = new Set(sync.strips.map((s) => `${s.kind}:${s.a}`));
    const usedB = new Set(out.filter((s) => s.enabled).map((s) => `${s.kind}:${s.b}`));
    for (const kind of SYNC_ALL_KINDS) {
      for (let n = 1; n <= SYNC_STRIP_COUNTS[kind]; n++) {
        if (listedA.has(`${kind}:${n}`) || usedB.has(`${kind}:${n}`)) {
          continue;
        }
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
  if (!m) {
    return null;
  }
  return { kind: m[1] as SyncStripKind, index: Number(m[2]), key: (m[3] as string).replace(/\//g, ".") };
}

export const stripBase = (kind: SyncStripKind, index: number): string => `/${kind}/${index}`;

/** `findParamMeta` of a path's template, memoised: the catalog is searched linearly, and every push asks. */
const metaCache = new Map<string, WingParamMeta | null>();
/** The memo's size cap: the catalog is far smaller, so only invented paths ever reach it. */
export const SYNC_META_CACHE_MAX = 4096;
/** How many templates the memo holds right now (for tests). */
export const syncMetaCacheSize = (): number => metaCache.size;
function metaOf(path: string): WingParamMeta | undefined {
  const template = pathToTemplate(path);
  let meta = metaCache.get(template);
  if (meta === undefined) {
    meta = findParamMeta(template) ?? null;
    setBounded(metaCache, template, meta, SYNC_META_CACHE_MAX);
  }
  return meta ?? undefined;
}

/**
 * `map.set` that keeps the map at `max` entries or fewer: the key moves to the newest position and
 * the oldest ones (insertion order) are dropped. Every map it guards is a memory of something that
 * can be learnt again (a catalog lookup, a value the console holds), so a dropped entry only costs
 * that.
 */
function setBounded<V>(map: Map<string, V>, key: string, value: V, max: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    const oldest = map.keys().next();
    if (oldest.done) {
      break;
    }
    map.delete(oldest.value);
  }
}

/** Distinct paths one console's `known` map remembers before the oldest are dropped. */
export const SYNC_KNOWN_MAX = 20_000;

/**
 * A parameter the catalog says is text (a name, a model, a choice): compared as strings, never read
 * as a number ("2" and "02", "1k0" and "1000" are two names).
 */
function isTextParam(path: string | undefined): boolean {
  if (path === undefined) {
    return false;
  }
  const type = metaOf(path)?.type;
  return type === "string" || type === "enum";
}

/**
 * A key worth copying: not a read-only meter/state leaf, nor a remaining "$" shadow (the client
 * strips the "$" of the last segment only), which the console would refuse with NODE NOT FOUND.
 */
function isWritableKey(path: string, key: string): boolean {
  if (key.includes("$")) {
    return false;
  }
  return !metaOf(path)?.readOnly;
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
 * `syncEchoMatches`'s looser tolerance is only for recognising echoes. With `path`, a parameter the
 * catalog says is text (a name, a model, a choice) is compared as a string: "2" and "02" differ.
 */
export function syncValuesEqual(a: number | string, b: number | string | null | undefined, path?: string): boolean {
  if (b === null || b === undefined) {
    return false;
  }
  if (a === b) {
    return true;
  }
  if (isTextParam(path)) {
    return String(a) === String(b);
  }
  const na = parseDumpNumber(a);
  const nb = parseDumpNumber(b);
  if (na !== null && nb !== null) {
    // The 1e-9 slack keeps a difference of exactly the epsilon (0.3 vs 0.3001) from failing on float rounding.
    return na === nb || Math.abs(na - nb) <= SYNC_EQUAL_EPSILON * Math.max(1, Math.abs(na), Math.abs(nb)) * (1 + 1e-9);
  }
  return String(a) === String(b);
}

/**
 * One step of a fader-taper level (faders, send and main levels), in dB, at `db`: the X32 taper
 * (1024 steps in four linear segments), the finest a WING is likely to use: about 0.04 dB a step
 * above -10 dB, 0.08 down to -30, 0.16 down to -60, 0.47 below. Erring fine is the safe side: a
 * step taken too small only lets an echo that rounded far go unrecognised (one extra hop that moves
 * the source by less than half a step), a step taken too large would swallow an operator's nudge.
 */
export function syncFaderStepDb(db: number): number {
  if (db >= -10) {
    return 0.039;
  }
  if (db >= -30) {
    return 0.078;
  }
  if (db >= -60) {
    return 0.156;
  }
  return 0.47;
}

/** Fraction of a step an echo may be off by: strictly under half, so a one-step move never matches. */
const ECHO_STEP_FRACTION = 0.45;
const FADER_TAPER_PATH = /\/(fdr|lvl)$/;

/** Same value, without any tolerance: equal strings, or equal numbers ("1k50" and 1500); text parameters as strings only. */
function exactlyEqual(a: number | string, b: number | string, path: string): boolean {
  if (String(a) === String(b)) {
    return true;
  }
  if (isTextParam(path)) {
    return false;
  }
  const na = parseDumpNumber(a);
  return na !== null && na === parseDumpNumber(b);
}

/**
 * Whether a push is the echo of a write of `sent`: an exact match, else within less than half a
 * step of what the console stores, so an operator's one-step move is never swallowed.
 * - Fader-taper levels (`fdr`, send/main `lvl`): under half a step of `syncFaderStepDb` (the finer
 *   of the two values' segments): 0.017 dB near 0 dB, 0.07 dB at -45, 0.21 dB below -60.
 * - Other numbers: gains in dB are stored in steps of a few hundredths (the 0.06 floor, scaled
 *   down for a parameter whose catalog range is under 30: 0.2% of the range, 0.019 for a Q),
 *   frequencies and Q on a log scale (100 Hz is stored as 100.2, 0.2%): 0.5% relative covers that,
 *   against the 2% `valuesMatch` allows for a plain write's read-back. The engine takes such a
 *   match (not exact) for an echo only when it is prompt (see `classifyPush`).
 * - Integers (mutes, on/off, modes) and text (names, models, choices, even "7" or "1k0"): exact.
 */
export function syncEchoMatches(sent: number | string, pushed: number | string, path: string): boolean {
  if (exactlyEqual(sent, pushed, path)) {
    return true;
  }
  if (isTextParam(path)) {
    return false;
  }
  const a = parseDumpNumber(sent);
  const b = parseDumpNumber(pushed);
  if (a === null || b === null) {
    return false;
  }
  if (metaOf(path)?.type === "int") {
    return false;
  }
  if (FADER_TAPER_PATH.test(path)) {
    return Math.abs(a - b) < ECHO_STEP_FRACTION * Math.min(syncFaderStepDb(a), syncFaderStepDb(b));
  }
  const meta = metaOf(path);
  const range = meta?.min !== undefined && meta.max !== undefined ? meta.max - meta.min : Infinity;
  return Math.abs(a - b) <= Math.max(Math.min(0.06, range * 2e-3), Math.abs(a) * 5e-3);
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

export interface WingSyncError {
  at: string;
  message: string;
  edge?: SyncEdge;
  /** "ch 1": the strip by its index on A (`stripLabel`), whichever console the write went to. */
  strip?: string;
  /**
   * Set on an error emitted for a burst: how many more errors (this one the latest) followed the
   * previous emitted one within SYNC_ERROR_COALESCE_MS and were not emitted one by one.
   */
  repeated?: number;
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

export interface WingSyncPausedKey {
  /** "ch 1": the strip by its index on A (`stripLabel`), as in `WingSyncError.strip`. */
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
export type SyncResyncReason = "not-compared" | "peer-outage" | "write-failed" | "conflict" | "paused-key" | "console-replaced";

/** Severity of each SyncResyncReason, higher first wins (see SyncResyncReason). */
const RESYNC_REASON_RANK: Record<SyncResyncReason, number> = {
  "console-replaced": 6,
  "peer-outage": 5,
  "not-compared": 4,
  "write-failed": 3,
  "paused-key": 2,
  conflict: 1,
};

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
  /** Why `needsResync` is set (null when it is not): see SyncResyncReason. */
  resyncReason: SyncResyncReason | null;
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
  lastError: WingSyncError | null;
  /** Keys the loop breaker paused: not synced either way until `until`. */
  pausedKeys: WingSyncPausedKey[];
  /** Per console, how it answers our writes: for the first hardware test (docs/sync.md). */
  consoles: Record<SyncSide, WingSyncConsoleEcho>;
  strips: WingSyncStripStatus[];
}

export interface WingSyncEngineOptions {
  /** How long changes to one strip are gathered before being written. Default 30 ms. */
  debounceMs?: number;
  /** Paths per console whose last known value, last change/push/write/ack times are remembered (oldest dropped first). Default SYNC_KNOWN_MAX (12,852 paths exist: catalog templates x strips). */
  maxKnownPaths?: number;
  /** How long, after its ack, a written value is recognised as our own echo. Default 800 ms. */
  echoWindowMs?: number;
  /** How long a write that threw (timeout, socket) stays an echo candidate. Default 3000 ms. */
  uncertainEchoMs?: number;
  /** Loop-like reversals of one key in a row past which the key is paused. Default 6. */
  loopLimit?: number;
  /** How far back those reversals are counted. Default SYNC_LOOP_WINDOW_MS. */
  loopWindowMs?: number;
  /**
   * A reversal is loop-like when the push that causes it came at most this long after the ack of
   * our write of that key to that console: the console reacting to our write, not a person.
   * Default SYNC_LOOP_REACTION_MS.
   */
  loopReactionMs?: number;
  /** How long the loop breaker pauses a key. Default 3000 ms. */
  loopPauseMs?: number;
  /** Longest a sync write or dump is waited for. Default SYNC_IN_FLIGHT_MAX_MS. */
  inFlightMaxMs?: number;
  now?: () => number;
}

/** Consecutive failed heartbeats before a console is taken as down (one miss is often just a busy console). */
export const SYNC_HEARTBEAT_FAILURES_FOR_DOWN = 2;

/**
 * Longest a sync write is taken as still in flight. WingOscClient settles every request within its
 * queue wait (`maxQueueWaitMs`, 10 s by default) plus its request timeout (1 s): 11 s worst case;
 * 2 s more for slack. Past it, a write whose promise never settled is no longer "in flight" (it would
 * otherwise drop every move of its key on that console as a conflict, forever): it is treated like a
 * write that threw, and a resync is asked for.
 */
export const SYNC_IN_FLIGHT_MAX_MS = 13_000;

/**
 * After an echo matched, how long the newer acked writes of the key stay echo candidates; also how
 * long a push matching only a stale write is held before it is carried as the operator's move.
 */
export const SYNC_ECHO_SETTLE_MS = 150;

/** How far back the loop breaker counts reversals (slow loops, 150-200 ms a hop, are caught). */
export const SYNC_LOOP_WINDOW_MS = 8000;

/** See WingSyncEngineOptions.loopReactionMs. A person on the other console rarely moves that fast after a sync write, every time. */
export const SYNC_LOOP_REACTION_MS = 100;

/**
 * For the loop breaker only: a push coming later than SYNC_LOOP_REACTION_MS after our write still
 * counts as a loop-like reversal when it is this soon and its value is close to what we wrote (see
 * `loopNearValue`): a console storing or settling (a motor fader) a value its own way.
 */
export const SYNC_LOOP_NEAR_REACTION_MS = 500;

/**
 * How long after the ack of our write a push matching no write, with a value near it (`nearValue`),
 * is taken as the console's own take on that write ("stored"), on a console seen to push our writes
 * back (see `pushesBack`). Kept short: on such a console an operator's nudge that small, that soon,
 * is the price.
 */
export const SYNC_NEAR_REACTION_MS = 150;

/**
 * On a console not yet seen to push our writes back, a push that would be a reaction is held this
 * long: a second one, for a later write, says the console reacts (both are then taken as stored);
 * otherwise it is the operator's move and carried (or, pushed while our write was in flight, a
 * conflict: our write landed on it).
 */
export const SYNC_REACTION_HOLD_MS = 250;

/**
 * A write to a console no push of its key answered (no echo, no reaction) from when it was sent to
 * this long after its ack was left unanswered: the console does not push our writes back (see
 * `silent`). Generous: a console that does answers at once (SYNC_NEAR_REACTION_MS), and taking a
 * busy one's late answer for silence would forget that it pushes back.
 */
export const SYNC_UNANSWERED_MS = 400;

/** How long a key the loop breaker paused stays "tripped" (fast reactions accepted whatever their value) after its last trip. */
export const SYNC_TRIPPED_MEMORY_MS = 60_000;

/** Sync errors following an emitted one within this long are folded into one, emitted at its end. */
export const SYNC_ERROR_COALESCE_MS = 1000;

/** Pushed when a scene is recalled: every value of that console may have changed. */
export const SYNC_SCENE_CHANGE_PATHS: ReadonlySet<string> = new Set(["/$ctl/lib/$actidx", "/$ctl/lib/$active", "/$ctl/lib/$activeid"]);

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
  /** Its debounce is over: sent as soon as the strip's lane is free. */
  due?: boolean;
}

interface WrittenValue {
  /** Order of the write (per engine): tells two writes of one key apart. */
  seq: number;
  value: number | string;
  sentAt: number;
  /** When the write was acked (or threw); null while it is in flight. */
  at: number | null;
  /** The write threw: it may or may not have been applied. Lives `uncertainEchoMs`. */
  uncertain?: boolean;
  /** Shortened end of life, after an older echo matched. */
  expiresAt?: number;
  /**
   * A push matching no write came while this write was in flight: the console's reaction, or a
   * move it applied before (or right after) our write. What it holds once acked is not assumed.
   */
  disturbed?: boolean;
  /** A push of its key came while it was in flight or at most SYNC_UNANSWERED_MS after its ack. */
  heard?: boolean;
  /** Already weighed by `weighAnswer`. */
  checked?: boolean;
  /** A push was held as the possible reaction to it (on a console not seen to push back yet). */
  answered?: boolean;
}

interface RememberedWrite {
  path: string;
  entry: WrittenValue;
  /** `changeClock` when the write was sent. */
  tick: number;
}

/**
 * "maybe": would be "stored", but the console has not been seen to push our writes back: held
 * (SYNC_REACTION_HOLD_MS) to find out.
 */
type PushVerdict = "echo" | "stored" | "ambiguous" | "maybe" | "move";

interface PushClass {
  verdict: PushVerdict;
  /** "stored"/"maybe": pushed while the write it was taken for was still in flight. */
  inFlight?: boolean;
  /** "stored"/"maybe"/"echo": `seq` of the write it was taken for. */
  seq?: number;
  /** "echo": it came while the write was in flight or at most SYNC_NEAR_REACTION_MS after its ack (what an echo does). */
  prompt?: boolean;
  /** "echo": matched within echo tolerance, not exactly. */
  close?: boolean;
  /** "echo": ms after the matched write's ack, or, came before it (`beforeAck`), after it was sent. */
  lagMs?: number;
  beforeAck?: boolean;
}

/** A push held before it is carried: matching only a stale write, or a possible reaction on a console not yet seen to push back. */
interface DeferredPush {
  kind: "stale" | "reaction";
  change: WingSyncChange;
  at: number;
  /** `changeClock` when it was held: a write of its key to that console since then landed over it. */
  tick: number;
  timer: ReturnType<typeof setTimeout>;
  /** "reaction": pushed while the write was in flight. */
  inFlight?: boolean;
  /** "reaction": `seq` of the write it would be the reaction to. */
  seq?: number;
}

/** Sets `key` last, so a coalesced map keeps the order the changes arrived in. */
function setLast(map: Record<string, number | string>, key: string, value: number | string): void {
  delete map[key];
  map[key] = value;
}

/** `newer`'s values merged over `older`'s, into `older`. */
function mergeInto(older: Pending, newer: Pending): Pending {
  for (const [key, value] of Object.entries(newer.assignments)) {
    setLast(older.assignments, key, value);
    older.ticks[key] = newer.ticks[key] ?? 0;
  }
  return older;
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

const peerAddress = (sync: WingSyncConfig | undefined): string => (sync ? consoleAddress(sync.peerHost, sync.peerOscPort) : "");
const keyPath = (base: string, key: string): string => `${base}/${key.replace(/\./g, "/")}`;

/** One write sync made: the strip base it went to and the keys it set there. */
export interface WingSyncWrite {
  edge: SyncEdge;
  base: string;
  assignments: Record<string, number | string>;
}

/** The engine's events and their arguments. */
export interface WingSyncEngineEvents {
  "sync-error": [WingSyncError];
  write: [WingSyncWrite];
}

interface SideSubscription {
  handle: WingSyncSubscription;
  onChange: (c: WingSyncChange) => void;
  onGap: () => void;
}

/**
 * Everything the engine holds about one console. One instance per side for the engine's life:
 * reset in place, never replaced, and none of its maps reassigned. A lane, an initial sync or a
 * write settling after a re-attach looks the state up by side again and finds it emptied. Such a
 * write, even after a re-attach of the SAME endpoint object, still sets `ackedTime` and schedules a
 * weigh; only `known` is spared (its entry was forgotten, so it counts as consumed: see `ackWrite`).
 * Three lifetimes: what `resetAttachment` forgets (one endpoint plugged in); the weigh timer
 * (cleared by stop() only); `needsResync` (the settings': attach never clears it).
 */
class SyncSideState {
  // --- the plug: set by attach() ---
  endpoint: WingSyncEndpoint | null = null;
  /** The subscription the engine opened on `endpoint` (console B), with its listeners. */
  subscription: SideSubscription | null = null;
  // --- attachment-scoped: forgotten by resetAttachment() ---
  /** Values written to the console, in flight or recently acked, per path (see WrittenValue). */
  readonly written = new Map<string, WrittenValue[]>();
  /**
   * Last value pushed by the console, or acked by it, per path: lets a write that changes nothing
   * be skipped. Never set from a write still in flight (it may fail), nor from one that threw.
   */
  readonly known = new Map<string, number | string>();
  /**
   * Writes to the console not settled yet (acked, thrown or refused), per path. Kept apart from
   * `written`, whose entries an echo consumes: a write whose echo was taken (or an operator setting
   * the value it carries, taken for one) is still in flight until it settles, and a move pushed
   * meanwhile is overwritten by it (see `inFlight`).
   */
  readonly open = new Map<string, Set<WrittenValue>>();
  /**
   * When each path last changed by someone else than us (a push that is not an echo), as a tick of
   * `changeClock`: lets an initial sync tell which keys moved after it dumped them, and a live write
   * tell a concurrent move on its target.
   */
  readonly changedAt = new Map<string, number>();
  /** When each path was last written by sync, as a tick of `changeClock`. */
  readonly writtenAt = new Map<string, number>();
  /** Loop breaker: when (clock time) each path last pushed a move, and when our last write to it was acked. */
  readonly pushedTime = new Map<string, number>();
  readonly ackedTime = new Map<string, { at: number; value: number | string }>();
  /**
   * Seen to push our writes back (a push matched one of them, or reacted to two different ones).
   * Only then is a near push right after our write taken as the console's own take on it
   * ("stored"); a console that does not echo cannot react either, so there such a push is the
   * operator's. Learned per endpoint: forgotten on attach.
   */
  pushesBack = false;
  /**
   * Seen to leave one of our writes unanswered (no push of its key from when it was sent to
   * SYNC_NEAR_REACTION_MS after its ack): it does not push our writes back. Until a prompt echo says
   * otherwise, two possible reactions are not taken as proof that it does (they are two operator's
   * moves), and a `pushesBack` learned before (an operator setting the value just written, by
   * chance) is forgotten. See `noteSilentWrites`.
   */
  silent = false;
  /**
   * Since `pushesBack` was learned, a push was not carried on the strength of it (a possible
   * reaction dropped, one taken as "stored", or a value within echo tolerance but not exact taken as
   * an echo). Should the console turn out `silent`, those were its operator's moves, lost: a resync
   * is asked for then.
   */
  doubtful = false;
  /**
   * While it is `silent`: the write (`seq`) of the first exact prompt echo seen since. There, one
   * such echo may be its operator setting the value just written, by chance: an echo of a second,
   * different write is needed to learn `pushesBack` again.
   */
  echoProof: number | null = null;
  /** The lag of the last push taken for an echo (see WingSyncConsoleEcho). */
  lastEcho: { lagMs: number; beforeAck: boolean } | null = null;
  /** Heartbeat misses in a row. */
  heartbeatFailures = 0;
  /** Taken as down by its heartbeat (SYNC_HEARTBEAT_FAILURES_FOR_DOWN misses in a row). */
  down = false;

  // --- engine-run-scoped: cleared by stop() only ---
  /**
   * Weighs its acked writes once SYNC_UNANSWERED_MS is over (`noteSilentWrites`), so a console
   * leaving a write unanswered is known as `silent` then, not only at its next push or status.
   */
  weighTimer: ReturnType<typeof setTimeout> | null = null;
  // --- configuration-scoped: cleared by configure() (sync off) and a verified check, never by attach() ---
  /** It may hold values sync did not carry (see WingSyncStatus.needsResync). */
  needsResync = false;

  /** What attach() forgets. Not the weigh timer, not `needsResync`, not the endpoint or subscription (attach handles those). */
  resetAttachment(): void {
    this.known.clear();
    this.written.clear();
    this.open.clear();
    this.changedAt.clear();
    this.writtenAt.clear();
    this.pushedTime.clear();
    this.ackedTime.clear();
    this.pushesBack = false;
    this.silent = false;
    this.doubtful = false;
    this.echoProof = null;
    this.lastEcho = null;
    this.heartbeatFailures = 0;
    this.down = false;
  }

  /** Closes the subscription the engine opened, if any. */
  detachSubscription(): void {
    const sub = this.subscription;
    if (!sub) {
      return;
    }
    sub.handle.off("change", sub.onChange);
    sub.handle.off("renewal-gap", sub.onGap);
    sub.handle.close();
    this.subscription = null;
  }

  clearWeighTimer(): void {
    if (this.weighTimer) {
      clearTimeout(this.weighTimer);
    }
    this.weighTimer = null;
  }
}

/**
 * Emits "write" ({ edge, base, assignments }) after each live or initial write and "sync-error"
 * (WingSyncError) on a failed one — not "error", which would throw without a listener. Errors are
 * rate-limited (SYNC_ERROR_COALESCE_MS); `status().counters.errors` counts every one.
 */
export class WingSyncEngine extends EventEmitter<WingSyncEngineEvents> {
  private sync: WingSyncConfig | undefined;
  /** Bumped by every configure() that changes the settings: a run that started under older ones re-resolves or stops. */
  private generation = 0;
  private readonly byA = new Map<string, ResolvedStripSync>();
  private readonly byB = new Map<string, ResolvedStripSync>();
  /** Per console: see SyncSideState. */
  private readonly sides: Readonly<Record<SyncSide, SyncSideState>> = { A: new SyncSideState(), B: new SyncSideState() };
  private changeClock = 0;
  /** Per target strip ("side|base"): changes gathering (timer running) or due, waiting for the lane. */
  private readonly pending = new Map<string, Pending>();
  /** Per target strip: the flush being sent. One at a time: see the class doc. */
  private readonly lanes = new Map<string, Promise<void>>();
  /** Strips ("side|base") an initial sync is writing: their live writes wait in `held` until it is done. */
  private readonly holds = new Map<string, number>();
  private readonly held = new Map<string, Pending>();
  /** Pushes matching only a stale write ("side|path"), held SYNC_ECHO_SETTLE_MS: see the class doc. */
  private readonly deferred = new Map<string, DeferredPush>();
  private writeSeq = 0;
  /** Loop breaker: per "stripId|key", the side last written and the recent loop-like reversals in a row. */
  private readonly bounces = new Map<string, { lastTarget: SyncSide; streak: number[] }>();
  /** Loop breaker: keys ("stripId|key") paused until the given time. */
  private readonly pausedKeys = new Map<string, { until: number; timer: ReturnType<typeof setTimeout> }>();
  /**
   * Keys ("stripId|key") the loop breaker paused, with when it last did: for SYNC_TRIPPED_MEMORY_MS
   * from then, on a console seen to push our writes back, its fast reaction (within `loopReactionMs`)
   * to our write of that key is taken as how it stores the value whatever the value (not only a
   * near one), so the next single move does not start the loop (and trip the breaker) again.
   */
  private readonly tripped = new Map<string, number>();
  /**
   * Per target strip ("side|base"): the keys of the flush being sent that are not sent yet, with the
   * tick of the change each carries. A flush of several sections sends one chunk at a time; until
   * its chunk goes, a key is "on its way" all the same (see `isConflict`, `dropReverse`).
   */
  private readonly outgoing = new Map<string, Map<string, number>>();
  /** Bumped by stop(): a lane or initial sync from before it must not touch what came after. */
  private epoch = 0;
  private counters = emptyCounters();
  private lastError: WingSyncError | null = null;
  private configIssue: string | null = null;
  private offNotSaved: string | null = null;
  /** Error rate limit: while the timer runs, errors are counted in `suppressed` instead of emitted. */
  private errorTimer: ReturnType<typeof setTimeout> | null = null;
  private suppressedErrors = 0;
  private peerState: SyncPeerState = "disabled";
  private peerError: string | null = null;
  /** See WingSyncStatus.resyncReason. */
  private resyncReason: SyncResyncReason | null = null;
  /** Bumped by every reason to resync: a check that started before one came up does not clear the flag. */
  private resyncSerial = 0;
  /** Set by stop(): a write still in flight then must not report or publish anything. */
  private stopped = false;
  private readonly debounceMs: number;
  private readonly maxKnownPaths: number;
  private readonly echoWindowMs: number;
  private readonly uncertainEchoMs: number;
  private readonly loopLimit: number;
  private readonly loopWindowMs: number;
  private readonly loopReactionMs: number;
  private readonly loopPauseMs: number;
  private readonly inFlightMaxMs: number;
  private readonly now: () => number;

  constructor(opts: WingSyncEngineOptions = {}) {
    super();
    this.debounceMs = opts.debounceMs ?? 30;
    this.maxKnownPaths = Math.max(1, opts.maxKnownPaths ?? SYNC_KNOWN_MAX);
    this.echoWindowMs = opts.echoWindowMs ?? 800;
    this.uncertainEchoMs = opts.uncertainEchoMs ?? 3000;
    this.loopLimit = opts.loopLimit ?? 6;
    this.loopWindowMs = opts.loopWindowMs ?? SYNC_LOOP_WINDOW_MS;
    this.loopReactionMs = opts.loopReactionMs ?? SYNC_LOOP_REACTION_MS;
    this.loopPauseMs = opts.loopPauseMs ?? 3000;
    this.inFlightMaxMs = opts.inFlightMaxMs ?? SYNC_IN_FLIGHT_MAX_MS;
    this.now = opts.now ?? Date.now;
  }

  /**
   * Applies new settings. The same settings again (every unrelated config save) change nothing.
   * Otherwise each pending write still allowed by the new rules (same strip mapping, edge and
   * scopes) is sent at once; the rest is dropped. A run in progress (initial sync, flush) re-checks
   * the new rules before its next strip or chunk. Turning sync on, or pointing it at another peer,
   * starts with `needsResync` set: nothing says the two consoles match.
   */
  configure(sync: WingSyncConfig | undefined): void {
    // The first configure after stop() is a restart: whatever happened meanwhile went unseen.
    const restarting = this.stopped;
    this.stopped = false;
    if (isDeepStrictEqual(sync, this.sync)) {
      if (restarting) {
        this.flagResync("A", "not-compared");
        this.flagResync("B", "not-compared");
      }
      return;
    }
    const previous = this.sync;
    this.sync = sync;
    this.generation++;
    this.byA.clear();
    this.byB.clear();
    for (const strip of listSyncedStrips(sync)) {
      this.byA.set(`${strip.kind}:${strip.a}`, strip);
      this.byB.set(`${strip.kind}:${strip.b}`, strip);
    }
    if (!sync?.enabled) {
      this.tripped.clear();
      this.peerState = "disabled";
      this.sides.A.needsResync = false;
      this.sides.B.needsResync = false;
      this.resyncReason = null;
      this.resyncSerial++;
    } else if (restarting || !previous?.enabled || peerAddress(previous) !== peerAddress(sync)) {
      this.flagResync("A", "not-compared");
      this.flagResync("B", "not-compared");
    }
    for (const [id, entry] of [...this.held.entries()]) {
      const still = this.revalidate(entry);
      if (still) {
        this.held.set(id, still);
      } else {
        this.held.delete(id);
      }
    }
    for (const [id, entry] of [...this.pending.entries()]) {
      clearTimeout(entry.timer);
      const still = this.revalidate(entry);
      if (!still) {
        this.pending.delete(id);
        continue;
      }
      still.due = true;
      this.pending.set(id, still);
    }
    for (const id of [...this.pending.keys()]) {
      this.kick(id);
    }
  }

  /**
   * Turns sync off at once, as configure() with the same settings turned off does, before the
   * settings saying so are saved (the plugin's panic OFF). True when it was on; false when it was off
   * already, or stopped (stop() is not undone).
   */
  halt(): boolean {
    if (this.stopped || !this.sync?.enabled) {
      return false;
    }
    this.configure({ ...this.sync, enabled: false });
    return true;
  }

  getConfig(): WingSyncConfig | undefined {
    return this.sync;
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
    const state = this.sides[side];
    state.detachSubscription();
    const replaced = endpoint !== null && state.endpoint !== null && state.endpoint !== endpoint;
    state.endpoint = endpoint;
    // Another console (or a new connection to it) took this side's place: nothing says it holds what
    // the previous one did. The plugin also calls `consoleReplaced` when console A's host changes,
    // since it detaches the old client before attaching the new one.
    if (replaced) {
      this.consoleReplaced();
    }
    state.resetAttachment();
    for (const [key, d] of [...this.deferred.entries()]) {
      if (!key.startsWith(`${side}|`)) {
        continue;
      }
      clearTimeout(d.timer);
      this.deferred.delete(key);
    }
    if (endpoint && opts.subscribe && endpoint.subscribe) {
      const handle = endpoint.subscribe();
      const onChange = (c: WingSyncChange) => this.handleChange(side, c);
      const onGap = () => this.invalidate(side);
      handle.on("change", onChange);
      handle.on("renewal-gap", onGap);
      state.subscription = { handle, onChange, onGap };
    }
  }

  /**
   * Reported in `status()`; the plugin owns console B's connection. B answering again after an
   * error may have missed pushes both ways: see `markDesynced`.
   */
  setPeerState(state: SyncPeerState, error?: string): void {
    if (this.peerState === "error" && state === "connected") {
      this.markDesynced("B");
    }
    this.peerState = state;
    this.peerError = error ?? null;
  }

  /**
   * One heartbeat of a console (the plugin reads a cheap leaf of each regularly). The first miss
   * already forgets what the console was thought to hold (its pushes may be getting lost), but it is
   * taken as down (and, back, `markDesynced`) only after SYNC_HEARTBEAT_FAILURES_FOR_DOWN misses in a
   * row: a single miss is most often a busy console, and would make the resync flag flap. For console
   * B this also drives the peer state.
   */
  noteHeartbeat(side: SyncSide, ok: boolean, error?: string): void {
    const state = this.sides[side];
    if (!ok) {
      state.heartbeatFailures++;
      if (state.heartbeatFailures === 1) {
        this.invalidate(side);
      }
      if (state.heartbeatFailures >= SYNC_HEARTBEAT_FAILURES_FOR_DOWN) {
        state.down = true;
        if (side === "B") {
          this.setPeerState("error", error ?? "console B does not answer");
        }
      }
      return;
    }
    state.heartbeatFailures = 0;
    if (state.down) {
      state.down = false;
      this.markDesynced(side);
    }
    if (side === "B") {
      this.setPeerState("connected");
    }
  }

  /**
   * Console `side` was unreachable for a while (or its pushes were missed): what it was thought to
   * hold is forgotten, and, while sync is on, the status asks for a resync.
   */
  markDesynced(side: SyncSide): void {
    this.invalidate(side);
    this.flagResync(side, "peer-outage");
  }

  /**
   * One of the consoles was replaced (console A's host changed, or another endpoint attached in its
   * place): while sync is on, both sides may hold values sync did not carry.
   */
  consoleReplaced(): void {
    this.flagResync("A", "console-replaced");
    this.flagResync("B", "console-replaced");
  }

  /** A console's pushes may have been missed (subscription gap, scene recall): forget what it was thought to hold. */
  invalidate(side: SyncSide): void {
    this.sides[side].known.clear();
  }

  /**
   * Stops everything: pending writes, timers, B's subscription. Endpoints are detached. Lanes and
   * initial-sync holds are forgotten: a write still out settles into nothing, and a restart starts
   * with free lanes.
   */
  stop(): void {
    this.stopped = true;
    this.epoch++;
    this.cancelPending();
    this.held.clear();
    this.lanes.clear();
    this.holds.clear();
    this.outgoing.clear();
    this.bounces.clear();
    this.tripped.clear();
    for (const p of this.pausedKeys.values()) {
      clearTimeout(p.timer);
    }
    this.pausedKeys.clear();
    for (const d of this.deferred.values()) {
      clearTimeout(d.timer);
    }
    this.deferred.clear();
    if (this.errorTimer) {
      clearTimeout(this.errorTimer);
    }
    this.errorTimer = null;
    this.suppressedErrors = 0;
    for (const state of Object.values(this.sides)) {
      state.clearWeighTimer();
    }
    this.attach("A", null);
    this.attach("B", null);
  }

  /**
   * Why the stored sync settings could not be used as saved (null: they can, or were saved again).
   * Shown as `status().configIssue` until cleared; setting one also emits it as a sync-error.
   */
  setConfigIssue(message: string | null): void {
    this.configIssue = message;
    if (message) {
      this.recordError({ message }, { urgent: true });
    }
  }

  /** See `status().offNotSaved`: set by the plugin when a panic OFF in force could not be saved, null once saved. */
  setOffNotSaved(message: string | null): void {
    this.offNotSaved = message;
  }

  /** One push from `side`. Cheap and synchronous: anything to write is queued. */
  handleChange(side: SyncSide, change: WingSyncChange): void {
    const state = this.sides[side];
    if (this.stopped) {
      return;
    }
    if (SYNC_SCENE_CHANGE_PATHS.has(change.path)) {
      // A recall rewrites the whole console: what it was thought to hold no longer stands.
      this.invalidate(side);
      return;
    }
    if (!this.sync?.enabled || change.shadow) {
      return;
    }
    const resolved = this.resolvePush(side, change.path);
    if (!resolved) {
      return;
    }
    this.counters.changesSeen++;

    const sticky = this.isTripped(`${resolved.strip.kind}:${resolved.strip.a}|${resolved.key}`);
    this.noteSilentWrites(side);
    this.noteHeard(side, change.path);
    const pushed = this.classifyPush(side, change.path, change.value, sticky);
    let verdict = pushed.verdict;
    // Pushed while our write was in flight: the console may still apply our write over it (or it
    // came right after): what it holds is not assumed until something says so (see ackWrite).
    // "ambiguous": the late echo of an older write after a newer one was acked (the console holds
    // the newer value), or the operator going back to it: not known until the hold settles it.
    // Stored, a late echo would make the next write of that value be skipped as matching
    // (regression: mute 1, 0, 1 40 ms apart, echoes 60 ms after the ack, left B on 0 unflagged).
    if (((verdict === "stored" || verdict === "maybe") && pushed.inFlight) || verdict === "ambiguous") {
      state.known.delete(change.path);
    } else {
      setBounded(state.known, change.path, change.value, this.maxKnownPaths);
    }
    const deferredId = `${side}|${change.path}`;
    if (verdict === "echo" && pushed.lagMs !== undefined) {
      state.lastEcho = { lagMs: Math.round(pushed.lagMs), beforeAck: !!pushed.beforeAck };
    }
    if (verdict === "echo" && pushed.prompt && isContinuous(change.path, change.value)) {
      // It pushes our writes back: a possible reaction held on this console was one. (Only a
      // prompt echo says so: the same value set by the operator a while later is no evidence, and
      // neither is a push matching a stale write, which may be the operator going back to it. Nor
      // is one of a switch or a choice: an operator pressing the mute just written is no rarity.)
      // On a console seen to leave a write unanswered, one exact echo may still be its operator
      // setting that value at once: the echo of a second, different write is needed.
      if (!state.silent) {
        this.learnPushesBack(side);
      } else if (pushed.close || state.echoProof === null || state.echoProof === pushed.seq) {
        if (!pushed.close) {
          state.echoProof = pushed.seq ?? null;
        }
      } else {
        this.learnPushesBack(side);
      }
    } else if (verdict === "maybe" && !state.silent && this.heldReactionTo(side, pushed.seq ?? 0)) {
      // A second reaction, to a later write: the console reacts to our writes. (Not on a console
      // seen to leave a write unanswered: there, those are two moves of its operator.)
      this.learnPushesBack(side);
      verdict = "stored";
      // Taken as how the console stored that write, like classifyPush does for "stored".
      this.consumeThrough(side, change.path, pushed.seq ?? 0);
    }
    const still = this.deferred.get(deferredId);
    if (still) {
      clearTimeout(still.timer);
      this.deferred.delete(deferredId);
      if (still.kind === "reaction") {
        // A reaction to the same write, or a move: the console pushes in order, the newer push
        // supersedes the held one (held again below if it is a possible reaction itself).
        if (verdict === "move") {
          this.resolveHeldReaction(side, still);
        }
      } else if (verdict === "move") {
        // The push held back matched a stale write: this push matching a later one says it was that
        // write's late echo; one matching nothing says it was the operator's.
        this.carry(side, still.change, still.at, still.tick);
      } else {
        this.counters.echoesIgnored++;
      }
    }
    if (verdict === "echo" || verdict === "stored") {
      // "stored": the console's own take on our write (see classifyPush): never carried back,
      // never a move that could win a conflict.
      this.counters.echoesIgnored++;
      if (verdict === "stored" || pushed.close) {
        state.doubtful = true;
      }
      return;
    }
    const at = this.now();
    if (verdict === "ambiguous" || verdict === "maybe") {
      const timer = setTimeout(() => {
        const held = this.deferred.get(deferredId);
        if (held?.timer !== timer) {
          return;
        }
        this.deferred.delete(deferredId);
        if (held.kind === "reaction") {
          this.resolveHeldReaction(side, held);
        } else {
          this.carry(side, held.change, held.at, held.tick);
        }
      }, verdict === "maybe" ? SYNC_REACTION_HOLD_MS : SYNC_ECHO_SETTLE_MS);
      timer.unref?.();
      this.deferred.set(
        deferredId,
        verdict === "maybe"
          ? { kind: "reaction", change, at, tick: this.changeClock, timer, inFlight: !!pushed.inFlight, seq: pushed.seq ?? 0 }
          : { kind: "stale", change, at, tick: this.changeClock, timer },
      );
      return;
    }
    this.carry(side, change, at);
  }

  /** Whether the loop breaker paused key `id` within SYNC_TRIPPED_MEMORY_MS (an older trip is forgotten). */
  private isTripped(id: string): boolean {
    const at = this.tripped.get(id);
    if (at === undefined) {
      return false;
    }
    if (this.now() - at <= SYNC_TRIPPED_MEMORY_MS) {
      return true;
    }
    this.tripped.delete(id);
    return false;
  }

  /** Whether a possible reaction of `side` is held that was taken for an older write than `seq`. */
  private heldReactionTo(side: SyncSide, seq: number): boolean {
    for (const [id, d] of this.deferred) {
      if (id.startsWith(`${side}|`) && d.kind === "reaction" && (d.seq ?? 0) < seq) {
        return true;
      }
    }
    return false;
  }

  /** Console `side` pushes our writes back: the possible reactions held for it were reactions. */
  private learnPushesBack(side: SyncSide): void {
    const state = this.sides[side];
    state.pushesBack = true;
    state.silent = false;
    state.echoProof = null;
    for (const [id, d] of [...this.deferred.entries()]) {
      if (!id.startsWith(`${side}|`) || d.kind !== "reaction") {
        continue;
      }
      clearTimeout(d.timer);
      this.deferred.delete(id);
      this.counters.echoesIgnored++;
      state.doubtful = true;
      // That write was answered (stored its own way): its entry, and every older one, is consumed as
      // a "stored" verdict does. Left alive, it would take a later move within echo tolerance of it
      // for its echo, and drop it (regression: B nudged one step half a second later, kept apart).
      this.consumeThrough(side, d.change.path, d.seq ?? 0);
    }
  }

  /** Drops the writes of `path` to `side` up to `seq` (the one a push was taken as the reaction to, and older ones). */
  private consumeThrough(side: SyncSide, path: string, seq: number): void {
    const written = this.sides[side].written;
    const list = written.get(path);
    if (!list) {
      return;
    }
    const left = list.filter((w) => w.seq > seq);
    if (left.length === 0) {
      written.delete(path);
    } else {
      written.set(path, left);
    }
  }

  /** A push of `path` from `side` now: the writes of it in flight, or acked at most SYNC_UNANSWERED_MS ago, were answered. */
  private noteHeard(side: SyncSide, path: string): void {
    const now = this.now();
    const written = this.sides[side].written;
    for (const w of written.get(path) ?? []) {
      if (w.at === null || now - w.at <= SYNC_UNANSWERED_MS) {
        w.heard = true;
      }
    }
  }

  /**
   * Weighs every write to `side` whose time to be answered is over (see `weighAnswer`), and drops
   * the entries past their life on the way (as `liveWrites` does), so the scan only ever covers
   * the writes of the last echo window (regression: the 7,296 entries of a 48-strip initial sync
   * to a console that does not echo stayed, scanned on every push of it).
   */
  private noteSilentWrites(side: SyncSide): void {
    const now = this.now();
    for (const [path, list] of [...this.sides[side].written]) {
      for (const w of list) {
        this.weighAnswer(side, w, now);
      }
      if (list.some((w) => !this.alive(w, now))) {
        this.liveWrites(side, path);
      }
    }
  }

  /**
   * Once SYNC_UNANSWERED_MS after its ack is over, whether write `w` was answered (`heard`). A
   * console that pushes our writes back answers every one of them at once (an echo, or its own take
   * on it): one that left a write unanswered does not (`silent`), whatever was learned. If it was
   * taken to, pushes not carried on the strength of that (`doubtful`) were its operator's moves:
   * lost, so a resync is asked for.
   */
  private weighAnswer(side: SyncSide, w: WrittenValue, now: number): void {
    const state = this.sides[side];
    if (w.checked || w.at === null || w.uncertain || now - w.at <= SYNC_UNANSWERED_MS) {
      return;
    }
    w.checked = true;
    if (w.heard) {
      return;
    }
    if (state.pushesBack && state.doubtful) {
      this.flagResync(side, "conflict");
    }
    state.doubtful = false;
    state.echoProof = null;
    state.silent = true;
    state.pushesBack = false;
  }

  /**
   * A possible reaction held on a console not seen to push back turned out to be the operator's
   * move. Pushed after our write's ack, it is carried. Pushed while the write was in flight, our
   * write landed after it: the console holds ours, the move is lost; carried, it would swap the two
   * consoles' values, so it is a conflict (and a resync is asked for), like `carry` does.
   */
  private resolveHeldReaction(side: SyncSide, held: DeferredPush): void {
    if (!held.inFlight) {
      this.carry(side, held.change, held.at, held.tick);
      return;
    }
    if (this.stopped || !this.sync?.enabled) {
      return;
    }
    const resolved = this.resolvePush(side, held.change.path);
    if (!resolved || !resolved.strip.edges.includes(edgeFrom(side))) {
      return;
    }
    this.counters.conflicts++;
    this.flagResync(side, "conflict");
  }

  /** Writes everything still waiting for its debounce now, and waits for every lane to be idle (tests, shutdown). */
  async flushPending(): Promise<void> {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.due = true;
    }
    for (const id of [...this.pending.keys()]) {
      this.kick(id);
    }
    while (this.lanes.size > 0) {
      await Promise.all([...this.lanes.values()]);
    }
  }

  /**
   * Brings every synced strip (or `opts.strips`) of one console to the other's values for its
   * scopes: dumps both, plans like a channel copy (`planTransfer`), writes only the keys that differ.
   * Only strips that sync are touched; any other in `opts.strips` is SKIPPED. Each strip is resolved
   * against the settings as they are when its turn comes, and each chunk re-checked if they changed
   * meanwhile (a strip no longer synced the same way stops with an ERROR).
   */
  async initialSync(opts: WingSyncInitialOptions = {}): Promise<WingSyncReport> {
    const dryRun = !!opts.dryRun;
    const generation = this.generation;
    const serial = this.resyncSerial;
    const refs: SyncStripRef[] = opts.strips ?? this.syncedStrips().map((strip) => ({ kind: strip.kind, a: strip.a }));
    const reports: WingSyncStripReport[] = [];
    for (const ref of refs) {
      const strip = this.byA.get(`${ref.kind}:${ref.a}`);
      if (this.stopped || !strip) {
        const b = this.sync?.strips.find((s) => s.kind === ref.kind && s.a === ref.a)?.b ?? ref.a;
        const error = this.stopped ? "sync stopped" : this.generation !== generation ? "not synced (settings changed during the run)" : "not synced";
        reports.push({ kind: ref.kind, a: ref.a, b, edge: null, scopes: [], changed: [], status: this.stopped ? "ERROR" : "SKIPPED", error });
        continue;
      }
      const base = { kind: strip.kind, a: strip.a, b: strip.b, scopes: strip.scopes };
      const master = this.sync?.master ?? "A";
      const edge = opts.edge
        ? strip.edges.includes(opts.edge) ? opts.edge : null
        : strip.edges.length > 1 ? edgeFrom(master) : (strip.edges[0] ?? null);
      if (!edge) {
        reports.push({ ...base, edge: null, changed: [], status: "SKIPPED", error: `direction ${strip.direction} does not allow ${opts.edge}` });
        continue;
      }
      reports.push({ ...base, edge, ...(await this.syncStrip(strip, edge, dryRun)) });
    }
    // Cleared only by a run that checked something and nothing else: every synced strip written or
    // found equal, none SKIPPED (a forced edge leaves those unchecked), the settings unchanged.
    const verified =
      !dryRun && !opts.strips && !this.stopped && this.generation === generation &&
      reports.some((r) => r.status === "OK") && reports.every((r) => r.status === "OK");
    if (verified) {
      this.clearResync(serial);
    }
    return {
      dryRun,
      ok: reports.every((r) => r.status === "OK" || r.status === "DRY RUN" || r.status === "SKIPPED"),
      totalChanged: reports.reduce((n, r) => n + r.changed.length, 0),
      strips: reports,
    };
  }

  /**
   * Engine state; with `compare` (default true) also dumps both consoles and counts differing keys
   * per strip. A compare of every synced strip (at least one) that finds no difference clears
   * `needsResync`.
   */
  async status(opts: { compare?: boolean } = {}): Promise<WingSyncStatus> {
    const compare = opts.compare ?? true;
    // Writes whose time to be answered ran out since the last push: weighed now (see weighAnswer).
    this.noteSilentWrites("A");
    this.noteSilentWrites("B");
    const generation = this.generation;
    const serial = this.resyncSerial;
    const strips: WingSyncStripStatus[] = [];
    let comparedClean = compare && this.sides.A.endpoint !== null && this.sides.B.endpoint !== null;
    let compared = 0;
    for (const s of this.syncedStrips()) {
      const row: WingSyncStripStatus = {
        kind: s.kind, a: s.a, b: s.b, direction: s.direction, edges: s.edges, scopes: s.scopes, origin: s.origin,
      };
      const [epA, epB] = [this.sides.A.endpoint, this.sides.B.endpoint];
      if (compare && epA && epB) {
        try {
          const dumpA = await this.bounded(epA.dump(stripBase(s.kind, s.a)), `dump of A ${stripBase(s.kind, s.a)}`);
          const dumpB = await this.bounded(epB.dump(stripBase(s.kind, s.b)), `dump of B ${stripBase(s.kind, s.b)}`);
          const planned = this.plan(s, dumpA, dumpB);
          const baseB = stripBase(s.kind, s.b);
          const differing = diffTransfer(dumpB, planned, (next, current, key) => syncValuesEqual(next, current, keyPath(baseB, key))).map((d) => d.key);
          row.inSync = Object.keys(planned).length - differing.length;
          row.outOfSync = differing.length;
          row.differing = differing;
          compared++;
          if (differing.length > 0) {
            comparedClean = false;
          }
        } catch (err) {
          row.error = errorMessage(err);
          comparedClean = false;
        }
      }
      strips.push(row);
    }
    if (comparedClean && compared > 0 && this.sync?.enabled && !this.stopped && this.generation === generation) {
      this.clearResync(serial);
    }
    const lastActivity = this.sides.B.endpoint?.getLastActivityAt?.() ?? null;
    const now = this.now();
    const pausedKeys: WingSyncPausedKey[] = [];
    for (const [id, p] of this.pausedKeys) {
      if (p.until <= now) {
        continue;
      }
      const [stripId = "", key = ""] = splitKeyId(id);
      pausedKeys.push({ strip: stripLabel(stripId), key, until: new Date(p.until).toISOString() });
    }
    return {
      enabled: !!this.sync?.enabled,
      master: this.sync?.master ?? "A",
      peer: {
        host: this.sync?.peerHost ?? "",
        port: this.sync?.peerOscPort ?? 2223,
        state: this.peerState,
        lastActivityAt: lastActivity === null ? null : new Date(lastActivity).toISOString(),
        error: this.peerError,
        needsResync: this.sides.B.needsResync,
      },
      needsResync: this.sides.A.needsResync || this.sides.B.needsResync,
      resyncReason: this.sides.A.needsResync || this.sides.B.needsResync ? this.resyncReason : null,
      configIssue: this.configIssue,
      offNotSaved: this.offNotSaved,
      configWarning: this.sync ? peerHostFormatProblem(this.sync.peerHost) : null,
      consoleAttached: this.sides.A.endpoint !== null,
      peerAttached: this.sides.B.endpoint !== null,
      counters: { ...this.counters },
      lastError: this.lastError,
      pausedKeys,
      consoles: { A: this.consoleEcho("A"), B: this.consoleEcho("B") },
      strips,
    };
  }

  private consoleEcho(side: SyncSide): WingSyncConsoleEcho {
    const last = this.sides[side].lastEcho;
    return {
      pushesBack: this.sides[side].pushesBack,
      silent: this.sides[side].silent,
      lastEchoLagMs: last?.lagMs ?? null,
      lastEchoBeforeAck: last?.beforeAck ?? null,
      down: this.sides[side].down,
    };
  }

  /** Zeroes the counters and `lastError`. `configIssue` and `needsResync` stay. */
  resetCounters(): void {
    this.counters = emptyCounters();
    this.lastError = null;
  }

  private flagResync(side: SyncSide, reason: SyncResyncReason): void {
    if (!this.sync?.enabled || this.stopped) {
      return;
    }
    const wasSet = this.sides.A.needsResync || this.sides.B.needsResync;
    this.sides[side].needsResync = true;
    this.resyncSerial++;
    if (!wasSet || !this.resyncReason || RESYNC_REASON_RANK[reason] >= RESYNC_REASON_RANK[this.resyncReason]) {
      this.resyncReason = reason;
    }
  }

  /** Clears the flag, unless a new reason to resync came up since `serial` was read. */
  private clearResync(serial: number): void {
    if (serial !== this.resyncSerial) {
      return;
    }
    this.sides.A.needsResync = false;
    this.sides.B.needsResync = false;
    this.resyncReason = null;
    // A verified check: whatever was not carried on the strength of `pushesBack` before it is in
    // step now; a console later turning out silent loses nothing that came before.
    this.sides.A.doubtful = false;
    this.sides.B.doubtful = false;
  }

  /** The synced strip and dump key a push of `side` is about, or null when sync does not carry it. */
  private resolvePush(side: SyncSide, path: string): { strip: ResolvedStripSync; key: string } | null {
    const parsed = parseStripPath(path);
    if (!parsed) {
      return null;
    }
    const strip = (side === "A" ? this.byA : this.byB).get(`${parsed.kind}:${parsed.index}`);
    if (!strip || !scopeOfKey(parsed.key, strip.scopes) || !isWritableKey(path, parsed.key) || !isSyncableKey(strip, parsed.key)) {
      return null;
    }
    return { strip, key: parsed.key };
  }

  /**
   * A push that is not (or no longer taken as) our echo: the operator moved the key on `side`
   * (pushed at `at`). Queued for the other console if the strip's direction allows. `heldSince`: the
   * push was held (see `deferred`) from that `changeClock` tick on.
   */
  private carry(side: SyncSide, change: WingSyncChange, at: number, heldSince?: number): void {
    if (this.stopped || !this.sync?.enabled) {
      return;
    }
    const resolved = this.resolvePush(side, change.path);
    if (!resolved) {
      return;
    }
    const { strip, key } = resolved;
    const tick = ++this.changeClock;
    setBounded(this.sides[side].changedAt, change.path, tick, this.maxKnownPaths);
    setBounded(this.sides[side].pushedTime, change.path, at, this.maxKnownPaths);
    const edge = edgeFrom(side);
    if (!strip.edges.includes(edge)) {
      return;
    }
    if (this.inFlight(side, change.path)) {
      // A move pushed while our write of the key to this console is not acked yet: the console
      // pushes in order, so it applied the move before our write, which then overwrote it. The
      // console holds our value, the other console's: carrying the move would swap the two. The
      // move is lost, though: a resync is asked for.
      this.counters.conflicts++;
      this.flagResync(side, "conflict");
      return;
    }
    if (heldSince !== undefined && (this.sides[side].writtenAt.get(change.path) ?? 0) > heldSince) {
      // Held, then sync wrote the key to this console (the other console's move, carried meanwhile):
      // that write landed over the move, so the console holds the other's value. Carried now, the
      // move would swap the two (regression: both moved within the hold, each ended with the other's
      // value, no resync). The move is lost: a resync is asked for.
      this.counters.conflicts++;
      this.flagResync(side, "conflict");
      return;
    }
    this.enqueue(side, strip, key, change.value, tick);
  }

  /** Queues `key` = `value` from `source` for the other console's strip, under that strip's debounce. */
  private enqueue(source: SyncSide, strip: ResolvedStripSync, key: string, value: number | string, tick: number): void {
    const target = other(source);
    const base = stripBase(strip.kind, target === "A" ? strip.a : strip.b);
    const id = `${target}|${base}`;
    const entry = this.pending.get(id);
    if (entry) {
      // Latest value wins; the window started at the first change, so a long drag still flushes
      // every debounceMs instead of waiting for the knob to stop (or, due, as soon as the lane frees).
      setLast(entry.assignments, key, value);
      entry.ticks[key] = tick;
      return;
    }
    const pendingEntry: Pending = {
      base,
      edge: edgeFrom(source),
      sourceKey: `${strip.kind}:${source === "A" ? strip.a : strip.b}`,
      stripId: `${strip.kind}:${strip.a}`,
      assignments: { [key]: value },
      ticks: { [key]: tick },
    };
    pendingEntry.timer = setTimeout(() => {
      pendingEntry.due = true;
      this.kick(id);
    }, this.debounceMs);
    pendingEntry.timer.unref?.();
    this.pending.set(id, pendingEntry);
  }

  /** Starts the due write of strip `id` unless its lane is busy (it then starts when the lane frees). */
  private kick(id: string): void {
    if (this.stopped || this.lanes.has(id)) {
      return;
    }
    const entry = this.pending.get(id);
    if (!entry?.due) {
      return;
    }
    this.pending.delete(id);
    clearTimeout(entry.timer);
    if (this.holds.has(id)) {
      const parked = this.held.get(id);
      this.held.set(id, parked ? mergeInto(parked, entry) : clonePending(entry));
      return;
    }
    const target: SyncSide = id.startsWith("A|") ? "A" : "B";
    const run: Promise<void> = this.flush(target, entry)
      .catch((err: unknown) => console.warn("[wing-sync] live write failed:", err))
      .finally(() => {
        // stop() forgets the lanes: a lane from before it must not free (or start) one opened since.
        if (this.lanes.get(id) !== run) {
          return;
        }
        this.lanes.delete(id);
        this.kick(id);
      });
    this.lanes.set(id, run);
  }

  /** Waits until strip `id`'s lane is idle. */
  private async drain(id: string): Promise<void> {
    for (let lane = this.lanes.get(id); lane; lane = this.lanes.get(id)) {
      await lane;
    }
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
    const generation = this.generation;
    const source: SyncSide = edge === "A->B" ? "A" : "B";
    const target = other(source);
    const [src, dst] = [this.sides[source].endpoint, this.sides[target].endpoint];
    if (!src || !dst) {
      return { changed: [], status: "ERROR", error: `console ${!src ? source : target} is not connected` };
    }
    const srcBase = stripBase(strip.kind, source === "A" ? strip.a : strip.b);
    const dstBase = stripBase(strip.kind, target === "A" ? strip.a : strip.b);
    const holdIds = dryRun ? [] : [`A|${stripBase(strip.kind, strip.a)}`, `B|${stripBase(strip.kind, strip.b)}`];
    const epoch = this.epoch;
    const label = `${strip.kind} ${strip.a}`;
    for (const id of holdIds) {
      this.holds.set(id, (this.holds.get(id) ?? 0) + 1);
    }
    // A live write already on its way to either side lands before the dumps.
    await Promise.all(holdIds.map((id) => this.drain(id)));
    // A target-side move only wins over the initial write when it would be carried back live.
    const watchTarget = strip.edges.includes(edgeFrom(target));
    const dumpedAt = this.changeClock;
    const movedSinceDump = (side: SyncSide, base: string, key: string): boolean =>
      (this.sides[side].changedAt.get(keyPath(base, key)) ?? 0) > dumpedAt;
    // A console re-attached meanwhile (console B reconnected, A's host changed): what this run
    // dumped or wrote says nothing about the one attached now, which `attach` already flagged.
    const replaced = (): string | null =>
      this.sides[source].endpoint !== src ? `console ${source} was disconnected or replaced during the run` : this.sides[target].endpoint !== dst ? `console ${target} was disconnected or replaced during the run` : null;
    try {
      let srcDump: Record<string, number | string>;
      let dstDump: Record<string, number | string>;
      try {
        srcDump = await this.bounded(src.dump(srcBase), `dump of ${srcBase}`);
        dstDump = await this.bounded(dst.dump(dstBase), `dump of ${dstBase}`);
      } catch (err) {
        const gone = replaced();
        if (gone) {
          return { changed: [], status: "ERROR", error: gone };
        }
        this.recordError({ message: `initial sync ${dstBase}: ${errorMessage(err)}`, edge, strip: label });
        return { changed: [], status: "ERROR", error: errorMessage(err) };
      }
      const goneAfterDump = replaced();
      if (goneAfterDump) {
        return { changed: [], status: "ERROR", error: goneAfterDump };
      }
      const changed = diffTransfer(dstDump, this.plan(strip, srcDump, dstDump), (next, current, key) =>
        syncValuesEqual(next, current, keyPath(dstBase, key)),
      );
      if (dryRun) {
        return { changed, status: "DRY RUN" };
      }
      let status = "OK";
      let error: string | undefined;
      const done: KeyDiff[] = [];
      const byKey = new Map(changed.map((c) => [c.key, c]));
      for (const chunk of orderedChunks(Object.fromEntries(changed.map((c) => [c.key, c.next])))) {
        if (this.stopped || this.epoch !== epoch) {
          status = "ERROR";
          error = "sync stopped";
          break;
        }
        const gone = replaced();
        if (gone) {
          status = "ERROR";
          error = gone;
          break;
        }
        // Settings changed since the strip started: only what the new ones still carry the same way.
        let scopes = strip.scopes;
        if (this.generation !== generation) {
          const now = this.byA.get(`${strip.kind}:${strip.a}`);
          if (!now || now.b !== strip.b || !now.edges.includes(edge)) {
            status = "ERROR";
            error = "sync settings changed during the run";
            break;
          }
          scopes = now.scopes;
        }
        const fresh = Object.fromEntries(
          Object.entries(chunk).filter(
            ([key]) =>
              scopeOfKey(key, scopes) && !movedSinceDump(source, srcBase, key) && !(watchTarget && movedSinceDump(target, dstBase, key)),
          ),
        );
        if (Object.keys(fresh).length === 0) {
          continue;
        }
        const knownPrevious = Object.fromEntries(Object.keys(fresh).map((k) => [k, dstDump[k] ?? null]));
        const remembered = this.rememberWrite(target, dstBase, fresh);
        let ack: { ok: boolean; status: string };
        try {
          ack = await this.bounded(dst.bulkSet(dstBase, fresh, { verifyText: false, knownPrevious }), `write to ${dstBase}`);
        } catch (err) {
          const goneOnThrow = replaced();
          if (goneOnThrow) {
            status = "ERROR";
            error = goneOnThrow;
            break;
          }
          // It may have been applied all the same (see uncertainWrite), unless it was never sent.
          if (neverSent(err)) {
            this.forgetWrite(target, remembered);
          } else {
            this.uncertainWrite(target, remembered);
          }
          this.flagResync(target, "write-failed");
          status = "ERROR";
          error = errorMessage(err);
          this.recordError({ message: `initial sync ${dstBase}: ${error}`, edge, strip: label });
          break;
        }
        const goneAtAck = replaced();
        if (goneAtAck) {
          status = "ERROR";
          error = goneAtAck;
          break;
        }
        if (!ack.ok) {
          this.forgetWrite(target, remembered);
          this.flagResync(target, "write-failed");
          status = ack.status;
          this.recordError({ message: `initial sync ${dstBase}: ${ack.status}`, edge, strip: label });
          continue;
        }
        this.ackWrite(target, remembered);
        for (const key of Object.keys(fresh)) {
          const diff = byKey.get(key);
          if (diff) {
            done.push(diff);
          }
        }
      }
      if (done.length > 0 && !this.stopped) {
        const assignments = Object.fromEntries(done.map((c) => [c.key, c.next]));
        this.emitGuarded("write", { edge, base: dstBase, assignments });
      }
      return { changed: done, status, ...(error !== undefined ? { error } : {}) };
    } finally {
      await this.release(holdIds, epoch);
    }
  }

  /** What the target strip should hold: the source's keys under the strip's scopes that may cross. */
  private plan(strip: ResolvedStripSync, source: Record<string, number | string>, target: Record<string, number | string>): Record<string, number | string> {
    const planned = planTransfer(source, target, strip.scopes);
    for (const key of Object.keys(planned)) {
      if (!isSyncableKey(strip, key)) {
        delete planned[key];
      }
    }
    return planned;
  }

  /** Ends an initial sync's hold on its strips and sends what live sync gathered meanwhile. */
  private async release(ids: string[], epoch: number): Promise<void> {
    // stop() dropped every hold: one taken before it is not this run's to give back.
    if (epoch !== this.epoch) {
      return;
    }
    const released: string[] = [];
    for (const id of ids) {
      const left = (this.holds.get(id) ?? 1) - 1;
      if (left > 0) {
        this.holds.set(id, left);
        continue;
      }
      this.holds.delete(id);
      const parked = this.held.get(id);
      if (!parked) {
        continue;
      }
      this.held.delete(id);
      // What gathered while parked is older than anything pending since.
      const newer = this.pending.get(id);
      if (newer) {
        clearTimeout(newer.timer);
        mergeInto(parked, newer);
      }
      parked.due = true;
      this.pending.set(id, parked);
      this.kick(id);
      released.push(id);
    }
    await Promise.all(released.map((id) => this.drain(id)));
  }

  /** `entry` reduced to what the current settings still allow, or null when nothing is left. */
  private revalidate(entry: Pending): Pending | null {
    const source: SyncSide = entry.edge === "A->B" ? "A" : "B";
    const strip = (source === "A" ? this.byA : this.byB).get(entry.sourceKey);
    if (!strip || !strip.edges.includes(entry.edge)) {
      return null;
    }
    if (stripBase(strip.kind, source === "A" ? strip.b : strip.a) !== entry.base) {
      return null;
    }
    const keys = Object.keys(entry.assignments).filter((key) => scopeOfKey(key, strip.scopes) && isSyncableKey(strip, key));
    if (keys.length === 0) {
      return null;
    }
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
    if ((this.sides[target].changedAt.get(keyPath(dstBase, key)) ?? 0) > tick) {
      return true;
    }
    if (this.overwroteSource(source, srcBase, key, tick)) {
      return true;
    }
    const reverseId = `${source}|${srcBase}`;
    return (
      key in (this.pending.get(reverseId)?.assignments ?? {}) ||
      key in (this.held.get(reverseId)?.assignments ?? {}) ||
      !!this.outgoing.get(reverseId)?.has(key)
    );
  }

  /** Whether sync wrote `key` to `source` after the source's move of tick `tick`: the source no longer holds that move. */
  private overwroteSource(source: SyncSide, srcBase: string, key: string, tick: number): boolean {
    return (this.sides[source].writtenAt.get(keyPath(srcBase, key)) ?? 0) > tick;
  }

  /** The master's move of `key` wins: the slave's concurrent move, still waiting to be sent to the master, is dropped. */
  private dropReverse(source: SyncSide, srcBase: string, key: string): void {
    const reverseId = `${source}|${srcBase}`;
    // Not sent yet by the flush on that lane (a later chunk): it is left out of it.
    const unsent = this.outgoing.get(reverseId);
    if (unsent?.delete(key)) {
      this.counters.conflicts++;
      this.flagResync(other(source), "conflict");
    }
    for (const map of [this.pending, this.held]) {
      const entry = map.get(reverseId);
      if (!entry || !(key in entry.assignments)) {
        continue;
      }
      delete entry.assignments[key];
      delete entry.ticks[key];
      this.counters.conflicts++;
      this.flagResync(other(source), "conflict");
      if (Object.keys(entry.assignments).length === 0) {
        clearTimeout(entry.timer);
        map.delete(reverseId);
      }
    }
  }

  /**
   * Loop breaker: notes a write of `key` of strip `stripId` to `target`, carrying the push of
   * `srcPath` (value `pushed`) on the other console. A reversal (the previous write of the key went
   * the other way) is loop-like when that push came at most `loopReactionMs` after the ack of our
   * write there, or at most SYNC_LOOP_NEAR_REACTION_MS after it with a value close to the one we
   * wrote: the console reacting to our write, not a person. Past `loopLimit` loop-like reversals in a row within
   * `loopWindowMs`, the key is paused. A same-direction write or a reversal that is not loop-like
   * (someone moved the key) starts the count again. Returns whether the key is now paused.
   */
  private noteBounce(stripId: string, key: string, target: SyncSide, srcPath: string, pushed: number | string): boolean {
    const source = other(target);
    const now = this.now();
    const id = `${stripId}|${key}`;
    const rec = this.bounces.get(id);
    if (!rec) {
      setBounded(this.bounces, id, { lastTarget: target, streak: [] }, this.maxKnownPaths);
      return false;
    }
    if (rec.lastTarget === target) {
      rec.streak = [];
      return false;
    }
    rec.lastTarget = target;
    const pushAt = this.sides[source].pushedTime.get(srcPath);
    const acked = this.sides[source].ackedTime.get(srcPath);
    const gap = pushAt !== undefined && acked !== undefined && pushAt >= acked.at ? pushAt - acked.at : Infinity;
    const reaction = gap <= this.loopReactionMs || (gap <= SYNC_LOOP_NEAR_REACTION_MS && loopNearValue(acked?.value, pushed, srcPath));
    if (!reaction) {
      rec.streak = [];
      return false;
    }
    rec.streak = rec.streak.filter((t) => now - t <= this.loopWindowMs);
    rec.streak.push(now);
    if (rec.streak.length <= this.loopLimit) {
      return false;
    }
    this.pauseKey(id, rec.streak.length);
    return true;
  }

  private pauseKey(id: string, reversals: number): void {
    const [stripId = "", key = ""] = splitKeyId(id);
    const old = this.pausedKeys.get(id);
    if (old) {
      clearTimeout(old.timer);
    }
    const timer = setTimeout(() => this.endPause(id), this.loopPauseMs);
    timer.unref?.();
    this.pausedKeys.set(id, { until: this.now() + this.loopPauseMs, timer });
    this.bounces.delete(id);
    this.tripped.set(id, this.now());
    // Each of those reversals was a console pushing right after our write to it: both push back.
    this.sides.A.pushesBack = true;
    this.sides.B.pushesBack = true;
    this.sides.A.silent = false;
    this.sides.B.silent = false;
    this.flagResync("A", "paused-key");
    this.flagResync("B", "paused-key");
    this.recordError(
      {
        message:
          `${stripLabel(stripId)} ${key} bounced between the consoles ${reversals} times in a row: ` +
          `sync of this key paused for ${this.loopPauseMs >= 1000 ? `${Math.round(this.loopPauseMs / 1000)} s` : `${this.loopPauseMs} ms`}, then the master's value is written once ` +
          "(check that both consoles store this value the same way)",
        strip: stripLabel(stripId),
      },
      { urgent: true },
    );
  }

  private isKeyPaused(stripId: string, key: string): boolean {
    const id = `${stripId}|${key}`;
    const paused = this.pausedKeys.get(id);
    if (!paused) {
      return false;
    }
    if (this.now() < paused.until) {
      return true;
    }
    this.endPause(id);
    return false;
  }

  /**
   * A loop-breaker pause is over: the master's current value of the key (as last pushed or acked)
   * is written to the slave once, if the current settings still carry that key that way. The key
   * stays in `tripped`: the slave's fast reaction to that write (its own way of storing it, what
   * started the loop) is taken as stored, not carried (see classifyPush).
   */
  private endPause(id: string): void {
    const paused = this.pausedKeys.get(id);
    if (!paused) {
      return;
    }
    clearTimeout(paused.timer);
    this.pausedKeys.delete(id);
    if (this.stopped || !this.sync?.enabled) {
      return;
    }
    const [stripId = "", key = ""] = splitKeyId(id);
    const strip = this.byA.get(stripId);
    if (!strip || !scopeOfKey(key, strip.scopes) || !isSyncableKey(strip, key)) {
      return;
    }
    const master = this.sync.master;
    const from: SyncSide = strip.edges.includes(edgeFrom(master)) ? master : other(master);
    if (!strip.edges.includes(edgeFrom(from))) {
      return;
    }
    const srcPath = keyPath(stripBase(strip.kind, from === "A" ? strip.a : strip.b), key);
    if (!isWritableKey(srcPath, key)) {
      return;
    }
    const value = this.sides[from].known.get(srcPath);
    if (value === undefined) {
      // What the master holds is not known any more (forgotten, evicted): the key was paused and
      // nothing carries it now, so the consoles may differ.
      this.flagResync(other(from), "paused-key");
      return;
    }
    this.enqueue(from, strip, key, value, ++this.changeClock);
  }

  private async flush(target: SyncSide, entry: Pending): Promise<void> {
    if (this.stopped) {
      return;
    }
    const endpoint = this.sides[target].endpoint;
    const keys = Object.keys(entry.assignments);
    const strip = this.byA.get(entry.stripId);
    if (!endpoint || !strip) {
      this.counters.dropped += keys.length;
      this.flagResync(target, !endpoint ? "peer-outage" : "write-failed");
      return;
    }
    const source = other(target);
    const srcBase = stripBase(strip.kind, source === "A" ? strip.a : strip.b);
    const label = stripLabel(entry.stripId);
    const toWrite: Record<string, number | string> = {};
    for (const key of keys) {
      const value = entry.assignments[key] as number | string;
      const path = keyPath(entry.base, key);
      if (this.isKeyPaused(entry.stripId, key)) {
        this.counters.dropped++;
        this.flagResync(target, "paused-key");
        continue;
      }
      if (!this.keepAgainstConflict(strip, source, srcBase, entry.base, key, entry.ticks[key] ?? 0)) {
        continue;
      }
      if (syncValuesEqual(value, this.sides[target].known.get(path), path) && !this.inFlight(target, path)) {
        this.counters.skippedMatching++;
        continue;
      }
      toWrite[key] = value;
    }
    for (const [key, value] of Object.entries(toWrite)) {
      if (this.noteBounce(entry.stripId, key, target, keyPath(srcBase, key), value)) {
        delete toWrite[key];
        this.counters.dropped++;
      }
    }
    const generation = this.generation;
    const epoch = this.epoch;
    // Every key of the flush is on its way from now on, not only those of the chunk being sent: a
    // move of a later chunk's key on the target, or on the source, is weighed against it.
    const laneId = `${target}|${entry.base}`;
    const unsent = new Map(Object.keys(toWrite).map((key) => [key, entry.ticks[key] ?? 0]));
    if (unsent.size === 0) {
      return;
    }
    this.outgoing.set(laneId, unsent);
    try {
      for (const planned of orderedChunks(toWrite)) {
        if (this.stopped || this.epoch !== epoch) {
          return;
        }
        let chunk = planned;
        if (this.generation !== generation) {
          // Settings changed while an earlier chunk was out: only what they still carry here.
          chunk = this.revalidate({ ...entry, assignments: chunk })?.assignments ?? {};
        }
        // While earlier chunks were out, a key of this one may have been moved on either console,
        // or dropped by the other lane (dropReverse): checked again, like at the start.
        chunk = Object.fromEntries(
          Object.entries(chunk).filter(
            ([key]) => unsent.has(key) && this.keepAgainstConflict(strip, source, srcBase, entry.base, key, entry.ticks[key] ?? 0),
          ),
        );
        // Every key of this chunk is settled now, sent or left out: no longer on its way.
        for (const key of Object.keys(planned)) {
          unsent.delete(key);
        }
        if (Object.keys(chunk).length === 0) {
          continue;
        }
        // Remembered before sending: the echo can arrive before the ack.
        const remembered = this.rememberWrite(target, entry.base, chunk);
        try {
          // Never journaled: no tool call made this write, whatever async scope it runs in.
          const ack = await this.bounded(endpoint.bulkSet(entry.base, chunk, { verifyText: false, journal: false }), `write to ${entry.base}`);
          // Stopped, or console replaced meanwhile: this ack says nothing about what is attached now.
          if (this.stopped || this.epoch !== epoch || this.sides[target].endpoint !== endpoint) {
            return;
          }
          if (!ack.ok) {
            // An explicit refusal: the console changed nothing, no echo is to be expected.
            this.forgetWrite(target, remembered);
            this.flagResync(target, "write-failed");
            this.recordError({ message: `${entry.base}: ${ack.status}`, edge: entry.edge, strip: label });
            continue;
          }
          this.ackWrite(target, remembered);
          this.counters.writes++;
          this.counters.keysWritten += Object.keys(chunk).length;
          // Guarded: a throwing listener must not turn this acked write into a failed one below.
          this.emitGuarded("write", { edge: entry.edge, base: entry.base, assignments: chunk });
        } catch (err) {
          if (this.stopped || this.epoch !== epoch || this.sides[target].endpoint !== endpoint) {
            return;
          }
          // A timeout or a socket error says nothing about whether the console applied the write;
          // a write refused before it was sent (queue full, or waited too long in it) changed nothing.
          if (neverSent(err)) {
            this.forgetWrite(target, remembered);
          } else {
            this.uncertainWrite(target, remembered);
          }
          this.flagResync(target, "write-failed");
          this.recordError({ message: `${entry.base}: ${errorMessage(err)}`, edge: entry.edge, strip: label });
        }
      }
    } finally {
      if (this.outgoing.get(laneId) === unsent) {
        this.outgoing.delete(laneId);
      }
    }
  }

  /**
   * Conflict rule for `key` carried from `source` (change of tick `tick`), "both" strips only for
   * the first two: returns whether it is still to be written.
   * - Sync itself wrote the key to the source after that move (an initial sync, forced edge or not,
   *   or a write of the other lane): the source no longer holds it; carrying it would swap the two
   *   consoles' values. Dropped, whoever the master is.
   * - Moved on both consoles concurrently: the master's value wins; the slave's move is dropped
   *   (and a resync asked for), the master's carried and the slave's still-waiting one dropped.
   */
  private keepAgainstConflict(strip: ResolvedStripSync, source: SyncSide, srcBase: string, dstBase: string, key: string, tick: number): boolean {
    if (this.overwroteSource(source, srcBase, key, tick)) {
      this.counters.conflicts++;
      this.flagResync(source, "conflict");
      return false;
    }
    if (strip.edges.length < 2 || !this.isConflict(source, srcBase, dstBase, key, tick)) {
      return true;
    }
    if (source !== (this.sync?.master ?? "A")) {
      // The master's own value of the key is, or will be, carried the other way.
      this.counters.conflicts++;
      this.flagResync(source, "conflict");
      return false;
    }
    this.dropReverse(source, srcBase, key);
    return true;
  }

  /** `promise`, or a timeout error once `inFlightMaxMs` passed: a console that never answers cannot hold a lane forever. */
  private bounded<T>(promise: Promise<T>, what: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new SyncWaitTimeoutError(`${what}: no answer within ${this.inFlightMaxMs} ms`)), this.inFlightMaxMs);
      timer.unref?.();
    });
    return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
  }

  /** Whether an entry still counts: in flight (at most SYNC_IN_FLIGHT_MAX_MS), or within its echo life. */
  private alive(w: WrittenValue, now: number): boolean {
    if (w.at === null) {
      return now - w.sentAt <= this.inFlightMaxMs;
    }
    const end = Math.min(w.at + (w.uncertain ? this.uncertainEchoMs : this.echoWindowMs), w.expiresAt ?? Infinity);
    return now <= end;
  }

  /**
   * The entries of `path` still alive, oldest first (stored back pruned). A write in flight past
   * SYNC_IN_FLIGHT_MAX_MS never settled: it is dropped and a resync asked for.
   */
  private liveWrites(side: SyncSide, path: string): WrittenValue[] {
    const written = this.sides[side].written;
    const list = written.get(path);
    if (!list) {
      return [];
    }
    const now = this.now();
    const live = list.filter((w) => {
      if (this.alive(w, now)) {
        return true;
      }
      this.weighAnswer(side, w, now);
      if (w.at === null) {
        this.flagResync(side, "write-failed");
      }
      return false;
    });
    if (live.length === 0) {
      written.delete(path);
    } else if (live.length !== list.length) {
      written.set(path, live);
    }
    return live;
  }

  /**
   * Whether a write to `path` of `side` is still waiting for its ack, its echo taken or not
   * (regression: an operator on a console that does not echo set the value our write carried while
   * it was in flight, taken for its echo, then moved it again: that move was carried, and our write
   * landed after it, the two consoles swapped without a resync).
   */
  private inFlight(side: SyncSide, path: string): boolean {
    return this.liveWrites(side, path).some((w) => w.at === null) || this.openWrite(side, path);
  }

  /** Whether a write to `path` of `side` was sent at most `inFlightMaxMs` ago and has not settled (see `open`). */
  private openWrite(side: SyncSide, path: string): boolean {
    const set = this.sides[side].open.get(path);
    if (!set) {
      return false;
    }
    const now = this.now();
    for (const w of set) {
      if (now - w.sentAt <= this.inFlightMaxMs) {
        return true;
      }
    }
    return false;
  }

  /** A write settled (acked, thrown or refused): no longer open. */
  private closeWrite(side: SyncSide, path: string, entry: WrittenValue): void {
    const set = this.sides[side].open.get(path);
    if (!set) {
      return;
    }
    set.delete(entry);
    if (set.size === 0) {
      this.sides[side].open.delete(path);
    }
  }

  /** Notes a write about to be sent: in flight (its echo expected) until `ackWrite`, `uncertainWrite` or `forgetWrite`. */
  private rememberWrite(target: SyncSide, base: string, assignments: Record<string, number | string>): RememberedWrite[] {
    const state = this.sides[target];
    const now = this.now();
    const tick = ++this.changeClock;
    const out: RememberedWrite[] = [];
    for (const [key, value] of Object.entries(assignments)) {
      const path = keyPath(base, key);
      const list = this.liveWrites(target, path);
      const entry: WrittenValue = { seq: ++this.writeSeq, value, sentAt: now, at: null };
      list.push(entry);
      state.written.set(path, list);
      const open = state.open.get(path);
      if (open) {
        open.add(entry);
      } else {
        state.open.set(path, new Set([entry]));
      }
      setBounded(state.writtenAt, path, tick, this.maxKnownPaths);
      out.push({ path, entry, tick });
    }
    return out;
  }

  /**
   * The console took the write: its echo window starts now (not when it was sent: a busy console's
   * queue may hold a write longer than the window), and it is known to hold the value, unless
   * someone moved the key since the write was sent. Older acked values of the key stay candidates
   * (a console may push after it acks), but a push matching only one of them is held, not dropped
   * outright: see `classifyPush`.
   */
  private ackWrite(target: SyncSide, remembered: RememberedWrite[]): void {
    const state = this.sides[target];
    const now = this.now();
    for (const { path, entry, tick } of remembered) {
      entry.at = now;
      this.closeWrite(target, path, entry);
      setBounded(state.ackedTime, path, { at: now, value: entry.value }, this.maxKnownPaths);
      // Its echo (or the console's own take on it) already came and set what the console holds.
      const consumed = !state.written.get(path)?.includes(entry);
      if (entry.disturbed || (state.changedAt.get(path) ?? 0) > tick) {
        // Something else was pushed while it was in flight: whether the console applied it before
        // or after our write is not known, so neither value is assumed (no write is skipped on it).
        state.known.delete(path);
      } else if (!consumed) {
        setBounded(state.known, path, entry.value, this.maxKnownPaths);
      }
    }
    if (remembered.length > 0) {
      this.scheduleWeigh(target, now + SYNC_UNANSWERED_MS + 1);
    }
  }

  /** Weighs `side`'s acked writes at `at` (`noteSilentWrites`) unless a weigh is already due by then. */
  private scheduleWeigh(side: SyncSide, at: number): void {
    if (this.stopped || this.sides[side].weighTimer) {
      return;
    }
    const timer = setTimeout(() => {
      if (this.sides[side].weighTimer !== timer) {
        return;
      }
      this.sides[side].weighTimer = null;
      if (this.stopped) {
        return;
      }
      this.noteSilentWrites(side);
      // Writes acked since this was scheduled: weighed when their own time is over.
      let next = Infinity;
      for (const list of this.sides[side].written.values()) {
        for (const w of list) {
          if (w.at !== null && !w.checked && !w.uncertain) {
            next = Math.min(next, w.at + SYNC_UNANSWERED_MS + 1);
          }
        }
      }
      if (next < Infinity) {
        this.scheduleWeigh(side, next);
      }
    }, Math.max(0, at - this.now()));
    timer.unref?.();
    this.sides[side].weighTimer = timer;
  }

  /**
   * The write threw (timeout, closed socket): the console may have applied it, or not, or will.
   * Its values stay echo candidates for `uncertainEchoMs` (a late echo must not be carried back to
   * the source), and what the console holds for those keys is no longer assumed.
   */
  private uncertainWrite(target: SyncSide, remembered: RememberedWrite[]): void {
    const now = this.now();
    for (const { path, entry } of remembered) {
      entry.at = now;
      entry.uncertain = true;
      this.closeWrite(target, path, entry);
      setBounded(this.sides[target].ackedTime, path, { at: now, value: entry.value }, this.maxKnownPaths);
      this.sides[target].known.delete(path);
    }
  }

  /** A write the console refused changed nothing: no echo of it is to be expected (and it was never known). */
  private forgetWrite(target: SyncSide, remembered: RememberedWrite[]): void {
    for (const { path, entry } of remembered) {
      this.closeWrite(target, path, entry);
      const list = this.sides[target].written.get(path)?.filter((w) => w !== entry);
      if (list && list.length > 0) {
        this.sides[target].written.set(path, list);
      } else {
        this.sides[target].written.delete(path);
      }
    }
  }

  /**
   * What a push of `side` is, against the writes remembered for its path (oldest first; an exact
   * match preferred over one within tolerance):
   * - "echo": it matches a write in flight, or the latest acked (or uncertain) one. That write and
   *   every older one are consumed; newer acked ones get SYNC_ECHO_SETTLE_MS left.
   * - "ambiguous": it matches only a stale write, one a newer acked write superseded: its late echo
   *   if the console pushes after acking, or the operator going back to that value if it does not
   *   echo. Consumed like an echo, but the caller holds the push to decide.
   * - "stored": it matches no write, but is the console's reaction to one (`isReaction`, the oldest
   *   such write: a newer one still in flight stays expected), on a console seen to push our writes
   *   back (`pushesBack`). That is how the console stored our write (two consoles rounding
   *   differently): never carried back. That write and every older one are consumed.
   * - "maybe": the same, on a console not seen to push back yet: the caller holds it to find out.
   *   Acked entries are dropped as for a move; those in flight stay.
   * - "move": none of the above. Every entry but those in flight is dropped: the console moved on
   *   past them (an acked write's echo is overdue, an uncertain write was applied or not, but is
   *   superseded either way).
   * A push taken for a reaction while writes of the key are in flight marks them `disturbed`.
   */
  private classifyPush(side: SyncSide, path: string, value: number | string, sticky: boolean): PushClass {
    const state = this.sides[side];
    const list = this.liveWrites(side, path);
    if (list.length === 0) {
      return { verdict: "move" };
    }
    // On a console not seen to push back, an exact match is an echo only as soon as an echo comes: a
    // console that answers our writes at all does so at once (the first answer teaches `pushesBack`).
    // Later, it is the operator setting that value again (regression: going back, half a second
    // after, to the value a write had set was dropped as its echo, the two consoles left apart).
    const echoNow = this.now();
    let index = list.findIndex((w) => exactlyEqual(w.value, value, path) && (state.pushesBack || w.uncertain || this.isPrompt(w, echoNow)));
    // Within echo tolerance but not exact: on a console seen to push back, its echo; on one not
    // (yet), possibly an operator's nudge of a fraction of a step: a possible reaction, held.
    const close = index < 0 ? list.findIndex((w) => syncEchoMatches(w.value, value, path)) : -1;
    // Off the fader taper, the tolerance may span an operator's step (a gain's 0.05 dB): such a
    // match is an echo only while an echo comes, even on a console seen to push back (regression:
    // a nudge within it, a while after a write whose echo was lost, was dropped as that echo).
    const closeOk = close >= 0 && (FADER_TAPER_PATH.test(path) || this.isPrompt(list[close] as WrittenValue, echoNow));
    const byTolerance = closeOk && state.pushesBack;
    if (byTolerance) {
      index = close;
    }
    if (index < 0) {
      const now = this.now();
      // On a console not seen to push back, a value within echo tolerance is a possible reaction only
      // as soon as a reaction comes (isReaction's window): later, it is the operator's move. And a
      // write is answered once: a push after the possible reaction to it is held is a move
      // (regression: an operator's nudge right after the console's own take on our write, held in
      // its place, then dropped with it once the console was seen to push back).
      const open = (w: WrittenValue) => state.pushesBack || !w.answered;
      const promptClose = closeOk && (state.pushesBack || (this.isPrompt(list[close] as WrittenValue, now) && open(list[close] as WrittenValue)));
      const reaction = promptClose ? close : list.findIndex((w) => open(w) && this.isReaction(w, value, path, sticky, now));
      const keepInFlight = () => {
        const kept = list.filter((w) => w.at === null);
        if (kept.length === 0) {
          state.written.delete(path);
        } else {
          state.written.set(path, kept);
        }
      };
      if (reaction < 0) {
        keepInFlight();
        return { verdict: "move" };
      }
      const reactedTo = list[reaction] as WrittenValue;
      // Any write of the key in flight, not only the one it was taken for: the console pushes in
      // order, so this push came before that write landed over it (regression: a nudge within
      // tolerance of an older acked write, while a newer one was in flight, was carried once held,
      // and the newer write left the two consoles apart without a resync).
      const inFlight = list.some((w) => w.at === null) || this.openWrite(side, path);
      for (const x of list) {
        if (x.at === null) {
          x.disturbed = true;
        }
      }
      if (!state.pushesBack) {
        reactedTo.answered = true;
        keepInFlight();
        return { verdict: "maybe", inFlight, seq: reactedTo.seq };
      }
      const newer = list.slice(reaction + 1);
      if (newer.length === 0) {
        state.written.delete(path);
      } else {
        state.written.set(path, newer);
      }
      return { verdict: "stored", inFlight, seq: reactedTo.seq };
    }
    const matched = list[index] as WrittenValue;
    const prompt = matched.at === null || this.now() - matched.at <= SYNC_NEAR_REACTION_MS;
    const lag = { lagMs: Math.max(0, echoNow - (matched.at ?? matched.sentAt)), beforeAck: matched.at === null };
    const rest = list.slice(index + 1);
    const stale = rest.some((w) => w.at !== null && !w.uncertain);
    if (!stale) {
      const end = this.now() + SYNC_ECHO_SETTLE_MS;
      for (const w of rest) {
        if (w.at !== null) {
          w.expiresAt = Math.min(w.expiresAt ?? Infinity, end);
        }
      }
    }
    if (rest.length === 0) {
      state.written.delete(path);
    } else {
      state.written.set(path, rest);
    }
    return stale ? { verdict: "ambiguous" } : { verdict: "echo", prompt, seq: matched.seq, ...lag, ...(byTolerance ? { close: true } : {}) };
  }

  /** Whether a push now comes while `w` is in flight or at most SYNC_NEAR_REACTION_MS after its ack. */
  private isPrompt(w: WrittenValue, now: number): boolean {
    return w.at === null || now - w.at <= SYNC_NEAR_REACTION_MS;
  }

  /**
   * Whether a push of `pushed`, matching no write, may be the console's reaction to write `w`:
   * pushed while `w` was in flight or at most SYNC_NEAR_REACTION_MS after its ack, with a value near
   * it (`nearValue`); for a `sticky` key (one the loop breaker tripped on), any value within
   * `loopReactionMs`. Whether it is taken as one depends on the console (see classifyPush).
   */
  private isReaction(w: WrittenValue, pushed: number | string, path: string, sticky: boolean, now: number): boolean {
    const gap = w.at === null ? 0 : Math.max(0, now - w.at);
    if (gap <= SYNC_NEAR_REACTION_MS && nearValue(w.value, pushed, path)) {
      return true;
    }
    return sticky && gap <= this.loopReactionMs;
  }

  /**
   * Counts every error and keeps the latest as `lastError`, but emits at most one per
   * SYNC_ERROR_COALESCE_MS: the first at once, the rest of a burst as one (the latest, with
   * `repeated`) when the interval ends. `urgent` ones (loop breaker, settings) are always emitted.
   */
  private recordError(e: Omit<WingSyncError, "at" | "repeated">, opts: { urgent?: boolean } = {}): void {
    if (this.stopped) {
      return;
    }
    this.counters.errors++;
    this.lastError = { at: new Date(this.now()).toISOString(), ...e };
    if (this.errorTimer && !opts.urgent) {
      this.suppressedErrors++;
      return;
    }
    this.emitError(this.lastError);
    if (!this.errorTimer) {
      this.startErrorInterval();
    }
  }

  private startErrorInterval(): void {
    this.errorTimer = setTimeout(() => {
      this.errorTimer = null;
      if (this.suppressedErrors === 0 || this.stopped || !this.lastError) {
        return;
      }
      const repeated = this.suppressedErrors;
      this.suppressedErrors = 0;
      this.emitError({ ...this.lastError, repeated });
      this.startErrorInterval();
    }, SYNC_ERROR_COALESCE_MS);
    this.errorTimer.unref?.();
  }

  private emitError(e: WingSyncError): void {
    this.emitGuarded("sync-error", e);
  }

  /** Emits without letting a throwing listener reach the engine's own control flow. */
  private emitGuarded<K extends keyof WingSyncEngineEvents>(event: K, ...args: WingSyncEngineEvents[K]): void {
    try {
      // The emit overloads cannot resolve a generic event key; `args` is the event's own tuple.
      this.emit(event, ...(args as never));
    } catch (err) {
      console.warn(`[wing-sync] a ${event} listener threw:`, err);
    }
  }

  private cancelPending(): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
    }
    this.pending.clear();
  }
}

/** A value that varies continuously (a level, a frequency), not a switch, a choice or a count: matching one exactly by chance is rare. */
function isContinuous(path: string, value: number | string): boolean {
  const type = metaOf(path)?.type;
  return parseDumpNumber(value) !== null && type !== "int" && type !== "string" && type !== "enum";
}

/**
 * Whether a console's push of `pushed`, right after we wrote `written`, may be its own take on our
 * value rather than a person's move: fader-taper levels within 2 fader steps (a console rounding to
 * its own grid, a motor fader settling); other numbers within half the parameter's step when the
 * catalog knows it, else within 1e-3 relative (barely past `syncEchoMatches`: a 3 -> 3.5 dB gain,
 * 2 -> 2.5 Q or 1000 -> 1020 Hz nudge is never one). Integers and text never are.
 */
function nearValue(written: number | string | undefined, pushed: number | string, path: string): boolean {
  if (written === undefined) {
    return false;
  }
  const a = parseDumpNumber(written);
  const b = parseDumpNumber(pushed);
  const meta = metaOf(path);
  if (a === null || b === null || meta?.type === "int" || isTextParam(path)) {
    return false;
  }
  if (FADER_TAPER_PATH.test(path)) {
    return Math.abs(a - b) <= 2 * Math.min(syncFaderStepDb(a), syncFaderStepDb(b));
  }
  return Math.abs(a - b) <= Math.max(1e-3 * Math.max(1, Math.abs(a), Math.abs(b)), meta?.step ? meta.step / 2 : 0);
}

/**
 * The loop breaker's wider idea of "near" (a reversal that close is counted as loop-like): 4 fader
 * steps, or max(0.5, 2%). Only counts bounces; never decides whether a push is carried.
 */
function loopNearValue(written: number | string | undefined, pushed: number | string, path: string): boolean {
  if (written === undefined) {
    return false;
  }
  const a = parseDumpNumber(written);
  const b = parseDumpNumber(pushed);
  if (a === null || b === null || metaOf(path)?.type === "int" || isTextParam(path)) {
    return false;
  }
  if (FADER_TAPER_PATH.test(path)) {
    return Math.abs(a - b) <= 4 * Math.min(syncFaderStepDb(a), syncFaderStepDb(b));
  }
  return Math.abs(a - b) <= Math.max(0.5, Math.abs(a) * 0.02);
}

/**
 * How a strip is named in the status (`lastError.strip`, `pausedKeys[].strip`) and in sync-error
 * messages: kind and index on console A, "ch 1", whichever console the write went to.
 */
export function stripLabel(stripId: string): string {
  return stripId.replace(":", " ");
}

/** A sync write or dump that got no answer within `inFlightMaxMs` (it may still have been applied). */
export class SyncWaitTimeoutError extends WingTimeoutError {}

/** A request the client refused before sending it: it cannot have changed anything. */
function neverSent(err: unknown): boolean {
  return err instanceof WingQueueOverflowError || err instanceof WingQueueWaitTimeoutError;
}

/** "ch:1|eq.1g" -> ["ch:1", "eq.1g"]. */
function splitKeyId(id: string): [string, string] {
  const bar = id.indexOf("|");
  return [id.slice(0, bar), id.slice(bar + 1)];
}
