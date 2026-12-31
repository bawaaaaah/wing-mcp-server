import type { BridgeProfile, BridgeSafes } from "./wing-config.js";
import { AUX_COUNT, BUS_COUNT, CHANNEL_COUNT, DCA_COUNT, MAIN_COUNT, MATRIX_COUNT } from "./wing-node-paths.js";

/**
 * Which console paths a bridged client may not write, given the strips marked safe. Pure: the
 * input sources come in through `sourceLookup`, so this file never talks to the console.
 *
 * Sends belong to their destination. A channel safe protects the strip and the physical input it
 * is patched from, but not its sends or main assigns: those are the mix of whoever owns the bus. A
 * bus, main or matrix safe protects what comes *into* it from every strip, and not its own outgoing
 * sends, for the same reason. Each row below is one declarative rule; changing a default is a
 * one-line change here.
 *
 * Every ambiguity resolves toward protecting: a path the rules cannot place (an unknown source, a
 * write on a branch above a protected node, a relative bulk-set key) is refused.
 */

export const SAFE_KINDS = ["ch", "aux", "bus", "main", "mtx", "dca"] as const;
export type SafeKind = (typeof SAFE_KINDS)[number];

export interface SourceRef {
  group: string;
  index: number;
}

/** A channel or aux's Main and Alt input. `null` for a slot patched to nothing. */
export interface StripSources {
  main: SourceRef | null;
  alt: SourceRef | null;
}

/** `undefined` while a strip's patch is not known yet: every input source is then protected. */
export type SourceLookup = (kind: "ch" | "aux", index: number) => StripSources | undefined;

export interface SafeRulesOptions {
  /** While any strip is safe, also protect scene recall (`/$ctl/lib`) and `/cfg`. */
  protectGlobal?: boolean;
}

export interface SafeRules {
  /** The safe that protects `path` ("ch 5", "bus 16 (incoming send)", ...), or null when writable. */
  protectedBy(path: string): string | null;
  isProtectedPath(path: string): boolean;
  /**
   * The roots of every protected subtree, as OSC paths with `*` for any index — what the native
   * proxy's node map covers (see walkPatterns for what it actually walks).
   */
  walkTargets(): string[];
  /**
   * The same subtrees spelled for `walkNodeMap`: alternatives expanded ("/*\/*\/send/16" becomes
   * "/ch/*\/send/16/**", "/aux/*\/send/16/**", "/bus/*\/send/16/**"), so the walk lists only the
   * branches a rule can reach.
   */
  walkPatterns(): string[];
  /** False while a safe channel/aux's input patch is unknown (so all of `/io/in` is protected). */
  readonly sourcesReady: boolean;
  /** True when nothing is safe: every write passes. */
  readonly empty: boolean;
}

/**
 * `/%9000/CH/01//$fdr` -> ["ch", "1", "fdr"]: the reply-port prefix and empty segments dropped,
 * lowercased, a leading `$` (shadow address) dropped, and leading zeros of a number removed. The
 * console is lenient about some of these, so treating them as the same node errs toward protecting.
 */
export function normalizeBridgePath(path: string): string[] {
  const segments = path.split("/").filter((segment) => segment.length > 0);
  if (segments[0]?.startsWith("%")) {
    segments.shift();
  }
  return segments.map((segment) => {
    let s = segment.toLowerCase();
    while (s.startsWith("$")) {
      s = s.slice(1);
    }
    if (/^\d+$/.test(s)) {
      return String(Number(s));
    }
    const mx = /^mx0*(\d+)$/.exec(s);
    if (mx) {
      return `mx${Number(mx[1])}`;
    }
    return s;
  });
}

/** A segment test; `values` lists what it accepts, absent for "any index". */
type SegmentTest = ((segment: string) => boolean) & { values?: readonly string[] };

interface Rule {
  /** Shown in status and block logs. */
  label: string;
  /** One test per segment; a path matching every test (or a prefix of them) is in this rule. */
  pattern: SegmentTest[];
  /** For display and `walkTargets`. */
  display: string;
  /** Subpaths that stay writable, judged on the segments past the pattern. */
  except?: (rest: string[]) => boolean;
}

const is = (...values: string[]): SegmentTest => Object.assign((segment: string) => values.includes(segment), { values });
const anyIndex: SegmentTest = () => true;

