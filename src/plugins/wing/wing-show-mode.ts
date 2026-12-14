// Show mode's config gates: what a saved config change would newly do live between the consoles,
// for every path that saves one. Two gates, in one registry (CONFIG_GATES): sync (one console starts
// following the other) and the bridge's routing (devices move to another console).
//
// - The confirmable paths (the sync and bridge tools and their dashboard routes) evaluate every gate
//   with clearConfigChange(): refused with their own WingConfirmRequiredError (403 on a route), or a
//   ShowModeClearance comes back, which they hand to ctx.updateConfig().
// - Everything else (the generic config route, other updateConfig callers) meets
//   assertConfigChangeAllowed() inside the plugin's setConfig(): no confirm exists there, so the
//   first gate that finds something refuses with its WingShowModeGateError (400).
//
// Values are imported only from modules below the plugin (wing-errors, wing-config, wing-sync,
// wing-bridge-identity): wing-bridge.ts, wing-sync-ops.ts and wing-plugin.ts import this file.

import { normalizeMac } from "./wing-bridge-identity.js";
import { defaultSyncConfig, type BridgeConsole, type BridgeProfile, type WingConfig, type WingSyncConfig } from "./wing-config.js";
import { shownReasons, WingShowModeGateError, type WingConfirmRequiredError } from "./wing-errors.js";
import { listSyncedStrips } from "./wing-sync.js";

// ---------------------------------------------------------------------------------------------
// The sync gate's reasons.

const peerAddress = (sync: WingSyncConfig): string => `${sync.peerHost.toLowerCase()}:${sync.peerOscPort}`;

/**
 * What going from `previous` to `next` would newly carry between the consoles, live: sync turned
 * on, master, global direction or peer console (host or port) changed while on, a strip that starts
 * syncing (or maps to another strip of B), a strip gaining an edge or any scope (processing and
 * cosmetic ones too: a scope gained on a running strip rewrites that section of the other console
 * at the next move), or, with `hosts`, console A replaced (its host changed) while sync stays on.
 * Empty when the change only narrows sync (or leaves it off). In show mode each of these needs
 * `confirm: true`.
 */
export function syncChangesNeedingConfirm(
  previous: WingSyncConfig | null | undefined,
  next: WingSyncConfig,
  hosts?: { before: string; after: string },
): string[] {
  if (!next.enabled) return [];
  const before = previous ?? defaultSyncConfig();
  const reasons: string[] = [];
  if (!before.enabled) reasons.push("turns sync on");
  else {
    if (hosts && hosts.before.trim().toLowerCase() !== hosts.after.trim().toLowerCase()) reasons.push("console A host changed");
    if (before.master !== next.master) reasons.push(`master ${before.master} -> ${next.master}`);
    if (before.direction !== next.direction) reasons.push(`direction ${before.direction} -> ${next.direction}`);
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
    if (edges.length > 0) reasons.push(`${label} gains ${edges.join(", ")}`);
    const scopes = s.scopes.filter((sc) => !was.scopes.includes(sc));
    if (scopes.length > 0) reasons.push(`${label} gains ${scopes.join(", ")}`);
  }
  return reasons;
}

/**
 * The generic plugin config route (PUT /api/plugins/wing/config) refusing, in show mode, a change
 * that makes one console follow the other live: that route has no `confirm`; the sync route does.
 */
