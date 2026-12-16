// Show mode's config gates: what a saved config change would newly do live between the consoles,
// for every path that saves one. Two gates, in one registry (CONFIG_GATES): sync (one console starts
// following the other) and the bridge's routing (devices move to another console).
//
// - The confirmable paths (the sync and bridge tools and their dashboard routes) evaluate every gate
//   with clearConfigChange() on the patch they save over the config in force: refused with their own
//   WingConfirmRequiredError (403 on a route), or a ShowModeClearance comes back, which they hand to
//   ctx.updateConfig() with that patch.
// - The plugin runs assertConfigChangeAllowed() in its save queue, on the change it actually applies.
//   A clearance passes its patch over the config it was issued for. If a save landed in between (or
//   another patch came with it), every gate runs again on the change applied, and what they find
//   refuses it with the path's own error; after confirm: true, it passes only if what every gate
//   reads (ConfigGate.inputs) is what it was before and after the change confirmed, and anything it
//   finds otherwise refuses it (WingConfigChangedMeanwhileError).
//   The Config tab's PATCH (WingPlugin.patchConfig) gets its clearance in the queue itself, on the
//   change it applies: refused with WingConfigPatchConfirmRequiredError (403) unless confirmed.
//   Without a clearance (the whole-config PUT, other updateConfig callers) no confirm exists:
//   the first gate that finds something refuses with its WingShowModeGateError (403 on the PUT, no reasons).
//
// Values are imported only from modules below the plugin (wing-errors, wing-config, wing-sync,
// wing-bridge-identity): wing-bridge.ts, wing-sync-ops.ts and wing-plugin.ts import this file.

import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { normalizeMac } from "./wing-bridge-identity.js";
import { consoleAddress, consoleHost } from "./wing-console-address.js";
import { BRIDGE_CONSOLES, defaultSyncConfig, type BridgeConsole, type BridgeProfile, type WingConfig, type WingSyncConfig } from "./wing-config.js";
import { shownReasons, WingConfirmRequiredError, WingShowModeGateError } from "./wing-errors.js";
import { listSyncedStrips } from "./wing-sync.js";

// ---------------------------------------------------------------------------------------------
// The sync gate's reasons.

const peerAddress = (sync: WingSyncConfig): string => consoleAddress(sync.peerHost, sync.peerOscPort);

/** Console A's address, as the gates compare it (and read it: ConfigGate.inputs). */
interface ConsoleAAddress {
  host: string;
  oscPort: number;
}
const consoleAAddress = (config: ConsoleAAddress): ConsoleAAddress => ({ host: consoleHost(config.host), oscPort: config.oscPort });

const CONSOLE_A_HOST_CHANGED = "console A host changed";
const changesConsoleA = (reason: string): boolean => reason === CONSOLE_A_HOST_CHANGED || reason.startsWith("console A OSC port changed");

/**
 * What going from `previous` to `next` would newly carry between the consoles, live: sync turned
 * on, master, global direction or peer console (host or port) changed while on, a strip that starts
 * syncing (or maps to another strip of B), a strip gaining an edge or any scope (processing and
 * cosmetic ones too: a scope gained on a running strip rewrites that section of the other console
 * at the next move), or, with `consoleA`, console A replaced (its host or OSC port changed) while sync
 * stays on.
 * Empty when the change only narrows sync (or leaves it off). In show mode each of these needs
 * `confirm: true`.
 */