/** Outgoing sends and main assigns: "belongs to the destination". */
const OUTGOING = (rest: string[]) => rest.length >= 2 && (rest[0] === "send" || rest[0] === "main");
const OUTGOING_SENDS = (rest: string[]) => rest.length >= 2 && rest[0] === "send";

function matchRule(rule: Rule, segments: string[]): boolean {
  const n = Math.min(rule.pattern.length, segments.length);
  for (let i = 0; i < n; i += 1) {
    if (!(rule.pattern[i] as SegmentTest)(segments[i] as string)) {
      return false;
    }
  }
  // Shorter than the pattern: a write on a branch above the protected node. Never meaningful from a
  // client, and a bulk-set on it has its keys judged one by one, so refusing it costs nothing.
  if (segments.length < rule.pattern.length) {
    return true;
  }
  return !rule.except?.(segments.slice(rule.pattern.length));
}

/** A stereo source is addressed by either half: protect both of an odd/even pair, whatever the mode. */
function pairOf(index: number): number {
  return index % 2 === 1 ? index + 1 : index - 1;
}

function sourceRules(owner: string, sources: StripSources): Rule[] {
  const rules: Rule[] = [];
  for (const [slot, ref] of [
    ["main", sources.main],
    ["alt", sources.alt],
  ] as const) {
    if (!ref) {
      continue;
    }
    const group = ref.group.toLowerCase();
    for (const index of [ref.index, pairOf(ref.index)]) {
      if (index < 1) {
        continue;
      }
      rules.push({
        label: `${owner} (${slot} source ${ref.group}${ref.index})`,
        pattern: [is("io"), is("in"), is(group), is(String(index))],
        display: `/io/in/${ref.group}/${index}`,
      });
    }
  }
  return rules;
}

function expandPattern(rule: Rule): string[] {
  let paths = [""];
  for (const test of rule.pattern) {
    const options = test.values ?? ["*"];
    paths = paths.flatMap((path) => options.map((option) => `${path}/${option}`));
  }
  return paths.map((path) => `${path}/**`);
}

function uniqueSorted(values: readonly number[]): number[] {
  return [...new Set(values.filter((n) => Number.isInteger(n) && n >= 1))].sort((a, b) => a - b);
}

export function buildSafeRules(safes: BridgeSafes, sourceLookup: SourceLookup, opts: SafeRulesOptions = {}): SafeRules {
  const rules: Rule[] = [];
  let sourcesReady = true;
  let unknownSourceOwner: string | null = null;

  for (const kind of ["ch", "aux"] as const) {
    for (const n of uniqueSorted(safes[kind] ?? [])) {
      const owner = `${kind} ${n}`;
      rules.push({ label: owner, pattern: [is(kind), is(String(n))], display: `/${kind}/${n}`, except: OUTGOING });
      const sources = sourceLookup(kind, n);
      if (sources === undefined) {
        sourcesReady = false;
        unknownSourceOwner ??= owner;
      } else {
        rules.push(...sourceRules(owner, sources));
      }
    }
  }
  if (unknownSourceOwner !== null) {
    rules.push({ label: `${unknownSourceOwner} (input patch not known yet)`, pattern: [is("io"), is("in")], display: "/io/in" });
  }

  for (const n of uniqueSorted(safes.bus ?? [])) {
    rules.push({ label: `bus ${n}`, pattern: [is("bus"), is(String(n))], display: `/bus/${n}`, except: OUTGOING });
    rules.push({
      label: `bus ${n} (incoming send)`,
      pattern: [is("ch", "aux", "bus"), anyIndex, is("send"), is(String(n))],
      display: `/*/*/send/${n}`,
    });
  }
  for (const n of uniqueSorted(safes.main ?? [])) {
    rules.push({ label: `main ${n}`, pattern: [is("main"), is(String(n))], display: `/main/${n}`, except: OUTGOING_SENDS });
    rules.push({
      label: `main ${n} (incoming assign)`,
      pattern: [is("ch", "aux", "bus"), anyIndex, is("main"), is(String(n))],
      display: `/*/*/main/${n}`,
    });
  }
  for (const n of uniqueSorted(safes.mtx ?? [])) {
    rules.push({ label: `mtx ${n}`, pattern: [is("mtx"), is(String(n))], display: `/mtx/${n}`, except: OUTGOING_SENDS });
    rules.push({
      label: `mtx ${n} (incoming send)`,
      pattern: [is("ch", "aux", "bus", "main"), anyIndex, is("send"), is(`mx${n}`)],
      display: `/*/*/send/MX${n}`,
    });
  }
  for (const n of uniqueSorted(safes.dca ?? [])) {
    rules.push({ label: `dca ${n}`, pattern: [is("dca"), is(String(n))], display: `/dca/${n}` });
  }

  const empty = rules.length === 0;
  if (!empty && (opts.protectGlobal ?? true)) {
    rules.push({ label: "scenes (global protection)", pattern: [is("ctl"), is("lib")], display: "/$ctl/lib" });
    // Except the RTA settings: picking what the RTA shows changes no sound, and WING-Q writes
    // /cfg/rta/rtasrc to show a strip's spectrum (seen on hardware; refusing it broke its RTA view).
    rules.push({ label: "config (global protection)", pattern: [is("cfg")], display: "/cfg", except: (rest) => rest[0] === "rta" });
  }

  const protectedBy = (path: string): string | null => {
    if (empty) {
      return null;
    }
    const segments = normalizeBridgePath(path);
    // The root itself: a bulk-set on it is judged key by key (its keys joined onto "/"), so a write
    // that still names the root is one nobody could classify — refused rather than let through.
    if (segments.length === 0) {
      return "the root (unclassified write)";
    }
    for (const rule of rules) {
      if (matchRule(rule, segments)) {
        return rule.label;
      }
    }
    return null;
  };

  return {
    protectedBy,
    isProtectedPath: (path) => protectedBy(path) !== null,
    walkTargets: () => [...new Set(rules.map((rule) => rule.display))],
    walkPatterns: () => [...new Set(rules.flatMap(expandPattern))],
    sourcesReady,
    empty,
  };
}

