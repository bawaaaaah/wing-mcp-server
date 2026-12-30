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
import { consoleAddress } from "./wing-console-address.js";
import { defaultSyncConfig, emptyBridgeSafes, type BridgeConsole, type BridgeProfile, type WingConfig, type WingSyncConfig } from "./wing-config.js";
import { shownReasons, WingConfirmRequiredError, WingShowModeGateError } from "./wing-errors.js";
import { listSyncedStrips } from "./wing-sync.js";
import {
  BRIDGE_LISTENERS,
  DISCOVERY_PORT,
  lastRoutingOf,
  listenersRun,
  NATIVE_PORT,
  parseRoutingView,
  recordedConsoleA,
  recordedParts,
  recordedPort,
  recordedRights,
  recordedSettings,
  rightsOf,
  routingViewOfConfig,
  unreadableRecord,
  type BridgedPort,
  type BridgeListener,
  type BridgeRights,
  type BridgeRoutingView,
  type ListenerSettings,
  type ProfileRightsView,
} from "./show-mode/bridge-record.js";
import { consoleAAddress, type ConsoleAAddress } from "./show-mode/console-a.js";

export { lastActiveRoutingFor, parseRoutingView, routingViewOfConfig, type BridgeRoutingView } from "./show-mode/bridge-record.js";

// ---------------------------------------------------------------------------------------------
// A gate's reason.

/**
 * One thing a change would newly do live: its words, and what kind of change it is, which decides the
 * advice of the refusals (a refusal never reads the words back).
 */
export type GateReason = {
  readonly text: string;
  /** What this save changes there is on the Config tab only: the Bridge tab, where the rest of the bridge is set, does not edit it. */
  readonly tab?: "config" | undefined;
} & (
  | {
      /**
       * - "sync-console-a": console A replaced (host or OSC port) under a running sync;
       * - "console-a": console A's address changing under the devices routed to it;
       * - "discovery-host": console A's host changing while the bridge answers discovery in its name,
       *   no device being routed to it;
       * - "console-a-live": console A's address changing under a running listener of the bridge (OSC,
       *   native), no device being routed to it: the listener restarts, which cuts its apps off;
       * - "console-a-back-on": a listener turned back on for another console A than it last ran for;
       * - "listener": a setting of the bridge's own that restarts a running listener, or that discovery announces;
       * - "bridge-on": the bridge, or the first of its listeners, turned on with another routing than it last ran with;
       * - "other": the rest.
       */
      readonly kind: "sync-console-a" | "console-a" | "discovery-host" | "console-a-live" | "console-a-back-on" | "listener" | "bridge-on" | "other";
    }
  /** The native or the discovery port only; `backOn`: not in use before, it is being turned back on at another port. */
  | { readonly kind: "port"; readonly port: "native" | "discovery"; readonly backOn: boolean }
  /** The bridge, or a part of it, turned off while devices are connected to it (discovery: to the native bridge it announces). */
  | { readonly kind: "part-off"; readonly part: BridgeListener | "bridge"; /** How many. */ readonly devices: number }
  /** More of the console read-only for bridged apps (bridgeRightsChangesNeedingConfirm). */
  | { readonly kind: "rights" }
);

const other = (text: string): GateReason => ({ kind: "other", text });
const textsOf = (reasons: readonly GateReason[]): string[] => reasons.map((reason) => reason.text);

// ---------------------------------------------------------------------------------------------
// The sync gate's reasons.