export function syncChangesNeedingConfirm(
  previous: WingSyncConfig | null | undefined,
  next: WingSyncConfig,
  consoleA?: { before: ConsoleAAddress; after: ConsoleAAddress },
): string[] {
  if (!next.enabled) {
    return [];
  }
  const before = previous ?? defaultSyncConfig();
  const reasons: string[] = [];
  if (!before.enabled) {
    reasons.push("turns sync on");
  } else {
    if (consoleA) {
      const was = consoleAAddress(consoleA.before);
      const now = consoleAAddress(consoleA.after);
      if (was.host !== now.host) {
        reasons.push(CONSOLE_A_HOST_CHANGED);
      } else if (was.oscPort !== now.oscPort) {
        reasons.push(`console A OSC port changed (${was.oscPort} -> ${now.oscPort})`);
      }
    }
    if (before.master !== next.master) {
      reasons.push(`master ${before.master} -> ${next.master}`);
    }
    if (before.direction !== next.direction) {
      reasons.push(`direction ${before.direction} -> ${next.direction}`);
    }
    if (peerAddress(before) !== peerAddress(next)) {
      reasons.push(`peer changed (${before.peerHost}:${before.peerOscPort} -> ${next.peerHost}:${next.peerOscPort})`);
    }
  }
  const old = new Map(listSyncedStrips(before.enabled ? before : undefined).map((s) => [`${s.kind}:${s.a}`, s]));
  for (const s of listSyncedStrips(next)) {
    const label = `${s.kind} ${s.a}`;
    const was = old.get(`${s.kind}:${s.a}`);
    if (!was || was.b !== s.b) {
      reasons.push(`${label} starts syncing to ${s.kind} ${s.b}`);
      continue;
    }
    const edges = s.edges.filter((e) => !was.edges.includes(e));
    if (edges.length > 0) {
      reasons.push(`${label} gains ${edges.join(", ")}`);
    }
    const scopes = s.scopes.filter((sc) => !was.scopes.includes(sc));
    if (scopes.length > 0) {
      reasons.push(`${label} gains ${scopes.join(", ")}`);
    }
  }
  return reasons;
}

/**
 * The whole-config route (PUT /api/plugins/wing/config) refusing, in show mode, a change that makes
 * one console follow the other live: that route has no `confirm`; the sync route and the Config tab's
 * PATCH (403, WingConfigPatchConfirmRequiredError) do.
 */
export class WingSyncShowModeGateError extends WingShowModeGateError {
  constructor(reasons: string[]) {
    const shown = shownReasons(reasons);
    const addressOnly = reasons.every(changesConsoleA);
    super(
      `Show mode is on and this config change makes one console follow the other live (${shown}). ` +
        (addressOnly
          ? "Turn sync off (Sync tab, or PUT /api/plugins/wing/sync/config with enabled: false) or show mode off before changing console A's address."
          : "Change sync settings through the Sync tab (PUT /api/plugins/wing/sync/config with confirm: true), not the plugin config."),
      reasons,
    );
  }
}

// ---------------------------------------------------------------------------------------------
// The bridge routing gate's reasons.

/**
 * What decides which console each bridged device reaches: console A's address, the default console,
 * the profiles' criteria, order and consoles, and console B's address. Built from a saved config or
 * from the settings the bridge runs with.
 */
export interface BridgeRoutingView {
  host: string;
  /**
   * Console A's OSC port. Optional: a record saved before it was kept (config.bridgeLastActiveRouting
   * written by an older server) has none, and then the port is not compared, only the host.
   */
  oscPort?: number | undefined;
  /**
   * The consoles' native port (config.meterTcpPort: console A's, and console B's, which the WING
   * serves at the same port), only while the native bridge is on: off, it moves no tablet. Absent:
   * not compared (the native bridge off, or a record saved by an older server).
   */
  nativePort?: number | undefined;
  /**
   * Recorded only (config.bridgeLastActiveRouting) while the native bridge is off: the native port it
   * last ran with, so turning it back on after the port moved is a move (see recordedNativePort).
   * Absent: not known (never on, or a record saved by an older server).
   */
  lastNativePort?: number | undefined;
  defaultConsole: BridgeConsole;
  profiles: Pick<BridgeProfile, "id" | "name" | "match" | "console">[];
  peerHost: string;
  peerOscPort: number;
}

const BridgeRoutingViewSchema = z.object({
  host: z.string(),
  oscPort: z.number().optional(),
  nativePort: z.number().optional(),
  lastNativePort: z.number().optional(),
  defaultConsole: z.enum(BRIDGE_CONSOLES),
  profiles: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      match: z.object({ ip: z.string().optional(), mac: z.string().optional(), model: z.string().optional() }),
      console: z.enum(BRIDGE_CONSOLES),
    }),
  ),
  peerHost: z.string(),
  peerOscPort: z.number(),
});

