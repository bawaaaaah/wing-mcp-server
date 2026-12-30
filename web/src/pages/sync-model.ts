import type { ConsoleFailure } from "../../../shared/console-failure.js";
import { consoleHost, sameConsoleHost } from "../../../shared/console-host.js";
import { withoutStaleHostNotes } from "../../../shared/field-problem.js";
import { partText, refusalParts, withoutKey, type FieldProblem, type RefusalPart } from "../api/api-error.js";
import type {
  SyncDirection,
  SyncEdge,
  SyncScope,
  SyncSide,
  SyncStripDirection,
  SyncStripKind,
  WingSyncConfig,
  WingSyncPausedKey,
  WingSyncReport,
  WingSyncResyncReason,
  WingSyncStatus,
  WingSyncStrip,
  WingSyncStripStatus,
} from "../../../shared/sync-dto.js";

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

/** Compile-time exhaustiveness check for a `switch`/`if` chain's tail: a new member of the union fails the build there. A no-op at run time. */
function exhaustive(_value: never): void {
  // The check is the parameter's type; nothing to do.
}

export const otherSide = (side: SyncSide): SyncSide => (side === "A" ? "B" : "A");

/** "A → B" for master A and toSlave; "A ⇄ B" for both; direction is relative to the master. */
export function directionArrow(direction: SyncStripDirection, master: SyncSide): string {
  const slave = otherSide(master);
  if (direction === "toSlave") {
    return `${master} → ${slave}`;
  }
  if (direction === "toMaster") {
    return `${slave} → ${master}`;
  }
  if (direction === "both") {
    return `${master} ⇄ ${slave}`;
  }
  if (direction === "off") {
    return "off";
  }
  // Compile-time exhaustiveness: a new direction fails the build here. At run time, as before, "off".
  exhaustive(direction);
  return "off";
}

/** Toggle one scope, keeping the canonical order so equal sets compare equal. */
export function toggleScope(scopes: readonly SyncScope[], scope: SyncScope): SyncScope[] {
  const next = new Set(scopes);
  if (next.has(scope)) {
    next.delete(scope);
  } else {
    next.add(scope);
  }
  return ALL_SCOPES.filter((s) => next.has(s));
}

export const stripKey = (kind: SyncStripKind, a: number): string => `${kind}:${a}`;
export const effectiveB = (strip: Pick<WingSyncStrip, "a" | "b">): number => strip.b ?? strip.a;

export function stripLabel(kind: SyncStripKind, index: number): string {
  return `${STRIP_KIND_LABEL[kind]} ${index}`;
}

/** Add a strip mapped to the same index on both consoles; the config unchanged if A already has it. */
export function addStrip(config: WingSyncConfig, kind: SyncStripKind, a: number): WingSyncConfig {
  if (!Number.isInteger(a) || a < 1 || a > STRIP_COUNTS[kind]) {
    return config;
  }
  if (config.strips.some((s) => s.kind === kind && s.a === a)) {
    return config;
  }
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
  if (effective === "off") {
    return [];
  }
  if (effective === "both") {
    return ["A->B", "B->A"];
  }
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
  /** Follows the default direction (an "inherit" row, or an implicit "Sync all" strip). */
  inherits: boolean;
}

/**
 * The strips a config keeps in step when on, with the edges and scopes they actually get. Mirrors
 * the server's listSyncedStrips (wing-sync.ts): a "Sync all" strip whose index on B an entry
 * already feeds (ch 3 -> ch 5 listed: B's ch 5 has its source) is left out.
 */