export class WingSyncShowModeGateError extends WingShowModeGateError {
  constructor(reasons: string[]) {
    const shown = shownReasons(reasons);
    const hostOnly = reasons.every((r) => r === "console A host changed");
    super(
      `Show mode is on and this config change makes one console follow the other live (${shown}). ` +
        (hostOnly
          ? "Turn sync off (Sync tab, or PUT /api/plugins/wing/sync/config with enabled: false) or show mode off before changing console A's host."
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
  defaultConsole: BridgeConsole;
  profiles: Pick<BridgeProfile, "id" | "name" | "match" | "console">[];
  peerHost: string;
  peerOscPort: number;
}

export function routingViewOfConfig(config: WingConfig): BridgeRoutingView {
  return {
    host: config.host.trim().toLowerCase(),
    defaultConsole: config.bridgeDefaultConsole,
    profiles: config.bridgeProfiles.map(({ id, name, match, console }) => ({ id, name, match, console })),
    peerHost: config.sync?.peerHost.toLowerCase() ?? "",
    peerOscPort: config.sync?.peerOscPort ?? 2223,
  };
}

function viewRoutesToB(view: BridgeRoutingView): boolean {
  return view.defaultConsole === "B" || view.profiles.some((p) => p.console === "B");
}

function viewRoutesToA(view: BridgeRoutingView): boolean {
  return view.defaultConsole === "A" || view.profiles.some((p) => p.console === "A");
}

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
 * - console A's address while devices are routed to it, console B's while devices are routed to it;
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
  if (!previous || !next.bridgeEnabled) return [];
  // Read from the running bridge only when it matters (a check that refuses nothing touches nothing).
  const opts = typeof gate === "function" ? gate() : gate;
  const before = previous.bridgeEnabled ? routingViewOfConfig(previous) : (opts.lastActive ?? null);
  if (!before) return [];
  const after = routingViewOfConfig(next);
  const reasons: string[] = [];
  const turnedOn = !previous.bridgeEnabled;
  const twoConsoles = viewRoutesToB(before) || viewRoutesToB(after);
  if (twoConsoles) {
    if (before.defaultConsole !== after.defaultConsole) reasons.push(`default console ${before.defaultConsole} -> ${after.defaultConsole}`);
    const was = new Map(before.profiles.map((p) => [p.id, p]));
    const now = new Map(after.profiles.map((p) => [p.id, p]));
    for (const profile of after.profiles) {
      const old = was.get(profile.id);
      if (!old) {
        reasons.push(`new profile "${profile.name}" on console ${profile.console}`);
        continue;
      }
      if (old.console !== profile.console) reasons.push(`profile "${profile.name}" console ${old.console} -> ${profile.console}`);
      if (matchKey(old.match) !== matchKey(profile.match)) reasons.push(`profile "${profile.name}" now matches other devices (console ${profile.console})`);
    }
    for (const profile of before.profiles) {
      if (!now.has(profile.id)) reasons.push(`profile "${profile.name}" removed: its devices go from console ${profile.console} to another profile's or ${after.defaultConsole}`);
    }
    const order = (v: BridgeRoutingView) => v.profiles.filter((p) => was.has(p.id) && now.has(p.id)).map((p) => p.id).join("\u0000");
    if (order(before) !== order(after)) reasons.push("profiles reordered: a tie between equally specific profiles may now go the other way");
  }
  if (before.host && before.host !== after.host && viewRoutesToA(before) && viewRoutesToA(after)) {
    reasons.push(`console A moved (${before.host} -> ${after.host || "none"}) while devices are routed to it`);
  }
  const peer = (v: BridgeRoutingView) => `${v.peerHost}:${v.peerOscPort}`;
  if (viewRoutesToB(after) && viewRoutesToB(before) && before.peerHost !== "" && peer(before) !== peer(after)) {
    reasons.push(`console B moved (${before.peerHost} -> ${after.peerHost || "none"}) while devices are routed to it`);
  }
  if (reasons.length === 0) return [];
  if (turnedOn) reasons.unshift("bridge turned on with a routing other than the one it last ran with");
  const moved = opts.movedClients?.(before, after) ?? [];
  if (moved.length > 0) reasons.push(`connected now and moving: ${moved.join(", ")}`);
  return reasons;
}

/**
 * The generic plugin config route refusing, in show mode, a change that moves bridged devices to
 * another console: that route has no `confirm`; the bridge routes and tools do.
 */
export class WingBridgeShowModeGateError extends WingShowModeGateError {
  constructor(reasons: string[]) {
    const shown = shownReasons(reasons);
    super(
      reasons.some((r) => r.startsWith("console A moved"))
        ? // The bridge routes and tools cannot change console A's address: pointing there would be a dead end.
          `Show mode is on and console A's address is changing while bridged devices are routed to it (${shown}). ` +
            "Turn show mode off or the bridge off to move console A, then turn it back on."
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
  /** What `change` would newly do live. [] without touching `sources` when nothing can. */
  reasons(change: ConfigChange, sources: ConfigGateSources): string[];
  /** Its refusal on the generic config route, which has no confirm. */
  refusal(reasons: string[]): WingShowModeGateError;
}

const SYNC_GATE: ConfigGate = Object.freeze({
  id: "sync",
  reasons({ previous, next }: ConfigChange): string[] {
    if (!next.sync) return [];
    // Console A replaced while sync stays on: neither console is known to match the other any more.
    const hostChanged = previous !== null && previous.host.trim().toLowerCase() !== next.host.trim().toLowerCase();
    return syncChangesNeedingConfirm(previous?.sync, next.sync, hostChanged && previous ? { before: previous.host, after: next.host } : undefined);
  },
  refusal: (reasons: string[]): WingShowModeGateError => new WingSyncShowModeGateError(reasons),
});

const BRIDGE_ROUTING_GATE: ConfigGate = Object.freeze({
  id: "bridge-routing",
  reasons: ({ previous, next }: ConfigChange, sources: ConfigGateSources): string[] => bridgeRoutingChangesNeedingConfirm(previous, next, sources.bridgeRouting),
  refusal: (reasons: string[]): WingShowModeGateError => new WingBridgeShowModeGateError(reasons),
});

/**
 * Every gate, in order: sync's reasons come first in a combined refusal (a sync change that also
 * moves console B under bridged devices), and on the generic route sync's refusal wins.
 */
export const CONFIG_GATES: readonly ConfigGate[] = Object.freeze([SYNC_GATE, BRIDGE_ROUTING_GATE]);

/** Show mode applies when it is on before or after the change: turning it on in the same save does not slip through. */
export function showModeApplies({ previous, next }: ConfigChange): boolean {
  return previous?.showMode === true || next.showMode;
}

// ---------------------------------------------------------------------------------------------
// The clearance.

declare const clearanceBrand: unique symbol;

/**
 * Proof that every gate was evaluated for one config change: nothing was found, show mode was off,
 * or the operator confirmed. Only clearConfigChange() makes one; isShowModeClearance() is the only
 * check, and it knows the ones issued (an object cast to this type is not one).
 */
export interface ShowModeClearance {
  readonly [clearanceBrand]: true;
  /** The operator confirmed (`confirm: true`): the gates were not evaluated. */
  readonly confirmed: boolean;
}

const issued = new WeakSet<object>();

export function isShowModeClearance(value: unknown): value is ShowModeClearance {
  return typeof value === "object" && value !== null && issued.has(value);
}

/**
 * The confirmable paths' gate: evaluates every gate for `change`, in order, and throws
 * `refuse(reasons)` when show mode applies, something was found and `confirm` is not exactly true.
 * Otherwise returns the clearance to pass to ctx.updateConfig().
 */
export function clearConfigChange(
  change: ConfigChange,
  sources: ConfigGateSources,
  opts: { readonly confirm: boolean | undefined; readonly refuse: (reasons: string[]) => WingConfirmRequiredError },
): ShowModeClearance {
  const confirmed = opts.confirm === true;
  if (showModeApplies(change) && !confirmed) {
    const reasons = CONFIG_GATES.flatMap((gate) => gate.reasons(change, sources));
    if (reasons.length > 0) throw opts.refuse(reasons);
  }
  // The one place a clearance is made.
  const clearance = Object.freeze({ confirmed }) as unknown as ShowModeClearance;
  issued.add(clearance);
  return clearance;
}

const NONE_CHECKED: ReadonlySet<ConfigGateId> = new Set();

/**
 * The generic route's gate (no confirm exists there): when show mode applies, the first gate that
 * finds something refuses with its own error. `checked`: gates the caller already applied.
 */
export function assertConfigChangeAllowed(change: ConfigChange, sources: ConfigGateSources, checked: ReadonlySet<ConfigGateId> = NONE_CHECKED): void {
  if (!showModeApplies(change)) return;
  for (const gate of CONFIG_GATES) {
    if (checked.has(gate.id)) continue;
    const reasons = gate.reasons(change, sources);
    if (reasons.length > 0) throw gate.refusal(reasons);
  }
}
