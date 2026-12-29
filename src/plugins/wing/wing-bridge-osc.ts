import dgram from "node:dgram";
import { TimerSet } from "../../core/timer-set.js";
import type { AddressInfo } from "node:net";
import type { RouteRefusal } from "#shared/route-refusal.js";
import osc from "osc";
import type { OscArgument } from "osc";
import { normalizeBridgePath, type ClientPolicy } from "./wing-bridge-safes.js";
import { crowdVictim, IDENTITY_CACHE_LIMIT, LruMap, TABLE_READ_TIMEOUT_MS } from "./wing-bridge-identity.js";
import { joinNodePath } from "./wing-osc-client.js";
import { AUX_COUNT, BUS_COUNT, CHANNEL_COUNT, DCA_COUNT, MAIN_COUNT, MATRIX_COUNT } from "./wing-node-paths.js";
import { createDropReporter, isFromConsole, resolveConsoleSources, type ConsoleSources } from "./wing-source-filter.js";
import { resolveFlatAssignments, splitTopLevelAssignments, type FlatAssignment } from "./wing-value-codec.js";
import { WING_PARAM_CATALOG, type WingParamMeta } from "./wing-param-catalog.js";
import { consoleAddress, consoleLabel } from "./wing-console-address.js";
import { DELAY_MODES } from "./wing-delay.js";
import { SOURCE_GROUPS } from "./wing-identity.js";
import { WING_DYNAMICS_MODELS } from "./wing-plugin-catalog.js";
import { INSERT_FX_OPTIONS, POST_INSERT_MODES } from "./wing-insert.js";
import { GEDI_PERMUTATIONS } from "./wing-proc-order.js";
import type { ConsoleId } from "./wing-config.js";
import { failedRouteLookup, invalidRoute, providedRoute, refusedRoute, requireConfigured, routedTo, type TransportRoute } from "./wing-bridge-route.js";
import { errorMessage, exhaustive } from "./wing-errors.js";

/** A route that serves its client from no console. */
type RefusedRoute = Extract<TransportRoute, { kind: "refused" }>;

export type BridgeSubscriptionMode = "/*s" | "/*S";

/** One OSC app talking to the bridge, keyed by where its replies go (`ip:port`). */
export interface BridgeOscClientInfo {
  address: string;
  port: number;
  firstSeenAt: number;
  lastSeenAt: number;
  messages: number;
  writesForwarded: number;
  writesBlocked: number;
  subscription: BridgeSubscriptionMode | null;
  /** The console this app is served by; null while it is being identified or is refused. */
  console: OscConsoleId | null;
  /** Why it is refused everything (its console is not configured, ...); null when it is not. */
  routeError: string | null;
  /** `routeError` as a code; null with it. */
  routeRefusal: RouteRefusal | null;
}

export interface BridgeBlockedWrite {
  at: number;
  transport: "osc" | "native";
  client: string;
  path: string;
  reason: string;
  /** The console the write was meant for; null when it was refused before being routed. */
  console?: ConsoleId | null;
}

/** The consoles an app can be served by: "A" (the server's own) and "B" (the sync peer). */
export type OscConsoleId = ConsoleId;

export interface OscEndpoint {
  host: string;
  port: number;
}

export interface WingBridgeOscOptions {
  port: number;
  /** Empty or omitted: every interface. */
  bindAddress?: string;
  /** Console A. */
  consoleHost: string;
  consolePort: number;
  /** Console B, null (or absent) while it is not configured: apps routed to it are refused. See setPeer. */
  peer?: OscEndpoint | null;
  /**
   * The console an app goes to, read on every datagram; `identifying` while it is being identified
   * (nothing of it goes upstream meanwhile), or `refused`. Never a fallback to the other console.
   * Absent: every app goes to console A.
   */
  routeFor?: (client: { address: string; port: number }) => TransportRoute;
  /**
   * The policy of the client writing on `console`, read on every write so a change applies to the
   * next datagram; null while the client is being identified (its writes are refused meanwhile).
   */
  getPolicy: (client: { address: string }, console: OscConsoleId) => ClientPolicy | null;
  onBlocked?: (blocked: BridgeBlockedWrite) => void;
  /** An upstream socket (and a client without a subscription) is dropped after this long unused. */
  idleTimeoutMs?: number;
  /** Like the console: a subscription not renewed within this window ends. */
  subscriptionTimeoutMs?: number;
  /** How long after a refused write the bridge reads the real value back to the client. */
  snapBackDelayMs?: number;
  /**
   * Clients (`ip:port` reply targets, each with its own upstream socket) one IP may hold at once. A
   * `/%port/` prefix picks the reply port freely, so without a cap one host could open sockets
   * without end; past it, that IP's least recently seen client not in use is let go (see
   * clientIdleMs), or else the newcomer is ignored (unless a profiled IP's, on a remembered reply port).
   */
  maxClientsPerAddress?: number;
  /**
   * Clients held at once in all. Past it, a newcomer not known is identified first (see identify);
   * then the least recently seen client of the address holding the most (the newcomer's counted with
   * it) is let go, never a profiled device's for an unknown one nor an app in use for a datagram from
   * its own IP (unless on a reply port it was served on lately); at a tie the newcomer is ignored,
   * unless it is a profiled device holding nothing yet (its next clients make room from its own; see
   * crowdVictim, isKnown).
   */
  maxClients?: number;
  /**
   * Clients one IP may hold through a `/%port/` prefix (a reply port other than the one it sends
   * from): an app needs one. Past it, that IP's least recently seen such client not in use is let go
   * (see clientIdleMs), or else the newcomer is ignored, remembered port or not.
   */
  maxReplyPortsPerAddress?: number;
  /**
   * At a per-address cap, an app in use (subscribed, answered by its console, past its first
   * datagrams) seen within this long is never let go for a new client from that address, profiled or
   * not: forged datagrams from an app's IP never push its live client out. Only a profiled IP's
   * newcomer on a reply port it was served on lately (the app restarted) takes an app in use's place.
   * "In use" is what a client does, so a forger can do it too: 3 datagrams (a subscription, a read
   * answered), then one every 10 s, hold a slot. An app that only polls (never subscribes) is never in use.
   */
  clientIdleMs?: number;
  /**
   * New `/%port/` clients one IP may open per REPLY_PORT_WINDOW_MS: a prefix makes the bridge push to
   * a port the sender chose, so it is not a way to aim pushes at many ports (or many hosts' ports).
   */
  replyPortsPerWindow?: number;
  /**
   * A device a profile names by IP or MAC: when the global cap is reached it is never let go for an
   * unknown one. Absent: no device is known.
   */
  isKnown?: (client: { address: string }) => boolean;
  /**
   * At the global cap, for a newcomer not known (yet): starts identifying its address (a profile may
   * name its MAC, which only an ARP lookup tells) and resolves once that is done; null when there is
   * nothing to wait for. Its datagrams are then handled again, once, in order: admitted if it turned
   * out known. Settle within HOLD_TIMEOUT_MS (more than two table reads in a row or an ARP lookup take), or they are dropped.
   */
  identify?: (client: { address: string }) => Promise<void> | null;
}

/** Whether a held datagram (parsed before it was held) is a write: one held stale is dropped, a subscription or read never. */
function heldWrite(buf: Buffer): boolean {
  const parsed = osc.readMessage(buf, { metadata: true });
  const args = Array.isArray(parsed.args) ? (parsed.args as OscArgument[]) : parsed.args ? [parsed.args as OscArgument] : [];
  // A `/%port/` prefix left on: it changes nothing of whether the datagram writes.
  return classifyOscRequest(parsed.address, args).kind === "write";
}

/** Newcomers' datagrams held at the global cap while their address is identified (see `identify`). */
const MAX_AWAITING_IDENTITY = 16;
/** Per held address, the first datagram (an app's subscription, often) and the latest ones after it. */
const MAX_HELD_DATAGRAMS = 3;
/**
 * An address not identified within this is released, its held datagrams dropped: longer than two
 * table reads may take one after the other (one is given up after TABLE_READ_TIMEOUT_MS; a newcomer
 * coming just after one started, the table it read lacking it, waits for the next, started at the
 * earliest TABLE_READ_INTERVAL_MS after) or an ARP lookup (2 s).
 */
export const HOLD_TIMEOUT_MS = 2 * TABLE_READ_TIMEOUT_MS + 300;

interface HeldDatagram {
  buf: Buffer;
  rinfo: dgram.RemoteInfo;
  /** The client it is for (`address:port`, the port a `/%port/` prefix asks for). */
  key: string;
}

interface Hold {
  datagrams: HeldDatagram[];
  /** Clients at the address served meanwhile: their held writes are stale, never replayed. */
  served: Set<string>;
  timer: NodeJS.Timeout;
}

export interface WingBridgeOscStats {
  listening: boolean;
  port: number;
  upstreamSockets: number;
  /** Per console: apps served, and upstream sockets open towards it. */
  consoles?: Record<OscConsoleId, { configured: boolean; endpoint: string | null; clients: number; upstreamSockets: number }>;
  messagesIn: number;
  forwarded: number;
  blocked: number;
  pushesSent: number;
  dropped: number;
  lastError: string | null;
}

/** What a client datagram asks for. */
export type OscRequestKind =
  | { kind: "subscribe"; mode: BridgeSubscriptionMode }
  | { kind: "ignore" }
  | { kind: "read" }
  | {
      kind: "write";
      /** Every node the write touches; a bulk-set's keys joined onto its base node. */
      paths: string[];
      bulk: boolean;
      /** A key the bridge cannot place (relative `..key`, or a `/#hash` node id). */
      unresolved: boolean;
      /**
       * A bulk-set's keys as they would land had the console not descended as far as the bridge did
       * (each under every shorter context): judged by the policy too, never logged nor read back.
       */
      alsoJudged?: string[];
    };

const READ_ARGS = new Set(["*", "?", "#"]);

/**
 * A bulk-set with more pairs than this is not split up: it is judged as one write nobody can place
 * (refused while anything is restricted). A whole channel's dump is about 263 pairs; 8 channels pasted
 * into one bulk-set (about 2100) are refused.
 */
export const MAX_BULK_PAIRS = 512;
/** Nor is one longer than this (characters): a whole channel's dump is about 2.1 K. */
export const MAX_BULK_TEXT = 16_384;
/** Nor one whose keys nest more than this below the node it is sent to (`in.set.trim` from a strip is 2, from the root 4). */
export const MAX_BULK_DEPTH = 8;

