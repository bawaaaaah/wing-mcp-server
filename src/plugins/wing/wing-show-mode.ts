// Show mode's config gates: what a saved config change would newly do live between the consoles,
// for every path that saves one. Four gates, in one registry (CONFIG_GATES): sync (one console starts
// following the other), the bridge's routing (devices move to another console, or are cut off),
// what bridged apps may change (more of the console becomes read-only for them) and the web origins
// the native bridge lets in (fewer).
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
// What each gate finds, and its refusal, is in show-mode/: sync-gate.ts, bridge-routing-gate.ts,
// bridge-rights-gate.ts, bridge-origins-gate.ts, and bridge-record.ts for what the bridge last ran with. Here: the registry, and
// the clearance. What other modules use of show-mode/ is exported from here.
//
// Values are imported (here and in show-mode/) only from modules below the plugin (wing-errors,
// wing-config, wing-sync, wing-console-address, wing-bridge-identity, wing-bridge-safes):
// wing-bridge.ts, wing-sync-ops.ts and wing-plugin.ts import this file.

import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { AskedAgain, ChangeAsks, Confirmation, MovingDevices, ToldAsk } from "#shared/change-asks.js";
import { CONFIRMED_ASKS } from "../../core/confirmed-asks.js";
import type { WingConfig } from "./wing-config.js";
import { shownReasons, WingConfirmRequiredError, type WingShowModeGateError } from "./wing-errors.js";
import {
  BRIDGE_LISTENERS,
  DISCOVERY_PORT,
  lastRoutingOf,
  listenersRun,
  lostParts,
  NATIVE_PORT,
  parseRoutingView,
  recordedConsoleA,
  recordedPort,
  recordedRights,
  recordedSettings,
  rightsOf,
  routingViewOfConfig,
  unreadableRecord,
} from "./show-mode/bridge-record.js";
import { bridgeOriginsChangesNeedingConfirm, WingBridgeOriginsShowModeGateError } from "./show-mode/bridge-origins-gate.js";
import { bridgeRightsChangesNeedingConfirm, WingBridgeRightsShowModeGateError } from "./show-mode/bridge-rights-gate.js";
import { bridgeRoutingChangesNeedingConfirm, devicesRerouted, turnedOffUnderDevices, WingBridgeShowModeGateError, type BridgeRoutingGateOptions } from "./show-mode/bridge-routing-gate.js";
import { consoleAAddress } from "./show-mode/console-a.js";
import { beyondTold, confirmedDevicesNote, counted, saysNoMore, textsOf, toldOf, type ConnectedDevices, type GateReason } from "./show-mode/gate-reason.js";
import { syncChangesNeedingConfirm, WingSyncShowModeGateError } from "./show-mode/sync-gate.js";

export { lastActiveRoutingFor, parseRoutingView, routingViewOfConfig, type BridgeRoutingView } from "./show-mode/bridge-record.js";
export { bridgeOriginsChangesNeedingConfirm, WingBridgeOriginsShowModeGateError } from "./show-mode/bridge-origins-gate.js";
export { bridgeRightsChangesNeedingConfirm, WingBridgeRightsShowModeGateError } from "./show-mode/bridge-rights-gate.js";
export { bridgeRoutingChangesNeedingConfirm, WingBridgeShowModeGateError, type BridgeRoutingGateOptions } from "./show-mode/bridge-routing-gate.js";
export { bridgeChangeEffect, confirmedDevicesNote, onlyListenerSettings, type ConnectedDevices, type GateReason } from "./show-mode/gate-reason.js";
export { syncChangesNeedingConfirm, WingSyncShowModeGateError } from "./show-mode/sync-gate.js";

// ---------------------------------------------------------------------------------------------
// The registry.

export type ConfigGateId = "sync" | "bridge-routing" | "bridge-rights" | "bridge-origins";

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
export interface ConfigGate<Id extends ConfigGateId = ConfigGateId> {
  readonly id: Id;
  /**
   * What the gate reads of a config, by value: with these the same before and after two changes,
   * the gate finds the same for both (the running bridge aside). A reason names an effect, not all
   * that decides it ("console B moved" holds the same with more devices routed to B).
   */
  inputs(config: WingConfig): unknown;
  /** What `change` would newly do live. [] without touching `sources` when nothing can. */
  reasons(change: ConfigChange, sources: ConfigGateSources): GateReason[];
  /**
   * Those of `reasons` that depend on who is connected at that moment, not on the configs alone: read
   * again when the change applies. Absent: none do.
   */
  liveReasons?(change: ConfigChange, sources: ConfigGateSources): GateReason[];
  /** Its refusal on the whole-config route (PUT), which has no confirm. */
  refusal(reasons: readonly GateReason[]): WingShowModeGateError;
}

