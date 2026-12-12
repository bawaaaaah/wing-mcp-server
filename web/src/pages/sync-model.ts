import type {
  SyncDirection,
  SyncEdge,
  SyncScope,
  SyncSide,
  SyncStripDirection,
  SyncStripKind,
  WingSyncConfig,
  WingSyncStrip,
  WingSyncStripStatus,
} from "../api/sync-types.js";

/** Pure helpers of the Sync tab (kept apart from the React code so they can be unit tested). */

export const STRIP_KINDS: readonly SyncStripKind[] = ["ch", "aux", "bus", "main", "mtx"];
export const STRIP_COUNTS: Record<SyncStripKind, number> = { ch: 40, aux: 8, bus: 16, main: 4, mtx: 8 };
export const STRIP_KIND_LABEL: Record<SyncStripKind, string> = {
  ch: "Channel",
  aux: "Aux",
  bus: "Bus",
  main: "Main",
  mtx: "Matrix",
};

export const BASIC_SCOPES: readonly SyncScope[] = ["eq", "dyn", "gate", "filters"];
export const ADVANCED_SCOPES: readonly SyncScope[] = [
  "preamp", "fader", "pan", "mute", "name", "color", "icon", "inserts", "sends", "mains",
];
export const ALL_SCOPES: readonly SyncScope[] = [...BASIC_SCOPES, ...ADVANCED_SCOPES];
export const SCOPE_LABEL: Record<SyncScope, string> = {
  eq: "EQ",
  dyn: "Dynamics",
  gate: "Gate",
  filters: "Filters",
  preamp: "Preamp",
  fader: "Fader",
  pan: "Pan",
  mute: "Mute",
  name: "Name",
  color: "Color",
  icon: "Icon",
  inserts: "Inserts",
  sends: "Sends",
  mains: "Mains",
};

export const otherSide = (side: SyncSide): SyncSide => (side === "A" ? "B" : "A");

/** "A → B" for master A and toSlave; "A ⇄ B" for both; direction is relative to the master. */
export function directionArrow(direction: SyncStripDirection, master: SyncSide): string {
  const slave = otherSide(master);
  if (direction === "toSlave") return `${master} → ${slave}`;
  if (direction === "toMaster") return `${slave} → ${master}`;
  if (direction === "both") return `${master} ⇄ ${slave}`;
  return "off";
}

/** Toggle one scope, keeping the canonical order so equal sets compare equal. */
export function toggleScope(scopes: readonly SyncScope[], scope: SyncScope): SyncScope[] {
  const next = new Set(scopes);
  if (next.has(scope)) next.delete(scope);
  else next.add(scope);
  return ALL_SCOPES.filter((s) => next.has(s));
}

export const stripKey = (kind: SyncStripKind, a: number): string => `${kind}:${a}`;
export const effectiveB = (strip: Pick<WingSyncStrip, "a" | "b">): number => strip.b ?? strip.a;

export function stripLabel(kind: SyncStripKind, index: number): string {
  return `${STRIP_KIND_LABEL[kind]} ${index}`;
}

/** Add a strip mapped to the same index on both consoles; the config unchanged if A already has it. */
export function addStrip(config: WingSyncConfig, kind: SyncStripKind, a: number): WingSyncConfig {
  if (!Number.isInteger(a) || a < 1 || a > STRIP_COUNTS[kind]) return config;
  if (config.strips.some((s) => s.kind === kind && s.a === a)) return config;
  const strip: WingSyncStrip = { kind, a, direction: "inherit", scopes: "inherit" };
  return { ...config, strips: [...config.strips, strip] };
}

export function updateStrip(config: WingSyncConfig, key: string, patch: Partial<WingSyncStrip>): WingSyncConfig {
  return { ...config, strips: config.strips.map((s) => (stripKey(s.kind, s.a) === key ? { ...s, ...patch } : s)) };
}

export function removeStrips(config: WingSyncConfig, keys: ReadonlySet<string>): WingSyncConfig {
  return { ...config, strips: config.strips.filter((s) => !keys.has(stripKey(s.kind, s.a))) };
}

export function applyDirection(config: WingSyncConfig, keys: ReadonlySet<string>, direction: WingSyncStrip["direction"]): WingSyncConfig {
  return { ...config, strips: config.strips.map((s) => (keys.has(stripKey(s.kind, s.a)) ? { ...s, direction, enabled: undefined } : s)) };
}