export function effectiveStrips(config: WingSyncConfig): EffectiveStrip[] {
  const out: EffectiveStrip[] = [];
  const listedKeys = new Set(config.strips.map((s) => stripKey(s.kind, s.a)));
  for (const s of config.strips) {
    if (s.enabled === false || s.direction === "off") {
      continue;
    }
    out.push({
      key: stripKey(s.kind, s.a),
      kind: s.kind,
      a: s.a,
      b: effectiveB(s),
      edges: edgesFor(s.direction, config.master, config.direction),
      scopes: s.scopes === "inherit" ? [...config.scopes] : [...s.scopes],
      listed: true,
      inherits: s.direction === "inherit",
    });
  }
  if (config.syncAll) {
    const usedB = new Set(out.map((s) => stripKey(s.kind, s.b)));
    for (const kind of ["ch", "aux"] as const) {
      for (let a = 1; a <= STRIP_COUNTS[kind]; a++) {
        if (listedKeys.has(stripKey(kind, a)) || usedB.has(stripKey(kind, a))) {
          continue;
        }
        out.push({ key: stripKey(kind, a), kind, a, b: a, edges: edgesFor("inherit", config.master, config.direction), scopes: [...config.scopes], listed: false, inherits: true });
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

/**
 * "A → B: 12 strips, A ⇄ B: 1 strip": each strip counted once, under the way it goes (a strip that
 * goes both ways is under A ⇄ B only, so the counts add up to the number of strips).
 */
export function edgeCounts(strips: readonly EffectiveStrip[]): string {
  const groups: [string, number][] = [
    ["A → B", strips.filter((s) => s.edges.length === 1 && s.edges[0] === "A->B").length],
    ["B → A", strips.filter((s) => s.edges.length === 1 && s.edges[0] === "B->A").length],
    ["A ⇄ B", strips.filter((s) => s.edges.length === 2).length],
  ];
  const parts = groups.filter(([, n]) => n > 0).map(([label, n]) => `${label}: ${plural(n, "strip")}`);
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
  if (saved.master === next.master) {
    return [];
  }
  const before = effectiveStrips(saved);
  const after = effectiveStrips(next);
  const lines = [`Console ${next.master} becomes master (it was ${saved.master}).`];
  const now = edgeCounts(before);
  const then = edgeCounts(after);
  lines.push(now === then ? `Strips per direction stay the same: ${now}.` : `Now: ${now}. After saving: ${then}.`);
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

/**
 * A change of the default direction moves only the strips that follow it (an "inherit" row or a
 * "Sync all" strip); a row with its own direction keeps it. Names them, then the counts after saving.
 */
function defaultDirectionLine(saved: WingSyncConfig, next: WingSyncConfig, after: readonly EffectiveStrip[]): string {
  const change = `Default direction changes from ${directionArrow(saved.direction, saved.master)} to ${directionArrow(next.direction, next.master)}`;
  const followers = after.filter((s) => s.inherits);
  if (followers.length === 0) {
    return `${change}: no strip follows it (each strip has its own direction).`;
  }
  const follow = followers.length === 1 ? "1 strip follows it" : `${followers.length} strips follow it`;
  return `${change}: ${follow} (${nameList(followers.map((s) => stripLabel(s.kind, s.a)))}). After saving: ${edgeCounts(after)}.`;
}

/** Audible keys: what a listener hears change on the other console. */
export const AUDIBLE_SCOPES: readonly SyncScope[] = ["fader", "mute", "sends", "mains", "pan", "preamp", "inserts"];

/**
 * Plain-language lines for edits that make one console follow the other live, or follow it differently:
 * sync turned on, a master flip, a default direction change, "sync all", default scopes, strips that
 * start syncing, per-strip direction changes, per-strip audible scopes, and another console B.
 * Empty when sync ends up off or the change only narrows what is followed. Mirrors the server's list
 * (syncChangesNeedingConfirm); the server's 403 stays the safety net.
 */
export function riskySyncChanges(saved: WingSyncConfig, next: WingSyncConfig): string[] {
  if (!next.enabled) {
    return [];
  }
  const lines: string[] = [];
  const after = effectiveStrips(next);
  const strips = plural(after.length, "strip");
  const wasOn = saved.enabled;
  if (!wasOn) {
    lines.push(`Live sync turns on: ${strips} will be kept in step (${edgeCounts(after)}); changes are copied between the consoles as they happen.`);
  }
  // Compared as the server does (consoleAddress): "WING.local" and "wing.local" are one console.
  if (wasOn && consoleHost(saved.peerHost) !== consoleHost(next.peerHost)) {
    lines.push(`Console B changes from ${saved.peerHost.trim() || "(none)"} to ${next.peerHost.trim()}: ${strips} will write to a different console.`);
  } else if (wasOn && saved.peerOscPort !== next.peerOscPort) {
    lines.push(`Console B's OSC port changes from ${saved.peerOscPort} to ${next.peerOscPort}.`);
  }
  if (wasOn) {
    lines.push(...masterFlipLines(saved, next));
    if (saved.direction !== next.direction) {
      lines.push(
        defaultDirectionLine(saved, next, after),
      );
    }
    if (saved.syncAll !== next.syncAll) {
      lines.push(
        next.syncAll
          ? `Sync all turns on: channels 1-${STRIP_COUNTS.ch} and aux 1-${STRIP_COUNTS.aux} will be kept in step (${strips} in total).`
          : `Sync all turns off: only the ${strips} listed will be kept in step.`,
      );
    }
    const added = next.scopes.filter((sc) => !saved.scopes.includes(sc));
    if (added.length > 0) {
      const audible = added.filter((sc) => AUDIBLE_SCOPES.includes(sc));
      const quiet = added.filter((sc) => !AUDIBLE_SCOPES.includes(sc));
      const label = (sc: SyncScope): string => SCOPE_LABEL[sc] + (sc === "preamp" ? " (gain and +48V)" : "");
      lines.push(
        `Default scopes: adds ${[...audible, ...quiet].map(label).join(", ")}` + (audible.length > 0 ? `: you will hear ${audible.length === 1 ? "it" : "them"}.` : "."),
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

/** A problem the server would refuse the config for, and the field that fixes it ("host", "port" or "b:<strip key>"). */
export interface SyncProblem {
  message: string;
  field: string;
}

/**
 * Console B at console A's own host and OSC port (sync with itself): what the server refuses
 * (syncPeerHostClash) when sync is on, known here before the show-mode question is asked. By the
 * server's own reading of a host (sameConsoleHost), less what only it knows: a name that resolves to A,
 * or this server's interfaces and name. Its refusal stays the safety net.
 */
export function peerIsConsoleA(config: Pick<WingSyncConfig, "peerHost" | "peerOscPort">, consoleA: { host: string; oscPort: number } | null | undefined): boolean {
  return !!consoleA && config.peerOscPort === consoleA.oscPort && sameConsoleHost(config.peerHost, consoleA.host);
}

/**
 * Problems the server would refuse the config for, found before sending it, each with the field to fix.
 * `consoleA`: console A's address (the plugin config), when known: B the same console is refused here
 * when sync is on.
 */
export function syncProblems(config: WingSyncConfig, consoleA?: { host: string; oscPort: number } | null): SyncProblem[] {
  const problems: SyncProblem[] = [];
  if (!Number.isInteger(config.peerOscPort) || config.peerOscPort < 1 || config.peerOscPort > 65535) {
    problems.push({ message: "The OSC port must be a whole number between 1 and 65535.", field: "port" });
  }
  if (config.enabled && !config.peerHost.trim()) {
    problems.push({ message: "Console B's host is required to turn sync on.", field: "host" });
  }
  if (config.enabled && peerIsConsoleA(config, consoleA)) {
    problems.push({ message: "Console B is Console A itself (same address and OSC port): enter the second console's address.", field: "host" });
  }
  const seenA = new Set<string>();
  const seenB = new Set<string>();
  for (const strip of config.strips) {
    const max = STRIP_COUNTS[strip.kind];
    const b = effectiveB(strip);
    const name = stripLabel(strip.kind, strip.a);
    const field = `b:${stripKey(strip.kind, strip.a)}`;
    if (!Number.isInteger(strip.a) || strip.a < 1 || strip.a > max) {
      problems.push({ message: `${name}: the index on A must be 1 to ${max}.`, field });
    }
    if (!Number.isInteger(b) || b < 1 || b > max) {
      problems.push({ message: `${name}: the index on B must be 1 to ${max}.`, field });
    }
    if (seenA.has(stripKey(strip.kind, strip.a))) {
      problems.push({ message: `${name} is listed twice on Console A.`, field });
    }
    if (seenB.has(stripKey(strip.kind, b))) {
      problems.push({ message: `${stripLabel(strip.kind, b)} is the target of two rows on Console B.`, field });
    }
    seenA.add(stripKey(strip.kind, strip.a));
    seenB.add(stripKey(strip.kind, b));
  }
  return problems;
}

/** The messages of {@link syncProblems}. */
export function validateSyncConfig(config: WingSyncConfig): string[] {
  return syncProblems(config).map((p) => p.message);
}

/** Console B has drifted: the top-level flag of the status wins; the peer's copy is the older place for it. */
export function statusNeedsResync(status: { needsResync?: boolean; peer: { needsResync?: boolean } }): boolean {
  return (status.needsResync ?? status.peer.needsResync) === true;
}

const RESYNC_REASON_TEXT: Record<WingSyncResyncReason, string> = {
  "not-compared": "Consoles have not been compared yet",
  "peer-outage": "A console was unreachable",
  "write-failed": "A write to a console failed",
  conflict: "Both consoles changed the same control at once",
  "paused-key": "A control was paused after a loop was detected",
  "console-replaced": "A console was replaced",
};

/**
 * The hint under "Needs resync". After a compare it says what the compare found; before one it names the
 * server's reason when it sent one, else the first time (nothing compared yet) reads differently from after an outage.
 * What to do next ("run Compare, then Sync now") only while those buttons work (`actionable`, true when
 * left out): while they are off, the bar says why, and the hint only says what happened. `noStrip`: the
 * compare had no strip to compare, so the consoles are not said to match.
 */
export function resyncHint(opts: { compared: boolean; differs: boolean; afterOutage: boolean; reason?: WingSyncResyncReason | null; actionable?: boolean; noStrip?: boolean }): string {
  const act = opts.actionable !== false;
  if (opts.compared && opts.noStrip === true) {
    return "Nothing was compared: no strip is set to sync.";
  }
  if (opts.differs) {
    return act ? "The compare found differences: use Sync now… to bring Console B back in step." : "The compare found differences.";
  }
  if (opts.compared) {
    return act ? "Compared: the consoles match. Sync now only if you want to write A over B anyway." : "Compared: the consoles match.";
  }
  const cause =
    (opts.reason ? RESYNC_REASON_TEXT[opts.reason] : undefined) ??
    (opts.afterOutage ? "A console changed while disconnected" : "Consoles have not been compared yet");
  return act ? `${cause}: run Compare, then Sync now.` : `${cause}.`;
}

/**
 * How the Sync tab's connection line names a console: "attached" only while it is attached and
 * answers; "not answering" while sync takes it as down (console B: also while its peer state is
 * "error"); console B "connecting" until it first answers (its pill's "Connecting…", peerPillState);
 * "not attached" without a client.
 */
export function consoleLinkText(status: Pick<WingSyncStatus, "consoleAttached" | "peerAttached" | "consoles" | "peer">, side: SyncSide): string {
  const attached = side === "A" ? status.consoleAttached : status.peerAttached;
  if (!attached) {
    return "not attached";
  }
  if (consoleDown(status, side)) {
    return "not answering";
  }
  return side === "B" && peerPillState(status.peer) === "connecting" ? "connecting" : "attached";
}

/** consoleLinkText as the connection line says it: "Console A attached", "Connecting to console B…". */
export function consoleLinkLabel(status: Pick<WingSyncStatus, "consoleAttached" | "peerAttached" | "consoles" | "peer">, side: SyncSide): string {
  const text = consoleLinkText(status, side);
  return text === "connecting" ? `Connecting to console ${side}…` : `Console ${side} ${text}`;
}

/**
 * The bar's line while Console B is in error (its pill "Error"), with the error's words (`error`,
 * already in plain words; `failure`: its code, said of Console B by name): it goes with a notice such as "Saved.", which alone would read as all well
 * while the pill says otherwise. Null while B is not in error.
 */
export function peerErrorLine(peer: Pick<WingSyncStatus["peer"], "state" | "lastActivityAt">, error: string | null, failure: ConsoleFailure | null = null): string | null {
  if (peerPillState(peer) !== "error") {
    return null;
  }
  const named = failure && failureText(failure, "Console B");
  if (named) {
    // Silent, not refused: the server goes on asking, and says so when it answers.
    return failure.code === "osc_timeout" ? `${named} Still trying.` : named;
  }
  return error ? `Console B is not answering: ${error}` : "Console B is not answering.";
}

function consoleDown(status: Pick<WingSyncStatus, "consoles" | "peer">, side: SyncSide): boolean {
  return status.consoles[side].down || (side === "B" && status.peer.state === "error");
}

/**
 * Why Compare and Sync now are off because of a console, naming it: console A not answering, B not
 * answering or not connected (its peer state), or both. Empty when both are up.
 */
export function consoleBlockReason(status: Pick<WingSyncStatus, "consoles" | "peer">, peerStateText: string): string {
  const aDown = consoleDown(status, "A");
  const bDown = consoleDown(status, "B");
  if (aDown && bDown) {
    return "Consoles A and B are not answering: wait for them before comparing or syncing.";
  }
  if (aDown) {
    return "Console A is not answering: wait for it before comparing or syncing.";
  }
  if (bDown) {
    return "Console B is not answering: wait for it before comparing or syncing.";
  }
  if (status.peer.state !== "connected") {
    return `Console B is not connected (${peerStateText}): connect it before comparing or syncing.`;
  }
  return "";
}

/** What the card says when a repair was saved but the server still reports the same kind of rejection. */
export function stillRejectedText(issue: string): string {
  return `Saved, but the server still rejects these settings: ${humaniseSyncText(issue.trim())}`;
}

/** The sticky settings warning: one sentence, the server's reason after it. */
export function configIssueText(issue: string | null | undefined): string | null {
  const text = (issue ?? "").trim();
  return text === "" ? null : `Saved sync settings were invalid and were disabled: ${humaniseSyncText(text)}`;
}

/** Whole seconds left until `until` (at least 1 while it is still in the future, else 0). */
export function secondsLeft(until: string, now: number): number {
  const t = new Date(until).getTime();
  return Number.isNaN(t) ? 0 : Math.max(0, Math.ceil((t - now) / 1000));
}

/**
 * The compact notice for keys the loop breaker paused: one line, "Paused 3 s: ch 1 eq.1g (loop detected)",
 * then "+ N more". Expired keys are left out; null when nothing is paused.
 */
export function pausedKeysLine(paused: readonly WingSyncPausedKey[], now: number): string | null {
  const live = paused.filter((p) => secondsLeft(p.until, now) > 0);
  const first = live[0];
  if (!first) {
    return null;
  }
  const secs = Math.max(...live.map((p) => secondsLeft(p.until, now)));
  const more = live.length > 1 ? ` + ${live.length - 1} more` : "";
  return `Paused ${secs} s: ${first.strip} ${first.key}${more} (loop detected)`;
}

/**
 * The paused-keys notice in two parts: the text that only changes when the SET of paused keys changes
 * (what a screen reader announces) and the seconds that tick every second (shown, never announced).
 */
export function pausedKeysParts(paused: readonly WingSyncPausedKey[], now: number): { label: string; secs: number } | null {
  const live = paused.filter((p) => secondsLeft(p.until, now) > 0);
  const first = live[0];
  if (!first) {
    return null;
  }
  const secs = Math.max(...live.map((p) => secondsLeft(p.until, now)));
  const more = live.length > 1 ? ` + ${live.length - 1} more` : "";
  return { label: `Paused: ${first.strip} ${first.key}${more} (loop detected)`, secs };
}

/** "37 times" for a coalesced error burst, empty otherwise. */
export function repeatedSuffix(repeated: number | undefined): string {
  return repeated !== undefined && repeated > 1 ? `${repeated} times` : "";
}

/** True when the last sync error only repeats the settings issue shown on the card (same text, prefix aside). */
export function sameAsConfigIssue(issue: string | null | undefined, lastErrorText: string): boolean {
  const norm = (t: string): string => humaniseSyncText(t).toLowerCase().replace(/[\s.:;]+$/u, "").trim();
  const a = norm((issue ?? "").replace(/^saved sync settings were invalid(?: and were disabled)?\s*:\s*/iu, ""));
  const b = norm(lastErrorText.replace(/^saved sync settings were invalid(?: and were disabled)?\s*:\s*/iu, ""));
  return a !== "" && a === b;
}

/**
 * What the Sync tab's OFF button sends: `{ enabled: false }` alone, with confirm: true (an OFF is
 * never refused; it costs nothing). The server turns off the settings in force when it applies,
 * whatever they are by then (another client's ON included). A copy of the page's settings would not
 * be an OFF when sync was already off: an edit, saving that copy back over another client's changes.
 */
export const SYNC_OFF_REQUEST = { config: { enabled: false }, confirm: true } as const;

/**
 * True when the server answered an OFF with settings other than the ones the page showed (`shown`,
 * as last read from it): another client saved others meanwhile, or the server repaired them.
 */
export function offKeptServerSettings(shown: WingSyncConfig, returned: WingSyncConfig): boolean {
  return JSON.stringify({ ...shown, enabled: false }) !== JSON.stringify({ ...returned, enabled: false });
}

/**
 * A server message as it reads at the desk: "B->A" and "master A -> B" become arrows, and the API
 * wording for a client ("send it again with confirm: true") goes.
 */
export function humaniseSyncText(text: string): string {
  // Whitespace runs are collapsed first so the patterns below only ever see single spaces: `\s*`
  // in front of a pattern that fails is quadratic on a long run (a pasted host name is operator-typed).
  return text
    .replace(/\s{2,}/g, " ")
    .replace(/,?\s*(?:and\s+)?(?:then\s+)?(?:send|resend|retry)\s+(?:it|the request)\s+again\s+with\s+`?confirm:?\s*true`?(\.?)/gi, "$1")
    .replace(/\s*->\s*/g, " → ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

/** The peer fields of the Console B card, by the key a server refusal names them with. */
const SYNC_FIELD_OF: Readonly<Record<string, { field: "host" | "port"; label: string }>> = {
  peerHost: { field: "host", label: "Host or IP address" },
  peerOscPort: { field: "port", label: "OSC port" },
};

/** Which of the Console B card's fields a refusal's part is about, null when none. */
function syncFieldOf(part: RefusalPart): { field: "host" | "port"; label: string; key: string } | null {
  const key = part.field?.replace(/^sync\./, "") ?? "";
  const own = SYNC_FIELD_OF[key];
  return own ? { ...own, key } : null;
}

/**
 * A refusal (its message, and the server's list of `problems` when it sent one) as the Sync tab says
 * it: each field by its label, its key not repeated, and by field (`byField`) for the Console B card
 * to show under its input, as the Config tab does. Parts naming no such field are kept. `corrected`:
 * the fields no longer holding the value refused, left out (null text: nothing left to say).
 */
export function syncSaveProblems(
  message: string,
  problems?: readonly FieldProblem[] | null,
  corrected: ReadonlySet<"host" | "port"> = new Set(),
): { text: string | null; byField: Partial<Record<"host" | "port", string>> } {
  const byField: Partial<Record<"host" | "port", string>> = {};
  const said: string[] = [];
  for (const part of refusalParts(message, problems)) {
    const own = syncFieldOf(part);
    if (!own) {
      said.push(partText(part));
      continue;
    }
    if (corrected.has(own.field)) {
      continue;
    }
    // The note that it was judged with the saved host goes once the host refused is corrected.
    const judged = withoutStaleHostNotes(part.message, (setting) => setting !== "sync.peerHost" || !corrected.has("host"));
    const why = withoutKey(judged, own.key);
    const sentence = why.charAt(0).toUpperCase() + why.slice(1);
    byField[own.field] = byField[own.field] ? `${byField[own.field]} ${sentence}` : sentence;
    said.push(`${own.label}: ${sentence}`);
  }
  return { text: said.length === 0 ? null : said.join(" "), byField };
}

/** The Console B pill: "connected" before B ever answered is still connecting (the client is open, nothing heard). */
export function peerPillState(peer: { state: "disabled" | "connecting" | "connected" | "error"; lastActivityAt: string | null }): "disabled" | "connecting" | "connected" | "error" {
  return peer.state === "connected" && !peer.lastActivityAt ? "connecting" : peer.state;
}

/**
 * Console B typed but not saved: Live sync would start toward the SAVED console B, so it cannot be
 * turned on until the new address is saved (null: nothing in the way). Names both addresses.
 */
export function livePeerUnsavedReason(draft: Pick<WingSyncConfig, "peerHost" | "peerOscPort">, saved: Pick<WingSyncConfig, "peerHost" | "peerOscPort">): string | null {
  // The same console as the server sees it (consoleHost): a saved host retyped in another case is saved.
  if (consoleHost(draft.peerHost) === consoleHost(saved.peerHost) && draft.peerOscPort === saved.peerOscPort) {
    return null;
  }
  if (!saved.peerHost.trim()) {
    return "No Console B address is saved yet: save this one first (Live sync starts toward the saved address).";
  }
  return `Save the new Console B address first: Live sync would start toward the saved one (${saved.peerHost.trim()}:${saved.peerOscPort}).`;
}

/**
 * The fields that no longer hold the value refused (`sent`: the settings the refused request
 * carried), as the Config tab reads them: a field corrected loses its error, and gets it back when the
 * value refused is typed again.
 */
export function correctedSince(sent: object | undefined, draft: Pick<WingSyncConfig, "peerHost" | "peerOscPort">): Set<"host" | "port"> {
  const corrected = new Set<"host" | "port">();
  // A request without the field (an OFF: `{ enabled: false }`) refused it as it is typed.
  if (sent && "peerHost" in sent && typeof sent.peerHost === "string" && sent.peerHost.trim() !== draft.peerHost.trim()) {
    corrected.add("host");
  }
  if (sent && "peerOscPort" in sent && typeof sent.peerOscPort === "number" && !Object.is(sent.peerOscPort, draft.peerOscPort)) {
    corrected.add("port");
  }
  return corrected;
}

export interface FriendlyError {
  /** What to show. */
  text: string;
  /** The raw message, when `text` replaces it (for a title or a details line). */
  raw: string | null;
}

const CONSOLE_UNREACHABLE = "cannot be reached on the network.";

/** The failures the tab has words for, said of a console; the others (a connection reset) are said by the server's. */
const FAILURE_TEXT: Readonly<Partial<Record<ConsoleFailure["code"], string>>> = {
  ECONNREFUSED: "refused the connection. Check the address and port.",
  ETIMEDOUT: CONSOLE_UNREACHABLE,
  EHOSTUNREACH: CONSOLE_UNREACHABLE,
  EHOSTDOWN: CONSOLE_UNREACHABLE,
  ENETUNREACH: CONSOLE_UNREACHABLE,
  ENETDOWN: CONSOLE_UNREACHABLE,
  EACCES: "has an address this server may not send to (a broadcast address, a firewall). Check the address.",
  // Not the delay: that is one try's, of the many made while the tab said "Connecting…" for some 15 s.
  osc_timeout: "did not answer: check that it is on, and its address and OSC port.",
};

/** `failure` in plain words, of `console` ("Console B") when the page knows which. */
function failureText(failure: ConsoleFailure, console?: string): string | null {
  if ("host" in failure) {
    const host = failure.host === null ? "" : ` ${failure.host}`;
    return `${console === undefined ? "The" : `${console}'s`} address${host} cannot be found. Check the host name.`;
  }
  const what = FAILURE_TEXT[failure.code];
  return what === undefined ? null : `${console ?? "The console"} ${what}`;
}

/**
 * A server message in plain words: `failure` when the server says by a code that a console could not be
 * asked, the browser's own words for a server out of reach, else the message humanised.
 */
export function friendlyError(message: string, failure: ConsoleFailure | null = null): FriendlyError {
  const raw = message.trim();
  const text = failure && failureText(failure);
  if (text) {
    return { text, raw };
  }
  if (/^(?:failed to fetch|load failed|networkerror when attempting to fetch resource\.?)$/i.test(raw)) {
    return { text: "The dashboard cannot reach the server. Check the network.", raw };
  }
  // "WingTimeoutError: console B did not answer…": the class name is the developer's, not the operator's.
  return { text: humaniseSyncText(raw.replace(/^(?:[A-Za-z]+\.)?[A-Z][A-Za-z]*(?:Error|Exception):\s+/, "")).replace(/\bconsole ([AB])\b/g, "Console $1"), raw: null };
}

/** One clock format for every time on the tab: the device's own, with seconds. */
export function formatClock(value: number | string | null | undefined): string {
  if (value === null || value === undefined || value === "") {
    return "never";
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" });
}

/** The server's last sync error without the "Last sync error at …:" it may prefix itself (the label says it). */
export function stripLastErrorPrefix(message: string): string {
  return message.replace(/^\s*last sync error(?:\s+at\s+[\d:.\s]+(?:[AP]M)?)?\s*(?:\([^)]*\))?\s*:\s*/i, "");
}

/** {@link stripLastErrorPrefix}, then in plain words. */
export function lastErrorMessage(message: string, failure: ConsoleFailure | null = null): string {
  return friendlyError(stripLastErrorPrefix(message), failure).text;
}

export type SyncBadgeTone = "ok" | "warn" | "error" | "idle";
export interface SyncBadge {
  tone: SyncBadgeTone;
  text: string;
}

/** The in-sync badge of a row: from a compare when there is one, else what the status says. */
export function syncBadge(row: WingSyncStrip, status: WingSyncStripStatus | undefined, configEnabled: boolean): SyncBadge {
  if (row.enabled === false || row.direction === "off") {
    return { tone: "idle", text: "Off" };
  }
  // Empty text: no badge. A row says nothing until there is something to say (a compare, a new row).
  if (!configEnabled) {
    return { tone: "idle", text: "" };
  }
  if (!status) {
    return { tone: "idle", text: "New" };
  }
  if (status.error) {
    return { tone: "error", text: "Error" };
  }
  if (status.outOfSync !== undefined) {
    if (status.outOfSync > 0) {
      return { tone: "warn", text: differPhrase(status.outOfSync) };
    }
    return { tone: "ok", text: "In sync" };
  }
  return { tone: "idle", text: "" };
}

/** Tallies of a compare across the strips that were compared. */
export function compareTotals(strips: readonly WingSyncStripStatus[]): { inSync: number; outOfSync: number; compared: number } {
  let inSync = 0;
  let outOfSync = 0;
  let compared = 0;
  for (const s of strips) {
    if (s.outOfSync === undefined) {
      continue;
    }
    compared += 1;
    inSync += s.inSync ?? 0;
    outOfSync += s.outOfSync;
  }
  return { inSync, outOfSync, compared };
}

/** What Compare and Sync now say with no strip to work on. */
export const NO_STRIP_TO_SYNC = "No strip is set to sync. Add strips or turn on “Sync all channels and aux”.";

/** "1 value differs" / "4 values differ"; another noun for other things: "1 strip differs". */
export function differPhrase(count: number, noun = "value"): string {
  return `${plural(count, noun)} ${count === 1 ? "differs" : "differ"}`;
}

/**
 * The compare result for the action bar, shortest and most important first: what could not be read,
 * then how many values differ ("1 not read · 154 differ" / "everything in sync"). In sync is only said
 * of strips read: none compared, there is nothing to say it of.
 */
export function compareHeadline(strips: readonly WingSyncStripStatus[]): string {
  const totals = compareTotals(strips);
  const failed = strips.filter((s) => s.error).length;
  const parts: string[] = [];
  if (failed > 0) {
    parts.push(`${failed} not read`);
  }
  if (totals.compared > 0) {
    parts.push(totals.outOfSync === 0 ? "everything in sync" : differPhrase(totals.outOfSync));
  } else if (failed === 0) {
    parts.push("nothing to compare, no strip is set to sync");
  }
  return parts.join(" · ");
}

/** A strip that a run skips: switched off, or its direction is Off. */
export function isStripOff(strip: Pick<WingSyncStrip, "direction" | "enabled">): boolean {
  return strip.enabled === false || strip.direction === "off";
}

/** Of the selected strips, the ones a sync actually writes, and how many are off (skipped). */
export function syncableSelection<T extends Pick<WingSyncStrip, "direction" | "enabled">>(selected: readonly T[]): { syncable: T[]; off: number } {
  const syncable = selected.filter((s) => !isStripOff(s));
  return { syncable, off: selected.length - syncable.length };
}

/** The button text for a partial sync: counts only rows that sync (the skipped ones are said in the status line). */
export function syncSelectedLabel(syncable: number, off: number): string {
  if (syncable === 0 && off === 0) {
    return "Sync now…";
  }
  return `Sync ${syncable} selected…`;
}

/** The status-line note for selected strips a partial sync skips; empty when none. */
export function skippedOffNote(off: number): string {
  return off > 0 ? `${off} selected strip${off === 1 ? " is" : "s are"} off and skipped.` : "";
}

/** The one short line a screen reader hears when a dry run (or the apply) is on screen. */
export function reportSummary(report: Pick<WingSyncReport, "totalChanged" | "strips">, applied: boolean): string {
  const changed = report.strips.filter((s) => s.changed.length > 0).length;
  return `${applied ? "Written" : "Would change"} ${plural(report.totalChanged, "value")} on ${plural(changed, "strip")}`;
}

/** Format a key value of a diff for display. */
export function formatDiffValue(value: number | string | null): string {
  if (value === null) {
    return "—";
  }
  if (typeof value === "number") {
    return Number.isInteger(value) ? String(value) : String(Math.round(value * 100) / 100);
  }
  return value === "" ? "(empty)" : value;
}

/** The short arrow of a row between its A and B mapping: → (A feeds B), ← (B feeds A), ⇄, or a dot when off. */
export function edgeArrow(direction: "inherit" | SyncStripDirection, master: SyncSide, globalDirection: SyncDirection): string {
  const effective = direction === "inherit" ? globalDirection : direction;
  if (effective === "off") {
    return "·";
  }
  if (effective === "both") {
    return "⇄";
  }
  const aFeedsB = (effective === "toSlave") === (master === "A");
  return aFeedsB ? "→" : "←";
}

// ---------------------------------------------------------------------------------------------------------
// The Live switch (WingSyncTab.setLive): the state of a toggle sequence, as a pure reducer.
// ---------------------------------------------------------------------------------------------------------

/** One request of a toggle sequence: turn live sync on, or off. */
export type LiveStep = "on" | "off";

/**
 * Where a Live toggle sequence is. Two notions of "busy" come out of it and must stay apart:
 * the GATE (`running !== null`: a tap is queued instead of started, Save does nothing; true for the whole
 * sequence, also while the "Turn live sync on?" dialog is open) and the DISPLAY (`liveBusy`: false then).
 */
export interface LiveToggleState {
  /** The step the sequence is running; null: idle. */
  readonly running: LiveStep | null;
  /** An ON waits for the save in flight (the switch shows ON, busy). */
  readonly onWaitsForSave: boolean;
  /** An OFF is wanted: queued behind an ON request, or running. */
  readonly offWanted: boolean;
  /**
   * ...and it waits for a save in flight (the line says "after the save"): queued behind an ON that
   * waits for it. An OFF that runs never waits for a save: it is sent at once (WingSyncTab.turnOff).
   */
  readonly offAfterSave: boolean;
  /** ON was tapped while an OFF ran: the OFF finishes, then the ON runs (and asks its usual question). */
  readonly onQueued: boolean;
}

export const LIVE_IDLE: LiveToggleState = Object.freeze({
  running: null,
  onWaitsForSave: false,
  offWanted: false,
  offAfterSave: false,
  onQueued: false,
});

export type LiveToggleEvent =
  /** A tap while a sequence runs. `saving`: a save is in flight at that moment. */
  | { readonly type: "tap"; readonly enabled: boolean; readonly saving: boolean }
  /** The loop starts a step (the first one in the tick of the tap, before any await). */
  | { readonly type: "step"; readonly step: LiveStep; readonly saving: boolean }
  /** turnOn: the save it waited for is over. */
  | { readonly type: "save-awaited" }
  | { readonly type: "on-settled" }
  | { readonly type: "off-settled" }
  /** The loop's `finally`: the sequence ended, however it ended. */
  | { readonly type: "finished" };

function assertNeverLiveEvent(event: never): never {
  throw new Error(`Unhandled live toggle event: ${JSON.stringify(event)}`);
}

/**
 * The last tap wins and none is dropped. During an OFF: an ON queues behind it, an OFF cancels that.
 * Otherwise (an ON request, or a save in flight): an OFF queues, an ON cancels the queued OFF.
 * An OFF is never blocked or validated here: it only ever sets `offWanted`.
 */
export function reduceLiveToggle(state: LiveToggleState, event: LiveToggleEvent): LiveToggleState {
  switch (event.type) {
    case "tap":
      if (state.running === "off") {
        return { ...state, onQueued: event.enabled };
      }
      return { ...state, offWanted: !event.enabled, offAfterSave: event.saving };
    case "step":
      if (event.step === "on") {
        return { ...state, running: "on", onWaitsForSave: event.saving ? true : state.onWaitsForSave };
      }
      return { ...state, running: "off", offWanted: true, offAfterSave: false };
    case "save-awaited":
    case "on-settled":
      return { ...state, onWaitsForSave: false };
    case "off-settled":
      return { ...state, running: null, onQueued: false, offWanted: false, offAfterSave: false };
    case "finished":
      return LIVE_IDLE;
    default:
      return assertNeverLiveEvent(event);
  }
}

/**
 * What runs next, read on the state as it is when the step settles (before the settle event is sent).
 * An ON tapped during an OFF runs once the OFF is over, whether the OFF succeeded or failed: a failed
 * OFF may have left sync off all the same (in force on the server, not saved), and an ON over sync
 * still on changes nothing. The ON asks its usual questions either way, after a failed OFF over the
 * settings read again (see onBase in sync-actions.ts).
 */
export function queuedLiveStep(state: LiveToggleState, settled: LiveStep): LiveStep | null {
  if (settled === "on") {
    return state.offWanted ? "off" : null;
  }
  return state.onQueued ? "on" : null;
}

/** The display notion of busy (false while the confirmation dialog of an ON is open). `requestPending`: `live.isPending`. */
export function liveBusy(state: LiveToggleState, requestPending: boolean): boolean {
  return state.offWanted || state.onWaitsForSave || state.onQueued || requestPending;
}

/**
 * What the switch shows: the operator's LAST tap, even while a save or a request is still in flight.
 * `pendingEnabled`: what the request in flight sets, null when none.
 */
export function liveShownOn(state: LiveToggleState, pendingEnabled: boolean | null, savedEnabled: boolean): boolean {
  if (state.onQueued) {
    return true;
  }
  if (state.offWanted) {
    return false;
  }
  if (state.onWaitsForSave) {
    return true;
  }
  return pendingEnabled ?? savedEnabled;
}

/** The bar's line while the switch is working; null when it has nothing to say (the notice and the rest follow). */
export function liveToggleLine(state: LiveToggleState, turningOn: boolean): string | null {
  if (state.onQueued) {
    return "Turning live sync off, then on again…";
  }
  if (state.offWanted) {
    return state.offAfterSave ? "Turning live sync off after the save…" : "Turning live sync off…";
  }
  if (state.onWaitsForSave) {
    return "Turning live sync on after the save…";
  }
  return turningOn ? "Turning live sync on…" : null;
}