const SYNC_GATE: ConfigGate<"sync"> = Object.freeze({
  id: "sync",
  inputs: (config: WingConfig): unknown => ({ consoleA: consoleAAddress(config), sync: config.sync ?? null }),
  reasons({ previous, next }: ConfigChange): GateReason[] {
    if (!next.sync) {
      return [];
    }
    // Console A replaced (its host or OSC port, both of which this gate reads) while sync stays on:
    // neither console is known to match the other any more.
    return syncChangesNeedingConfirm(previous?.sync, next.sync, previous ? { before: previous, after: next } : undefined);
  },
  refusal: (reasons: readonly GateReason[]): WingShowModeGateError => new WingSyncShowModeGateError(reasons),
});

const BRIDGE_ROUTING_GATE: ConfigGate<"bridge-routing"> = Object.freeze({
  id: "bridge-routing",
  inputs: (config: WingConfig): unknown => ({
    consoleA: consoleAAddress(config),
    bridgeEnabled: config.bridgeEnabled,
    routing: routingViewOfConfig(config),
    // While it is off, turning it on is compared with the routing it last ran with.
    // What of its last run is lost, which is asked for as such.
    lost: lostParts(config),
    lastRan: config.bridgeEnabled ? null : { routing: parseRoutingView(config.bridgeLastActiveRouting), unreadable: unreadableRecord(config) },
    // While none of its listeners runs, turning one on is compared with where devices went when one last did.
    lastRouting: listenersRun(config) ? null : (lastRoutingOf(config) ?? null),
    // While the native bridge is off, turning it on is compared with the port it last ran with.
    lastNativePort: config.bridgeEnabled && NATIVE_PORT.inUse(config) !== undefined ? null : (recordedPort(config, NATIVE_PORT) ?? null),
    lastDiscoveryPort: config.bridgeEnabled && DISCOVERY_PORT.inUse(config) !== undefined ? null : (recordedPort(config, DISCOVERY_PORT) ?? null),
    // Each listener's console A and own settings: those it runs with, or last ran with.
    listeners: BRIDGE_LISTENERS.map((listener) => ({
      running: config.bridgeEnabled && listener.on(config),
      consoleA: recordedConsoleA(config, listener) ?? null,
      settings: recordedSettings(config, listener) ?? null,
    })),
  }),
  reasons: ({ previous, next }: ConfigChange, sources: ConfigGateSources): GateReason[] => bridgeRoutingChangesNeedingConfirm(previous, next, sources.bridgeRouting),
  liveReasons: ({ previous, next }: ConfigChange, sources: ConfigGateSources): GateReason[] =>
    previous ? turnedOffUnderDevices(previous, next, () => sources.bridgeRouting().connected?.() ?? { osc: 0, native: 0 }) : [],
  refusal: (reasons: readonly GateReason[]): WingShowModeGateError => new WingBridgeShowModeGateError(reasons),
});

const rightsReasons = ({ previous, next }: ConfigChange, sources: ConfigGateSources): GateReason[] =>
  bridgeRightsChangesNeedingConfirm(previous, next, () => sources.bridgeRouting().identities?.() ?? []);

const BRIDGE_RIGHTS_GATE: ConfigGate<"bridge-rights"> = Object.freeze({
  id: "bridge-rights",
  // The strips marked for everyone among them: what a profile takes away depends on them (one that applies them again).
  inputs: (config: WingConfig): unknown => ({ bridgeEnabled: config.bridgeEnabled, lost: lostParts(config), was: recordedRights(config) ?? null, now: rightsOf(config) }),
  reasons: rightsReasons,
  // A device connected since, which the change restricts. Nothing else is new: the configs are the ones it was cleared for.
  liveReasons: rightsReasons,
  refusal: (reasons: readonly GateReason[]): WingShowModeGateError => new WingBridgeRightsShowModeGateError(reasons),
});

const originsReasons = ({ previous, next }: ConfigChange, sources: ConfigGateSources): GateReason[] =>
  bridgeOriginsChangesNeedingConfirm(previous, next, () => sources.bridgeRouting().origins?.() ?? []);

