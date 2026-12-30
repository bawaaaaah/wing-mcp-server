// Show mode's config gates: what a saved config change would newly do live between the consoles,
// for every path that saves one. Three gates, in one registry (CONFIG_GATES): sync (one console starts
// following the other), the bridge's routing (devices move to another console, or are cut off) and
// what bridged apps may change (more of the console becomes read-only for them).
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
// Values are imported only from modules below the plugin (show-mode/, wing-errors, wing-config, wing-sync,
// wing-bridge-identity, wing-bridge-safes): wing-bridge.ts, wing-sync-ops.ts and wing-plugin.ts import this file.

import { isDeepStrictEqual } from "node:util";
import { matchProfile, normalizeMac, type ClientIdentity } from "./wing-bridge-identity.js";
import { countSafes, mergedSafes, rightsLost, stripsRemoved, writableUnder, type DeviceRights, type GlobalSafes } from "./wing-bridge-safes.js";
import { emptyBridgeSafes, type WingConfig } from "./wing-config.js";
import { shownReasons, WingConfirmRequiredError, WingShowModeGateError } from "./wing-errors.js";
import {
  BRIDGE_LISTENERS,
  DISCOVERY_PORT,
  lastRoutingOf,
  listenersRun,
  NATIVE_PORT,
  parseRoutingView,
  recordedConsoleA,
  recordedPort,
  recordedRights,
  recordedSettings,
  rightsOf,
  routingViewOfConfig,
  unreadableRecord,
  type BridgeRights,
  type ProfileRightsView,
} from "./show-mode/bridge-record.js";
import { bridgeRoutingChangesNeedingConfirm, turnedOffUnderDevices, WingBridgeShowModeGateError, type BridgeRoutingGateOptions } from "./show-mode/bridge-routing-gate.js";
import { consoleAAddress } from "./show-mode/console-a.js";
import { bridgeChangeEffect, counted, textsOf, type GateReason } from "./show-mode/gate-reason.js";
import { syncChangesNeedingConfirm, WingSyncShowModeGateError } from "./show-mode/sync-gate.js";

export { lastActiveRoutingFor, parseRoutingView, routingViewOfConfig, type BridgeRoutingView } from "./show-mode/bridge-record.js";
export { bridgeRoutingChangesNeedingConfirm, WingBridgeShowModeGateError, type BridgeRoutingGateOptions, type ConnectedDevices } from "./show-mode/bridge-routing-gate.js";
export { bridgeChangeEffect, onlyListenerSettings, type GateReason } from "./show-mode/gate-reason.js";
export { syncChangesNeedingConfirm, WingSyncShowModeGateError } from "./show-mode/sync-gate.js";

// ---------------------------------------------------------------------------------------------
// The bridge rights gate's reasons.

/**
 * recordedRights(previous), what an older server's record lacks filled in: the global safes as they are
 * `now` (not compared), but for a list known to have held a strip and empty now; no profile at all, so
 * that one that restricts every device is asked about once rather than let through because the record
 * does not say whether it was there. Undefined: the bridge never ran, as far as is known.
 */
function rightsBefore(previous: WingConfig, now: BridgeRights): BridgeRights | undefined {
  if (previous.bridgeEnabled) {
    return rightsOf(previous);
  }
  if (previous.bridgeLastActiveRouting === undefined) {
    return undefined;
  }
  const recorded = recordedRights(previous);
  const { safesMode, safesScope, protectGlobal } = recorded ?? now;
  const emptied = recorded?.marked === true && countSafes(now.safes) === 0;
  return {
    safesMode,
    safesScope,
    protectGlobal,
    safes: recorded?.safes ?? (emptied ? { ...emptyBridgeSafes(), ch: [1] } : now.safes),
    profiles: recorded?.profiles ?? [],
  };
}

const globalSafesOf = ({ safes, safesMode, safesScope, protectGlobal }: BridgeRights): GlobalSafes => ({ safes, mode: safesMode, scope: safesScope, protectGlobal });