/** A saved routing view (config.bridgeLastActiveRouting), or null when absent or not one. */
export function parseRoutingView(saved: unknown): BridgeRoutingView | null {
  const parsed = BridgeRoutingViewSchema.safeParse(saved);
  return parsed.success ? parsed.data : null;
}

/**
 * What config.bridgeLastActiveRouting is after saving `next` over `previous`: the routing of `next`
 * while the bridge is on, the routing it ran with when this save turns it off, and otherwise what
 * was recorded before — never what the saved body carries (it is the server's record, not a
 * setting). Undefined: nothing is known.
 */
export function lastActiveRoutingFor(previous: WingConfig | null | undefined, next: WingConfig): Record<string, unknown> | undefined {
  const view = next.bridgeEnabled ? routingViewOfConfig(next) : previous?.bridgeEnabled ? routingViewOfConfig(previous) : parseRoutingView(previous?.bridgeLastActiveRouting);
  if (!view) {
    return undefined;
  }
  // The native bridge off: the port it last ran with is carried over, save after save.
  const lastNativePort = view.nativePort === undefined && previous ? recordedNativePort(previous) : undefined;
  const rest: Record<string, unknown> = { ...view };
  delete rest.lastNativePort;
  return lastNativePort === undefined ? rest : { ...rest, lastNativePort };
}

/**
 * The native port the native bridge runs with in `config` (meterTcpPort, while the bridge and its
 * native side are on), else the one it last ran with as recorded (config.bridgeLastActiveRouting),
 * else undefined.
 */
function recordedNativePort(config: WingConfig): number | undefined {
  if (config.bridgeEnabled && config.bridgeNative) {
    return config.meterTcpPort;
  }
  const recorded = parseRoutingView(config.bridgeLastActiveRouting);
  return recorded?.nativePort ?? recorded?.lastNativePort;
}

/**
 * What the bridge-routing gate reads of a config (also what config.bridgeLastActiveRouting records,
 * see lastActiveRoutingFor); the bridge builds its own from its settings.
 */
export function routingViewOfConfig(config: WingConfig): BridgeRoutingView {
  return {
    host: consoleHost(config.host),
    oscPort: config.oscPort,
    ...(config.bridgeNative ? { nativePort: config.meterTcpPort } : {}),
    defaultConsole: config.bridgeDefaultConsole,
    profiles: config.bridgeProfiles.map(({ id, name, match, console }) => ({ id, name, match, console })),
    peerHost: consoleHost(config.sync?.peerHost ?? ""),
    peerOscPort: config.sync?.peerOscPort ?? 2223,
  };
}

function viewRoutesToB(view: BridgeRoutingView): boolean {
  return view.defaultConsole === "B" || view.profiles.some((p) => p.console === "B");
}

function viewRoutesToA(view: BridgeRoutingView): boolean {
  return view.defaultConsole === "A" || view.profiles.some((p) => p.console === "A");
}

/**
 * The native port changed: the native bridge on after, at another port than the one it runs with
 * before or, off before, last ran with (BridgeRoutingView.lastNativePort). Not known before: not compared.
 */
function nativePortMoved(before: BridgeRoutingView, after: BridgeRoutingView): boolean {
  const was = before.nativePort ?? before.lastNativePort;
  return was !== undefined && after.nativePort !== undefined && was !== after.nativePort;
}

/**
 * "2222 -> 2300", and when the native bridge was off before (its port read from the record), that it
 * is being turned back on: the advice then differs (see WingBridgeShowModeGateError).
 */
function nativePortChange(before: BridgeRoutingView, after: BridgeRoutingView): string {
  const change = `${before.nativePort ?? before.lastNativePort} -> ${after.nativePort}`;
  return before.nativePort === undefined ? `${change}: ${NATIVE_BACK_ON}` : change;
}

const NATIVE_BACK_ON = "native bridge turned back on at another port";

function matchKey(match: BridgeProfile["match"]): string {
  return JSON.stringify([match.ip ?? "", match.mac ? (normalizeMac(match.mac) ?? match.mac) : "", (match.model ?? "").toLowerCase()]);
}