const peerAddress = (sync: WingSyncConfig): string => consoleAddress(sync.peerHost, sync.peerOscPort);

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
): GateReason[] {
  if (!next.enabled) {
    return [];
  }
  const before = previous ?? defaultSyncConfig();
  const reasons: GateReason[] = [];
  if (!before.enabled) {
    reasons.push(other("turns sync on"));
  } else {
    if (consoleA) {
      const was = consoleAAddress(consoleA.before);
      const now = consoleAAddress(consoleA.after);
      if (was.host !== now.host) {
        reasons.push({ kind: "sync-console-a", text: "console A host changed" });
      } else if (was.oscPort !== now.oscPort) {
        reasons.push({ kind: "sync-console-a", text: `console A OSC port changed (${was.oscPort} -> ${now.oscPort})` });
      }
    }
    if (before.master !== next.master) {
      reasons.push(other(`master ${before.master} -> ${next.master}`));
    }
    if (before.direction !== next.direction) {
      reasons.push(other(`direction ${before.direction} -> ${next.direction}`));
    }
    if (peerAddress(before) !== peerAddress(next)) {
      reasons.push(other(`peer changed (${before.peerHost}:${before.peerOscPort} -> ${next.peerHost}:${next.peerOscPort})`));
    }
  }
  const old = new Map(listSyncedStrips(before.enabled ? before : undefined).map((s) => [`${s.kind}:${s.a}`, s]));
  for (const s of listSyncedStrips(next)) {
    const label = `${s.kind} ${s.a}`;
    const was = old.get(`${s.kind}:${s.a}`);
    if (!was || was.b !== s.b) {
      reasons.push(other(`${label} starts syncing to ${s.kind} ${s.b}`));
      continue;
    }
    const edges = s.edges.filter((e) => !was.edges.includes(e));
    if (edges.length > 0) {
      reasons.push(other(`${label} gains ${edges.join(", ")}`));
    }
    const scopes = s.scopes.filter((sc) => !was.scopes.includes(sc));
    if (scopes.length > 0) {
      reasons.push(other(`${label} gains ${scopes.join(", ")}`));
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
  constructor(reasons: readonly GateReason[]) {
    const texts = textsOf(reasons);
    const shown = shownReasons(texts);
    const addressOnly = reasons.every((reason) => reason.kind === "sync-console-a");
    super(
      `Show mode is on and this config change makes one console follow the other live (${shown}). ` +
        (addressOnly
          ? "Turn sync off (Sync tab, or PUT /api/plugins/wing/sync/config with enabled: false) or show mode off before changing console A's address."
          : "Change sync settings through the Sync tab (PUT /api/plugins/wing/sync/config with confirm: true), not the plugin config."),
      texts,
    );
  }
}

// ---------------------------------------------------------------------------------------------
// The bridge routing gate's reasons.

function viewRoutesToB(view: BridgeRoutingView): boolean {
  return view.defaultConsole === "B" || view.profiles.some((p) => p.console === "B");
}

function viewRoutesToA(view: BridgeRoutingView): boolean {
  return view.defaultConsole === "A" || view.profiles.some((p) => p.console === "A");
}

/**
 * `port` changed: in use after, at another port than the one it runs with before or, not in use
 * before, last ran with (BridgeRoutingView.lastNativePort, lastDiscoveryPort). Not known before: not compared.
 */
function portMoved(before: BridgeRoutingView, after: BridgeRoutingView, port: BridgedPort): boolean {
  const was = before[port.key] ?? before[port.lastKey];
  return was !== undefined && after[port.key] !== undefined && was !== after[port.key];
}

/**
 * "console A moved (10.0.0.1 native port 2222 -> 2300) while …", and when the port was not in use
 * before (read from the record), that it is being turned back on: the advice then differs (see
 * WingBridgeShowModeGateError).
 */
function portChange(before: BridgeRoutingView, after: BridgeRoutingView, port: BridgedPort, moved: { console: BridgeConsole; host: string; while: string }): GateReason {
  const backOn = before[port.key] === undefined;
  if (port === DISCOVERY_PORT) {
    return discoveryPortChange(before.discoveryPort ?? before.lastDiscoveryPort, after.discoveryPort, backOn);
  }
  const change = `${port.port} port ${before[port.key] ?? before[port.lastKey]} -> ${after[port.key]}${backOn ? `: ${port.backOn}` : ""}`;
  return { kind: "port", port: port.port, backOn, text: `console ${moved.console} moved (${moved.host} ${change}) while ${moved.while}` };
}

/** Console A stays where it is: only where the bridge asks who it is changes, and no device is cut off. */
function discoveryPortChange(from: number | undefined, to: number | undefined, backOn: boolean): GateReason {
  const text =
    `console A's discovery port changed (${from} -> ${to})${backOn ? " since discovery last ran" : ""}: ` +
    "tablets no longer find the bridge in their list unless the console answers there, but connected ones stay connected";
  return { kind: "port", port: "discovery", backOn, text };
}

function matchKey(match: BridgeProfile["match"]): string {
  return JSON.stringify([match.ip ?? "", match.mac ? (normalizeMac(match.mac) ?? match.mac) : "", (match.model ?? "").toLowerCase()]);
}

/**
 * Console A's address changing under the bridge's listeners, where no device is routed to it and
 * discovery does not say so already (see bridgeRoutingChangesNeedingConfirm, which asks it only then):
 * each one's key holds that address, so it restarts and cuts its apps off, those on console B too (with
 * no host left, the native bridge stops). Or a listener turned back on for another console A than it
 * last ran for. A listener that ran while console A had no address served apps on console B only, if any:
 * giving it its first one cuts those off while it runs, and nobody when it is turned back on. Null
 * when neither.
 */
function consoleAUnderListeners(previous: WingConfig, next: WingConfig, routesToB: boolean, listens: (kind: BridgeListener) => boolean): GateReason | null {
  const now = consoleAAddress(next);
  const live: string[] = [];
  const back: string[] = [];
  let cutsOff = false;
  let oscBackOn = false;
  let was: ConsoleAAddress | undefined;
  for (const listener of BRIDGE_LISTENERS) {
    const running = previous.bridgeEnabled && listener.on(previous);
    // Only its host cleared: still wanted, and stopped.
    const wanted = running ? listener.on({ ...next, host: previous.host }) : listener.on(next);
    const before = wanted ? recordedConsoleA(previous, listener) : undefined;
    if (!before || (before.host === now.host && (listener.kind !== "osc" || before.oscPort === now.oscPort))) {
      continue;
    }
    if (before.host === "" && !(running && routesToB)) {
      continue;
    }
    // The running ones are told first: what they cut off is happening now.
    if (running ? live.length === 0 : !was) {
      was = before;
    }
    (running ? live : back).push(listener.what);
    cutsOff ||= running && listens(listener.kind);
    oscBackOn ||= !running && listener.kind === "osc";
  }
  if (!was) {
    return null;
  }
  const change = was.host === now.host ? `${was.host || "none"}:${was.oscPort} -> ${now.host || "none"}:${now.oscPort}` : `${was.host || "none"} -> ${now.host || "none"}`;
  return live.length > 0
    ? { kind: "console-a-live", text: `console A moved (${change}) while the bridge runs with its address (${live.join(", ")})${cutsOff ? ": connected devices are cut off" : ""}` }
    : {
        kind: "console-a-back-on",
        tab: oscBackOn && previous.bridgeOsc !== next.bridgeOsc ? "config" : undefined,
         text: `console A moved (${change}) since the bridge last ran with its address (${back.join(", ")}, turned back on)`,
      };
}

/** What a port or an interface changing does where nobody is connected: the listener is turned back on, or could not listen. */
const NOBODY_ON_IT = "apps set to the old one no longer reach it";

/**
 * What each of the listeners' settings changing does, and how an empty one reads. `kinds`: the listeners
 * it is a setting of. `nobodyOn`: what it does instead of `then` where nobody is connected (absent: the
 * same). `configTab`: the setting it is, for one the Bridge tab shows without editing it.
 */
const LISTENER_SETTING_WORDS: readonly {
  readonly kinds: readonly BridgeListener[];
  readonly key: keyof ListenerSettings;
  readonly what: string;
  readonly then: string;
  readonly nobodyOn?: string;
  readonly empty: string;
  readonly configTab?: "bridgeBindAddress" | "bridgeAdvertiseHost" | "bridgeSerialMode";
}[] = [
  { kinds: ["osc"], key: "port", what: "the OSC bridge's port", then: "its apps are cut off", nobodyOn: NOBODY_ON_IT, empty: "" },
  { kinds: ["native"], key: "port", what: "the native bridge's port", then: "its tablets are cut off", nobodyOn: NOBODY_ON_IT, empty: "" },
  {
    kinds: ["osc", "native"],
    key: "bindAddress",
    what: "the bridge's interface",
    then: "connected devices are cut off",
    nobodyOn: NOBODY_ON_IT,
    empty: "all",
    configTab: "bridgeBindAddress",
  },
  { kinds: ["discovery"], key: "name", what: "the bridge's name", then: "tablets find it under another name", empty: "default" },
  { kinds: ["discovery"], key: "advertiseHost", what: "the bridge's advertised address", then: "tablets find it at another address", empty: "automatic", configTab: "bridgeAdvertiseHost" },
  { kinds: ["discovery"], key: "serialMode", what: "the bridge's serial number", then: "tablets find it with another one", empty: "", configTab: "bridgeSerialMode" },
];

/**
 * The bridge's own settings that restart a listener running before and after (its port, its
 * interface: its apps are cut off) or change what discovery tells tablets; or that a listener turned
 * back on last ran without: off, changed, on again does what changing it live does. One turned back on
 * without it being known what it last ran with is asked for as such, unless a setting that is known
 * already is.
 */
function listenerSettingChanges(previous: WingConfig, next: WingConfig, listens: (kind: BridgeListener) => boolean): GateReason[] {
  // The OSC bridge is turned on in the Config tab: the Bridge tab has no switch for it.
  const oscSwitched = previous.bridgeOsc !== next.bridgeOsc;
  const listeners = BRIDGE_LISTENERS.filter((listener) => listener.on(next)).map((listener) => ({
    kind: listener.kind,
    what: listener.what,
    running: previous.bridgeEnabled && listener.on(previous),
    was: recordedSettings(previous, listener),
    now: listener.settings(next),
  }));
  const changes = LISTENER_SETTING_WORDS.flatMap(({ kinds, key, what, then, nobodyOn, empty, configTab }): GateReason[] => {
    const changed = listeners.filter(({ kind, was, now }) => kinds.includes(kind) && was?.[key] !== undefined && was[key] !== now[key]);
    // Two listeners with the same change are said once, and the running ones alone: what they cut off is
    // happening now. Of those, the ones listening: nobody is on one that could not.
    const live = changed.filter(({ running }) => running);
    const listening = live.filter(({ kind }) => listens(kind));
    const told = [listening, live, changed].find((some) => some.length > 0) ?? [];
    const tab = (configTab !== undefined && previous[configTab] !== next[configTab]) || (oscSwitched && told.some(({ kind }) => kind === "osc")) ? "config" : undefined;
    const said = told.map(
      ({ running, was, now }) =>
        `${what} changed (${was?.[key] || empty} -> ${now[key] || empty})${running ? "" : " since it last ran"}: ${listening.length > 0 ? then : (nobodyOn ?? then)}`,
    );
    return [...new Set(said)].map((text) => ({ kind: "listener", tab, text }));
  });
  const lacking = (kind: BridgeListener, was: ListenerSettings, now: ListenerSettings): boolean => {
    const own = LISTENER_SETTING_WORDS.filter(({ kinds }) => kinds.includes(kind)).map(({ key }) => key);
    return own.some((key) => was[key] === undefined) && own.every((key) => was[key] === undefined || was[key] === now[key]);
  };
  const unknown = listeners.filter(({ kind, was, now }) => was !== undefined && lacking(kind, was, now));
  return unknown.length > 0
    ? [
        ...changes,
        {
          kind: "listener",
          tab: oscSwitched && unknown.some(({ kind }) => kind === "osc") ? "config" : undefined,
          text: `${unknownSettings(unknown)}: apps set to other ones may no longer reach the bridge`,
        },
      ]
    : changes;
}

/**
 * "the OSC bridge and discovery are turned on, and the saved config does not say what settings they last
 * ran with": true of a record that never kept them (an older server's) as of one that cannot be read.
 */
function unknownSettings(listeners: readonly { readonly kind: BridgeListener; readonly what: string }[]): string {
  const names = listeners.map(({ kind, what }) => (kind === "discovery" ? what : `the ${what}`));
  const list = names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names.join("");
  const [are, they] = names.length > 1 ? ["are", "they"] : ["is", "it"];
  return `${list} ${are} turned on, and the saved config does not say what settings ${they} last ran with`;
}

/** The devices connected to the bridge now, by the listener that serves them. */
export interface ConnectedDevices {
  /** OSC apps heard lately (the OSC bridge forgets a silent one). */
  readonly osc: number;
  readonly native: number;
}

const counted = (n: number, one: string): string => `${n} connected ${one}${n === 1 ? "" : "s"}`;

/**
 * What a change turns off of the bridge while devices are connected to it: they are cut off. The whole
 * bridge is one part, said once. Discovery cuts nobody off, but the tablets connected through what it announces do not find it
 * again. Nobody connected: nothing to say. The native bridge turned off takes discovery with it, said once.
 */
function turnedOffUnderDevices(previous: WingConfig, next: WingConfig, connected: () => ConnectedDevices): GateReason[] {
  if (!previous.bridgeEnabled) {
    return [];
  }
  if (!next.bridgeEnabled) {
    const now = connected();
    const devices = [...(now.osc > 0 ? [counted(now.osc, "OSC app")] : []), ...(now.native > 0 ? [counted(now.native, "tablet")] : [])];
    return devices.length > 0 ? [{ kind: "part-off", part: "bridge", devices: now.osc + now.native, text: `the bridge will be turned off: ${devices.join(" and ")} will be disconnected` }] : [];
  }
  // The setting itself: stopped by console A's host being cleared, it is that move that is asked about.
  const off = (kind: BridgeListener): boolean => {
    const listener = BRIDGE_LISTENERS.find((each) => each.kind === kind);
    return listener !== undefined && listener.on(previous) && !listener.on({ ...next, host: previous.host });
  };
  const parts = BRIDGE_LISTENERS.map(({ kind }) => kind).filter(off);
  if (parts.length === 0) {
    return [];
  }
  const { osc, native } = connected();
  const reasons: GateReason[] = [];
  if (parts.includes("osc") && osc > 0) {
    reasons.push({ kind: "part-off", part: "osc", devices: osc, tab: "config", text: `the OSC bridge will be turned off: ${counted(osc, "OSC app")} will be disconnected` });
  }
  if (parts.includes("native") && native > 0) {
    reasons.push({ kind: "part-off", part: "native", devices: native, text: `native apps will no longer be served: ${counted(native, "tablet")} will be disconnected` });
  } else if (parts.includes("discovery") && native > 0) {
    reasons.push({
      kind: "part-off",
      part: "discovery",
      devices: native,
      text: `the bridge will no longer appear in the apps' list: ${counted(native, "tablet")} will not find it there again after a disconnection`,
    });
  }
  return reasons;
}

/** Nothing but the bridge's own listener settings: no device goes to another console, the words of a refusal say so. */
export function onlyListenerSettings(reasons: readonly GateReason[]): boolean {
  return reasons.length > 0 && reasons.every((reason) => reason.kind === "listener");
}

/** What a bridge change does, in the words of its refusals ("this bridge change …"): each kind of effect among `reasons`, once. */
export function bridgeChangeEffect(reasons: readonly GateReason[]): string {
  const has = (...kinds: GateReason["kind"][]): boolean => reasons.some((reason) => kinds.includes(reason.kind));
  // Listeners restart when devices move, too: the move is what is said.
  const moves = reasons.some(({ kind }) => kind !== "listener" && kind !== "part-off" && kind !== "rights");
  const effects = [
    ...(moves ? ["moves devices to another console"] : has("listener") ? ["restarts what devices are connected to, or changes how they find it"] : []),
    ...(has("part-off")
      ? [reasons.some((reason) => reason.kind === "part-off" && reason.part === "bridge") ? "turns the bridge off under connected devices" : "turns off a part of the bridge connected devices use"]
      : []),
    ...(has("rights") ? ["makes more of the console read-only for bridged apps"] : []),
  ];
  return effects.join(" and ");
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
  /** How many devices are connected now. Absent: none. */
  connected?: () => ConnectedDevices;
  /** Who they are, one entry a connection, as far as is known (a MAC not looked up yet: null). Absent: nobody. */
  identities?: () => readonly ClientIdentity[];
  /** The listeners that are on and could not listen: nobody is connected to them. Absent: none. */
  notListening?: () => readonly BridgeListener[];
}

/**
 * What going from `previous` to `next` would move to another console, live, while the bridge is on:
 * - with a device routed to console B before or after, any change to what decides routing — the
 *   default console, a profile's console, criteria (IP, MAC, model) or place in the list, a profile
 *   added or removed (a more specific one takes devices from another);
 * - console A's address (host, or OSC port when both views know it) while devices are routed to it,
 *   console B's while devices are routed to it, and the native port both serve tablets at while the
 *   native bridge is on before and after;
 * - console A's host or discovery port while the bridge answers discovery before and after, wherever
 *   the devices are routed (it answers as console A for all of them);
 * - whatever else is in a running listener's key (wing-bridge-listeners.ts): console A's address even
 *   with every device on console B, the bridge's own ports, interface and announcement: the listener
 *   restarts, and its apps are cut off (one with a listen error too, though nobody is on it: apps retry
 *   the address it had);
 * - a listener turned back on for another console A, or with other settings, than it last ran for
 *   (lastConsoleA, lastListeners), or without those settings being known;
 * - the bridge turned on with a routing that differs from the one it last ran with (`lastActive`);
 * - the bridge, or a part of it, turned off while devices are connected to it (`connected`).
 * A console moving, or the devices' routing changing, asks nothing while no listener is on, before (the
 * bridge running with OSC and native both off) or after (turned on so): nobody is on it, and the part
 * turned back on later asks, compared with what the last one ran with (lastConsoleA, lastRouting).
 * The connected clients whose console actually changes are listed too (`movedClients`). Turning the
 * bridge off with nobody connected is never gated, and with every device on console A before and after, profile edits move
 * nobody to another console. In show mode each needs `confirm: true`.
 */
export function bridgeRoutingChangesNeedingConfirm(
  previous: WingConfig | null | undefined,
  next: WingConfig,
  gate: BridgeRoutingGateOptions | (() => BridgeRoutingGateOptions) = {},
): GateReason[] {
  if (!previous || !(next.bridgeEnabled || previous.bridgeEnabled)) {
    return [];
  }
  // Read from the running bridge only when it matters (a check that refuses nothing touches nothing).
  const opts = typeof gate === "function" ? gate() : gate;
  const connected = (): ConnectedDevices => opts.connected?.() ?? { osc: 0, native: 0 };
  if (!next.bridgeEnabled) {
    return turnedOffUnderDevices(previous, next, connected);
  }
  const ran = previous.bridgeEnabled ? routingViewOfConfig(previous) : (opts.lastActive ?? null);
  if (!ran) {
    return unreadableRecord(previous) ? [{ kind: "bridge-on", text: "bridge turned on, and the routing it last ran with cannot be read from the saved config" }] : [];
  }
  // The native and discovery ports the native bridge last ran with, when it is off now (kept in the config's record).
  const turnedOn = !previous.bridgeEnabled;
  const lastRouting = listenersRun(previous) ? undefined : recordedParts(previous).lastRouting;
  const before: BridgeRoutingView = {
    ...ran,
    ...lastRouting,
    lastNativePort: ran.nativePort ?? recordedPort(previous, NATIVE_PORT),
    lastDiscoveryPort: ran.discoveryPort ?? recordedPort(previous, DISCOVERY_PORT),
  };
  const after = routingViewOfConfig(next);
  const reasons: GateReason[] = [];
  // The first listener back on, the bridge itself on all along: compared with the routing the last one ran with.
  const listenerBackOn = !turnedOn && !listenersRun(previous) && listenersRun(next);
  // Whether devices are, or come back, on the bridge: with no listener, one that never ran, nobody goes anywhere.
  const devicesRouted = turnedOn ? listenersRun(next) : listenersRun(previous) || (listenerBackOn && lastRoutingOf(previous) !== undefined);
  if (devicesRouted && (viewRoutesToB(before) || viewRoutesToB(after))) {
    if (before.defaultConsole !== after.defaultConsole) {
      reasons.push(other(`default console ${before.defaultConsole} -> ${after.defaultConsole}`));
    }
    const was = new Map(before.profiles.map((p) => [p.id, p]));
    const now = new Map(after.profiles.map((p) => [p.id, p]));
    for (const profile of after.profiles) {
      const old = was.get(profile.id);
      if (!old) {
        reasons.push(other(`new profile "${profile.name}" on console ${profile.console}`));
        continue;
      }
      if (old.console !== profile.console) {
        reasons.push(other(`profile "${profile.name}" console ${old.console} -> ${profile.console}`));
      }
      if (matchKey(old.match) !== matchKey(profile.match)) {
        reasons.push(other(`profile "${profile.name}" now matches other devices (console ${profile.console})`));
      }
    }
    for (const profile of before.profiles) {
      if (!now.has(profile.id)) {
        reasons.push(other(`profile "${profile.name}" removed: its devices go from console ${profile.console} to another profile's or ${after.defaultConsole}`));
      }
    }
    const order = (v: BridgeRoutingView) => v.profiles.filter((p) => was.has(p.id) && now.has(p.id)).map((p) => p.id).join("\u0000");
    if (order(before) !== order(after)) {
      reasons.push(other("profiles reordered: a tie between equally specific profiles may now go the other way"));
    }
  }
  const reroutedReasons = reasons.length;
  // Turned on: by the listeners it comes back with; running: by those it had. Its host cleared alone does not count as one off.
  const served = turnedOn ? { ...next, host: before.host } : previous;
  const listenersOn = BRIDGE_LISTENERS.some((listener) => listener.on(served));
  const routedToA = listenersOn && viewRoutesToA(before) && viewRoutesToA(after);
  const reasonsBeforeA = reasons.length;
  if (before.host && before.host !== after.host) {
    const aMoved = `console A moved (${before.host} -> ${after.host || "none"})`;
    if (routedToA) {
      reasons.push({ kind: "console-a", text: `${aMoved} while devices are routed to it` });
    } else if (before.discoveryPort !== undefined && DISCOVERY_PORT.inUse(turnedOn ? next : { ...next, host: before.host }) !== undefined) {
      // Every device on console B: the bridge still answers discovery as console A, now another one. Its host
      // cleared while it runs stops it; cleared while it was off, nothing answers before or after.
      reasons.push({ kind: "discovery-host", text: `${aMoved} while tablets find the bridge through it` });
    }
  } else if (before.host) {
    const host = before.host;
    // A port missing on either side (a record saved by an older server) is not compared.
    if (routedToA && before.oscPort !== undefined && after.oscPort !== undefined && before.oscPort !== after.oscPort) {
      reasons.push({ kind: "console-a", text: `console A moved (${host}:${before.oscPort} -> ${host}:${after.oscPort}) while devices are routed to it` });
    }
    if (routedToA && portMoved(before, after, NATIVE_PORT)) {
      reasons.push(portChange(before, after, NATIVE_PORT, { console: "A", host, while: "devices are routed to it" }));
    }
    if (portMoved(before, after, DISCOVERY_PORT)) {
      reasons.push(portChange(before, after, DISCOVERY_PORT, { console: "A", host, while: "tablets find the bridge through it" }));
    }
  }
  const notListening = opts.notListening?.() ?? [];
  const listens = (kind: BridgeListener): boolean => !notListening.includes(kind);
  // Not said already: a host moved is one move, whatever it does.
  if (!reasons.slice(reasonsBeforeA).some((reason) => reason.kind !== "port")) {
    const underListeners = consoleAUnderListeners(previous, next, viewRoutesToB(before), listens);
    if (underListeners) {
      reasons.push(underListeners);
    }
  }
  const consoleAMoved = reasons.slice(reasonsBeforeA).some((reason) => reason.kind !== "port");
  reasons.push(...listenerSettingChanges(previous, next, listens));
  reasons.push(...turnedOffUnderDevices(previous, next, connected));
  const peer = (v: BridgeRoutingView) => consoleAddress(v.peerHost, v.peerOscPort);
  // No host for B before: the devices already routed to B were turned away (fail closed), and setting
  // one lets them reach B, which is what routing them there asked for (confirmed then, in show mode).
  // Nobody is moved off a console they were on, so it asks for nothing here.
  const peerMoved = devicesRouted && viewRoutesToB(after) && viewRoutesToB(before) && before.peerHost !== "" && peer(before) !== peer(after);
  if (peerMoved) {
    reasons.push(other(`console B moved (${before.peerHost} -> ${after.peerHost || "none"}) while devices are routed to it`));
  } else if (viewRoutesToB(after) && viewRoutesToB(before) && before.peerHost !== "" && portMoved(before, after, NATIVE_PORT)) {
    reasons.push(portChange(before, after, NATIVE_PORT, { console: "B", host: before.peerHost, while: "devices are routed to it" }));
  }
  // The port is in a listener's key all the same when no device reaches a console through it (every one
  // on console B, which has no address yet): the listener restarts, or is back at another port.
  for (const port of [NATIVE_PORT, DISCOVERY_PORT]) {
    const said = consoleAMoved || (port === NATIVE_PORT && viewRoutesToB(after) && viewRoutesToB(before) && before.peerHost !== "");
    if (!said && portMoved(before, after, port) && !reasons.some((reason) => reason.kind === "port" && reason.port === port.port)) {
      reasons.push(portChange(before, after, port, { console: "A", host: before.host || after.host, while: `the bridge runs with it (${port.what})` }));
    }
  }
  if (reasons.length === 0) {
    return [];
  }
  // Only its own settings changed since: no device is routed elsewhere, and their words say it all.
  if (turnedOn && !onlyListenerSettings(reasons)) {
    reasons.unshift({ kind: "bridge-on", text: "bridge turned on with a routing other than the one it last ran with" });
  } else if (listenerBackOn && (reroutedReasons > 0 || peerMoved)) {
    const oscOnly = previous.bridgeOsc !== next.bridgeOsc && previous.bridgeNative === next.bridgeNative;
    reasons.unshift({ kind: "bridge-on", tab: oscOnly ? "config" : undefined, text: "a part of the bridge turned back on with a routing other than the one it last ran with" });
  }
  const moved = opts.movedClients?.(before, after) ?? [];
  if (moved.length > 0) {
    reasons.push(other(`connected now and moving: ${moved.join(", ")}`));
  }
  return reasons;
}

/**
 * The whole-config route (PUT) refusing, in show mode, a change that moves bridged devices to
 * another console: that route has no `confirm`; the bridge routes and tools do.
 */
export class WingBridgeShowModeGateError extends WingShowModeGateError {
  constructor(reasons: readonly GateReason[]) {
    const texts = textsOf(reasons);
    super(`Show mode is on and ${WingBridgeShowModeGateError.advice(reasons, shownReasons(texts))}`, texts);
  }

  static readonly THROUGH_BRIDGE = WingBridgeShowModeGateError.through([]);

  /** Where the change can be confirmed: the tabs that edit what it changes (GateReason.tab), or the tools, which edit it all. */
  private static through(reasons: readonly GateReason[], verb = "Change it"): string {
    const onConfigTab = reasons.filter((reason) => reason.tab === "config").length;
    const where = onConfigTab === 0 ? "the Bridge tab" : onConfigTab === reasons.length ? "the Config tab" : "the Bridge and Config tabs";
    return `${verb} through ${where} or the wing_bridge_* tools with confirm: true, not ${onConfigTab === 0 ? "the plugin config" : "a PUT of the whole plugin config"}.`;
  }

  /** What is changing, and how to make the change. */
  private static advice(reasons: readonly GateReason[], shown: string): string {
    const has = (kind: GateReason["kind"]): boolean => reasons.some((reason) => reason.kind === kind);
    const generic =
      `this config change moves bridged devices to another console (${shown}). ` + WingBridgeShowModeGateError.through(reasons);
    // Turning the bridge on is what is refused then: the Bridge tab confirms it, as any other.
    if (has("bridge-on")) {
      return generic;
    }
    // The bridge routes and tools cannot change console A's address: pointing there would be a dead end.
    if (has("console-a")) {
      return `console A's address is changing while bridged devices are routed to it (${shown}). Turn show mode off or the bridge off to move console A, then turn it back on.`;
    }
    if (has("console-a-live")) {
      return `console A's address is changing while the bridge runs with it (${shown}). Turn show mode off or the bridge off to move console A, then turn it back on.`;
    }
    if (has("discovery-host")) {
      return `console A's address is changing while the bridge answers discovery in its name (${shown}). Turn show mode off or the bridge off to move console A, then turn it back on.`;
    }
    if (has("console-a-back-on")) {
      return (
        `a part of the bridge is being turned back on for another console A than it last ran for (${shown}). ` +
        WingBridgeShowModeGateError.through(reasons, "Turn it on")
      );
    }
    if (onlyListenerSettings(reasons)) {
      return (
        `this config change restarts what bridged devices are connected to, or changes how they find it (${shown}). ` + WingBridgeShowModeGateError.through(reasons)
      );
    }
    if (reasons.every((reason) => reason.kind === "listener" || reason.kind === "part-off")) {
      return `this config change ${bridgeChangeEffect(reasons)} (${shown}). ${WingBridgeShowModeGateError.through(reasons)}`;
    }
    const ports = reasons.filter((reason) => reason.kind === "port");
    if (ports.length === 0) {
      return generic;
    }
    // The native port named when it is among the ports moved, else the discovery port.
    const native = ports.some((reason) => reason.port === "native");
    // Back on at another port: turning the bridge off and on would be refused again (another routing
    // than it last ran with), so the way is the Bridge tab's confirm.
    if (ports.every((reason) => reason.backOn)) {
      return (
        `${native ? "the native bridge" : "the bridge's discovery"} is being turned back on at another port than the one bridged tablets last used (${shown}). ` +
        WingBridgeShowModeGateError.through(reasons, "Turn it on")
      );
    }
    // Nor the consoles' native port (meterTcpPort) or discovery port: the same dead end.
    return (
      `${native ? "the consoles' native port is changing while bridged tablets are routed to them" : "console A's discovery port is changing while the bridge answers discovery with it"} (${shown}). ` +
      "Turn show mode off or the bridge off to change it, then turn it back on."
    );
  }
}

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