/** The selection limited to rows that still exist (a removed or renamed row must not stay selected). */
export function pruneSelection(selected: ReadonlySet<string>, config: Pick<WingSyncConfig, "strips">): ReadonlySet<string> {
  const live = new Set(config.strips.map((s) => stripKey(s.kind, s.a)));
  const kept = [...selected].filter((k) => live.has(k));
  return kept.length === selected.size ? selected : new Set(kept);
}

/** A whole number typed in a field: digits only, else NaN (never a silent 0 or a rounded value). */
export function parseWhole(text: string): number {
  const t = text.trim();
  return /^\d+$/.test(t) ? Number(t) : Number.NaN;
}

/** The B index field: empty means "same as A" (undefined); otherwise digits only, else NaN. */
export function parseOptionalIndex(text: string): number | undefined {
  return text.trim() === "" ? undefined : parseWhole(text);
}

/** A number for an input's value: nothing rather than "NaN". */
export const showNum = (n: number | undefined): string => (n === undefined || !Number.isFinite(n) ? "" : String(n));

/** "A → B" / "B → A" for an edge of the engine. */
export const edgeText = (edge: SyncEdge): string => edge.replace("->", " → ");

/** The edges a direction produces for a master ("toSlave" with master A feeds A → B; "both" feeds both; "off" none). */
export function edgesFor(direction: "inherit" | SyncStripDirection, master: SyncSide, globalDirection: SyncDirection): SyncEdge[] {
  const effective = direction === "inherit" ? globalDirection : direction;
  if (effective === "off") return [];
  if (effective === "both") return ["A->B", "B->A"];
  return (effective === "toSlave") === (master === "A") ? ["A->B"] : ["B->A"];
}

export interface EffectiveStrip {
  key: string;
  kind: SyncStripKind;
  a: number;
  b: number;
  edges: SyncEdge[];
  scopes: SyncScope[];
  /** Listed in the table (false: an implicit channel or aux of "Sync all"). */
  listed: boolean;
}

/** The strips a config keeps in step when on, with the edges and scopes they actually get. */
export function effectiveStrips(config: WingSyncConfig): EffectiveStrip[] {
  const out: EffectiveStrip[] = [];
  const listedKeys = new Set(config.strips.map((s) => stripKey(s.kind, s.a)));
  for (const s of config.strips) {
    if (s.enabled === false || s.direction === "off") continue;
    out.push({
      key: stripKey(s.kind, s.a),
      kind: s.kind,
      a: s.a,
      b: effectiveB(s),
      edges: edgesFor(s.direction, config.master, config.direction),
      scopes: s.scopes === "inherit" ? [...config.scopes] : [...s.scopes],
      listed: true,
    });
  }
  if (config.syncAll) {
    for (const kind of ["ch", "aux"] as const) {
      for (let a = 1; a <= STRIP_COUNTS[kind]; a++) {
        if (listedKeys.has(stripKey(kind, a))) continue;
        out.push({ key: stripKey(kind, a), kind, a, b: a, edges: edgesFor("inherit", config.master, config.direction), scopes: [...config.scopes], listed: false });
      }
    }
  }
  return out;
}