/** Devices that go from one profile (null: none, the global safes alone) to another, or keep theirs. */
interface RightsChange {
  readonly was: ProfileRightsView | null;
  readonly now: ProfileRightsView | null;
  /** The devices no profile names are among them. */
  everyone: boolean;
  /** A device not connected is among them. */
  absent: boolean;
  /** The connections among them. */
  connected: number;
  /** The connections that are only if theirs is the MAC `now` names: it is not known yet. */
  maybe: number;
}

/** A device no profile names. */
const UNKNOWN_DEVICE: ClientIdentity = { ip: "", mac: null, model: null };

/**
 * Who a rights change is judged for: the devices no profile names, connected or not; each connected one,
 * by the profile that recognises it before and after (whatever was edited: rights, criteria, id, order,
 * a profile added or removed); and, connected or not, the devices of a profile that keeps recognising
 * them (as with the global safes, the next one to connect would find itself locked out). A profile that
 * recognises nobody (another one before it does) is judged for nobody.
 */
function rightsChanges(was: readonly ProfileRightsView[], now: readonly ProfileRightsView[], connected: readonly ClientIdentity[]): RightsChange[] {
  const changes = new Map<string, RightsChange>();
  const changeOfDevice = (identity: ClientIdentity): RightsChange => {
    const [from, to] = [matchProfile(was, identity), matchProfile(now, identity)];
    const key = JSON.stringify([from?.id ?? null, to?.id ?? null]);
    const change = changes.get(key) ?? { was: from, now: to, everyone: false, absent: false, connected: 0, maybe: 0 };
    changes.set(key, change);
    return change;
  };
  const everyone = changeOfDevice(UNKNOWN_DEVICE);
  everyone.everyone = true;
  everyone.absent = true;
  for (const { id, match } of now) {
    const named: ClientIdentity = { ip: match.ip ?? "", mac: normalizeMac(match.mac), model: match.model ?? null };
    if (matchProfile(was, named)?.id === id && matchProfile(now, named)?.id === id) {
      changeOfDevice(named).absent = true;
    }
  }
  const knownMacs = new Set(was.map(({ match }) => normalizeMac(match.mac)));
  const newMacs = now.flatMap(({ match }) => normalizeMac(match.mac) ?? []).filter((mac) => !knownMacs.has(mac));
  for (const identity of connected) {
    changeOfDevice(identity).connected += 1;
    for (const mac of identity.mac === null ? new Set(newMacs) : []) {
      const named = { ...identity, mac };
      if (matchProfile(now, named)?.id !== matchProfile(now, identity)?.id) {
        changeOfDevice(named).maybe += 1;
      }
    }
  }
  return [...changes.values()];
}

/** `was` as compared with `now`: the strips the same profile newly protects already are. Marking safe strips is what that list is for. */
function markedAlready(was: ProfileRightsView | null, now: ProfileRightsView | null): ProfileRightsView | null {
  return was && now && was.id === now.id && was.mode === "safes" && now.mode === "safes" ? { ...was, safes: mergedSafes(was.safes, now.safes) } : was;
}

/**
 * What going from `previous` to `next` makes read-only for bridged apps, while the bridge is on (or
 * turned back on, compared with what it last ran with): the rights in force before and after, the
 * global safes' and the profile's together, of each device in rightsChanges(). One that loses something
 * is asked about, by the setting that takes it away (the global safes, else its profile): their mode,
 * their scope, a strip taken off the only ones writable, or a profile edited, added, removed, reordered.
 * What only opens more is not asked, nor what one setting takes and another gives back.
 * Two exceptions, both ways:
 * - a strip made safe is not asked, for everyone or in a profile's own list of extra safe strips: one
 *   strip at a time, during a show, is what those lists are for;
 * - scene recall and /cfg locked is asked even with no strip safe yet: marking one later asks nothing.
 */