export function countSafes(safes: BridgeSafes): number {
  return SAFE_KINDS.reduce((sum, kind) => sum + uniqueSorted(safes[kind] ?? []).length, 0);
}

// ---------------------------------------------------------------------------------------------
// Per-client policies: what one bridged client may write, from the global safes and, when a device
// profile matches it, that profile.

/** What one client may write. Reads always pass. */
export interface ClientPolicy {
  /** The matching profile's name, or null for the global safes. */
  readonly profile: string | null;
  /** True when nothing is restricted for this client: every write passes. */
  readonly empty: boolean;
  /** Why a write to `path` is refused, or null when it may pass. */
  refusalFor(path: string): string | null;
  /**
   * May a node the native map does not know be written? Yes under safes (every protected subtree is
   * mapped, so an unknown node is outside them); no under an allow-list (only mapped, allowed nodes
   * are writable).
   */
  readonly allowsUnmapped: boolean;
  /** Subtrees the native node map must cover for this policy (see SafeRules.walkPatterns). */
  walkPatterns(): string[];
}

export function policyFromRules(rules: SafeRules, profile: string | null = null): ClientPolicy {
  return {
    profile,
    empty: rules.empty,
    refusalFor: (path) => rules.protectedBy(path),
    allowsUnmapped: true,
    walkPatterns: () => rules.walkPatterns(),
  };
}

/** A strip's own mixing controls, under `scope: "mix"`. */
/** Destinations: under "mix", allowing one gives its whole strip (it is the device's own mix). */
const OWN_MIX_KINDS = new Set<SafeKind>(["bus", "main", "mtx"]);

/** A source strip's own mixing controls, under `scope: "mix"`. */
const STRIP_MIX_LEAVES: Record<SafeKind, string[]> = {
  ch: ["fdr", "mute", "pan"],
  aux: ["fdr", "mute", "pan"],
  bus: ["fdr", "mute", "pan"],
  main: ["fdr", "mute", "pan"],
  mtx: ["fdr", "mute", "pan"],
  dca: ["fdr", "mute"],
};
/**
 * A send's mixing controls (`send/N` and `main/N` nodes): level, on, pan, pre/post (`mode`), pan link
 * and pan on — all of them belong to that one bus. The channel's own `tapwid` (stereo width of the
 * tap) is not here: it is a channel setting, felt in every bus it sends to.
 */
const SEND_MIX_LEAVES = ["lvl", "on", "pan", "mode", "plink", "pon"];

interface AllowRule {
  pattern: SegmentTest[];
  /** Leaves allowed right under the pattern; absent means the whole subtree. */
  leaves?: string[];
  /** Subpaths (segments past the pattern) refused even inside an allowed subtree. */
  deny?: (rest: string[]) => boolean;
}