export interface BridgeRoutingGateOptions {
  /**
   * How devices were routed when the bridge was last on: turning it back on is compared with that
   * (a routing change saved while it was off moves the devices that were on it). Null: it has not
   * run in this process.
   */
  lastActive?: BridgeRoutingView | null;
  /** The connected clients whose console differs between two routings ("10.0.0.21 (SM-X700): A -> B"). */
  movedClients?: (before: BridgeRoutingView, after: BridgeRoutingView) => string[];
}

/**
 * What going from `previous` to `next` would move to another console, live, while the bridge is on:
 * - with a device routed to console B before or after, any change to what decides routing — the
 *   default console, a profile's console, criteria (IP, MAC, model) or place in the list, a profile
 *   added or removed (a more specific one takes devices from another);
 * - console A's address (host, or OSC port when both views know it) while devices are routed to it,
 *   console B's while devices are routed to it, and the native port both serve tablets at while the
 *   native bridge is on before and after;
 * - the bridge turned on with a routing that differs from the one it last ran with (`lastActive`).
 * The connected clients whose console actually changes are listed too (`movedClients`). Turning the
 * bridge off is never gated, and with every device on console A before and after, profile edits move
 * nobody to another console. In show mode each needs `confirm: true`.
 */
export function bridgeRoutingChangesNeedingConfirm(
  previous: WingConfig | null | undefined,
  next: WingConfig,
  gate: BridgeRoutingGateOptions | (() => BridgeRoutingGateOptions) = {},
): string[] {
  if (!previous || !next.bridgeEnabled) {
    return [];
  }
  // Read from the running bridge only when it matters (a check that refuses nothing touches nothing).
  const opts = typeof gate === "function" ? gate() : gate;
  const ran = previous.bridgeEnabled ? routingViewOfConfig(previous) : (opts.lastActive ?? null);
  if (!ran) {
    return [];
  }
  // The native port the native bridge last ran with, when it is off now (kept in the config's record).
  const before: BridgeRoutingView = { ...ran, lastNativePort: ran.nativePort ?? recordedNativePort(previous) };
  const after = routingViewOfConfig(next);
  const reasons: string[] = [];
  const turnedOn = !previous.bridgeEnabled;
  const twoConsoles = viewRoutesToB(before) || viewRoutesToB(after);
  if (twoConsoles) {
    if (before.defaultConsole !== after.defaultConsole) {
      reasons.push(`default console ${before.defaultConsole} -> ${after.defaultConsole}`);
    }
    const was = new Map(before.profiles.map((p) => [p.id, p]));
    const now = new Map(after.profiles.map((p) => [p.id, p]));
    for (const profile of after.profiles) {
      const old = was.get(profile.id);
      if (!old) {
        reasons.push(`new profile "${profile.name}" on console ${profile.console}`);
        continue;
      }
      if (old.console !== profile.console) {
        reasons.push(`profile "${profile.name}" console ${old.console} -> ${profile.console}`);
      }
      if (matchKey(old.match) !== matchKey(profile.match)) {
        reasons.push(`profile "${profile.name}" now matches other devices (console ${profile.console})`);
      }
    }
    for (const profile of before.profiles) {
      if (!now.has(profile.id)) {
        reasons.push(`profile "${profile.name}" removed: its devices go from console ${profile.console} to another profile's or ${after.defaultConsole}`);
      }
    }
    const order = (v: BridgeRoutingView) => v.profiles.filter((p) => was.has(p.id) && now.has(p.id)).map((p) => p.id).join("\u0000");
    if (order(before) !== order(after)) {
      reasons.push("profiles reordered: a tie between equally specific profiles may now go the other way");
    }
  }
  if (before.host && viewRoutesToA(before) && viewRoutesToA(after)) {
    if (before.host !== after.host) {
      reasons.push(`console A moved (${before.host} -> ${after.host || "none"}) while devices are routed to it`);
    } else if (before.oscPort !== undefined && after.oscPort !== undefined && before.oscPort !== after.oscPort) {
      // A port missing on either side (a record saved by an older server) is not compared.
      reasons.push(`console A moved (${before.host}:${before.oscPort} -> ${after.host}:${after.oscPort}) while devices are routed to it`);
    }
    if (before.host === after.host && nativePortMoved(before, after)) {
      reasons.push(`console A moved (${before.host} native port ${nativePortChange(before, after)}) while devices are routed to it`);
    }
  }
  const peer = (v: BridgeRoutingView) => consoleAddress(v.peerHost, v.peerOscPort);
  // No host for B before: the devices already routed to B were turned away (fail closed), and setting
  // one lets them reach B, which is what routing them there asked for (confirmed then, in show mode).
  // Nobody is moved off a console they were on, so it asks for nothing here.
  if (viewRoutesToB(after) && viewRoutesToB(before) && before.peerHost !== "" && peer(before) !== peer(after)) {
    reasons.push(`console B moved (${before.peerHost} -> ${after.peerHost || "none"}) while devices are routed to it`);
  } else if (viewRoutesToB(after) && viewRoutesToB(before) && before.peerHost !== "" && nativePortMoved(before, after)) {
    reasons.push(`console B moved (${before.peerHost} native port ${nativePortChange(before, after)}) while devices are routed to it`);
  }
  if (reasons.length === 0) {
    return [];
  }
  if (turnedOn) {
    reasons.unshift("bridge turned on with a routing other than the one it last ran with");
  }
  const moved = opts.movedClients?.(before, after) ?? [];
  if (moved.length > 0) {
    reasons.push(`connected now and moving: ${moved.join(", ")}`);
  }
  return reasons;
}