export function bridgeRightsChangesNeedingConfirm(
  previous: WingConfig | null | undefined,
  next: WingConfig,
  identities: () => readonly ClientIdentity[] = () => [],
): GateReason[] {
  if (!previous || !next.bridgeEnabled) {
    return [];
  }
  const now = rightsOf(next);
  const was = rightsBefore(previous, now);
  if (!was || isDeepStrictEqual(was, now)) {
    return [];
  }
  const bothProtected = was.safesMode === "blacklist" && now.safesMode === "blacklist";
  const [globalWas, globalNow] = [{ ...globalSafesOf(was), ...(bothProtected ? { safes: mergedSafes(was.safes, now.safes) } : {}) }, globalSafesOf(now)];
  /** Of the global safes: what each setting takes, and from how many connections. */
  const byGlobal = new Map<GlobalLoss, number>();
  const byProfile: GateReason[] = [];
  for (const change of rightsChanges(was.profiles, now.profiles, identities())) {
    const before: DeviceRights = { global: globalWas, profile: markedAlready(change.was, change.now) };
    const lost = rightsLost(before, { global: globalNow, profile: change.now });
    // What the new global safes refuse with its profile as it was is theirs; the rest is the profile's.
    const mayStill = writableUnder({ global: globalNow, profile: before.profile });
    const global = lost.filter((path) => !mayStill(path));
    if (change.absent || change.connected > 0) {
      const losses = new Set(bothProtected ? [] : globalLosses(was, now, global));
      if (bothProtected && !was.protectGlobal && now.protectGlobal && [change.was, change.now].every((profile) => profile?.mode !== "allow")) {
        losses.add("lock");
      }
      for (const loss of losses) {
        byGlobal.set(loss, (byGlobal.get(loss) ?? 0) + change.connected);
      }
    }
    if (lost.length > global.length) {
      byProfile.push({ kind: "rights", text: profileLossText(change) });
    }
  }
  const lossTexts = globalLossTexts(was, now);
  return [...GLOBAL_LOSSES.filter((loss) => byGlobal.has(loss)).map((loss): GateReason => ({ kind: "rights", text: lossTexts[loss] + connectedNote(byGlobal.get(loss) ?? 0) })), ...byProfile];
}

/** What of the global safes takes rights away. */
const GLOBAL_LOSSES = ["mode", "scope", "list", "lock"] as const;
type GlobalLoss = (typeof GLOBAL_LOSSES)[number];

/** Which of the global settings take away the paths `lost` (the lock of two "protected" lists aside). */
function globalLosses(was: BridgeRights, now: BridgeRights, lost: readonly string[]): GlobalLoss[] {
  if (lost.length === 0) {
    return [];
  }
  if (was.safesMode !== now.safesMode) {
    return ["mode"];
  }
  // The strips alone changed: what is gone then is the list's, what goes with the scope is the scope's.
  const listed = writableUnder({ global: { ...globalSafesOf(now), scope: was.safesScope }, profile: null });
  return [...new Set(lost.map((path): GlobalLoss => (listed(path) ? "scope" : "list")))];
}

function globalLossTexts(was: BridgeRights, now: BridgeRights): Record<GlobalLoss, string> {
  const marked = countSafes(now.safes) > 0;
  // A profile with a list of its own alone does not follow the global one: not "bridged apps", all of them.
  const apps = now.profiles.some(({ mode, applyGlobal }) => mode === "allow" && !applyGlobal) ? "the apps the global strips apply to" : "bridged apps";
  const removed = stripsRemoved(was.safes, now.safes);
  const [strips, they] = removed.length > 6 ? [`${removed.length} strips`, "they"] : [removed.join(", "), removed.length === 1 ? "it" : "they"];
  return {
    mode:
      now.safesMode === "blacklist"
        ? `the marked strips will be protected: they will become read-only for ${apps}, which will be able to change the others instead`
        : marked
          ? `the marked strips will be the only ones ${apps} can change: everything else will become read-only for them`
          : `only marked strips will be writable, and none is marked: everything will become read-only for ${apps}`,
    scope: `${apps} will only be able to mix on the marked strips: the rest of them (a channel's EQ and dynamics, a bus's own sends) will become read-only`,
    list: marked
      ? `${strips} will no longer be marked, and only marked strips are writable: ${they} will become read-only for ${apps}`
      : `no strip will be marked any more, and only marked strips are writable: everything will become read-only for ${apps}`,
    lock: `scene recall and console config will be locked for ${apps} while any strip is safe`,
  };
}

const connectedNote = (connected: number): string => (connected > 0 ? ` (${counted(connected, "app")} now)` : "");