/** A node's shape: indexes as `#`, matrix sends as `mx#` (`ch/#/send/mx#`), from normalised segments. */
function shapeOf(segments: readonly string[]): string {
  return segments.map((segment) => (/^\d+$/.test(segment) ? "#" : /^mx\d+$/.test(segment) ? "mx#" : segment)).join("/");
}

/**
 * Every leaf of a real channel dump, below the channel (wing-channel-dump.fixture.ts; a test checks
 * the two agree): `#` an index, `MX#` a matrix send.
 */
export const DUMP_LEAVES: readonly string[] = [
  ...["srcauto", "altsrc", "inv", "trim", "bal", "dlymode", "dly", "dlyon"].map((leaf) => `in/set/${leaf}`),
  ...["grp", "in", "altgrp", "altin"].map((leaf) => `in/conn/${leaf}`),
  ...["lc", "lcf", "lcs", "hc", "hcf", "hcs", "tf", "mdl", "tilt"].map((leaf) => `flt/${leaf}`),
  ...["clink", "col", "name", "icon", "led", "mute", "fdr", "pan", "wid", "solosafe", "mon", "proc", "ptap", "tapwid", "tags"],
  ...["on", "1g", "1f", "1q", "2g", "2f", "2q", "3g", "3f", "3q"].map((leaf) => `peq/${leaf}`),
  ...["on", "mdl", "mix", "gain", "thr", "ratio", "att", "rel", "auto"].map((leaf) => `gate/${leaf}`),
  ...["type", "f", "q", "src", "tap"].map((leaf) => `gatesc/${leaf}`),
  ...["on", "mdl", "mix", "lg", "lf", "lq", "leq", "1g", "1f", "1q", "2g", "2f", "2q", "3g", "3f", "3q", "4g", "4f", "4q", "hg", "hf", "hq", "heq"].map((leaf) => `eq/${leaf}`),
  ...["on", "mdl", "mix", "gain", "in", "out", "att", "rel", "ratio"].map((leaf) => `dyn/${leaf}`),
  ...["depth", "type", "f", "q"].map((leaf) => `dynxo/${leaf}`),
  ...["type", "f", "q", "src", "tap"].map((leaf) => `dynsc/${leaf}`),
  ...["on", "ins"].map((leaf) => `preins/${leaf}`),
  ...["on", "mode", "ins", "w"].map((leaf) => `postins/${leaf}`),
  ...["on", "lvl", "pre"].map((leaf) => `main/#/${leaf}`),
  ...["on", "lvl", "pon", "mode", "plink", "pan"].flatMap((leaf) => [`send/#/${leaf}`, `send/MX#/${leaf}`]),
];
/** Sections of a real channel dump the catalog lists no parameter of (see wing-channel-dump.fixture.ts). */
const DUMP_SECTIONS: readonly string[][] = [
  ...["in/set", "in/conn", "flt", "peq", "gate", "gatesc", "eq", "dyn", "dynxo", "dynsc", "preins", "postins"].map((section) => ["ch", "1", ...section.split("/")]),
  // Every bus, main and matrix has inserts (see InsertLookup); so do auxes.
  ...["aux", "bus", "main", "mtx"].flatMap((kind) => ["preins", "postins"].map((slot) => [kind, "1", slot])),
];
const CATALOG_PATHS = WING_PARAM_CATALOG.map((meta) => normalizeBridgePath(meta.pathTemplate.replace(/\{n\}/g, "1")));
/**
 * The branch nodes a bulk-set key may descend through while anything is restricted: every node the
 * parameter catalog shows above a parameter, and the sections a real channel dump holds. A key
 * through any other node (`zz.a`, `mute.x`) may leave the console somewhere else than the bridge
 * judged (an unknown node skipped, the next key then read from the node before): unplaceable.
 * Conservative: a real branch missing here only makes a bulk-set through it refused while
 * something is restricted; extend it from captured dumps.
 */
const KNOWN_BRANCHES: ReadonlySet<string> = (() => {
  const branches = new Set<string>([""]);
  const add = (segments: string[]) => {
    for (let i = 1; i <= segments.length; i += 1) {
      branches.add(shapeOf(segments.slice(0, i)));
    }
  };
  for (const segments of CATALOG_PATHS) {
    add(segments.slice(0, -1));
  }
  for (const section of DUMP_SECTIONS) {
    add(section);
  }
  return branches;
})();
/** Every leaf shape the catalog or a captured channel dump shows (see KNOWN_LEAVES). */
const EVIDENCED_LEAVES: readonly string[] = [...CATALOG_PATHS.map(shapeOf), ...DUMP_LEAVES.map((leaf) => shapeOf(normalizeBridgePath(`/ch/1/${leaf}`)))];
/**
 * Processing slots whose leaves follow the model loaded in them (a section holding a `mdl`: dyn,
 * gate, eq, flt): a 76LA in `dyn` has `in`/`out` and no `thr`, a DEQ2 `1-thr`, an LA-2A no `gain`.
 * Only the slot's own `on` and `mdl` are there whatever the model.
 */
const MODEL_SECTIONS: ReadonlySet<string> = new Set(EVIDENCED_LEAVES.filter((shape) => shape.endsWith("/mdl")).map((shape) => shape.slice(0, -"/mdl".length)));
const SLOT_LEAVES: ReadonlySet<string> = new Set(["on", "mdl"]);
const modelDependent = (shape: string): boolean => {
  const cut = shape.lastIndexOf("/");
  return MODEL_SECTIONS.has(shape.slice(0, cut)) && !SLOT_LEAVES.has(shape.slice(cut + 1));
};
/**
 * Leaves the console surely has, by shape, only from evidence: the catalog's, and a captured
 * channel dump's, for their own strip kind (an aux's `fdr`, a DCA's `pan`, a bus's inserts are not
 * listed), and none that follows the model loaded in its slot (see MODEL_SECTIONS). A key naming
 * another leaf is judged from every context the console may be in after it, not refused. Extend from
 * captured dumps (bench-test 5.1b).
 */
const KNOWN_LEAVES: ReadonlySet<string> = new Set(EVIDENCED_LEAVES.filter((shape) => !modelDependent(shape)));

/**
 * Every name a known node's path is written with, exactly (case, `$`): the catalog's and a real
 * dump's. Indexes are written without a leading zero, matrix sends `MX1`..`MX8`.
 */
const CANONICAL_NAMES: ReadonlySet<string> = new Set([...WING_PARAM_CATALOG.flatMap((meta) => meta.pathTemplate.split("/")), ...DUMP_LEAVES.flatMap((leaf) => leaf.split("/"))]);
// An index without a leading zero (its range is the strict check's), any other name as listed (`MX1`..`MX8` are).
const canonicalSegment = (segment: string): boolean => (/^\d+$/.test(segment) ? /^[1-9]\d*$/.test(segment) : CANONICAL_NAMES.has(segment));

/**
 * How a value is written for each kind of number, as the console writes it: a switch `0`/`1`; an index
 * (a whole number); a plain number (a minus, no plus, no leading zero, no `-0`, no exponent, at most
 * 6 digits before the point and 17 significant in all; past 6 decimals only as String(number) writes
 * it, `-2.9000000000000004`, whose value is that text's: not `-144.00000000000001`, which a parser may
 * round past the range's edge: not `+5`, `007`, `-0`, ` 5`, `1e-7`, 50 zeros); a level also `-oo` (lower case,
 * its floor). Any other the console may refuse, the `k` form of a frequency (`1k50`) included: no
 * frequency the bridge can be sure of takes one (the catalog's are EQ bands, which follow the model).
 */
type NumberKind = "flag" | "index" | "plain" | "level";
// 22 decimals: the most String(number) writes (`0.0000012345678901234567`; smaller it writes `9e-7`).
const PLAIN_NUMBER = /^-?(?:0|[1-9]\d{0,5})(?:\.\d{1,22})?$/;
/** Its digits from the first that is not zero (`-0.0029` 2, `100.0` 4). */
const significantDigits = (raw: string): number => raw.replace(/^-?[0.]*/, "").replace(".", "").length;
function numberAs(raw: string, kind: NumberKind): number | null {
  if (kind === "flag") {
    return raw === "0" || raw === "1" ? Number(raw) : null;
  }
  if (kind === "index") {
    return /^(?:0|[1-9]\d{0,5})$/.test(raw) ? Number(raw) : null;
  }
  if (kind === "level" && raw === "-oo") {
    return -144;
  }
  if (!PLAIN_NUMBER.test(raw) || significantDigits(raw) > 17 || /^-0(?:\.0*)?$/.test(raw)) {
    return null;
  }
  // Past the console's 6 decimals: only the shortest text of a double (String(number)'s), so no
  // digit lies beyond what the value holds.
  return /\.\d{7}/.test(raw) && String(Number(raw)) !== raw ? null : Number(raw);
}
/** A number of that kind, within `min`..`max` where known. */
const numberRule =
  (kind: NumberKind, min?: number, max?: number): ((raw: string) => boolean) =>
  (raw) => {
    const n = numberAs(raw, kind);
    return n !== null && (min === undefined || n >= min) && (max === undefined || n <= max);
  };
const DYNAMICS_MODEL_IDS: ReadonlySet<string> = new Set(WING_DYNAMICS_MODELS.map((model) => model.id));
/**
 * A name the console surely takes, at most the catalog's length once unquoted (8 on a DCA or a mute
 * group, 16 elsewhere: docs/wing-protocol, wing-param-catalog.ts): unquoted, only the characters the
 * encoder sends bare, verified on hardware (UNQUOTED_BULK_SET_VALUE_RE in wing-value-codec.ts: the
 * console strips whitespace from a bare value); else single-quoted printable ASCII, `\'` and `\\`
 * one character each. A longer one or another character (UTF-8 is counted in bytes, an emoji is 4)
 * the console may truncate or refuse.
 */
