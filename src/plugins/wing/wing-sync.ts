import { EventEmitter } from "node:events";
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
import { valuesMatch } from "./wing-write.js";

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
 *   remembered for `echoWindowMs`; a push matching one of them (within the console's quantization,
 *   see `valuesMatch`) is ours, not the operator's, and is dropped.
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
    const listedA = new Set(sync.strips.map((s) => `${s.kind}:${s.a}`));
    const usedB = new Set(sync.strips.map((s) => `${s.kind}:${s.b ?? s.a}`));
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

export interface WingSyncChange {
  path: string;
  value: number | string;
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
    opts?: { verifyText?: boolean; knownPrevious?: Record<string, number | string | null> },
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
  /** Keys dropped because the other console was not attached. */
  dropped: number;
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
  peer: { host: string; port: number; state: SyncPeerState; lastActivityAt: string | null; error: string | null };
  consoleAttached: boolean;
  peerAttached: boolean;
  counters: WingSyncCounters;
  lastError: WingSyncError | null;
  strips: WingSyncStripStatus[];
}

export interface WingSyncEngineOptions {
  /** How long changes to one strip are gathered before being written. Default 30 ms. */
  debounceMs?: number;
  /** How long a written value is recognised as our own echo. Default 1500 ms. */
  echoWindowMs?: number;
  now?: () => number;
}

interface Pending {
  base: string;
  edge: SyncEdge;
  assignments: Record<string, number | string>;
  timer: ReturnType<typeof setTimeout>;
}