/** What a profile change does to the devices it takes rights from: which profile, which devices, what they are left with. */
function profileLossText({ was, now, everyone, absent, connected, maybe }: RightsChange): string {
  const effect = (single: boolean): string =>
    now?.mode === "allow" && was?.mode !== "allow"
      ? `${single ? "it" : "they"} will only be able to change the strips it lists`
      : `more of the console will become read-only for ${single ? "it" : "them"}`;
  if (now && was?.id === now.id) {
    return `profile "${now.name}" will let its devices change less: ${effect(false)}${connectedNote(connected)}`;
  }
  const left = (single: boolean): string => `the global strips alone will apply to ${single ? "it" : "them"}, and ${effect(single)}`;
  if (everyone) {
    return now
      ? `profile "${now.name}" will apply to every device no other profile recognises: ${effect(false)}${connectedNote(connected)}`
      : `profile "${was?.name}" will no longer apply to every device no other profile recognises: ${left(false)}${connectedNote(connected)}`;
  }
  if (!absent && connected === 0) {
    return `profile "${now?.name}" names a MAC address, and that of ${counted(maybe, "app")} is not known yet: if ${maybe === 1 ? "it is that one" : "it is one of them"}, ${effect(true)}`;
  }
  const one = connected === 1;
  return now
    ? `profile "${now.name}" will apply to ${counted(connected, "app")}: ${effect(one)}`
    : `profile "${was?.name}" will no longer apply to ${counted(connected, "app")}: ${left(one)}`;
}

/** The whole-config route (PUT) refusing, in show mode, a change that makes more of the console read-only for bridged apps. */
export class WingBridgeRightsShowModeGateError extends WingShowModeGateError {
  constructor(reasons: readonly GateReason[]) {
    const texts = textsOf(reasons);
    super(`Show mode is on and this config change ${bridgeChangeEffect(reasons)} (${shownReasons(texts)}). ${WingBridgeShowModeGateError.THROUGH_BRIDGE}`, texts);
  }
}

// ---------------------------------------------------------------------------------------------
// The registry.

export type ConfigGateId = "sync" | "bridge-routing" | "bridge-rights";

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
  inputs: (config: WingConfig): unknown => ({ bridgeEnabled: config.bridgeEnabled, was: recordedRights(config) ?? null, now: rightsOf(config) }),
  reasons: rightsReasons,
  // A device connected since, which the change restricts. Nothing else is new: the configs are the ones it was cleared for.
  liveReasons: rightsReasons,
  refusal: (reasons: readonly GateReason[]): WingShowModeGateError => new WingBridgeRightsShowModeGateError(reasons),
});

/** Every gate by its id: an id without its gate does not compile. */
const GATES = { sync: SYNC_GATE, "bridge-routing": BRIDGE_ROUTING_GATE, "bridge-rights": BRIDGE_RIGHTS_GATE } as const satisfies { [K in ConfigGateId]: ConfigGate<K> };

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
function reasonsOf(change: ConfigChange, sources: ConfigGateSources): GateReason[] {
  return CONFIG_GATES.flatMap((gate) => gate.reasons(change, sources));
}

/** A path's own refusal: the reasons in words, and typed, for one whose words depend on what they are. */
export type RefuseChange = (texts: string[], reasons: readonly GateReason[], devices?: number) => WingConfirmRequiredError;

/** How many connected devices `change` cuts off (or, discovery off, may lose): those of each listener it stops or restarts. */
function devicesCutOff({ previous, next }: ConfigChange, sources: ConfigGateSources): number {
  if (!previous?.bridgeEnabled) {
    return 0;
  }
  const cut = BRIDGE_LISTENERS.filter(
    (listener) =>
      listener.on(previous) &&
      !(next.bridgeEnabled && listener.on(next) && isDeepStrictEqual([consoleAAddress(previous), listener.settings(previous)], [consoleAAddress(next), listener.settings(next)])),
  ).map(({ kind }) => kind);
  if (cut.length === 0) {
    return 0;
  }
  const { osc, native } = sources.bridgeRouting().connected?.() ?? { osc: 0, native: 0 };
  return (cut.includes("osc") ? osc : 0) + (cut.includes("native") || cut.includes("discovery") ? native : 0);
}

/**
 * The refusal of a confirmed change that cuts off more devices than the operator was told
 * (`confirmedDevices`): asked again, with what it does now. Null: no more than told, or not said how many.
 */