/** How many strips a config keeps in step when it is on (listed strips that are not off, plus ch/aux under syncAll). */
export function activeStripCount(config: WingSyncConfig): number {
  return effectiveStrips(config).length;
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

/** "A → B: 12 strips, B → A: 3 strips" (a strip that goes both ways counts under each edge). */
export function edgeCounts(strips: readonly EffectiveStrip[]): string {
  const parts: string[] = [];
  for (const edge of ["A->B", "B->A"] as const) {
    const n = strips.filter((s) => s.edges.includes(edge)).length;
    if (n > 0) parts.push(`${edgeText(edge)}: ${plural(n, "strip")}`);
  }
  return parts.length > 0 ? parts.join(", ") : "nothing";
}

const sameEdges = (a: readonly SyncEdge[], b: readonly SyncEdge[]): boolean => [...a].sort().join() === [...b].sort().join();

const nameList = (names: readonly string[], max = 6): string =>
  names.length <= max ? names.join(", ") : `${names.slice(0, max).join(", ")} and ${names.length - max} more`;

const edgesLabel = (edges: readonly SyncEdge[]): string =>
  edges.length === 0 ? "off" : edges.length === 2 ? "A ⇄ B" : edgeText(edges[0] as SyncEdge);

/**
 * What flipping the master does, from the effective edges before and after: the new counts per edge,
 * and the strips whose physical direction reverses (a "both" strip does not).
 */
export function masterFlipLines(saved: WingSyncConfig, next: WingSyncConfig): string[] {
  if (saved.master === next.master) return [];
  const before = effectiveStrips(saved);
  const after = effectiveStrips(next);
  const lines = [`Console ${next.master} becomes master (it was ${saved.master}).`];
  lines.push(`Now: ${edgeCounts(before)}. After saving: ${edgeCounts(after)}.`);
  const was = new Map(before.map((s) => [s.key, s]));
  const reversed = after.filter((s) => {
    const old = was.get(s.key);
    return old !== undefined && s.edges.length > 0 && old.edges.length > 0 && !sameEdges(old.edges, s.edges);
  });
  if (reversed.length > 0) {
    lines.push(`Reverses direction (${plural(reversed.length, "strip")}): ${nameList(reversed.map((s) => stripLabel(s.kind, s.a)))}.`);
  }
  return lines;
}

/** Audible keys: what a listener hears change on the other console (mirrors the server's AUDIBLE_SYNC_SCOPES). */
export const AUDIBLE_SCOPES: readonly SyncScope[] = ["fader", "mute", "sends", "mains", "pan", "preamp", "inserts"];

/**
 * Plain-language lines for edits that make one console follow the other live, or follow it differently:
 * sync turned on, a master flip, a default direction change, "sync all", default scopes, strips that
 * start syncing, per-strip direction changes, per-strip audible scopes, and another console B.
 * Empty when sync ends up off or the change only narrows what is followed. Mirrors the server's list
 * (syncChangesNeedingConfirm); the server's 403 stays the safety net.
 */
export function riskySyncChanges(saved: WingSyncConfig, next: WingSyncConfig): string[] {
  if (!next.enabled) return [];
  const lines: string[] = [];
  const after = effectiveStrips(next);
  const strips = plural(after.length, "strip");
  const wasOn = saved.enabled;
  if (!wasOn) {
    lines.push(`Live sync turns on: ${strips} will be kept in step (${edgeCounts(after)}); changes are copied between the consoles as they happen.`);
  }
  if (wasOn && saved.peerHost.trim() !== next.peerHost.trim()) {
    lines.push(`Console B changes from ${saved.peerHost.trim() || "(none)"} to ${next.peerHost.trim()}: ${strips} will write to a different console.`);
  } else if (wasOn && saved.peerOscPort !== next.peerOscPort) {
    lines.push(`Console B's OSC port changes from ${saved.peerOscPort} to ${next.peerOscPort}.`);
  }
  if (wasOn) {
    lines.push(...masterFlipLines(saved, next));
    if (saved.direction !== next.direction) {
      lines.push(
        `Default direction changes from ${directionArrow(saved.direction, saved.master)} to ${directionArrow(next.direction, next.master)}: ${strips} may follow it (${edgeCounts(after)}).`,
      );
    }
    if (saved.syncAll !== next.syncAll) {
      lines.push(
        next.syncAll
          ? `Sync all turns on: channels 1-${STRIP_COUNTS.ch} and aux 1-${STRIP_COUNTS.aux} will be kept in step (${strips} in total).`
          : `Sync all turns off: only the ${strips} listed will be kept in step.`,
      );
    }
    if (next.scopes.some((sc) => !saved.scopes.includes(sc))) {
      const names = (c: readonly SyncScope[]): string => c.map((s) => SCOPE_LABEL[s]).join(", ") || "nothing";
      const audible = next.scopes.filter((sc) => AUDIBLE_SCOPES.includes(sc) && !saved.scopes.includes(sc));
      lines.push(
        `Default scopes change from ${names(saved.scopes)} to ${names(next.scopes)}.` +
          (audible.length > 0 ? ` ${names(audible)} will now be copied: you will hear it.` : ""),
      );
    }
    const before = new Map(effectiveStrips(saved).map((s) => [s.key, s]));
    const savedStrips = new Map(saved.strips.map((s) => [stripKey(s.kind, s.a), s]));
    for (const s of after) {
      const label = stripLabel(s.kind, s.a);
      const was = before.get(s.key);
      if (!was || was.b !== s.b) {
        lines.push(`${label} starts syncing to ${stripLabel(s.kind, s.b)} (${edgesLabel(s.edges)}).`);
        continue;
      }
      const row = next.strips.find((r) => stripKey(r.kind, r.a) === s.key);
      const old = savedStrips.get(s.key);
      if (row && old && (row.direction !== old.direction || row.enabled !== old.enabled) && s.edges.some((e) => !was.edges.includes(e))) {
        lines.push(`${label} direction changes from ${edgesLabel(was.edges)} to ${edgesLabel(s.edges)}.`);
      }
      const gained = s.scopes.filter((sc) => AUDIBLE_SCOPES.includes(sc) && !was.scopes.includes(sc));
      if (gained.length > 0 && row && row.scopes !== "inherit") {
        lines.push(`${label} starts copying ${gained.map((sc) => SCOPE_LABEL[sc]).join(", ")}${gained.includes("preamp") ? " (gain and +48V)" : ""}.`);
      }
    }
  }
  return lines;
}

/** Problems the server would refuse the config for, found before sending it. */
export function validateSyncConfig(config: WingSyncConfig): string[] {
  const problems: string[] = [];
  if (!Number.isInteger(config.peerOscPort) || config.peerOscPort < 1 || config.peerOscPort > 65535) {
    problems.push("The OSC port must be a whole number between 1 and 65535.");
  }
  if (config.enabled && !config.peerHost.trim()) problems.push("Console B's host is required to turn sync on.");
  const seenA = new Set<string>();
  const seenB = new Set<string>();
  for (const strip of config.strips) {
    const max = STRIP_COUNTS[strip.kind];
    const b = effectiveB(strip);
    const name = stripLabel(strip.kind, strip.a);
    if (!Number.isInteger(strip.a) || strip.a < 1 || strip.a > max) problems.push(`${name}: the index on A must be 1 to ${max}.`);
    if (!Number.isInteger(b) || b < 1 || b > max) problems.push(`${name}: the index on B must be 1 to ${max}.`);
    if (seenA.has(stripKey(strip.kind, strip.a))) problems.push(`${name} is listed twice on console A.`);
    if (seenB.has(stripKey(strip.kind, b))) problems.push(`${stripLabel(strip.kind, b)} is the target of two rows on console B.`);
    seenA.add(stripKey(strip.kind, strip.a));
    seenB.add(stripKey(strip.kind, b));
  }
  return problems;
}

export type SyncBadgeTone = "ok" | "warn" | "error" | "idle";
export interface SyncBadge {
  tone: SyncBadgeTone;
  text: string;
}

/** The in-sync badge of a row: from a compare when there is one, else what the status says. */
export function syncBadge(row: WingSyncStrip, status: WingSyncStripStatus | undefined, configEnabled: boolean): SyncBadge {
  if (row.enabled === false || row.direction === "off") return { tone: "idle", text: "Off" };
  if (!configEnabled) return { tone: "idle", text: "Sync off" };
  if (!status) return { tone: "idle", text: "Unsaved" };
  if (status.error) return { tone: "error", text: "Error" };
  if (status.outOfSync !== undefined) {
    if (status.outOfSync > 0) return { tone: "warn", text: `${status.outOfSync} differ` };
    return { tone: "ok", text: "In sync" };
  }
  return { tone: "idle", text: "Not compared" };
}

/** Tallies of a compare across the strips that were compared. */
export function compareTotals(strips: readonly WingSyncStripStatus[]): { inSync: number; outOfSync: number; compared: number } {
  let inSync = 0;
  let outOfSync = 0;
  let compared = 0;
  for (const s of strips) {
    if (s.outOfSync === undefined) continue;
    compared += 1;
    inSync += s.inSync ?? 0;
    outOfSync += s.outOfSync;
  }
  return { inSync, outOfSync, compared };
}

export const DIRECTION_OPTIONS: readonly SyncDirection[] = ["toSlave", "toMaster", "both"];

/** Format a key value of a diff for display. */
export function formatDiffValue(value: number | string | null): string {
  if (value === null) return "—";
  if (typeof value === "number") return Number.isInteger(value) ? String(value) : String(Math.round(value * 100) / 100);
  return value === "" ? "(empty)" : value;
}

/** The short arrow of a row between its A and B mapping: → (A feeds B), ← (B feeds A), ⇄, or a dot when off. */
export function edgeArrow(direction: "inherit" | SyncStripDirection, master: SyncSide, globalDirection: SyncDirection): string {
  const effective = direction === "inherit" ? globalDirection : direction;
  if (effective === "off") return "·";
  if (effective === "both") return "⇄";
  const aFeedsB = (effective === "toSlave") === (master === "A");
  return aFeedsB ? "→" : "←";
}