/** A "console A/B moved" reason that is the native port only (bridgeRoutingChangesNeedingConfirm). */
const NATIVE_PORT_MOVE = /^console [AB] moved \(\S+ native port \d+ -> \d+(?:: [^)]*)?\)/;
/** One of them where the native bridge was off before: it is being turned back on at another port. */
const isNativeBackOn = (reason: string): boolean => NATIVE_PORT_MOVE.test(reason) && reason.includes(`: ${NATIVE_BACK_ON})`);

/**
 * The whole-config route (PUT) refusing, in show mode, a change that moves bridged devices to
 * another console: that route has no `confirm`; the bridge routes and tools do.
 */
export class WingBridgeShowModeGateError extends WingShowModeGateError {
  constructor(reasons: string[]) {
    const shown = shownReasons(reasons);
    // Turning the bridge on is what is refused then: the Bridge tab confirms it, as any other.
    const turnedOn = reasons.some((r) => r.startsWith("bridge turned on"));
    super(
      reasons.some((r) => r.startsWith("console A moved") && !NATIVE_PORT_MOVE.test(r)) && !turnedOn
        ? // The bridge routes and tools cannot change console A's address: pointing there would be a dead end.
          `Show mode is on and console A's address is changing while bridged devices are routed to it (${shown}). ` +
            "Turn show mode off or the bridge off to move console A, then turn it back on."
        : reasons.some(isNativeBackOn) && !turnedOn && !reasons.some((r) => NATIVE_PORT_MOVE.test(r) && !isNativeBackOn(r))
          ? // The native bridge back on at another port: turning the bridge off and on would be refused
            // again (another routing than it last ran with), so the way is the Bridge tab's confirm.
            `Show mode is on and the native bridge is being turned back on at another port than the one bridged tablets last used (${shown}). ` +
            "Turn it on through the Bridge tab or the wing_bridge_* tools with confirm: true, not the plugin config."
          : reasons.some((r) => NATIVE_PORT_MOVE.test(r)) && !turnedOn
          ? // Nor the consoles' native port (meterTcpPort): the same dead end.
            `Show mode is on and the consoles' native port is changing while bridged tablets are routed to them (${shown}). ` +
            "Turn show mode off or the bridge off to change it, then turn it back on."
          : `Show mode is on and this config change moves bridged devices to another console (${shown}). ` +
            "Change it through the Bridge tab or the wing_bridge_* tools with confirm: true, not the plugin config.",
      reasons,
    );
  }
}

// ---------------------------------------------------------------------------------------------
// The registry.

export type ConfigGateId = "sync" | "bridge-routing";