/**
 * The strips an FX can be inserted in, and the kinds whose inserted FX an allow-list gives under each scope: under "mix",
 * those that are the device's own mix; under "full", every one (a DCA has no insert).
 */
export type InsertKind = "ch" | "aux" | "bus" | "main" | "mtx";
export const INSERTS_GIVEN: Readonly<Record<"mix" | "full", readonly InsertKind[]>> = { mix: ["bus", "main", "mtx"], full: ["ch", "aux", "bus", "main", "mtx"] };

/**
 * The FX slots inserted in a strip (`/bus/N/preins/ins` = "FX3" -> 3), or undefined while
 * not known: then none of its FX is writable.
 */
export type InsertLookup = (kind: InsertKind, index: number) => number[] | undefined;

/**
 * Refused under either scope: which FX is loaded in an insert (switching it on/off stays allowed). The
 * parameters of the FX inserted are the device's: choosing it would give it any FX of the console, one
 * another strip uses included. A plain write on the insert's branch itself (`preins`, above
 * `preins/ins`) is refused too, as the safes refuse one above a protected node: a bulk-set there has its
 * keys judged one by one instead.
 */
const INSERT_NODES = new Set(["preins", "postins"]);
const denyInsertChoice = (rest: string[]) => INSERT_NODES.has(rest[0] as string) && (rest.length === 1 || rest[1] === "ins");
/**
 * Under "mix", refused besides on the device's own bus/main/matrix: the strip's own outgoing sends — to
 * matrices, other buses and mains (`send/*`, `main/*`) — which feed other people's mixes.
 */
const denyOwnMix = (rest: string[]) => denyInsertChoice(rest) || rest[0] === "send" || rest[0] === "main";
/** Under either scope, the model of the FX loaded there: only its parameters are the device's. */
const denyFxModel = (rest: string[]) => rest[0] === "mdl";

function allowRules(allow: BridgeSafes, scope: "mix" | "full", insertLookup: InsertLookup): AllowRule[] {
  const rules: AllowRule[] = [];
  // Under "mix", an allowed bus/main/matrix is the device's own mix: all of its processing (EQ,
  // dynamics...) is its own to set, and so are the parameters of the FX inserted in it — but not
  // which FX is inserted, nor that FX's model. An allowed channel/aux/DCA feeds everyone, so only
  // its mixing controls. "full" gives all of that and the rest of the strip, any kind of it, and the same
  // of its FX: an FX belongs to the console, not to the strip it is lent to.
  const strip = (kind: SafeKind, n: number) => {
    const pattern = [is(kind), is(String(n))];
    rules.push(scope === "full" ? { pattern, deny: denyInsertChoice } : OWN_MIX_KINDS.has(kind) ? { pattern, deny: denyOwnMix } : { pattern, leaves: STRIP_MIX_LEAVES[kind] });
    const inserts = INSERTS_GIVEN[scope].find((each) => each === kind);
    for (const slot of inserts === undefined ? [] : (insertLookup(inserts, n) ?? [])) {
      rules.push({ pattern: [is("fx"), is(String(slot))], deny: denyFxModel });
    }
  };
  const incoming = (from: string[], via: string, target: string) =>
    rules.push({ pattern: [is(...from), anyIndex, is(via), is(target)], leaves: scope === "mix" ? SEND_MIX_LEAVES : undefined });
  for (const n of uniqueSorted(allow.ch ?? [])) {
    strip("ch", n);
  }
  for (const n of uniqueSorted(allow.aux ?? [])) {
    strip("aux", n);
  }
  for (const n of uniqueSorted(allow.dca ?? [])) {
    strip("dca", n);
  }
  for (const n of uniqueSorted(allow.bus ?? [])) {
    strip("bus", n);
    incoming(["ch", "aux", "bus"], "send", String(n));
  }
  for (const n of uniqueSorted(allow.main ?? [])) {
    strip("main", n);
    incoming(["ch", "aux", "bus"], "main", String(n));
  }
  for (const n of uniqueSorted(allow.mtx ?? [])) {
    strip("mtx", n);
    incoming(["ch", "aux", "bus", "main"], "send", `mx${n}`);
  }
  return rules;
}

function allowedBy(rules: AllowRule[], segments: string[]): boolean {
  return rules.some((rule) => {
    if (segments.length <= rule.pattern.length) {
      return false;
    }
    for (let i = 0; i < rule.pattern.length; i += 1) {
      if (!(rule.pattern[i] as SegmentTest)(segments[i] as string)) {
        return false;
      }
    }
    const rest = segments.slice(rule.pattern.length);
    if (rule.deny?.(rest)) {
      return false;
    }
    return rule.leaves === undefined || (rest.length === 1 && rule.leaves.includes(rest[0] as string));
  });
}