function moreThanConfirmed(change: ConfigChange, sources: ConfigGateSources, { confirmedDevices, refuse }: { confirmedDevices?: number | undefined; refuse: RefuseChange }): WingConfirmRequiredError | null {
  if (confirmedDevices === undefined) {
    return null;
  }
  const devices = devicesCutOff(change, sources);
  if (devices <= confirmedDevices) {
    return null;
  }
  const reasons = reasonsOf(change, sources);
  const more = devices - confirmedDevices;
  return refuse([...textsOf(reasons), `${counted(more, "device")} more than when this was confirmed`], reasons, devices);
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
      `Show mode is on and the settings this change depends on (console addresses, sync, bridge routing and rights, show mode) changed after it was confirmed: what it does now (${shownReasons(reasons)}) needs a new confirmation. ` +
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
 * `confirm` is not exactly true, or when more devices are cut off than `confirmedDevices`. Otherwise returns the clearance to hand to ctx.updateConfig() with
 * that patch.
 */
export function clearConfigChange(
  change: ConfigPatchChange,
  sources: ConfigGateSources,
  opts: { readonly confirm: boolean | undefined; readonly confirmedDevices?: number | undefined; readonly refuse: RefuseChange },
): ShowModeClearance {
  const confirmed = opts.confirm === true;
  const gated = changeOf(change);
  if (showModeApplies(gated) && !confirmed) {
    const reasons = reasonsOf(gated, sources);
    if (reasons.length > 0) {
      throw opts.refuse(textsOf(reasons), reasons, devicesCutOff(gated, sources));
    }
  }
  const more = showModeApplies(gated) && confirmed ? moreThanConfirmed(gated, sources, opts) : null;
  if (more) {
    throw more;
  }
  // The one place a clearance is made.
  const clearance = Object.freeze({ confirmed }) as unknown as ShowModeClearance;
  issued.set(clearance, Object.freeze({ previous: structuredClone(change.previous), patch: structuredClone(change.patch), confirmed, refuse: opts.refuse, confirmedDevices: opts.confirmedDevices }));
  return clearance;
}

/**
 * The plugin's gate, run in its save queue on the change it applies: `change.previous` is the config
 * in force at that moment, `change.next` the config about to be saved.
 * - With a clearance (spent here, whatever comes of it), `cleared.patch` is the patch the plugin laid
 *   over `change.previous`. Issued for that patch over that config (both compared by value): nothing
 *   left to check but who is connected now (ConfigGate.liveReasons): a tablet that connected since is not
 *   cut off without a question, nor, when the operator confirmed for a number of devices, more of them than that. Otherwise a save landed in between (show mode turned on, sync or the routing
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
  sources: ConfigGateSources,
  cleared?: { readonly clearance: ShowModeClearance | undefined; readonly patch: Partial<WingConfig> },
): boolean {
  const issuedFor = spend(cleared?.clearance);
  const refuseMore = (confirmed: ClearedChange): void => {
    const more = moreThanConfirmed(change, sources, confirmed);
    if (more) {
      throw more;
    }
  };
  if (issuedFor !== undefined && isDeepStrictEqual(issuedFor.previous, change.previous) && isDeepStrictEqual(issuedFor.patch, cleared?.patch)) {
    if (!showModeApplies(change)) {
      return false;
    }
    if (issuedFor.confirmed) {
      refuseMore(issuedFor);
      return true;
    }
    const live = CONFIG_GATES.flatMap((gate) => gate.liveReasons?.(change, sources) ?? []);
    if (live.length > 0) {
      throw issuedFor.refuse(textsOf(live), live, devicesCutOff(change, sources));
    }
    return false;
  }
  if (!showModeApplies(change)) {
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
    throw issuedFor.confirmed ? new WingConfigChangedMeanwhileError(textsOf(reasons)) : issuedFor.refuse(textsOf(reasons), reasons, devicesCutOff(change, sources));
  }
  for (const gate of CONFIG_GATES) {
    const reasons = gate.reasons(change, sources);
    if (reasons.length > 0) {
      throw gate.refusal(reasons);
    }
  }
  return false;
}