/** A config change as the gates see it: the config in force (null before the first one) and the one to save. */
export interface ConfigChange {
  readonly previous: WingConfig | null;
  readonly next: WingConfig;
}

/** What a gate may read besides the two configs. Thunks: a gate calls one only once a reason is possible. */
export interface ConfigGateSources {
  /** The running bridge's routing state (WingBridge.routingGate). */
  readonly bridgeRouting: () => BridgeRoutingGateOptions;
}

/** One show-mode gate on saved config changes. */
export interface ConfigGate {
  readonly id: ConfigGateId;
  /**
   * What the gate reads of a config, by value: with these the same before and after two changes,
   * the gate finds the same for both (the running bridge aside). A reason names an effect, not all
   * that decides it ("console B moved" holds the same with more devices routed to B).
   */
  inputs(config: WingConfig): unknown;
  /** What `change` would newly do live. [] without touching `sources` when nothing can. */
  reasons(change: ConfigChange, sources: ConfigGateSources): string[];
  /** Its refusal on the whole-config route (PUT), which has no confirm. */
  refusal(reasons: string[]): WingShowModeGateError;
}

const SYNC_GATE: ConfigGate = Object.freeze({
  id: "sync",
  inputs: (config: WingConfig): unknown => ({ consoleA: consoleAAddress(config), sync: config.sync ?? null }),
  reasons({ previous, next }: ConfigChange): string[] {
    if (!next.sync) {
      return [];
    }
    // Console A replaced (its host or OSC port, both of which this gate reads) while sync stays on:
    // neither console is known to match the other any more.
    return syncChangesNeedingConfirm(previous?.sync, next.sync, previous ? { before: previous, after: next } : undefined);
  },
  refusal: (reasons: string[]): WingShowModeGateError => new WingSyncShowModeGateError(reasons),
});

const BRIDGE_ROUTING_GATE: ConfigGate = Object.freeze({
  id: "bridge-routing",
  inputs: (config: WingConfig): unknown => ({
    consoleA: consoleAAddress(config),
    bridgeEnabled: config.bridgeEnabled,
    routing: routingViewOfConfig(config),
    // While it is off, turning it on is compared with the routing it last ran with.
    lastRan: config.bridgeEnabled ? null : parseRoutingView(config.bridgeLastActiveRouting),
    // While the native bridge is off, turning it on is compared with the port it last ran with.
    lastNativePort: config.bridgeEnabled && config.bridgeNative ? null : (recordedNativePort(config) ?? null),
  }),
  reasons: ({ previous, next }: ConfigChange, sources: ConfigGateSources): string[] => bridgeRoutingChangesNeedingConfirm(previous, next, sources.bridgeRouting),
  refusal: (reasons: string[]): WingShowModeGateError => new WingBridgeShowModeGateError(reasons),
});

/**
 * Every gate, in order: sync's reasons come first in a combined refusal (a sync change that also
 * moves console B under bridged devices), and on the generic route sync's refusal wins. Exported for
 * the registry test (wing-show-mode-registry.test.ts) only: the paths reach the gates through
 * clearConfigChange() and assertConfigChangeAllowed().
 */
export const CONFIG_GATES: readonly ConfigGate[] = Object.freeze([SYNC_GATE, BRIDGE_ROUTING_GATE]);

/**
 * Show mode applies when it is on before or after the change: turning it on in the same save does not
 * slip through. Exported for the registry test only, like CONFIG_GATES.
 */
export function showModeApplies({ previous, next }: ConfigChange): boolean {
  return previous?.showMode === true || next.showMode;
}

// ---------------------------------------------------------------------------------------------
// The clearance.

declare const clearanceBrand: unique symbol;

/**
 * Proof that every gate was evaluated for one change, a patch over the config in force: nothing was
 * found, show mode was off, or the operator confirmed. Only clearConfigChange() makes one, and the
 * plugin spends it on the save it comes with (assertConfigChangeAllowed). What it was issued for is
 * kept here, copied when it was issued: an object cast to this type is not one, and what the caller
 * does with its own objects afterwards does not change what it clears.
 */