/** An allow-list as a policy: only what `allow` grants, under `scope`, is writable. */
function allowListPolicy(allow: BridgeSafes, scope: "mix" | "full", insertLookup: InsertLookup, profile: string | null, denied: string): ClientPolicy {
  const allowed = allowRules(allow, scope, insertLookup);
  return {
    profile,
    empty: false,
    refusalFor: (path) => (allowedBy(allowed, normalizeBridgePath(path)) ? null : denied),
    allowsUnmapped: false,
    walkPatterns: () => [...new Set(allowed.flatMap((rule) => expandPattern({ label: "", display: "", pattern: rule.pattern })))],
  };
}

/** Both policies must let a write through; an unmapped node only if both allow those. */
function bothPolicies(a: ClientPolicy, b: ClientPolicy, profile: string | null): ClientPolicy {
  return {
    profile,
    empty: a.empty && b.empty,
    refusalFor: (path) => a.refusalFor(path) ?? b.refusalFor(path),
    allowsUnmapped: a.allowsUnmapped && b.allowsUnmapped,
    walkPatterns: () => [...new Set([...a.walkPatterns(), ...b.walkPatterns()])],
  };
}

export interface GlobalSafesOptions extends SafeRulesOptions {
  /** "blacklist" (default): the strips listed are protected. "whitelist": only they are writable. */
  mode?: "blacklist" | "whitelist";
  /** Reach of a whitelist, as for a profile: "mix" (default) or "full". */
  scope?: "mix" | "full";
}

/**
 * What a device no profile matches may write. As a blacklist, the safe rules above; as a whitelist,
 * everything is read-only except the strips listed (under `scope`, like an "allow" profile).
 */
export function buildGlobalPolicy(
  safes: BridgeSafes,
  sourceLookup: SourceLookup,
  opts: GlobalSafesOptions = {},
  insertLookup: InsertLookup = () => undefined,
): ClientPolicy {
  if (opts.mode === "whitelist") {
    return allowListPolicy(safes, opts.scope ?? "mix", insertLookup, null, "not in the allowed strips");
  }
  return policyFromRules(buildSafeRules(safes, sourceLookup, opts));
}

/**
 * The policy for a client a device profile matched.
 * - "safes": the global policy, plus the profile's own safe strips.
 * - "allow": everything is read-only for the device except what the profile lists. With
 *   `applyGlobal` (default) the global policy must allow a write too; without it, the profile's list
 *   wins — the setup where every bus is safe for unknown devices and each musician's tablet is given
 *   its own. Nothing outside the list is writable either way, global protection (scenes, /cfg)
 *   included, so the device is never freer than an unknown one except on what it was given.
 */
export function buildClientPolicy(
  profile: BridgeProfile,
  global: ClientPolicy,
  sourceLookup: SourceLookup,
  opts: SafeRulesOptions = {},
  insertLookup: InsertLookup = () => undefined,
): ClientPolicy {
  if (profile.mode === "safes") {
    return bothPolicies(global, policyFromRules(buildSafeRules(profile.safes, sourceLookup, opts)), profile.name);
  }
  const own = allowListPolicy(profile.allow, profile.scope, insertLookup, profile.name, `not allowed for "${profile.name}"`);
  return profile.applyGlobal ? bothPolicies(global, own, profile.name) : own;
}

// ---------------------------------------------------------------------------------------------
// Comparing two policies (show mode's rights gate).

/** What a profile's rights are made of: with the global safes, all buildClientPolicy reads. */
export type ProfileRights = Pick<BridgeProfile, "mode" | "scope" | "applyGlobal" | "allow" | "safes">;

/** The global safes, as buildGlobalPolicy takes them. */
export interface GlobalSafes {
  readonly safes: BridgeSafes;
  readonly mode: "blacklist" | "whitelist";
  readonly scope: "mix" | "full";
  readonly protectGlobal: boolean;
}

const STRIP_COUNTS: Record<SafeKind, number> = { ch: CHANNEL_COUNT, aux: AUX_COUNT, bus: BUS_COUNT, main: MAIN_COUNT, mtx: MATRIX_COUNT, dca: DCA_COUNT };