const BRIDGE_ORIGINS_GATE: ConfigGate<"bridge-origins"> = Object.freeze({
  id: "bridge-origins",
  // The list says nothing while no native app is served.
  inputs: (config: WingConfig): unknown => (config.bridgeEnabled && config.bridgeNative ? { origins: config.bridgeAllowedOrigins } : null),
  reasons: originsReasons,
  // An app connected since, from an origin the change takes away.
  liveReasons: originsReasons,
  refusal: (reasons: readonly GateReason[]): WingShowModeGateError => new WingBridgeOriginsShowModeGateError(reasons),
});

/** Every gate by its id: an id without its gate does not compile. */
const GATES = { sync: SYNC_GATE, "bridge-routing": BRIDGE_ROUTING_GATE, "bridge-rights": BRIDGE_RIGHTS_GATE, "bridge-origins": BRIDGE_ORIGINS_GATE } as const satisfies { [K in ConfigGateId]: ConfigGate<K> };

/**
 * Every gate, in order: sync's reasons come first in a combined refusal (a sync change that also
 * moves console B under bridged devices), and on the generic route sync's refusal wins. Exported for
 * the registry test (wing-show-mode-registry.test.ts) only: the paths reach the gates through
 * clearConfigChange() and assertConfigChangeAllowed().
 */
export const CONFIG_GATES: readonly ConfigGate[] = Object.freeze(Object.values(GATES));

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

/**
 * How a change is made, in the body of the routes that take it beside the change itself: `dryRun`, only looked
 * at (a boolean, or it is refused: "true" read as false would save what the client asked to look at), and what
 * the operator's yes was given for.
 */
export const HOW_SHAPE = { dryRun: z.boolean().optional(), confirmedDevices: z.number().int().min(0).optional(), confirmedAsks: CONFIRMED_ASKS };

/** The keys of a body that say how to make the change, not what to change: HOW_SHAPE's, and the yes itself. */
export const HOW_KEYS: ReadonlySet<string> = new Set(["confirm", ...Object.keys(HOW_SHAPE)]);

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
  readonly refuse: RefuseChange;
  /** How many devices the operator was told it cuts off (moreThanConfirmed). */
  readonly confirmedDevices: number | undefined;
  /** What the operator was told it does (beyondTold). */
  readonly confirmedAsks: readonly ToldAsk[] | undefined;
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

/**
 * `sources`, the running bridge asked for its view at most once: every gate of one check is given the same one. Not a
 * copy: what the view answers (`connected`, `movedClients`) is read each time a gate asks it. A check awaits nothing, so
 * nobody connects between two of them.
 */
function readOnce(sources: ConfigGateSources): ConfigGateSources {
  let read: BridgeRoutingGateOptions | undefined;
  return { bridgeRouting: () => (read ??= sources.bridgeRouting()) };
}

/** Every gate's reasons for `change`, in registry order. */
function reasonsOf(change: ConfigChange, sources: ConfigGateSources): GateReason[] {
  return CONFIG_GATES.flatMap((gate) => gate.reasons(change, sources));
}

/** A path's own refusal: the reasons in words, and typed, for one whose words depend on what they are. */
export type RefuseChange = (texts: string[], reasons: readonly GateReason[], devices?: number) => WingConfirmRequiredError;

/**
 * How many connected devices `change` cuts off, each once. One rule: a device whose connection is cut counts,
 * whether it then comes back or not, and wherever:
 * - those of each listener (OSC, native) the change stops or restarts, one restarting when what its key holds
 *   changed (wing-bridge-listeners.ts). Only the OSC bridge talks to console A's OSC port, only the native one to its
 *   native port. Discovery holds no connection: turned off or announcing something else, it cuts nobody off;
 * - those sent to the other console (all that `moving` counts), and those on console B when it moves: no listener
 *   restarts for either (devicesRerouted).
 * So `devices` is never less than `moving`. Undefined: the change does none of these, so there is no number to confirm.
 */
function devicesCutOff(change: ConfigChange, sources: ConfigGateSources, reasons: readonly GateReason[]): number | undefined {
  const cut = listenersCut(change);
  const rerouted = change.previous ? devicesRerouted(change.previous, change.next, sources.bridgeRouting) : undefined;
  if (cut.length === 0 && rerouted === undefined) {
    return undefined;
  }
  const connected = cut.length === 0 ? undefined : sources.bridgeRouting().connected?.();
  // Of a listener cut, at least those it is known to serve: how many it has may not be known (`connected` absent).
  const count = Object.keys(DEVICE_LISTENERS).reduce((devices, each) => {
    const kind = each as keyof ConnectedDevices;
    return devices + Math.max(cut.includes(kind) ? (connected?.[kind] ?? 0) : 0, rerouted?.[kind] ?? 0);
  }, 0);
  const { A, B } = movingOf(reasons) ?? { A: 0, B: 0 };
  return Math.max(count, A + B);
}