const emptyCounters = (): WingSyncCounters => ({
  changesSeen: 0,
  writes: 0,
  keysWritten: 0,
  echoesIgnored: 0,
  skippedMatching: 0,
  dropped: 0,
  errors: 0,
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
  /** Last value seen or written per path, per console: lets a write that changes nothing be skipped. */
  private readonly known: Record<SyncSide, Map<string, number | string>> = { A: new Map(), B: new Map() };
  /** Values recently written to each console, per path — see the class doc. */
  private readonly written: Record<SyncSide, Map<string, { value: number | string; at: number }[]>> = { A: new Map(), B: new Map() };
  private readonly pending = new Map<string, Pending>();
  private counters = emptyCounters();
  private lastError: WingSyncError | null = null;
  private peerState: SyncPeerState = "disabled";
  private peerError: string | null = null;
  private readonly debounceMs: number;
  private readonly echoWindowMs: number;
  private readonly now: () => number;

  constructor(opts: WingSyncEngineOptions = {}) {
    super();
    this.debounceMs = opts.debounceMs ?? 30;
    this.echoWindowMs = opts.echoWindowMs ?? 1500;
    this.now = opts.now ?? Date.now;
  }

  /** Applies new settings. Pending writes are dropped: they were planned under the old rules. */
  configure(sync: WingSyncConfig | undefined): void {
    this.sync = sync;
    this.cancelPending();
    this.byA.clear();
    this.byB.clear();
    for (const strip of listSyncedStrips(sync)) {
      this.byA.set(`${strip.kind}:${strip.a}`, strip);
      this.byB.set(`${strip.kind}:${strip.b}`, strip);
    }
    if (!sync?.enabled) this.peerState = "disabled";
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
    if (endpoint && opts.subscribe && endpoint.subscribe) {
      const handle = endpoint.subscribe();
      const onChange = (c: WingSyncChange) => this.handleChange(side, c);
      const onGap = () => this.invalidate(side);
      handle.on("change", onChange);
      handle.on("renewal-gap", onGap);
      this.subscriptions[side] = { handle, onChange, onGap };
    }
  }

  /** Reported in `status()`; the plugin owns console B's connection. */
  setPeerState(state: SyncPeerState, error?: string): void {
    this.peerState = state;
    this.peerError = error ?? null;
  }

  /** A console's pushes may have been missed (subscription gap): forget what it was thought to hold. */
  invalidate(side: SyncSide): void {
    this.known[side].clear();
  }

  /** Stops everything: pending writes, B's subscription. Endpoints are detached. */
  stop(): void {
    this.cancelPending();
    this.attach("A", null);
    this.attach("B", null);
  }

  /** One push from `side`. Cheap and synchronous: anything to write is queued. */
  handleChange(side: SyncSide, change: WingSyncChange): void {
    if (!this.sync?.enabled) return;
    const parsed = parseStripPath(change.path);
    if (!parsed) return;
    const strip = (side === "A" ? this.byA : this.byB).get(`${parsed.kind}:${parsed.index}`);
    if (!strip || !scopeOfKey(parsed.key, strip.scopes) || !isWritableKey(change.path, parsed.key)) return;
    this.known[side].set(change.path, change.value);
    this.counters.changesSeen++;

    if (this.isEcho(side, change.path, change.value)) {
      this.counters.echoesIgnored++;
      return;
    }
    const edge = edgeFrom(side);
    if (!strip.edges.includes(edge)) return;

    const target = other(side);
    const base = stripBase(strip.kind, target === "A" ? strip.a : strip.b);
    const id = `${target}|${base}`;
    const entry = this.pending.get(id);
    if (entry) {
      // Latest value wins; the window started at the first change, so a long drag still flushes
      // every debounceMs instead of waiting for the knob to stop.
      entry.assignments[parsed.key] = change.value;
      return;
    }
    const timer = setTimeout(() => {
      this.pending.delete(id);
      void this.flush(target, pendingEntry);
    }, this.debounceMs);
    timer.unref?.();
    const pendingEntry: Pending = { base, edge, assignments: { [parsed.key]: change.value }, timer };
    this.pending.set(id, pendingEntry);
  }

  /** Writes everything still waiting for its debounce now (tests, shutdown). */
  async flushPending(): Promise<void> {
    const entries = [...this.pending.entries()];
    this.pending.clear();
    await Promise.all(
      entries.map(([id, entry]) => {
        clearTimeout(entry.timer);
        return this.flush(id.startsWith("A|") ? "A" : "B", entry);
      }),
    );
  }

  /**
   * Brings every synced strip (or `opts.strips`) of one console to the other's values for its
   * scopes: dumps both, plans like a channel copy (`planTransfer`), writes only the keys that differ.
   */
  async initialSync(opts: WingSyncInitialOptions = {}): Promise<WingSyncReport> {
    const dryRun = !!opts.dryRun;
    const master = this.sync?.master ?? "A";
    const strips = opts.strips
      ? opts.strips.map((ref) => this.byA.get(`${ref.kind}:${ref.a}`) ?? resolveStripSync(this.sync, ref))
      : this.syncedStrips();
    const reports: WingSyncStripReport[] = [];
    for (const strip of strips) {
      const base = { kind: strip.kind, a: strip.a, b: strip.b, scopes: strip.scopes };
      const edge = opts.edge
        ? strip.edges.includes(opts.edge) ? opts.edge : null
        : strip.edges.length > 1 ? edgeFrom(master) : (strip.edges[0] ?? null);
      if (!edge) {
        const why = strip.enabled ? `direction ${strip.direction} does not allow ${opts.edge}` : "strip is not synced";
        reports.push({ ...base, edge: null, changed: [], status: "SKIPPED", error: why });
        continue;
      }
      reports.push({ ...base, edge, ...(await this.syncStrip(strip, edge, dryRun)) });
    }
    return {
      dryRun,
      ok: reports.every((r) => r.status === "OK" || r.status === "DRY RUN" || r.status === "SKIPPED"),
      totalChanged: reports.reduce((n, r) => n + r.changed.length, 0),
      strips: reports,
    };
  }

  /** Engine state; with `compare` (default true) also dumps both consoles and counts differing keys per strip. */
  async status(opts: { compare?: boolean } = {}): Promise<WingSyncStatus> {
    const compare = opts.compare ?? true;
    const strips: WingSyncStripStatus[] = [];
    for (const s of this.syncedStrips()) {
      const row: WingSyncStripStatus = {
        kind: s.kind, a: s.a, b: s.b, direction: s.direction, edges: s.edges, scopes: s.scopes, origin: s.origin,
      };
      const [epA, epB] = [this.endpoints.A, this.endpoints.B];
      if (compare && epA && epB) {
        try {
          const dumpA = await epA.dump(stripBase(s.kind, s.a));
          const dumpB = await epB.dump(stripBase(s.kind, s.b));
          const planned = planTransfer(dumpA, dumpB, s.scopes);
          const differing = diffTransfer(dumpB, planned).map((d) => d.key);
          row.inSync = Object.keys(planned).length - differing.length;
          row.outOfSync = differing.length;
          row.differing = differing;
        } catch (err) {
          row.error = errorMessage(err);
        }
      }
      strips.push(row);
    }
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
      },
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
    try {
      const srcDump = await src.dump(srcBase);
      const dstDump = await dst.dump(dstBase);
      const changed = diffTransfer(dstDump, planTransfer(srcDump, dstDump, strip.scopes));
      if (dryRun) return { changed, status: "DRY RUN" };
      let status = "OK";
      const toWrite = Object.fromEntries(changed.map((c) => [c.key, c.next]));
      for (const chunk of chunkBySection(toWrite)) {
        const knownPrevious = Object.fromEntries(Object.keys(chunk).map((k) => [k, dstDump[k] ?? null]));
        this.rememberWrite(target, dstBase, chunk);
        const ack = await dst.bulkSet(dstBase, chunk, { verifyText: false, knownPrevious });
        if (!ack.ok) {
          status = ack.status;
          this.recordError({ message: `initial sync ${dstBase}: ${ack.status}`, edge, strip: dstBase });
        }
      }
      if (changed.length > 0) this.emit("write", { edge, base: dstBase, assignments: toWrite });
      return { changed, status };
    } catch (err) {
      this.recordError({ message: `initial sync ${dstBase}: ${errorMessage(err)}`, edge, strip: dstBase });
      return { changed: [], status: "ERROR", error: errorMessage(err) };
    }
  }

  private async flush(target: SyncSide, entry: Pending): Promise<void> {
    const endpoint = this.endpoints[target];
    const keys = Object.keys(entry.assignments);
    if (!endpoint) {
      this.counters.dropped += keys.length;
      return;
    }
    const toWrite: Record<string, number | string> = {};
    for (const key of keys) {
      const value = entry.assignments[key] as number | string;
      const path = `${entry.base}/${key.replace(/\./g, "/")}`;
      const held = this.known[target].get(path);
      if (held !== undefined && valuesMatch(value, held, path)) {
        this.counters.skippedMatching++;
        continue;
      }
      toWrite[key] = value;
    }
    if (Object.keys(toWrite).length === 0) return;
    // Remembered before sending: the echo can arrive before the ack.
    this.rememberWrite(target, entry.base, toWrite);
    try {
      const ack = await endpoint.bulkSet(entry.base, toWrite, { verifyText: false });
      if (!ack.ok) {
        this.recordError({ message: `${entry.base}: ${ack.status}`, edge: entry.edge, strip: entry.base });
        return;
      }
      this.counters.writes++;
      this.counters.keysWritten += Object.keys(toWrite).length;
      this.emit("write", { edge: entry.edge, base: entry.base, assignments: toWrite });
    } catch (err) {
      this.recordError({ message: `${entry.base}: ${errorMessage(err)}`, edge: entry.edge, strip: entry.base });
    }
  }

  private rememberWrite(target: SyncSide, base: string, assignments: Record<string, number | string>): void {
    const at = this.now();
    for (const [key, value] of Object.entries(assignments)) {
      const path = `${base}/${key.replace(/\./g, "/")}`;
      this.known[target].set(path, value);
      // Every value of the window, not just the last: during a drag the echo of an earlier write
      // can land after a later one was sent, and must not be taken for the operator's move.
      const list = (this.written[target].get(path) ?? []).filter((w) => at - w.at <= this.echoWindowMs);
      list.push({ value, at });
      this.written[target].set(path, list);
    }
  }

  private isEcho(side: SyncSide, path: string, value: number | string): boolean {
    const list = this.written[side].get(path);
    if (!list) return false;
    const now = this.now();
    const live = list.filter((w) => now - w.at <= this.echoWindowMs);
    if (live.length === 0) {
      this.written[side].delete(path);
      return false;
    }
    this.written[side].set(path, live);
    return live.some((w) => valuesMatch(w.value, value, path));
  }

  private recordError(e: Omit<WingSyncError, "at">): void {
    this.counters.errors++;
    this.lastError = { at: new Date(this.now()).toISOString(), ...e };
    this.emit("sync-error", this.lastError);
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