const nameRule = (pathTemplate: string): ((raw: string) => boolean) => {
  const max = /^\/(?:dca|mgrp)\//.test(pathTemplate) ? 8 : 16;
  return (raw) => {
    if (/^[A-Za-z0-9_.+\-/]+$/.test(raw)) {
      return raw.length <= max;
    }
    const quoted = /^'((?:[\x20-\x26\x28-\x5b\x5d-\x7e]|\\['\\])+)'$/.exec(raw);
    return quoted !== null && (quoted[1] as string).replace(/\\(['\\])/g, "$1").length <= max;
  };
};

/**
 * What the console takes for a catalog parameter: a number of its kind in range (a level its `-oo`),
 * a switch's integer in range (no other integer: `col`, `icon`, `$actidx`), a listed name, a name
 * within its length (nameRule); no `tags`.
 */
function catalogValueRule(meta: WingParamMeta): (raw: string) => boolean {
  switch (meta.type) {
    case "float":
      return numberRule(meta.min === -144 ? "level" : "plain", meta.min, meta.max);
    case "int":
      // A switch (0..1, a send's plink 0..2). No other range is on record (`col` 1..18, `icon`
      // 0..999: bench-test 5.1b asks whether the console takes, clamps or refuses those).
      return meta.min === 0 && meta.max !== undefined && meta.max <= 2 ? numberRule("index", meta.min, meta.max) : () => false;
    case "enum":
      return (raw) => (meta.enumValues ?? []).includes(raw);
    case "string": {
      const [section, leaf] = meta.pathTemplate.split("/").slice(-2);
      if (leaf === "name") {
        return nameRule(meta.pathTemplate);
      }
      // `tags` (free text, 80 bytes, quoted when it holds a comma): no form on record the console surely takes.
      // A gate or dyn slot's model: one of the 32 the console enumerates (wing-plugin-catalog.ts).
      if (leaf === "mdl" && (section === "gate" || section === "dyn")) {
        return (raw) => DYNAMICS_MODEL_IDS.has(raw);
      }
      // An envelope mode and the like: only the console knows which it takes.
      return () => false;
    }
    default:
      exhaustive(meta.type);
      return () => false;
  }
}

/** Names the repo knows a channel dump's text leaves take (the catalog lists none of them). */
const DUMP_TEXT_VALUES: ReadonlyMap<string, readonly string[]> = new Map<string, readonly string[]>([
  ["in/set/dlymode", DELAY_MODES],
  ["in/conn/grp", [...SOURCE_GROUPS, "OFF"]],
  ["in/conn/altgrp", [...SOURCE_GROUPS, "OFF"]],
  ["preins/ins", INSERT_FX_OPTIONS],
  ["postins/ins", INSERT_FX_OPTIONS],
  ["postins/mode", POST_INSERT_MODES],
  ["proc", GEDI_PERMUTATIONS],
  // As a captured channel dump holds them (wing-channel-dump.fixture.ts): the console wrote them, so
  // it takes them back. Extend from captured dumps (bench-test 5.1b).
  ...["gatesc", "dynsc"].flatMap((section): [string, readonly string[]][] => [
    [`${section}/type`, ["OFF"]],
    [`${section}/src`, ["SELF"]],
    [`${section}/tap`, ["IN"]],
  ]),
  ["dynxo/type", ["OFF"]],
  ["flt/mdl", ["TILT"]],
]);
/**
 * Dump leaves the catalog does not list whose value is a number the bridge can check: only the
 * switches, `0` or `1`. Leaves the catalog lists take its rule instead. Every other number (`trim`,
 * `bal`, `dly`, `tapwid`, a PEQ band, a sidechain, the input index, which depends on the group) has
 * no range on record: the console may refuse one, so none is sure (bench-test 5.1b).
 */
const DUMP_NUMBER_RULES: ReadonlyMap<string, (raw: string) => boolean> = new Map(
  ["in/set/altsrc", "in/set/inv", "in/set/dlyon", "solosafe", "peq/on", "preins/on", "postins/on"].map((leaf): [string, (raw: string) => boolean] => [leaf, numberRule("flag")]),
);

/**
 * What the console takes for each known leaf, by shape: a value it may refuse (`lvl=abc`, `mute=7`,
 * a model's name) leaves the pair as doubtful as an unknown key (the console may keep its context).
 */
const VALUE_RULES: ReadonlyMap<string, (raw: string) => boolean> = (() => {
  const rules = new Map<string, (raw: string) => boolean>();
  for (const leaf of DUMP_LEAVES) {
    const shape = shapeOf(normalizeBridgePath(`/ch/1/${leaf}`));
    const names = DUMP_TEXT_VALUES.get(leaf);
    rules.set(shape, names ? (raw) => names.includes(raw) : (DUMP_NUMBER_RULES.get(leaf) ?? (() => false)));
  }
  // The catalog's own, where it lists the parameter (its range, its names).
  for (const meta of WING_PARAM_CATALOG) {
    rules.set(shapeOf(normalizeBridgePath(meta.pathTemplate.replace(/\{n\}/g, "1"))), catalogValueRule(meta));
  }
  return rules;
})();

/**
 * Whether the console surely has the node a bulk-set key names and takes its value: a known leaf
 * (KNOWN_LEAVES), its strip's index in range, every segment the key wrote spelt as the console writes
 * it (`segments`: `Send`, `send.02`, `$send`, `send.mx1` are not, whether the console reads them as
 * `send.2` is not known), and `value` one it takes for that leaf (VALUE_RULES, as written, quotes kept).
 */
function surelyThere(segments: readonly string[], path: string, value: string): boolean {
  // The spelling is the key's own (`segments`), not the path's: `lvl` sent to `/ch/1/Send/2` is spelt right.
  if (!segments.every(canonicalSegment)) {
    return false;
  }
  const rule = rememberedRule(path);
  return rule !== null && rule(value);
}

/** Whether a bulk-set key spelt as `path` (from the root) and its `value` are surely taken by the console (tests). */
export function isSurelyThere(path: string, value: string): boolean {
  return surelyThere(path.split("/").filter(Boolean), path, value);
}

/** The value rule of the leaf `path` names when the console surely has it, else null (remembered by path). */
function rememberedRule(path: string): ((raw: string) => boolean) | null {
  // No longer path is judged (judgeBulk refuses one first), nor remembered.
  if (path.length > MAX_JUDGED_PATH) {
    return null;
  }
  const known = surelyThereCache.get(path);
  if (known !== undefined) {
    return known;
  }
  const shape = shapeOf(normalizeBridgePath(path));
  const rule = KNOWN_LEAVES.has(shape) && strictAddressIssue(path) === null ? (VALUE_RULES.get(shape) ?? null) : null;
  if (surelyThereCache.size >= MAX_REMEMBERED_PATHS) {
    surelyThereCache.clear();
  }
  surelyThereCache.set(path, rule);
  return rule;
}

/** Verdicts on paths a bulk-set names, by path as written: the same few hundred come in every dump. */
const surelyThereCache = new Map<string, ((raw: string) => boolean) | null>();
const placeableCache = new Map<string, boolean>();
export const MAX_REMEMBERED_PATHS = 4096;
/**
 * A bulk-set sent to a longer address, or naming a longer path (characters), is not judged: one
 * write nobody can place (the longest real path, `/ch/40/send/MX8/plink`, is 21). Nor is one whose
 * address or key has a longer segment (`$` x 13 000 + `send`), whose judging costs time on every key
 * after it.
 */
export const MAX_JUDGED_PATH = 256;
export const MAX_KEY_SEGMENT = 24;

/** How many verdicts on paths are remembered now (tests: the caches stay bounded). */
export function rememberedPathCount(): number {
  return surelyThereCache.size + placeableCache.size;
}

/** `cache`'s verdict on `path`, worked out by `judge` if not there yet (all forgotten once full); false past MAX_JUDGED_PATH, never remembered. */
function rememberedVerdict(cache: Map<string, boolean>, path: string, judge: () => boolean): boolean {
  if (path.length > MAX_JUDGED_PATH) {
    return false;
  }
  const known = cache.get(path);
  if (known !== undefined) {
    return known;
  }
  const verdict = judge();
  if (cache.size >= MAX_REMEMBERED_PATHS) {
    cache.clear();
  }
  cache.set(path, verdict);
  return verdict;
}

/**
 * Whether a bulk-set key's path (`full`) can be placed: every node it descends through a known branch
 * (never a leaf, never unknown; the node it was sent to is one, and so is every node above a known
 * branch), and what it writes not one (a branch written as a leaf, `.5.send=1`, the console may
 * skip), nor an index out of range.
 */
function keyPathPlaceable(full: string): boolean {
  return rememberedVerdict(placeableCache, full, () => {
    const segments = normalizeBridgePath(full);
    for (let i = 1; i < segments.length; i += 1) {
      if (!KNOWN_BRANCHES.has(shapeOf(segments.slice(0, i)))) {
        return false;
      }
    }
    return !KNOWN_BRANCHES.has(shapeOf(segments)) && !bulkIndexIssue(segments);
  });
}

/** Text parameters of the catalog, by shape: a lone string with "=" written to one is its value, not a bulk-set. */
const STRING_LEAVES: ReadonlySet<string> = new Set(
  WING_PARAM_CATALOG.filter((meta) => meta.type === "string").map((meta) => shapeOf(normalizeBridgePath(meta.pathTemplate.replace(/\{n\}/g, "1")))),
);

/** As splitTopLevelAssignments, with a backslash taken as itself: how a console that does not honour `\'` would split. */
function splitIgnoringEscapes(raw: string): string[] {
  const parts: string[] = [];
  let current = "";
  let inQuotes = false;
  for (const char of raw) {
    if (char === "'") {
      inQuotes = !inQuotes;
    }
    if (char === "," && !inQuotes) {
      parts.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  if (current.length > 0) {
    parts.push(current);
  }
  return parts;
}

/**
 * Whether every raw pair is written as the repo's encoder or the console's own dump writes it: no
 * whitespace around it or its "=", none empty but after a last comma (a dump ends with one).
 */
function pairsTight(pairs: string[]): boolean {
  // An empty pair (`a=1,,b=2`) has no "=": the caller refuses it. The splitter drops a last empty one.
  return pairs.every((pair) => {
    if (pair !== pair.trim()) {
      return false;
    }
    const eq = pair.indexOf("=");
    return eq < 0 || (!/\s/.test(pair[eq - 1] ?? "") && !/\s/.test(pair[eq + 1] ?? ""));
  });
}

/** Highest EQ band of any strip (`eq/6g` on a bus; a channel's has 4, its `peq` 3). */
const MAX_EQ_BAND = 6;

/**
 * Whether a bulk-set key's path holds an index out of range, a node the console may skip (and then
 * read the next keys from the node before): a send other than 1..16 or MX1..MX8, a main assign
 * other than 1..4, an EQ band other than 1..6.
 */
function bulkIndexIssue(segments: readonly string[]): boolean {
  // From the 4th segment: `/main/2` is a main strip, `/ch/1/main/2` an assign.
  for (let i = 3; i < segments.length; i += 1) {
    const [parent, segment] = [segments[i - 1], segments[i] as string];
    const n = /^\d+$/.test(segment) ? Number(segment) : null;
    if (parent === "send" && n !== null && (n < 1 || n > BUS_COUNT)) {
      return true;
    }
    if (parent === "main" && n !== null && (n < 1 || n > MAIN_COUNT)) {
      return true;
    }
    const band = /^(\d+)[fgq]$/.exec(segment);
    if ((parent === "eq" || parent === "peq") && band && (Number(band[1]) < 1 || Number(band[1]) > MAX_EQ_BAND)) {
      return true;
    }
  }
  return false;
}

/** At most this many contexts the console may be in while a bulk-set is judged (see judgeBulk): past it, unplaceable. */
const MAX_BULK_CONTEXTS = 8;
/** Nor more than this many nodes it may write instead (never one in a bulk-set of known nodes). */
const MAX_ALSO_JUDGED = 256;

/**
 * The console's root namespaces, as a bare `GET /` answers them
 * (docs/wing-protocol/05-node-tree/README.md, "Root namespaces").
 */
const ROOT_NODES: ReadonlySet<string> = new Set(
  ["$stat", "cfg", "$syscfg", "io", "ch", "aux", "bus", "main", "mtx", "dca", "mgrp", "fx", "cards", "play", "rec", "$ctl", "$globals"].map(
    (name) => normalizeBridgePath(name)[0] as string,
  ),
);
/** Indexed namespaces besides the strips (STRIP_COUNTS): mute groups 1..8, effects 1..16 (same page). */
const OTHER_INDEXED = new Map([
  ["mgrp", 8],
  ["fx", 16],
]);

/**
 * Whether the console surely has no node at `segments`: a root name the console does not list
 * (`/lg`), or an indexed namespace's child other than an index in range (`/ch/lg`, `/bus/0`): writing
 * there does nothing, so it is not judged (the key is still taken as skipped). Read as the policy
 * reads a path (normalizeBridgePath: `/$CH/05` is `/ch/5`), so the two never disagree on a spelling.
 */
function surelyAbsent(segments: readonly string[]): boolean {
  const [kind, index] = normalizeBridgePath(segments.slice(0, 2).join("/"));
  if (kind !== undefined && !ROOT_NODES.has(kind)) {
    return true;
  }
  const count = kind === undefined ? undefined : (STRIP_COUNTS.get(kind) ?? OTHER_INDEXED.get(kind));
  if (count === undefined || index === undefined) {
    return false;
  }
  // Only a name that is no number at all, or a number out of range.
  return !/^\d+$/.test(index) || Number(index) < 1 || Number(index) > count;
}

/** surelyAbsent on a path (tests). */
export function nodeSurelyAbsent(path: string): boolean {
  return surelyAbsent(path.split("/").filter(Boolean));
}

/** A context the console may be in: the node's segments from the root, the first `fixed` of them the address's as sent. */
interface BulkContext {
  readonly segments: readonly string[];
  readonly fixed: number;
}

/**
 * Judges a bulk-set's resolved keys: their paths, those the console may write instead, and whether
 * they can be placed. A key naming no node the console surely has (an unknown leaf, a misspelt one,
 * one that follows the model loaded in its slot, a value it may refuse) may be skipped by it, its
 * context kept, reset to the node the bulk-set was sent to or to the root, or left where it stopped
 * descending (how the console reads it is not known: bench-test 5.1b); from then on each key is also
 * read from every context the console may be in, and the node each names there judged too. A key
 * popping past the root from one of those is read from the root; past the node sent to, also from
 * that node (whether the console pops above it is not known either).
 */
function judgeBulk(address: string, resolved: FlatAssignment[]): { paths: string[]; alsoJudged: string[]; placeable: boolean } {
  const sent = address.split("/").filter(Boolean);
  // The node sent to, as the console reads it: `/ch/2/`, `/ch//2` and `//ch/2` are `/ch/2`.
  const base = `/${sent.join("/")}`;
  let placeable = KNOWN_BRANCHES.has(shapeOf(normalizeBridgePath(address)));
  const paths: string[] = [];
  const alsoJudged = new Set<string>();
  const start: BulkContext = { segments: sent, fixed: sent.length };
  const root: BulkContext = { segments: [], fixed: 0 };
  // The contexts the console may be in: the one every pair before built, and those it took skipping a key.
  let contexts = new Map<string, BulkContext>([["", start]]);
  // Up to the first pair nobody can place: the request is refused whole then, the rest left unjudged.
  for (const { key, path, value, poppedPastStart, tooDeep } of resolved) {
    if (!placeable) {
      break;
    }
    // A key that is not a plain node path, pops past `address` or nests too deep: fail closed.
    if (poppedPastStart || tooDeep || !BULK_KEY.test(key)) {
      placeable = false;
    }
    // A quote that does not wrap the whole value, a stray backslash, or a separator outside quotes:
    // the console may split the text elsewhere than the bridge did, and apply pairs it never saw.
    if (!bulkValuePlaceable(value)) {
      placeable = false;
    }
    const full = joinNodePath(base, path.join("."));
    // Too long to judge cheaply (MAX_JUDGED_PATH, MAX_KEY_SEGMENT): fail closed, the rest left unjudged.
    if (full.length > MAX_JUDGED_PATH || key.split(".").some((segment) => segment.length > MAX_KEY_SEGMENT)) {
      paths.push(full);
      placeable = false;
      break;
    }
    if (!keyPathPlaceable(full)) {
      placeable = false;
    }
    paths.push(full);
    const dots = key.length - key.replace(/^\.+/, "").length;
    const own = key.slice(dots).split(".");
    const next = new Map<string, BulkContext>();
    const add = (context: BulkContext): void => {
      next.set(context.segments.join("/"), context);
    };
    for (const context of contexts.values()) {
      const kept = context.segments.length - dots;
      // Where the key lands: popped as written, the root when it pops past it; the node sent to as
      // well when it pops past that from a context below it.
      const landings: BulkContext[] = [{ segments: context.segments.slice(0, Math.max(0, kept)), fixed: Math.min(context.fixed, Math.max(0, kept)) }];
      if (kept < sent.length && context.fixed === sent.length) {
        landings.push(start);
      }
      for (const landing of landings) {
        const node = [...landing.segments, ...own];
        const judged = `/${node.join("/")}`;
        if (judged !== full && !surelyAbsent(node)) {
          alsoJudged.add(judged);
        }
        // The console cannot stand on a node it surely lacks (`/ch/lg`): none of those is a context.
        const reach = (stand: BulkContext): void => {
          if (!surelyAbsent(stand.segments)) {
            add(stand);
          }
        };
        reach({ segments: node.slice(0, -1), fixed: landing.fixed });
        // Never sure past the root (`kept < 0`). A fail-safe no request reaches: a context popped past
        // the root always has the node sent to beside it, whose landing is never sure and adds the
        // same contexts (no difference in 1.2 M random bulk-sets).
        if (kept >= 0 && landing === landings[0] && surelyThere(node.slice(landing.fixed), judged, value)) {
          continue;
        }
        // Skipped: the context kept, reset to the node sent to or to the root, or left wherever the
        // console stopped descending (popped, then any node on the way down).
        add(context);
        add(start);
        add(root);
        for (let depth = landing.segments.length; depth < node.length - 1; depth += 1) {
          reach({ segments: node.slice(0, depth), fixed: landing.fixed });
        }
      }
    }
    if (next.size > MAX_BULK_CONTEXTS || alsoJudged.size > MAX_ALSO_JUDGED) {
      placeable = false;
    }
    contexts = next;
  }
  return { paths, alsoJudged: [...alsoJudged], placeable };
}

/**
 * Sorts a client message into what the bridge must do with it. A bulk-set is a single string
 * argument holding `key=value` pairs; a plain SET or toggle (`-1`) is any other argument.
 */
export function classifyOscRequest(address: string, args: OscArgument[]): OscRequestKind {
  if (address === "/*s" || address === "/*S") {
    return { kind: "subscribe", mode: address };
  }
  // Binary subscriptions are not served, and a bare "/*" is the console's own ack address.
  if (address === "/*b" || address === "/*") {
    return { kind: "ignore" };
  }
  if (args.length === 0) {
    return { kind: "read" };
  }
  const unresolved = address.startsWith("/#");
  const isString = (arg: OscArgument | undefined): boolean => arg?.type === "s" || arg?.type === "S";
  if (args.length > 1) {
    // Whether the console reads a bulk-set from a message with more arguments is not known: fail closed.
    const assigns = args.some((arg) => isString(arg) && String(arg.value).includes("="));
    return { kind: "write", paths: [address], bulk: assigns, unresolved: unresolved || assigns };
  }
  if (isString(args[0])) {
    const text = String(args[0]?.value);
    if (READ_ARGS.has(text)) {
      return { kind: "read" };
    }
    if (text.includes("=")) {
      // Sent to an address too long to judge cheaply (MAX_JUDGED_PATH, MAX_KEY_SEGMENT): one write nobody can place.
      if (address.length > MAX_JUDGED_PATH || address.split("/").some((segment) => segment.length > MAX_KEY_SEGMENT)) {
        return { kind: "write", paths: [address], bulk: true, unresolved: true };
      }
      // A lone "a=b" written to a text parameter (a name) is its value: as a bulk-set it could only
      // reach a child of that leaf, which has none.
      // Not one whose key starts with "." (`..5.fdr=-90`): read as a bulk-set, that pops elsewhere.
      if (!text.includes(",") && !text.startsWith(".") && STRING_LEAVES.has(shapeOf(normalizeBridgePath(address)))) {
        return { kind: "write", paths: [address], bulk: false, unresolved };
      }
      // Judged as a bulk-set as soon as ANY pair assigns: the console may apply the pairs that do even
      // when others don't parse, so "ch.5.fdr=-144,x" must not pass as a plain write to `address`.
      // Too long to judge cheaply: one write nobody can place.
      if (text.length > MAX_BULK_TEXT) {
        return { kind: "write", paths: [address], bulk: true, unresolved: true };
      }
      const pairs = splitTopLevelAssignments(text);
      if (pairs.length > MAX_BULK_PAIRS) {
        return { kind: "write", paths: [address], bulk: true, unresolved: true };
      }
      // Each key as the console resolves it: from the context the keys before it built (after
      // `ch.1.mute=0`, `send.3.lvl` is /ch/1/send/3/lvl), never joined to `address` on its own.
      const resolved = resolveFlatAssignments(text, MAX_BULK_DEPTH);
      // A pair with no "=", a key with no segment, an empty pair or whitespace around one or its "=":
      // never what the encoder writes, and the console may read it otherwise. Fail closed.
      let placeable = pairsTight(pairs) && pairs.every((pair) => pair.includes("=")) && resolved.length === pairs.length;
      // With a backslash, the console must split the text the same whether or not it honours `\'`.
      if (placeable && text.includes("\\")) {
        const plain = resolveFlatAssignments(text, MAX_BULK_DEPTH, splitIgnoringEscapes);
        placeable = plain.length === resolved.length && plain.every((a, i) => a.path.join("/") === resolved[i]?.path.join("/"));
      }
      // Split otherwise than the encoder writes it: refused whole, no pair judged.
      if (!placeable) {
        return { kind: "write", paths: [address], bulk: true, unresolved: true };
      }
      const judged = judgeBulk(address, resolved);
      // None judged (sent to a node no catalog or dump shows): the address itself, as logged and read back.
      return { kind: "write", paths: judged.paths.length > 0 ? judged.paths : [address], bulk: true, unresolved: unresolved || !judged.placeable, alsoJudged: judged.alsoJudged };
    }
  }
  return { kind: "write", paths: [address], bulk: false, unresolved };
}

/**
 * True when a bulk-set `value` is written as the repo's encoder writes it (encodeBulkSetValue):
 * either one single-quoted string whose only backslashes escape a quote or a backslash
 * (`'a,b c;d'`, `'L\'orgue'`), or an unquoted value of printable ASCII with no backslash, space, `;`
 * or `=` (`-90`, `MX2`): a space, a control character, a `;` or an `=` the console might take as a
 * pair separator (it splits an unquoted value on `=`). Not `a'b`, `'ab`, `'a'b'`, `'a\x'`,
 * `0 ch.5.fdr=-90`, `0\u001bch.5.fdr=-90`, nor anything with a double quote (whether the console
 * takes `"` as a quote too is not known). Whether it honours `\'` is not known either: classifyOscRequest
 * also splits the text as if it did not, and needs the same pairs both ways.
 */
function bulkValuePlaceable(value: string): boolean {
  if (value.includes('"')) {
    return false;
  }
  if (!value.includes("'")) {
    return !value.includes("\\") && /^[\x21-\x3a\x3c\x3e-\x7e]*$/.test(value);
  }
  // An escaped backslash right before a quote (`'a\\'`): a console that only looks at the character
  // before a quote reads that quote as escaped, and the rest of the text otherwise. Control characters
  // (newline, NUL) are refused inside quotes as outside.
  if (value.includes("\\\\'")) {
    return false;
  }
  return /^'(?:[^'\\\x00-\x1f\x7f]|\\['\\])*'$/.test(value);
}

/**
 * One segment of an address the bridge judges while anything is restricted: a node name or index,
 * optionally `$`-prefixed (shadow). Not a pattern (`*`, `?`, `[..]`, `{..}`), `.` or `..`, a sign,
 * a decimal point or a space: the console may read those as another node than the rules did.
 */
const STRICT_SEGMENT = /^\$?[A-Za-z0-9_-]+$/;

/** Strips whose index follows them at the root (`$ch` too): that index must be a number in their range. */
const STRIP_COUNTS = new Map([
  ["ch", CHANNEL_COUNT],
  ["aux", AUX_COUNT],
  ["bus", BUS_COUNT],
  ["main", MAIN_COUNT],
  ["mtx", MATRIX_COUNT],
  ["dca", DCA_COUNT],
]);

/**
 * Why `segment` (its `$` stripped, `parent` the one before it, both lower case) is not a plain index:
 * a segment that starts with a digit or `-` must be 1 to 3 digits (`5`, `05`), not `5a`, `-5`, `0x5`,
 * `3-` or `4294967299`, which the console may read as another index than the rules did. The only
 * other forms are the console's: an EQ band (`eq/1g`, `peq/3f`), a dynamics band leaf (`dyn/1-thr`, `gate/1-thr`),
 * and a matrix send `MX1`..`MX8` (not `MX`, `MX9` nor `MX1a`).
 */
function indexIssue(core: string, parent: string): string | null {
  if (/^[0-9-]/.test(core)) {
    if (/^\d{1,3}$/.test(core)) {
      return null;
    }
    if ((parent === "eq" || parent === "peq") && /^\d{1,2}[fgq]$/.test(core)) {
      return null;
    }
    if ((parent === "dyn" || parent === "gate") && /^\d{1,2}-[a-z]+$/.test(core)) {
      return null;
    }
    return "is not a number";
  }
  if (/^mx(?![a-z])/.test(core)) {
    const match = /^mx(\d{1,2})$/.exec(core);
    const n = match ? Number(match[1]) : 0;
    return n >= 1 && n <= MATRIX_COUNT ? null : "is not a matrix send MX1..MX8";
  }
  return null;
}

/** Why `path` cannot be judged while anything is restricted, or null when every segment is plain. */
export function strictAddressIssue(path: string): string | null {
  // Empty segments ("//", a trailing "/") are dropped as the rules drop them.
  const segments = path.split("/").filter((segment) => segment.length > 0);
  const bad = segments.find((segment) => !STRICT_SEGMENT.test(segment));
  if (bad !== undefined) {
    return `address segment ${JSON.stringify(bad.slice(0, 40))} is not a plain node name while strips are safe`;
  }
  const cores = segments.map((segment) => segment.replace(/^\$/, "").toLowerCase());
  for (const [i, core] of cores.entries()) {
    const issue = indexIssue(core, cores[i - 1] ?? "");
    if (issue !== null) {
      return `index ${JSON.stringify((segments[i] as string).slice(0, 40))} ${issue} while strips are safe`;
    }
  }
  const [kind, index] = cores;
  const count = kind === undefined ? undefined : STRIP_COUNTS.get(kind);
  if (count !== undefined && index !== undefined) {
    const n = /^\d+$/.test(index) ? Number(index) : 0;
    if (n < 1 || n > count) {
      return `strip index ${JSON.stringify((segments[1] as string).slice(0, 40))} is not a number from 1 to ${count} while strips are safe`;
    }
  }
  return null;
}

/** A bulk-set key the bridge can place: `fdr`, `$fdr`, `ch.5.fdr`, `send.MX1.lvl`, `.conn.grp` (a pop past the start is flagged apart). */
const BULK_KEY = /^\.*[A-Za-z0-9_$-]+(\.[A-Za-z0-9_$-]+)*$/;

/** True when `path` names the console's root node (`/`, `//`, `/%9000/`...). */
function isRootPath(path: string): boolean {
  return normalizeBridgePath(path).length === 0;
}

/** `/%9000/ch/1/fdr` -> port 9000 and `/ch/1/fdr`: the console's "reply to this port instead". */
export function splitReplyPortPrefix(address: string): { replyPort: number | null; address: string } {
  const match = /^\/%(\d{1,5})(\/.*)$/.exec(address);
  if (!match) {
    return { replyPort: null, address };
  }
  const port = Number(match[1]);
  if (port < 1 || port > 65535) {
    return { replyPort: null, address };
  }
  return { replyPort: port, address: match[2] as string };
}

/** `/ch/1/fdr` -> `/ch/1/$fdr`, the address the console's own pushes use. */
function shadowAddress(path: string): string {
  const idx = path.lastIndexOf("/");
  const last = path.slice(idx + 1);
  return last.startsWith("$") ? path : `${path.slice(0, idx + 1)}$${last}`;
}

interface ClientState extends BridgeOscClientInfo {
  /** Opened through a `/%port/` prefix: replies go to a port it does not send from. */
  viaReplyPort: boolean;
  subscriptionExpiresAt: number;
  upstream: dgram.Socket | null;
  /** "console|host:port" the upstream socket was opened for: replies are only taken from there. */
  upstreamKey: string | null;
  /** Paths read back after a refused write, so their answer is also pushed to a subscriber. */
  snapBacks: Map<string, number>;
  /** When its console last answered it (0: never): an app in use, see inUse. */
  answeredAt: number;
}

const MAX_SNAPBACK_PATHS = 16;
const MAX_LOGGED_PATHS = 8;

/** A refused bulk-set's paths as logged: the first few, each cut short, and how many more there were. */
function loggedPaths(paths: string[]): string {
  const shown = paths.slice(0, MAX_LOGGED_PATHS).map((path) => (path.length > 64 ? `${path.slice(0, 64)}...` : path));
  const more = paths.length - shown.length;
  return more > 0 ? `${shown.join(", ")} (+${more} more)` : shown.join(", ");
}
const MAX_CLIENTS_PER_ADDRESS = 8;
const MAX_CLIENTS = 64;
const MAX_REPLY_PORTS_PER_ADDRESS = 2;
const REPLY_PORTS_PER_WINDOW = 4;
const REPLY_PORT_WINDOW_MS = 10_000;
const CLIENT_IDLE_MS = 10_000;
/** Datagrams a client must have sent before it can count as in use (see inUse). */
const MIN_MESSAGES_IN_USE = 3;
/**
 * Reply ports an address used lately (served through `/%port/`) are not new: opening one of them
 * again (after a forged burst from its address pushed it out, say) is not rate-limited. At most this
 * many per address, for this long since last used.
 */
const REMEMBERED_REPLY_PORTS = 8;
const REPLY_PORT_MEMORY_MS = 60_000;

/**
 * The OSC side of the bridge (UDP, 2223 by default): apps talk to this server as if it were the
 * console.
 *
 * Requests go upstream on one socket per client, so the console's replies (which carry no request
 * id) route back to exactly the app that asked: the bridge never has to match them itself. The
 * console takes a single subscriber, which the plugin already holds, so `/*s` and `/*S` are never
 * forwarded: the bridge records them and fans the plugin's own pushes out (`handleConsolePush`).
 *
 * Writes are judged against the safe rules first. A refused one never reaches the console: a
 * bulk-set gets `PROTECTED` on `/*` as its ack, and a moment later the real value is read back to
 * the app (and pushed, if it subscribes) so its control snaps back to where the console is.
 */
export class WingBridgeOsc {
  private readonly opts: Required<Omit<WingBridgeOscOptions, "onBlocked" | "bindAddress" | "peer" | "routeFor" | "isKnown" | "identify">> &
    Pick<WingBridgeOscOptions, "onBlocked" | "bindAddress" | "routeFor" | "isKnown" | "identify">;
  private socket: dgram.Socket | null = null;
  private boundPort = 0;
  private readonly endpoints: Record<OscConsoleId, OscEndpoint | null>;
  /** Each console's "host:port" as the status shows it: the host as last typed (see retype). */
  private readonly shown: Record<OscConsoleId, string | null>;
  /** Who may answer for each console (resolved from its host); see wing-source-filter.ts. */
  private readonly consoleSources: Record<OscConsoleId, ConsoleSources> = { A: null, B: null };
  private readonly reportDrop: (address: string | undefined) => void;
  private readonly clients = new Map<string, ClientState>();
  /** When each IP last opened `/%port/` clients (see replyPortsPerWindow); capped, as IPs can be forged. */
  private readonly replyPortOpenings = new LruMap<string, number[]>(4 * IDENTITY_CACHE_LIMIT);
  /** The `/%port/` reply ports each IP was served on lately, with when (see REMEMBERED_REPLY_PORTS). */
  private readonly replyPortsUsed = new LruMap<string, Map<number, number>>(4 * IDENTITY_CACHE_LIMIT);
  /** Per address, a newcomer's datagrams held while its address is identified (see `awaitIdentity`). */
  private readonly awaitingIdentity = new Map<string, Hold>();
  /** The address whose held datagram is being handled again: it is not held a second time. */
  private retryingIdentity: string | null = null;
  /** The idle sweep, snap-backs and identification holds: all cleared by close(). */
  private readonly timers = new TimerSet();
  private readonly stats = { messagesIn: 0, forwarded: 0, blocked: 0, pushesSent: 0, dropped: 0 };
  private lastError: string | null = null;

  constructor(opts: WingBridgeOscOptions) {
    this.opts = {
      idleTimeoutMs: 30_000,
      subscriptionTimeoutMs: 10_000,
      snapBackDelayMs: 120,
      maxClientsPerAddress: MAX_CLIENTS_PER_ADDRESS,
      maxClients: MAX_CLIENTS,
      maxReplyPortsPerAddress: MAX_REPLY_PORTS_PER_ADDRESS,
      replyPortsPerWindow: REPLY_PORTS_PER_WINDOW,
      clientIdleMs: CLIENT_IDLE_MS,
      ...opts,
    };
    this.endpoints = { A: opts.consoleHost ? { host: opts.consoleHost, port: opts.consolePort } : null, B: opts.peer?.host ? opts.peer : null };
    this.shown = { A: endpointLabel(this.endpoints.A), B: endpointLabel(this.endpoints.B) };
    this.reportDrop = createDropReporter("wing-bridge-osc", opts.consoleHost);
  }

  /**
   * The consoles' hosts as the operator now types them: a host that is the same console (consoleAddress)
   * only changes what the status shows, never a socket. Another console is setPeer's (B) or a new
   * bridge's (A) to handle.
   */
  retype(consoleHost: string, peer: OscEndpoint | null): void {
    const typed: Record<OscConsoleId, OscEndpoint | null> = { A: consoleHost ? { host: consoleHost, port: this.endpoints.A?.port ?? 0 } : null, B: peer?.host ? peer : null };
    for (const id of ["A", "B"] as const) {
      if (endpointKey(typed[id]) === endpointKey(this.endpoints[id])) {
        this.shown[id] = endpointLabel(typed[id]);
      }
    }
  }

  /**
   * Console B moved (or was configured, or removed): the apps routed to it lose their upstream
   * socket, so their next request opens one towards the new address — and replies from the old one
   * are no longer taken.
   */
  async setPeer(peer: OscEndpoint | null): Promise<void> {
    const next = peer?.host ? peer : null;
    if (endpointKey(next) === endpointKey(this.endpoints.B)) {
      return;
    }
    this.endpoints.B = next;
    this.shown.B = endpointLabel(next);
    const sources = next ? await resolveConsoleSources(next.host) : null;
    // A later call moved B again while this name resolved: its sources (and its closing) win.
    if (this.endpoints.B !== next) {
      return;
    }
    this.consoleSources.B = sources;
    for (const client of this.clients.values()) {
      if (client.console === "B") {
        this.closeUpstream(client);
      }
    }
  }

  async start(): Promise<void> {
    this.consoleSources.A = await resolveConsoleSources(this.opts.consoleHost);
    const peer = this.endpoints.B;
    if (peer) {
      const sources = await resolveConsoleSources(peer.host);
      if (this.endpoints.B === peer) {
        this.consoleSources.B = sources;
      }
    }
    const socket = dgram.createSocket("udp4");
    await new Promise<void>((resolve, reject) => {
      socket.once("error", reject);
      socket.bind(this.opts.port, this.opts.bindAddress || undefined, () => {
        socket.off("error", reject);
        resolve();
      });
    });
    socket.on("error", (err) => {
      this.lastError = err.message;
    });
    socket.on("message", (buf, rinfo) => this.onClientMessage(buf, rinfo));
    this.socket = socket;
    this.boundPort = (socket.address() as AddressInfo).port;
    this.timers.interval(() => this.sweep(), Math.min(5_000, this.opts.idleTimeoutMs));
  }

  async close(): Promise<void> {
    this.timers.clearAll();
    for (const client of this.clients.values()) {
      this.closeUpstream(client);
    }
    this.clients.clear();
    this.awaitingIdentity.clear();
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      await new Promise<void>((resolve) => socket.close(() => resolve()));
    }
  }

  get port(): number {
    return this.boundPort;
  }

  getClients(): BridgeOscClientInfo[] {
    const now = Date.now();
    return [...this.clients.values()].map((client) => ({
      address: client.address,
      port: client.port,
      firstSeenAt: client.firstSeenAt,
      lastSeenAt: client.lastSeenAt,
      messages: client.messages,
      writesForwarded: client.writesForwarded,
      writesBlocked: client.writesBlocked,
      subscription: client.subscription && client.subscriptionExpiresAt > now ? client.subscription : null,
      console: client.console,
      routeError: client.routeError,
      routeRefusal: client.routeRefusal,
    }));
  }

  getStats(): WingBridgeOscStats {
    return {
      listening: this.socket !== null,
      port: this.boundPort,
      upstreamSockets: [...this.clients.values()].filter((client) => client.upstream !== null).length,
      consoles: {
        A: this.consoleStats("A"),
        B: this.consoleStats("B"),
      },
      ...this.stats,
      lastError: this.lastError,
    };
  }

  private consoleStats(id: OscConsoleId): { configured: boolean; endpoint: string | null; clients: number; upstreamSockets: number } {
    const clients = [...this.clients.values()].filter((client) => client.console === id);
    return {
      configured: this.endpoints[id] !== null,
      endpoint: this.shown[id],
      clients: clients.length,
      upstreamSockets: clients.filter((client) => client.upstream !== null).length,
    };
  }

  /**
   * One push from `console`'s subscription (the plugin's own for A, the sync peer's for B), fanned
   * out to every client subscribed AND served by that console: an app on A never hears B's values.
   */
  handleConsolePush(address: string, args: OscArgument[], console: OscConsoleId = "A"): void {
    if (!this.socket || address.startsWith("/*")) {
      return;
    }
    const now = Date.now();
    let full: Uint8Array | null = null;
    let compact: Uint8Array | null = null;
    for (const client of this.clients.values()) {
      if (client.console !== console) {
        continue;
      }
      if (!client.subscription || client.subscriptionExpiresAt <= now) {
        continue;
      }
      try {
        let packet: Uint8Array;
        if (client.subscription === "/*s") {
          packet = full ??= osc.writeMessage({ address, args }, { metadata: true });
        } else {
          // "/*S" is the bare value: the third member of a (display, raw, value) triplet.
          packet = compact ??= osc.writeMessage({ address, args: args.length === 3 ? [args[2] as OscArgument] : args }, { metadata: true });
        }
        this.sendToClient(client, packet);
        this.stats.pushesSent += 1;
      } catch (err) {
        this.lastError = errorMessage(err);
      }
    }
  }

  private onClientMessage(buf: Buffer, rinfo: dgram.RemoteInfo, retried = false): void {
    if (!retried) {
      this.stats.messagesIn += 1;
    }
    let message: { address: string; args: OscArgument[] };
    try {
      const parsed = osc.readMessage(buf, { metadata: true });
      const args = Array.isArray(parsed.args) ? (parsed.args as OscArgument[]) : parsed.args ? [parsed.args as OscArgument] : [];
      message = { address: parsed.address, args };
    } catch {
      this.stats.dropped += 1;
      return;
    }
    if (typeof message.address !== "string" || !message.address.startsWith("/")) {
      this.stats.dropped += 1;
      return;
    }

    const { replyPort, address } = splitReplyPortPrefix(message.address);
    const client = this.clientFor({ address: rinfo.address, port: replyPort ?? rinfo.port, viaReplyPort: replyPort !== null && replyPort !== rinfo.port, datagram: { buf, rinfo } });
    const hold = this.awaitingIdentity.get(rinfo.address);
    if (!client) {
      // Held while its address is identified (see awaitIdentity): not dropped yet.
      if (!hold?.datagrams.some((held) => held.buf === buf)) {
        this.stats.dropped += 1;
      }
      return;
    }
    // Served while datagrams of its address are held: those held for it are stale now.
    hold?.served.add(`${client.address}:${client.port}`);
    client.messages += 1;
    client.lastSeenAt = Date.now();
    if (client.viaReplyPort) {
      this.rememberReplyPort(client.address, client.port, client.lastSeenAt);
    }

    const request = classifyOscRequest(address, message.args);
    // Routed before anything of it goes upstream; a refused or unidentified app reaches no console.
    const routedConsole = this.route(client);
    switch (request.kind) {
      case "subscribe":
        client.subscription = request.mode;
        client.subscriptionExpiresAt = Date.now() + this.opts.subscriptionTimeoutMs;
        return;
      case "ignore":
        return;
      case "read":
        if (routedConsole === null) {
          this.stats.dropped += 1;
          return;
        }
        this.forward(client, replyPort === null ? buf : null, { address, args: message.args });
        return;
      case "write": {
        const reason = routedConsole !== null ? this.refusal(request, client, routedConsole) : (client.routeError ?? "identifying the device");
        if (reason === null) {
          client.writesForwarded += 1;
          this.forward(client, replyPort === null ? buf : null, { address, args: message.args });
          return;
        }
        this.block(client, request, address, reason);
        return;
      }
      default:
        // Compile-time exhaustiveness: a new request kind fails the build here.
        exhaustive(request);
    }
  }

  /** Where `asked` sends an app, or why nowhere (a console with no endpoint refuses). */
  private decide(asked: TransportRoute): { next: OscConsoleId | null; refused: RefusedRoute | null } {
    // Only A and B have an endpoint slot (requireConfigured asks about nothing else).
    const route = requireConfigured(asked, (consoleId) => Object.hasOwn(this.endpoints, consoleId) && this.endpoints[consoleId] !== null);
    switch (route.kind) {
      case "identifying":
        return { next: null, refused: null };
      case "refused":
        return { next: null, refused: route };
      case "routed":
        return { next: route.console, refused: null };
      default:
        // A route of no known kind (a cast, plain JS): refused, never thrown from the socket handler.
        exhaustive(route);
        return { next: null, refused: invalidRoute(route) };
    }
  }

  /**
   * The console this app is served by now, null when it reaches none (being identified, or refused:
   * `routeError` says why). An app whose console changed (profile edited) is re-pointed: its
   * upstream socket is closed, so nothing of the previous console reaches it any more.
   */
  private route(client: ClientState): OscConsoleId | null {
    // Without routeFor, console A; with it, only what it says: nothing it returns falls back to A.
    let asked: TransportRoute;
    try {
      const provided = this.opts.routeFor ? this.opts.routeFor({ address: client.address, port: client.port }) : routedTo("A");
      // Nullish is held as identifying (fail closed), but shown: it is a lookup that found nothing.
      if (provided === null || provided === undefined) {
        this.lastError = `${client.address}:${client.port}: no route given (${String(provided)}): held as identifying`;
      }
      asked = providedRoute(provided);
    } catch (err) {
      asked = failedRouteLookup(err);
    }
    let next: OscConsoleId | null;
    let refused: RefusedRoute | null;
    try {
      ({ next, refused } = this.decide(asked));
    } catch (err) {
      // A route that cannot even be read (a `kind` getter that throws): refused, never thrown from
      // the socket handler.
      next = null;
      refused = refusedRoute({ code: "route_invalid" }, `route could not be read: ${errorMessage(err)}`);
    }
    if (next !== client.console) {
      // Re-pointed, refused, or being identified (again): no console's pushes, replies or snap-back
      // reads reach it until it is routed — never the previous console's.
      this.closeUpstream(client);
      client.snapBacks.clear();
      client.console = next;
    }
    client.routeError = refused?.reason ?? null;
    client.routeRefusal = refused?.refusal ?? null;
    if (refused !== null) {
      this.lastError = `${client.address}:${client.port}: ${refused.reason}`;
    }
    return next;
  }

  /**
   * Routing changed (profiles, default console, a device identified): every app is routed afresh at
   * once, so one whose console changed stops hearing the previous console's pushes now rather than
   * at its next message. With `address`, only the apps at that IP (its identity was just resolved).
   */
  recheckRoutes(address?: string): void {
    // route() never throws: a lookup or a route that cannot be read is held as a refusal there.
    for (const client of this.clients.values()) {
      if (address === undefined || client.address === address) {
        this.route(client);
      }
    }
  }

  private refusal(request: Extract<OscRequestKind, { kind: "write" }>, client: { address: string }, console: OscConsoleId): string | null {
    const policy = this.opts.getPolicy(client, console);
    if (policy === null) {
      return "identifying the device";
    }
    if (policy.empty) {
      return null;
    }
    // A `/#<hash>` address or a relative key names no path. The native proxy's node map could place a
    // hash if hashes are native ids (unverified, A7 in docs/bridge.md); until then it is refused.
    if (request.unresolved) {
      return "node not resolvable while strips are safe";
    }
    // Only a bulk-set's keys can be judged under the root; anything else written there is not.
    if (request.paths.some(isRootPath)) {
      return "write to the root not classifiable while strips are safe";
    }
    for (const path of request.paths) {
      const issue = strictAddressIssue(path);
      if (issue !== null) {
        return issue;
      }
    }
    for (const path of [...request.paths, ...(request.alsoJudged ?? [])]) {
      const reason = policy.refusalFor(path);
      if (reason !== null) {
        return reason;
      }
    }
    return null;
  }

  private block(client: ClientState, request: Extract<OscRequestKind, { kind: "write" }>, address: string, reason: string): void {
    client.writesBlocked += 1;
    this.stats.blocked += 1;
    this.opts.onBlocked?.({
      at: Date.now(),
      transport: "osc",
      client: `${client.address}:${client.port}`,
      path: request.bulk ? loggedPaths(request.paths) : address,
      reason,
      console: client.console,
    });
    if (request.bulk) {
      this.sendToClient(client, osc.writeMessage({ address: "/*", args: [{ type: "s", value: "PROTECTED" }] }, { metadata: true }));
    }
    const paths = request.unresolved ? [address] : request.paths;
    this.timers.timeout(() => {
      for (const path of paths.slice(0, MAX_SNAPBACK_PATHS)) {
        client.snapBacks.set(path, Date.now() + 2_000);
        this.forward(client, null, { address: path, args: [] });
      }
    }, this.opts.snapBackDelayMs);
  }

  /**
   * The client replying to `address:port`, created if new (`viaReplyPort`: asked for with a
   * `/%port/` prefix); null when it may not be (too many new reply ports from that IP, or the global
   * cap is reached and no client may make room).
   */
  private clientFor({ address, port, viaReplyPort, datagram }: { address: string; port: number; viaReplyPort: boolean; datagram: { buf: Buffer; rinfo: dgram.RemoteInfo } }): ClientState | null {
    const key = `${address}:${port}`;
    let client = this.clients.get(key);
    if (!client) {
      const now = Date.now();
      // A port this address was served on lately is not new: never rate-limited, never counted.
      const usedAt = this.replyPortsUsed.get(address)?.get(port);
      const known = usedAt !== undefined && now - usedAt < REPLY_PORT_MEMORY_MS;
      const recent = (this.replyPortOpenings.get(address) ?? []).filter((at) => now - at < REPLY_PORT_WINDOW_MS);
      if (viaReplyPort) {
        if (!known && recent.length >= this.opts.replyPortsPerWindow) {
          this.replyPortOpenings.set(address, recent);
          this.lastError = `${address}: more than ${this.opts.replyPortsPerWindow} new /%port/ reply ports in ${REPLY_PORT_WINDOW_MS / 1000} s: ignoring ${key}`;
          return null;
        }
        // The cap holds for a remembered port too: cycling through them must not push a live one out.
        const replyPorts = [...this.clients.entries()].filter(([, c]) => c.address === address && c.viaReplyPort);
        if (!this.makeRoomAtAddress(replyPorts, this.opts.maxReplyPortsPerAddress, `${address}: ${this.opts.maxReplyPortsPerAddress} /%port/ reply ports in use`, { address, key, remembered: known, now })) {
          return null;
        }
      }
      const sameHost = [...this.clients.entries()].filter(([, c]) => c.address === address);
      if (!this.makeRoomAtAddress(sameHost, this.opts.maxClientsPerAddress, `${address}: ${this.opts.maxClientsPerAddress} clients from this address`, { address, key, remembered: known, now })) {
        return null;
      }
      if (this.clients.size >= this.opts.maxClients) {
        // Full: the least recently seen client of the address holding more than the newcomer's (or of
        // its own) makes room, so forged clients from a few addresses make room from their own; at a
        // tie (every address holding as many) the newcomer is ignored (see crowdVictim). A known
        // device is never let go for an unknown one; its first client gets in even at a tie, for an
        // unknown one, and its next ones make room from its own (or a more crowded address).
        const isKnown = (c: { address: string }): boolean => this.opts.isKnown?.(c) ?? false;
        const pick = (eligible: (entry: [string, ClientState]) => boolean, breakTies = false): [string, ClientState] | null =>
          crowdVictim(this.clients.entries(), address, { address: ([, c]) => c.address, lastActive: ([, c]) => c.lastSeenAt, eligible, breakTies });
        // Never, from the newcomer's own address, an app in use there (forged datagrams from its IP),
        // unless it comes back on a reply port it was served on lately.
        const ownInUse = ([, c]: [string, ClientState]): boolean => c.address === address && this.inUse(c, now) && !known;
        const unknown = (entry: [string, ClientState]): boolean => !isKnown(entry[1]) && !ownInUse(entry);
        const newcomerKnown = isKnown({ address });
        // Not known yet: its address is identified first (a profile may name its MAC), then it is tried again.
        if (!newcomerKnown && this.awaitIdentity(address, { ...datagram, key })) {
          return null;
        }
        let victim = pick(unknown);
        let why = "the least recently seen of the address holding the most";
        if (victim === null && newcomerKnown) {
          const holdsAny = sameHost.length > 0;
          victim = holdsAny ? pick((entry) => entry[1].address === address && !ownInUse(entry)) : pick(unknown, true);
          why = holdsAny ? "its own least recently seen" : "a profiled device";
          if (victim === null) {
            victim = pick((entry) => !ownInUse(entry));
            why = "the least recently seen of the address holding the most";
          }
        }
        if (victim === null) {
          this.lastError = `too many OSC clients (${this.opts.maxClients}): every address holds as many as ${address} or its clients are profiled devices, none may be let go: ignoring ${key}`;
          return null;
        }
        this.lastError = `too many OSC clients (${this.opts.maxClients}): ${victim[0]} let go for ${key} (${why})`;
        this.dropClient(victim);
      }
      // Charged once admitted: a newcomer held or ignored opened nothing.
      if (viaReplyPort && !known) {
        this.replyPortOpenings.set(address, [...recent, now]);
      }
      client = {
        viaReplyPort,
        address,
        port,
        firstSeenAt: now,
        lastSeenAt: now,
        messages: 0,
        writesForwarded: 0,
        writesBlocked: 0,
        subscription: null,
        subscriptionExpiresAt: 0,
        upstream: null,
        upstreamKey: null,
        snapBacks: new Map(),
        answeredAt: 0,
        console: null,
        routeError: null,
        routeRefusal: null,
      };
      this.clients.set(key, client);
    }
    return client;
  }

  /** Sends `raw` as is when it can, otherwise re-encodes `message` (a `/%port/` prefix was removed). */
  private forward(client: ClientState, raw: Buffer | null, message: { address: string; args: OscArgument[] }): void {
    // A client let go meanwhile (cap eviction, idle sweep) gets no new upstream socket from a late
    // snap-back; one with no console (being identified, refused) reaches none.
    const consoleId = client.console;
    const endpoint = consoleId ? this.endpoints[consoleId] : null;
    if (!consoleId || !endpoint || this.clients.get(`${client.address}:${client.port}`) !== client) {
      this.stats.dropped += 1;
      return;
    }
    let payload: Uint8Array;
    try {
      payload = raw ?? osc.writeMessage(message, { metadata: true });
    } catch (err) {
      this.lastError = errorMessage(err);
      this.stats.dropped += 1;
      return;
    }
    const upstream = this.upstreamFor(client, consoleId, endpoint);
    try {
      upstream.send(payload, endpoint.port, endpoint.host, (err) => {
        if (err) {
          this.lastError = err.message;
        }
      });
      this.stats.forwarded += 1;
    } catch (err) {
      this.lastError = errorMessage(err);
    }
  }

  /** The client's socket towards `console`; one opened for another console or address is replaced. */
  private upstreamFor(client: ClientState, console: OscConsoleId, endpoint: OscEndpoint): dgram.Socket {
    const key = `${console}|${endpointKey(endpoint)}`;
    if (client.upstream && client.upstreamKey === key) {
      return client.upstream;
    }
    this.closeUpstream(client);
    const upstream = dgram.createSocket("udp4");
    upstream.on("error", (err) => {
      this.lastError = err.message;
    });
    upstream.on("message", (buf, rinfo) => {
      // Only the console this socket was opened for may answer on it, and only while it still is
      // this client's console.
      if (client.upstream !== upstream || !isFromConsole(this.consoleSources[console], rinfo.address)) {
        this.reportDrop(rinfo.address);
        return;
      }
      client.answeredAt = Date.now();
      this.sendToClient(client, buf);
      if (client.snapBacks.size > 0) {
        this.pushSnapBack(client, buf);
      }
    });
    upstream.bind(0);
    upstream.unref();
    client.upstream = upstream;
    client.upstreamKey = key;
    return upstream;
  }

  /** The answer to a snap-back read, also delivered as a push to a client that subscribes. */
  private pushSnapBack(client: ClientState, buf: Buffer): void {
    let reply: { address: string; args: OscArgument[] };
    try {
      const parsed = osc.readMessage(buf, { metadata: true });
      reply = { address: parsed.address, args: Array.isArray(parsed.args) ? (parsed.args as OscArgument[]) : [] };
    } catch {
      return;
    }
    const expiresAt = client.snapBacks.get(reply.address);
    if (expiresAt === undefined) {
      return;
    }
    client.snapBacks.delete(reply.address);
    if (expiresAt < Date.now() || !client.subscription || client.subscriptionExpiresAt < Date.now()) {
      return;
    }
    const args = client.subscription === "/*S" && reply.args.length === 3 ? [reply.args[2] as OscArgument] : reply.args;
    try {
      this.sendToClient(client, osc.writeMessage({ address: shadowAddress(reply.address), args }, { metadata: true }));
    } catch (err) {
      this.lastError = errorMessage(err);
    }
  }

  private sendToClient(client: ClientState, payload: Uint8Array): void {
    const socket = this.socket;
    if (!socket) {
      return;
    }
    try {
      socket.send(payload, client.port, client.address, (err) => {
        if (err) {
          this.lastError = err.message;
        }
      });
    } catch (err) {
      this.lastError = errorMessage(err);
    }
  }

  private closeUpstream(client: ClientState): void {
    if (!client.upstream) {
      return;
    }
    try {
      client.upstream.close();
    } catch {
      // Already closed.
    }
    client.upstream = null;
    client.upstreamKey = null;
  }

  /** `port` was just served to `address` through `/%port/`: remembered, the least recently used past the bound forgotten. */
  private rememberReplyPort(address: string, port: number, at: number): void {
    const used = this.replyPortsUsed.get(address) ?? new Map<number, number>();
    used.delete(port);
    used.set(port, at);
    // Insertion order is last use: the first entries are the least recently used.
    for (const [old] of used) {
      if (used.size <= REMEMBERED_REPLY_PORTS) {
        break;
      }
      used.delete(old);
    }
    this.replyPortsUsed.set(address, used);
  }

  /**
   * An app in use, which a cap never lets go for a newcomer from its own address: subscribed, answered
   * by its console, past its first datagrams, and seen within clientIdleMs. A one-shot sender, a client
   * that only subscribes (as forged datagrams can) or one gone quiet is not.
   */
  private inUse(c: ClientState, now: number): boolean {
    return (
      c.subscription !== null &&
      c.subscriptionExpiresAt > now &&
      c.answeredAt > 0 &&
      c.messages >= MIN_MESSAGES_IN_USE &&
      now - c.lastSeenAt < this.opts.clientIdleMs
    );
  }

  /**
   * At a per-address cap (`held`, the clients of `address`, holding `cap` or more): lets the least
   * recently seen of them that is not in use go (see inUse), and says true. With every one in use, a
   * profiled address's newcomer on a reply port it was served on lately (`remembered`: the app
   * restarted) takes the least recently seen one's place; otherwise says false (the newcomer `key` is
   * ignored, nobody let go). Either way lastError says what happened.
   */
  private makeRoomAtAddress(
    held: [string, ClientState][],
    cap: number,
    what: string,
    { address, key, remembered, now }: { address: string; key: string; remembered: boolean; now: number },
  ): boolean {
    if (held.length < cap) {
      return true;
    }
    const free = held.filter(([, c]) => !this.inUse(c, now));
    if (free.length > 0) {
      const victim = leastRecentlySeen(free);
      this.lastError = `${what}: ${victim[0]} let go for ${key} (the least recently seen not in use)`;
      this.dropClient(victim);
      return true;
    }
    if (remembered && (this.opts.isKnown?.({ address }) ?? false)) {
      const victim = leastRecentlySeen(held);
      this.lastError = `${what}: ${victim[0]} (in use) let go for ${key}, a reply port this profiled device was served on lately`;
      this.dropClient(victim);
      return true;
    }
    this.lastError = `${what}, every one subscribed and answered within ${this.opts.clientIdleMs / 1000} s: ignoring ${key}`;
    return false;
  }

  /**
   * Holds `datagram`, a newcomer's refused at the global cap, while its address is identified (see
   * `identify`), and handles the held datagrams again, once, in order, once that is done: true when
   * held. At most MAX_AWAITING_IDENTITY addresses at once, each with MAX_HELD_DATAGRAMS datagrams
   * (the first, then the latest: those replaced are dropped). A write held for a client served
   * meanwhile is stale and dropped, not replayed over what was served since (its subscription or
   * reads are replayed). Released, its datagrams dropped,
   * if identifying takes more than HOLD_TIMEOUT_MS.
   */
  private awaitIdentity(address: string, datagram: HeldDatagram): boolean {
    if (!this.opts.identify || this.retryingIdentity === address) {
      return false;
    }
    const held = this.awaitingIdentity.get(address);
    if (held) {
      if (held.datagrams.length >= MAX_HELD_DATAGRAMS) {
        held.datagrams.splice(1, 1);
        this.stats.dropped += 1;
      }
      held.datagrams.push(datagram);
      return true;
    }
    if (this.awaitingIdentity.size >= MAX_AWAITING_IDENTITY) {
      // Not held (a flood holds every place), but identified all the same: its next datagram is
      // decided on knowing it.
      try {
        void this.opts.identify({ address })?.catch(() => undefined);
      } catch {
        // Nothing to identify it by: decided on as not known.
      }
      return false;
    }
    let identified: Promise<void> | null;
    try {
      identified = this.opts.identify({ address });
    } catch {
      return false;
    }
    if (identified === null) {
      return false;
    }
    const timer = this.timers.timeout(() => {
      // Cleared once identified (see retry): still this hold.
      this.awaitingIdentity.delete(address);
      this.stats.dropped += hold.datagrams.length;
      this.lastError = `${address} not identified within ${HOLD_TIMEOUT_MS / 1000} s: its ${hold.datagrams.length} held datagram(s) dropped`;
    }, HOLD_TIMEOUT_MS);
    const hold: Hold = { datagrams: [datagram], served: new Set(), timer };
    this.awaitingIdentity.set(address, hold);
    this.lastError = `too many OSC clients (${this.opts.maxClients}): identifying ${address} before deciding`;
    const retry = () => {
      // Released meanwhile (timed out, closed): a later hold of the address is not this one's.
      if (this.awaitingIdentity.get(address) !== hold) {
        return;
      }
      this.awaitingIdentity.delete(address);
      this.timers.clear(hold.timer);
      this.retryingIdentity = address;
      try {
        for (const { buf, rinfo, key } of hold.datagrams) {
          if (hold.served.has(key) && heldWrite(buf)) {
            this.stats.dropped += 1;
            continue;
          }
          this.onClientMessage(buf, rinfo, true);
        }
      } finally {
        this.retryingIdentity = null;
      }
    };
    identified.then(retry, retry);
    return true;
  }

  /** Lets a client go: its upstream socket closed, its entry removed. */
  private dropClient([key, client]: [string, ClientState]): void {
    this.closeUpstream(client);
    this.clients.delete(key);
  }

  private sweep(): void {
    const now = Date.now();
    for (const [key, client] of this.clients) {
      for (const [path, expiresAt] of client.snapBacks) {
        if (expiresAt < now) {
          client.snapBacks.delete(path);
        }
      }
      if (now - client.lastSeenAt < this.opts.idleTimeoutMs) {
        continue;
      }
      this.closeUpstream(client);
      if (!client.subscription || client.subscriptionExpiresAt <= now) {
        this.clients.delete(key);
      }
    }
  }
}

/** The entry whose client was seen longest ago (`entries` is never empty). */
function leastRecentlySeen(entries: [string, ClientState][]): [string, ClientState] {
  return entries.reduce((a, b) => (b[1].lastSeenAt < a[1].lastSeenAt ? b : a));
}

function endpointKey(endpoint: OscEndpoint | null | undefined): string | null {
  return endpoint?.host ? consoleAddress(endpoint.host, endpoint.port) : null;
}

/** endpointKey as shown: the host as the operator typed it. */
function endpointLabel(endpoint: OscEndpoint | null | undefined): string | null {
  return endpoint?.host ? consoleLabel(endpoint.host, endpoint.port) : null;
}
