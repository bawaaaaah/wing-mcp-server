import type {
  SyncDirection,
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
  return { ...config, strips: config.strips.map((s) => (keys.has(stripKey(s.kind, s.a)) ? { ...s, direction } : s)) };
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