export interface ShowModeClearance {
  readonly [clearanceBrand]: true;
  /** The operator confirmed (`confirm: true`): the gates were not evaluated. */
  readonly confirmed: boolean;
}

/** A change as a confirmable path makes it: a patch over the config in force. */
export interface ConfigPatchChange {
  /** The config in force (ctx.getConfig()). */
  readonly previous: WingConfig;
  /** The fields handed to ctx.updateConfig(), as they apply over `previous`. */
  readonly patch: Partial<WingConfig>;
}

/** What a clearance was issued for (copies), and how its path refuses. */
interface ClearedChange extends ConfigPatchChange {
  readonly confirmed: boolean;
  /** The path's own refusal (403 on a route), for a change that turns out not to be this one. */
  readonly refuse: (reasons: string[]) => WingConfirmRequiredError;
}

// One registry per instance of this module: the plugin, the bridge and the sync paths must load the
// same one. A clearance issued by another instance (the module graph loaded twice: a bundle that
// inlines it twice, or a CommonJS require next to an ESM import, as mocha gives a test file's static
// imports and its dynamic import()) is unknown here: its save meets the generic route's gates and is
// refused as unchecked (fail closed). The server runs one ESM graph.
const issued = new WeakMap<object, ClearedChange>();

/**
 * Whether `value` is a clearance clearConfigChange() issued that no save has spent yet. Spends
 * nothing. Test-only (the registry test): the plugin checks a clearance with
 * assertConfigChangeAllowed(), which spends it.
 */
export function isShowModeClearance(value: unknown): value is ShowModeClearance {
  return typeof value === "object" && value !== null && issued.has(value);
}

/** The change `value` was issued for, taken out of the registry: a clearance serves one save. */
function spend(value: unknown): ClearedChange | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const cleared = issued.get(value);
  issued.delete(value);
  return cleared;
}

/** Every gate's reasons for `change`, in registry order. */
function reasonsOf(change: ConfigChange, sources: ConfigGateSources): string[] {
  return CONFIG_GATES.flatMap((gate) => gate.reasons(change, sources));
}

/**
 * `patch` laid over `previous`, as the gates see it. Not parsed: the plugin's save gates the parsed
 * config, but also keeps or drops `sync` by rules of its own (saveInQueue), so a parse here would not
 * provably be the config the plugin gates either; and sameForTheGates compares the same unparsed
 * merges, so a clearance and its later check read alike. The patches the confirmable paths send are
 * parsed already (a sync section), so the two agree in practice.
 */
function changeOf({ previous, patch }: ConfigPatchChange): ConfigChange {
  return { previous, next: { ...previous, ...patch } };
}

/**
 * What every gate reads of `config` (ConfigGate.inputs), and show mode: the same for two configs,
 * every gate finds the same in a change from either (the running bridge aside).
 */
function gateInputs(config: WingConfig): unknown {
  return { showMode: config.showMode, gates: CONFIG_GATES.map((gate) => gate.inputs(config)) };
}

/**
 * Whether `patch` over `previous` (the config in force) is, for every gate, the change `confirmed`
 * was: what the gates read the same before it and after it. Then they find what was confirmed.
 */
function sameForTheGates(confirmed: ConfigPatchChange, previous: WingConfig | null, patch: Partial<WingConfig>): boolean {
  if (previous === null) {
    return false;
  }
  return (
    isDeepStrictEqual(gateInputs(confirmed.previous), gateInputs(previous)) &&
    isDeepStrictEqual(gateInputs({ ...confirmed.previous, ...confirmed.patch }), gateInputs({ ...previous, ...patch }))
  );
}

/**
 * A change confirmed with `confirm: true` that is another one for the gates by the time it applies: a
 * save landing first changed what they read (console A or B, sync, the bridge's routing, show mode),
 * so what the operator confirmed is not what it does (show mode on). Refused with every reason it has
 * now, for the operator to review (403 with the reasons on a route).
 */