/** The listeners devices are connected to: every one ConnectedDevices counts them by, or this does not compile. */
const DEVICE_LISTENERS = { osc: true, native: true } as const satisfies Record<keyof ConnectedDevices, true>;

/** Those `change` stops or restarts. */
function listenersCut({ previous, next }: ConfigChange): (keyof ConnectedDevices)[] {
  if (!previous?.bridgeEnabled) {
    return [];
  }
  const portUsed = { osc: (config: WingConfig) => config.oscPort, native: (config: WingConfig) => config.meterTcpPort };
  return BRIDGE_LISTENERS.flatMap(({ kind, on, settings }) => {
    if (kind === "discovery" || !on(previous)) {
      return [];
    }
    const key = (config: WingConfig): unknown => [consoleAAddress(config).host, portUsed[kind](config), settings(config)];
    return next.bridgeEnabled && on(next) && isDeepStrictEqual(key(previous), key(next)) ? [] : [kind];
  });
}

/**
 * What a yes to `reasons` covers (toldOf), and, where the change cuts devices off, how many connected ones
 * (`devices`, devicesCutOff): a reason's words do not all say how many.
 */
function toldWith(reasons: readonly GateReason[], devices: number | undefined): ToldAsk[] {
  return [...toldOf(reasons), ...(devices ? [{ ask: "cut off", devices }] : [])];
}

/** `refusal`, made for `reasons` and `devices`, with what a yes to it is sent back with. `showMode`: whether show mode is what asks. */
function telling(refusal: WingConfirmRequiredError, reasons: readonly GateReason[], devices: number | undefined, showMode = true): WingConfirmRequiredError {
  return refusal.asking({ told: toldWith(reasons, devices), moving: movingOf(reasons), showMode });
}

/** The connected devices `reasons` say go to the other console. */
const movingOf = (reasons: readonly GateReason[]): MovingDevices | undefined => reasons.find((reason) => reason.kind === "moving")?.to;

/**
 * The refusal of a confirmed change that does more than the operator was told: it cuts off more devices
 * (`confirmedDevices`), or does something they were not told, or to more devices (`confirmedAsks`: another
 * client changed what it is laid over, devices connected), or the same from another state (AskedAgain). Asked again,
 * with what it does now. Null: no more than told, or not said what was. Show mode off, the number of devices alone counts:
 * an app that connected while the question was open is not cut off uncounted; what else the change does asks nobody then.
 */
function moreThanConfirmed(
  change: ConfigChange,
  sources: ConfigGateSources,
  { confirmedDevices, confirmedAsks, refuse }: Pick<Confirmation, "confirmedDevices" | "confirmedAsks"> & { readonly refuse: RefuseChange },
): WingConfirmRequiredError | null {
  const showMode = showModeApplies(change);
  if (confirmedDevices === undefined && (confirmedAsks === undefined || !showMode)) {
    return null;
  }
  const reasons = reasonsOf(change, sources);
  const devices = devicesCutOff(change, sources, reasons);
  const again = (code: NotAsConfirmed["code"], texts: string[]): WingConfirmRequiredError => {
    const asked = showMode ? { path: refuse(texts, reasons, devices).message, asks: confirmedAsks !== undefined } : null;
    return telling(new WingMoreThanConfirmedError(texts, { code, devices, asked }), reasons, devices, showMode);
  };
  if (devices !== undefined && confirmedDevices !== undefined && devices > confirmedDevices) {
    return again("more_than_confirmed", [...textsOf(reasons), `${counted(devices - confirmedDevices, "device")} more than when this was confirmed`]);
  }
  const told = toldWith(reasons, devices);
  if (confirmedAsks === undefined || !showMode || !beyondTold(told, confirmedAsks)) {
    return null;
  }
  return again(saysNoMore(told, confirmedAsks) ? "other_state" : "more_than_confirmed", textsOf(reasons));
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
  override readonly code = "changed_meanwhile" satisfies AskedAgain;

  constructor(reasons: string[], devices?: number) {
    super(
      `Show mode is on and the settings this change depends on (console addresses, sync, bridge routing and rights, show mode) changed after it was confirmed: what it does now (${shownReasons(reasons)}) needs a new confirmation. ` +
        `Review it with the operator against the current settings, then send it again with confirm: true.${confirmedDevicesNote(devices)}`,
      reasons,
      devices,
    );
  }
}