/** The strips of a kind the lists name, and one they do not (all the others read as it does). */
function namedStrips(kind: SafeKind, lists: readonly BridgeSafes[]): number[] {
  const named = uniqueSorted(lists.flatMap((list) => list[kind])).filter((n) => n <= STRIP_COUNTS[kind]);
  const unnamed = Array.from({ length: STRIP_COUNTS[kind] }, (_, i) => i + 1).find((n) => !named.includes(n));
  return unnamed === undefined ? named : [...named, unnamed];
}

/**
 * An FX of its own for every strip, numbered past the console's: which strip's FX a device may set is compared, not
 * which slot is in it now. It can be all a change takes: extra safe strips leave the FX of a strip the global list gives.
 */
const insertedIn: InsertLookup = (kind, index) => [1000 * (1 + INSERTS_GIVEN.full.indexOf(kind)) + index];

/** One path of each part of the console the rules tell apart, for the strips `lists` name. */
function samplePaths(lists: readonly BridgeSafes[]): string[] {
  const of = (kind: SafeKind): number[] => namedStrips(kind, lists);
  const paths = ["/$ctl/lib/$action", "/cfg/mon/1/lvl", "/io/in/LCL/1/g", "/io/out/LCL/1/in", "/fx/1/mdl", "/mgrp/1/mute"];
  for (const kind of SAFE_KINDS) {
    // Its mix, its processing, and what "mix" keeps from the owner of a bus.
    paths.push(...of(kind).flatMap((n) => [`/${kind}/${n}/fdr`, `/${kind}/${n}/eq/on`, `/${kind}/${n}/preins/ins`, `/${kind}/${n}/postins/ins`]));
  }
  paths.push(...INSERTS_GIVEN.full.flatMap((kind) => of(kind).flatMap((n) => (insertedIn(kind, n) ?? []).map((slot) => `/fx/${slot}/dcy`))));
  const into = { send: of("bus").map((n) => `send/${n}`), main: of("main").map((n) => `main/${n}`), mtx: of("mtx").map((n) => `send/MX${n}`) };
  for (const from of ["ch", "aux", "bus", "main"] as const) {
    const targets = from === "main" ? into.mtx : [...into.send, ...into.main, ...into.mtx];
    paths.push(...of(from).flatMap((n) => targets.flatMap((target) => [`/${from}/${n}/${target}/lvl`, `/${from}/${n}/${target}/tapwid`])));
  }
  return paths;
}

/** What one device's rights are made of: the global safes, and its profile's (null: no profile, the global safes alone). */
export interface DeviceRights {
  readonly global: GlobalSafes;
  readonly profile: ProfileRights | null;
}

/** Whether a device with `rights` may write a path: the policies the bridge enforces answer (buildClientPolicy). */
export function writableUnder({ global, profile }: DeviceRights): (path: string) => boolean {
  // The input patches are the console's: no setting of the rights changes them.
  const noSources: SourceLookup = () => ({ main: null, alt: null });
  const everyone = buildGlobalPolicy(global.safes, noSources, global, insertedIn);
  const policy = profile ? buildClientPolicy({ id: "", name: "", match: {}, console: "A", ...profile }, everyone, noSources, global, insertedIn) : everyone;
  return (path) => policy.refusalFor(path) === null;
}

/**
 * What a device with the rights `before` may write and no longer may with `after`, each with its own
 * global safes: one path of each part of the console the two tell apart. Empty: it loses nothing.
 */
export function rightsLost(before: DeviceRights, after: DeviceRights): string[] {
  const lists = [before, after].flatMap(({ global, profile }) => [global.safes, ...(profile ? [profile.mode === "allow" ? profile.allow : profile.safes] : [])]);
  const [was, now] = [writableUnder(before), writableUnder(after)];
  return samplePaths(lists).filter((path) => was(path) && !now(path));
}

/** The strips of either list. */
export function mergedSafes(a: BridgeSafes, b: BridgeSafes): BridgeSafes {
  return Object.fromEntries(SAFE_KINDS.map((kind) => [kind, uniqueSorted([...a[kind], ...b[kind]])])) as BridgeSafes;
}

/** The strips of `a` that are not in `b`: "ch 1", "dca 8". */
export function stripsRemoved(a: BridgeSafes, b: BridgeSafes): string[] {
  return SAFE_KINDS.flatMap((kind) => uniqueSorted(a[kind]).filter((n) => !b[kind].includes(n)).map((n) => `${kind} ${n}`));
}