export class WingConfigChangedMeanwhileError extends WingConfirmRequiredError {
  constructor(reasons: string[]) {
    super(
      `Show mode is on and the settings this change depends on (console addresses, sync, bridge routing, show mode) changed after it was confirmed: what it does now (${shownReasons(reasons)}) needs a new confirmation. ` +
        "Review it with the operator against the current settings, then send it again with confirm: true.",
      reasons,
    );
  }
}

/**
 * The Config tab's PATCH (/api/plugins/wing/config) refusing, in show mode, a change a gate finds
 * something in (console A moved under sync, sync or the bridge's routing changed): 403 with the
 * reasons, sent again with confirm: true once the operator has said yes, as the Sync and Bridge routes.
 */
export class WingConfigPatchConfirmRequiredError extends WingConfirmRequiredError {
  constructor(reasons: string[]) {
    super(
      `Show mode is on and this config change acts on a running show (${shownReasons(reasons)}). Confirm with the operator, then send it again with confirm: true.`,
      reasons,
    );
  }
}

/**
 * The confirmable paths' gate on `patch` laid over `previous`, the config in force: evaluates every
 * gate, in order, and throws `refuse(reasons)` when show mode applies, something was found and
 * `confirm` is not exactly true. Otherwise returns the clearance to hand to ctx.updateConfig() with
 * that patch.
 */
export function clearConfigChange(
  change: ConfigPatchChange,
  sources: ConfigGateSources,
  opts: { readonly confirm: boolean | undefined; readonly refuse: (reasons: string[]) => WingConfirmRequiredError },
): ShowModeClearance {
  const confirmed = opts.confirm === true;
  const gated = changeOf(change);
  if (showModeApplies(gated) && !confirmed) {
    const reasons = reasonsOf(gated, sources);
    if (reasons.length > 0) {
      throw opts.refuse(reasons);
    }
  }
  // The one place a clearance is made.
  const clearance = Object.freeze({ confirmed }) as unknown as ShowModeClearance;
  issued.set(clearance, Object.freeze({ previous: structuredClone(change.previous), patch: structuredClone(change.patch), confirmed, refuse: opts.refuse }));
  return clearance;
}

/**
 * The plugin's gate, run in its save queue on the change it applies: `change.previous` is the config
 * in force at that moment, `change.next` the config about to be saved.
 * - With a clearance (spent here, whatever comes of it), `cleared.patch` is the patch the plugin laid
 *   over `change.previous`. Issued for that patch over that config (both compared by value): nothing
 *   left to check. Otherwise a save landed in between (show mode turned on, sync or the routing
 *   changed under it), or the clearance came with another patch. After `confirm: true`, a change that
 *   is the same for every gate (what they read, ConfigGate.inputs, the same before and after it as
 *   for the change confirmed: only an unrelated setting landed) passes, evaluating nothing. Otherwise,
 *   when show mode applies, every gate runs on the change applied and what they find refuses it: with
 *   the path's own error, or after `confirm: true` with WingConfigChangedMeanwhileError.
 * - Without one (the whole-config PUT, other updateConfig() callers) no confirm exists: when show
 *   mode applies, the first gate that finds something refuses with its own error.
 */
export function assertConfigChangeAllowed(
  change: ConfigChange,
  sources: ConfigGateSources,
  cleared?: { readonly clearance: ShowModeClearance | undefined; readonly patch: Partial<WingConfig> },
): void {
  const issuedFor = spend(cleared?.clearance);
  if (issuedFor !== undefined && isDeepStrictEqual(issuedFor.previous, change.previous) && isDeepStrictEqual(issuedFor.patch, cleared?.patch)) {
    return;
  }
  if (!showModeApplies(change)) {
    return;
  }
  if (issuedFor !== undefined) {
    if (issuedFor.confirmed && sameForTheGates(issuedFor, change.previous, cleared?.patch ?? {})) {
      return;
    }
    const reasons = reasonsOf(change, sources);
    if (reasons.length === 0) {
      return;
    }
    throw issuedFor.confirmed ? new WingConfigChangedMeanwhileError(reasons) : issuedFor.refuse(reasons);
  }
  for (const gate of CONFIG_GATES) {
    const reasons = gate.reasons(change, sources);
    if (reasons.length > 0) {
      throw gate.refusal(reasons);
    }
  }
}