/** Why a WingMoreThanConfirmedError asks again, and in what words. */
interface NotAsConfirmed {
  readonly code: Exclude<AskedAgain, "changed_meanwhile">;
  /** How many connected devices it cuts off now. */
  readonly devices: number | undefined;
  /** What show mode asks; null: it is off, and the change asked again for the devices alone. */
  readonly asked: {
    /** The path's own refusal: what the change does, in its words, and how it is confirmed there. */
    readonly path: string;
    /** The yes came with what it was given for (`confirmedAsks`), so the next one may; else with a number of devices alone. */
    readonly asks: boolean;
  } | null;
}

/**
 * A change confirmed for what it was said to do (`confirmedAsks`, `confirmedDevices`) that does something else, or to more
 * connected devices, or the same from another state (`code`): the settings may have changed since, or a device
 * connected, or the list sent be another change's, which nothing tells apart here. Refused with every reason it has now,
 * in the words of the path it came by, whose advice is its own.
 */
export class WingMoreThanConfirmedError extends WingConfirmRequiredError {
  override readonly code: NotAsConfirmed["code"];

  constructor(reasons: string[], { code, devices, asked }: NotAsConfirmed) {
    const why =
      code === "other_state"
        ? "reads as what was confirmed, but the settings it starts from are no longer the ones it was confirmed over"
        : `does more than what was confirmed (${asked?.asks ? "something confirmedAsks does not list, or to" : "to"} more connected devices)`;
    super(
      asked
        ? `This change ${why}: it needs a new confirmation. ${asked.path}${asked.asks ? " Send this answer's told as confirmedAsks with it." : ""}`
        : `This change ${why}: what it does now (${shownReasons(reasons)}) needs a new confirmation. ` +
            `Review it with the operator, then send it again with confirm: true.${confirmedDevicesNote(devices)}`,
      reasons,
      devices,
    );
    this.code = code;
  }
}

/**
 * The Config tab's PATCH (/api/plugins/wing/config) refusing, in show mode, a change a gate finds
 * something in (console A moved under sync, sync or the bridge's routing changed): 403 with the
 * reasons, sent again with confirm: true once the operator has said yes, as the Sync and Bridge routes.
 */
export class WingConfigPatchConfirmRequiredError extends WingConfirmRequiredError {
  constructor(reasons: string[], devices?: number) {
    super(
      `Show mode is on and this config change acts on a running show (${shownReasons(reasons)}). Confirm with the operator, then send it again with confirm: true.${confirmedDevicesNote(devices)}`,
      reasons,
      devices,
    );
  }
}

/**
 * What every gate finds in `patch` laid over `previous`, for a dry run: the same whether show mode is on
 * or not (`showMode` says which), so that whoever asks before sending has everything a 403 would say,
 * even when what it read of show mode is out of date. Refuses nothing, clears nothing.
 */
export function changeAsks(change: ConfigPatchChange, running: ConfigGateSources): ChangeAsks {
  const sources = readOnce(running);
  const gated = changeOf(change);
  const reasons = reasonsOf(gated, sources);
  const devices = devicesCutOff(gated, sources, reasons);
  const moving = movingOf(reasons);
  return {
    showMode: showModeApplies(gated),
    reasons: textsOf(reasons),
    ...(devices === undefined ? {} : { devices }),
    ...(moving === undefined ? {} : { moving }),
    told: toldWith(reasons, devices),
  };
}

/**
 * The confirmable paths' gate on `patch` laid over `previous`, the config in force: evaluates every
 * gate, in order, and throws `refuse(reasons)` when show mode applies, something was found and
 * `confirm` is not exactly true, or, show mode on or off, when it does more than was confirmed (moreThanConfirmed). Otherwise returns the clearance to hand to ctx.updateConfig() with
 * that patch.
 */
export function clearConfigChange(
  change: ConfigPatchChange,
  running: ConfigGateSources,
  opts: Confirmation & { readonly refuse: RefuseChange },
): ShowModeClearance {
  const sources = readOnce(running);
  const confirmed = opts.confirm === true;
  const gated = changeOf(change);
  if (showModeApplies(gated) && !confirmed) {
    const reasons = reasonsOf(gated, sources);
    if (reasons.length > 0) {
      const devices = devicesCutOff(gated, sources, reasons);
      throw telling(opts.refuse(textsOf(reasons), reasons, devices), reasons, devices);
    }
  }
  const more = confirmed ? moreThanConfirmed(gated, sources, opts) : null;
  if (more) {
    throw more;
  }
  // The one place a clearance is made.
  const clearance = Object.freeze({ confirmed }) as unknown as ShowModeClearance;
  issued.set(clearance, Object.freeze({ previous: structuredClone(change.previous), patch: structuredClone(change.patch), confirmed, refuse: opts.refuse, confirmedDevices: opts.confirmedDevices, confirmedAsks: opts.confirmedAsks && structuredClone(opts.confirmedAsks) }));
  return clearance;
}

/**
 * The plugin's gate, run in its save queue on the change it applies: `change.previous` is the config
 * in force at that moment, `change.next` the config about to be saved.
 * - Show mode off, only a yes given for a number of devices is checked: more by now, it is refused.
 * - With a clearance (spent here, whatever comes of it), `cleared.patch` is the patch the plugin laid
 *   over `change.previous`. Issued for that patch over that config (both compared by value): nothing
 *   left to check but who is connected now (ConfigGate.liveReasons): a tablet that connected since is not
 *   cut off without a question, nor, when the operator confirmed for a number of devices or for what they were told it does, more than that. Otherwise a save landed in between (show mode turned on, sync or the routing
 *   changed under it), or the clearance came with another patch. After `confirm: true`, a change that
 *   is the same for every gate (what they read, ConfigGate.inputs, the same before and after it as
 *   for the change confirmed: only an unrelated setting landed) passes, evaluating nothing. Otherwise,
 *   when show mode applies, every gate runs on the change applied and what they find refuses it: with
 *   the path's own error, or after `confirm: true` with WingConfigChangedMeanwhileError.
 * - Without one (the whole-config PUT, other updateConfig() callers) no confirm exists: when show
 *   mode applies, the first gate that finds something refuses with its own error.
 * Returns whether show mode applied and the operator confirmed the change (for what is recorded of it:
 * lastActiveRoutingFor).
 */
export function assertConfigChangeAllowed(
  change: ConfigChange,
  running: ConfigGateSources,
  cleared?: { readonly clearance: ShowModeClearance | undefined; readonly patch: Partial<WingConfig> },
): boolean {
  const sources = readOnce(running);
  const issuedFor = spend(cleared?.clearance);
  const refuseMore = (confirmed: ClearedChange): void => {
    const more = moreThanConfirmed(change, sources, confirmed);
    if (more) {
      throw more;
    }
  };
  if (issuedFor !== undefined && isDeepStrictEqual(issuedFor.previous, change.previous) && isDeepStrictEqual(issuedFor.patch, cleared?.patch)) {
    if (issuedFor.confirmed) {
      refuseMore(issuedFor);
      return showModeApplies(change);
    }
    if (!showModeApplies(change)) {
      return false;
    }
    const live = CONFIG_GATES.flatMap((gate) => gate.liveReasons?.(change, sources) ?? []);
    if (live.length > 0) {
      const devices = devicesCutOff(change, sources, live);
      throw telling(issuedFor.refuse(textsOf(live), live, devices), live, devices);
    }
    return false;
  }
  if (!showModeApplies(change)) {
    if (issuedFor?.confirmed) {
      refuseMore(issuedFor);
    }
    return false;
  }
  if (issuedFor !== undefined) {
    if (issuedFor.confirmed && sameForTheGates(issuedFor, change.previous, cleared?.patch ?? {})) {
      refuseMore(issuedFor);
      return true;
    }
    const reasons = reasonsOf(change, sources);
    if (reasons.length === 0) {
      return issuedFor.confirmed;
    }
    const devices = devicesCutOff(change, sources, reasons);
    throw telling(issuedFor.confirmed ? new WingConfigChangedMeanwhileError(textsOf(reasons), devices) : issuedFor.refuse(textsOf(reasons), reasons, devices), reasons, devices);
  }
  for (const gate of CONFIG_GATES) {
    const reasons = gate.reasons(change, sources);
    if (reasons.length > 0) {
      throw gate.refusal(reasons);
    }
  }
  return false;
}
