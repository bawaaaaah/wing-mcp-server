// Show mode's bridge routing gate: what a change would do, live, to the devices on the bridge (moved to
// another console, cut off, or no longer finding it), and its refusal on the whole-config route.

import type { ToldAsk } from "#shared/change-asks.js";
import { matchProfile, normalizeMac, type ClientIdentity } from "../wing-bridge-identity.js";
import { consoleAddress } from "../wing-console-address.js";
import type { BridgeConsole, BridgeProfile, WingConfig } from "../wing-config.js";
import { exhaustive, shownReasons, WingShowModeGateError } from "../wing-errors.js";
import {
  BRIDGE_LISTENERS,
  DISCOVERY_PORT,
  lastRoutingOf,
  listenersRun,
  lostParts,
  NATIVE_PORT,
  recordedConsoleA,
  recordedParts,
  recordedPort,
  recordedSettings,
  routingViewOfConfig,
  unreadableRecord,
  type BridgedPort,
  type BridgeListener,
  type BridgeRoutingView,
  type ListenerSettings,
  type RecordPart,
} from "./bridge-record.js";
import { consoleAAddress, type ConsoleAAddress } from "./console-a.js";
import { bridgeChangeEffect, counted, onlyListenerSettings, other, textsOf, toldBy, type ConnectedDevices, type GateReason } from "./gate-reason.js";

/** A change that leaves the bridge on, or turns it on, as the parts of the gate below compare it. */
interface RoutingChange {
  readonly previous: WingConfig;
  readonly next: WingConfig;
  /** What the bridge runs with, or, off, last ran with (routingChange). */
  readonly before: BridgeRoutingView;
  readonly after: BridgeRoutingView;
  /** The bridge itself is turned on. */
  readonly turnedOn: boolean;
  /** The first listener back on, the bridge itself on all along: compared with the routing the last one ran with. */
  readonly listenerBackOn: boolean;
  /** Whether devices are, or come back, on the bridge: with no listener, one that never ran, nobody goes anywhere. */
  readonly devicesRouted: boolean;
  /** Whether a listener that is on could listen: nobody is connected to one that could not. */
  readonly listens: (kind: BridgeListener) => boolean;
  /** Whether some device is on a listener now: true where it is not known. */
  readonly serves: (kind: "osc" | "native") => boolean;
  /** The devices connected now that `which` keeps, by the listener that serves them: `from` the console each is on before the change, `to` the one it is on after. */
  readonly connectedWhere: (which: (from: BridgeConsole, to: BridgeConsole) => boolean) => ConnectedDevices;
}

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
  const text = `console ${moved.console} moved (${moved.host} ${change}) while ${moved.while}`;
  return { kind: "port", port: port.port, backOn, text, told: toldBy(text, routesOfBoth(before, after)) };
}

/** Console A stays where it is: only where the bridge asks who it is changes, and no device is cut off, whichever console it is on: the words are all of it. */
function discoveryPortChange(from: number | undefined, to: number | undefined, backOn: boolean): GateReason {
  const text =
    `console A's discovery port changed (${from} -> ${to})${backOn ? " since discovery last ran" : ""}: ` +
    "tablets no longer find the bridge in their list unless the console answers there, but connected ones stay connected";
  return { kind: "port", port: "discovery", backOn, text };
}

function matchKey(match: BridgeProfile["match"]): string {
  return JSON.stringify([match.ip ?? "", match.mac ? (normalizeMac(match.mac) ?? match.mac) : "", (match.model ?? "").toLowerCase()]);
}

/** Where each console that devices go to under a view is, for each kind of app (its OSC port, the native one): null for one nobody is sent to. */
const destinationsOf = (view: BridgeRoutingView): unknown => [
  viewRoutesToA(view) ? [view.host, view.oscPort, view.nativePort] : null,
  viewRoutesToB(view) ? [view.peerHost, view.peerOscPort, view.nativePort] : null,
];

/** Who goes where under a view, connected or not, "A" and "B" being the addresses they have in it: what a yes to a console moving under them, or to them moving, is bound to (toldBy). */
const routesOf = (view: BridgeRoutingView): unknown => [view.defaultConsole, view.profiles.map(({ id, match, console }) => [id, matchKey(match), console]), destinationsOf(view)];

/** Those before and after a change: another client's edit of any of them (the default console, a profile, the order, the address of a console they use) makes the same words another change. */
const routesOfBoth = (before: BridgeRoutingView, after: BridgeRoutingView): unknown => [routesOf(before), routesOf(after)];

/** A view's consoles and who goes to each. */
const wholeOf = (view: BridgeRoutingView): unknown => [view.host, view.oscPort, view.nativePort, view.discoveryPort, view.peerHost, view.peerOscPort, routesOf(view)];

/**
 * Console A's address changing under the bridge's listeners, where no device is routed to it and
 * discovery does not say so already (see consoleAReasons, which asks it only then):
 * each one's key holds that address, so it restarts and cuts its apps off, those on console B too (with
 * no host left, the native bridge stops). Or a listener turned back on for another console A than it
 * last ran for. A listener that ran while console A had no address served apps on console B only, if any:
 * giving it its first one cuts those off while it runs, and nobody when it is turned back on. Null
 * when neither.
 */
function consoleAUnderListeners({ previous, next, before, after, listens }: RoutingChange): GateReason | null {
  const now = consoleAAddress(next);
  const moved = listenersOfAnotherConsoleA(previous, next, viewRoutesToB(before));
  const [live, back] = [moved.filter(({ running }) => running), moved.filter(({ running }) => !running)];
  // The running ones are told first: what they cut off is happening now.
  const was = (live[0] ?? back[0])?.was;
  if (!was) {
    return null;
  }
  const change = was.host === now.host ? `${was.host || "none"}:${was.oscPort} -> ${now.host || "none"}:${now.oscPort}` : `${was.host || "none"} -> ${now.host || "none"}`;
  const names = (listeners: typeof moved): string => listeners.map(({ what }) => what).join(", ");
  if (live.length > 0) {
    const cutsOff = live.some(({ kind }) => listens(kind));
    const text = `console A moved (${change}) while the bridge runs with its address (${names(live)})${cutsOff ? ": connected devices are cut off" : ""}`;
    return { kind: "console-a-live", text, told: toldBy(text, [was, now, routesOfBoth(before, after)]) };
  }
  const oscBackOn = back.some(({ kind }) => kind === "osc");
  const since = `console A moved (${change}) since the bridge last ran with its address (${names(back)}, turned back on)`;
  return { kind: "console-a-back-on", tab: oscBackOn && previous.bridgeOsc !== next.bridgeOsc ? "config" : undefined, text: since, told: toldBy(since, [was, now, routesOfBoth(before, after)]) };
}

/** The listeners `next` keeps on or turns back on for another console A (`was`) than theirs before: `running` in `previous`, or not. */
function listenersOfAnotherConsoleA(
  previous: WingConfig,
  next: WingConfig,
  routesToB: boolean,
): { readonly kind: BridgeListener; readonly what: string; readonly running: boolean; readonly was: ConsoleAAddress }[] {
  const now = consoleAAddress(next);
  return BRIDGE_LISTENERS.flatMap((listener) => {
    const { kind, what } = listener;
    const running = previous.bridgeEnabled && listener.on(previous);
    // Only its host cleared: still wanted, and stopped.
    const wanted = running ? listener.on({ ...next, host: previous.host }) : listener.on(next);
    const was = wanted ? recordedConsoleA(previous, listener) : undefined;
    // Only the OSC bridge talks to console A's OSC port.
    if (!was || (was.host === now.host && (kind !== "osc" || was.oscPort === now.oscPort))) {
      return [];
    }
    // Without an address for console A, it served console B's devices only, if any: they are cut off while it runs.
    return was.host === "" && !(running && routesToB) ? [] : [{ kind, what, running, was }];
  });
}

/** What a port or an interface changing does where nobody is connected: the listener is turned back on, could not listen, or has no app on it now. */
const NOBODY_ON_IT = "apps set to the old one will no longer reach it";

/**
 * What each of the listeners' settings changing does, and how an empty one reads. `kinds`: the listeners
 * it is a setting of. `nobodyOn`: what it does instead of `then` where nobody is connected to them (absent: the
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
function listenerSettingChanges({ previous, next, before, after, listens, serves }: RoutingChange): GateReason[] {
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
        `${what} changed (${was?.[key] || empty} -> ${now[key] || empty})${running ? "" : " since it last ran"}: `,
    );
    const nobody = nobodyOn ?? then;
    const effect = listening.some(({ kind }) => kind === "discovery" || serves(kind)) ? then : nobody;
    // What a yes is bound to does not hold whether somebody is on it now: the last one leaving is not another question.
    const asked = listening.length > 0 ? then : nobody;
    // Those of discovery cut nobody off, whichever console they are on: their words are all of it.
    const bound = !kinds.includes("discovery");
    return [...new Set(said)].map((text) => ({ kind: "listener", tab, text: `${text}${effect}`, ...(bound ? { told: toldBy(`${text}${asked}`, routesOfBoth(before, after)) } : {}) }));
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

/** Those of a listener turned off under them, whether it is alone or the whole bridge is. */
const toldPerPart = ({ osc, native }: ConnectedDevices): ToldAsk[] => [
  ...(osc > 0 ? [{ ask: "osc off", devices: osc }] : []),
  ...(native > 0 ? [{ ask: "native off", devices: native }] : []),
];

/** The connected devices that move, each as movedClients() names it, and the console it goes to. */
function movingReason(moved: readonly string[]): GateReason {
  const each = new Map<string, number>();
  for (const device of moved) {
    each.set(device, (each.get(device) ?? 0) + 1);
  }
  const toB = moved.filter((device) => device.endsWith("-> B")).length;
  return {
    kind: "moving",
    to: { A: moved.length - toB, B: toB },
    told: [...each].map(([device, devices]) => ({ ask: `moving: ${device}`, devices })),
    text: `connected now and moving: ${[...each.keys()].join(", ")}`,
  };
}

/**
 * What a change turns off of the bridge while devices are connected to it: they are cut off. The whole
 * bridge is one part, said once. Discovery cuts nobody off, but the tablets connected through what it announces do not find it
 * again. Nobody connected: nothing to say. The native bridge turned off takes discovery with it, said once.
 */
export function turnedOffUnderDevices(previous: WingConfig, next: WingConfig, connected: () => ConnectedDevices): GateReason[] {
  if (!previous.bridgeEnabled) {
    return [];
  }
  if (!next.bridgeEnabled) {
    const now = connected();
    const devices = [...(now.osc > 0 ? [counted(now.osc, "OSC app")] : []), ...(now.native > 0 ? [counted(now.native, "tablet")] : [])];
    return devices.length > 0 ? [{ kind: "part-off", part: "bridge", devices: now.osc + now.native, told: toldPerPart(now), text: `the bridge will be turned off: ${devices.join(" and ")} will be disconnected` }] : [];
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
    reasons.push({ kind: "part-off", part: "osc", devices: osc, tab: "config", told: toldPerPart({ osc, native: 0 }), text: `the OSC bridge will be turned off: ${counted(osc, "OSC app")} will be disconnected` });
  }
  if (parts.includes("native") && native > 0) {
    reasons.push({ kind: "part-off", part: "native", devices: native, told: toldPerPart({ osc: 0, native }), text: `native apps will no longer be served: ${counted(native, "tablet")} will be disconnected` });
  } else if (parts.includes("discovery") && native > 0) {
    reasons.push({
      kind: "part-off",
      part: "discovery",
      devices: native,
      told: [{ ask: "discovery off", devices: native }],
      text: `the bridge will no longer appear in the apps' list: ${counted(native, "tablet")} will not find it there again after a disconnection`,
    });
  }
  return reasons;
}

/** A connected device: who it is, and the listener that serves it (absent: not known, it counts as an OSC app). */
export type ConnectedIdentity = ClientIdentity & { readonly listener?: "osc" | "native" };

export interface BridgeRoutingGateOptions {
  /**
   * How devices were routed when the bridge was last on: turning it back on is compared with that
   * (a routing change saved while it was off moves the devices that were on it). Null: it has not
   * run in this process.
   */
  lastActive?: BridgeRoutingView | null;
  /** The connected clients whose console differs between two routings, one entry a connection ("10.0.0.21 (SM-X700): A -> B"). */
  movedClients?: (before: BridgeRoutingView, after: BridgeRoutingView) => string[];
  /** How many devices are connected now. Absent: none. */
  connected?: () => ConnectedDevices;
  /** Who they are, one entry a connection, as far as is known (a MAC not looked up yet: null). Absent: nobody. */
  identities?: () => readonly ConnectedIdentity[];
  /** The Origin of each device connected from one (a web page, an app's WebView). */
  readonly origins?: () => readonly string[];
  /** The listeners that are on and could not listen: nobody is connected to them. Absent: none. */
  notListening?: () => readonly BridgeListener[];
}

/** `ran`: the routing the bridge runs with in `previous`, or, off there, last ran with. */
function routingChange(previous: WingConfig, next: WingConfig, ran: BridgeRoutingView, { listens, serves }: Pick<RoutingChange, "listens" | "serves">, identities: () => readonly ConnectedIdentity[]): RoutingChange {
  const turnedOn = !previous.bridgeEnabled;
  const [ranBefore, runsAfter] = [listenersRun(previous), listenersRun(next)];
  const listenerBackOn = !turnedOn && !ranBefore && runsAfter;
  const before: BridgeRoutingView = {
    ...ran,
    ...(ranBefore ? undefined : recordedParts(previous).lastRouting),
    // The native and discovery ports the native bridge last ran with, when it is off now (kept in the config's record).
    lastNativePort: ran.nativePort ?? recordedPort(previous, NATIVE_PORT),
    lastDiscoveryPort: ran.discoveryPort ?? recordedPort(previous, DISCOVERY_PORT),
  };
  const after = routingViewOfConfig(next);
  const consoleOf = (view: BridgeRoutingView, identity: ClientIdentity): BridgeConsole => matchProfile(view.profiles, identity)?.console ?? view.defaultConsole;
  return {
    previous,
    next,
    before,
    after,
    turnedOn,
    listenerBackOn,
    devicesRouted: turnedOn ? runsAfter : ranBefore || (listenerBackOn && lastRoutingOf(previous) !== undefined),
    listens,
    serves,
    connectedWhere: (which) => {
      const kept = identities().filter((identity) => which(consoleOf(before, identity), consoleOf(after, identity)));
      const native = kept.filter(({ listener }) => listener === "native").length;
      return { osc: kept.length - native, native };
    },
  };
}

/** The default console or the profiles changing, with a device routed to console B before or after. */
function reroutedReasons({ before, after, devicesRouted }: RoutingChange): GateReason[] {
  if (!devicesRouted || !(viewRoutesToB(before) || viewRoutesToB(after))) {
    return [];
  }
  return [...(before.defaultConsole === after.defaultConsole ? [] : [other(`default console ${before.defaultConsole} -> ${after.defaultConsole}`, routesOfBoth(before, after))]), ...profileRoutingChanges(before, after)];
}

/** Profiles added, sent to another console, given other criteria, removed or reordered. Each bound to that profile (two may have one name) and to where everyone goes, before and after. */
function profileRoutingChanges(before: BridgeRoutingView, after: BridgeRoutingView): GateReason[] {
  const was = new Map(before.profiles.map((p) => [p.id, p]));
  const now = new Map(after.profiles.map((p) => [p.id, p]));
  const reasons: GateReason[] = [];
  const routes = routesOfBoth(before, after);
  for (const profile of after.profiles) {
    const old = was.get(profile.id);
    const decided = [profile.id, routes];
    if (!old) {
      reasons.push(other(`new profile "${profile.name}" on console ${profile.console}`, decided));
      continue;
    }
    if (old.console !== profile.console) {
      reasons.push(other(`profile "${profile.name}" console ${old.console} -> ${profile.console}`, decided));
    }
    if (matchKey(old.match) !== matchKey(profile.match)) {
      reasons.push(other(`profile "${profile.name}" now matches other devices (console ${profile.console})`, decided));
    }
  }
  for (const profile of before.profiles) {
    if (!now.has(profile.id)) {
      reasons.push(other(`profile "${profile.name}" removed: its devices go from console ${profile.console} to another profile's or ${after.defaultConsole}`, [profile.id, routes]));
    }
  }
  const order = (v: BridgeRoutingView) => v.profiles.filter((p) => was.has(p.id) && now.has(p.id)).map((p) => p.id).join("\u0000");
  if (order(before) !== order(after)) {
    reasons.push(other("profiles reordered: a tie between equally specific profiles may now go the other way", routes));
  }
  return reasons;
}

/** Console A moving under the devices routed to it or the discovery that answers as it, else under the listeners that hold its address. */
function consoleAReasons(change: RoutingChange): GateReason[] {
  const reasons = consoleAMoves(change);
  // Not said already: a host moved is one move, whatever it does.
  const underListeners = saysConsoleAMoved(reasons) ? null : consoleAUnderListeners(change);
  return underListeners ? [...reasons, underListeners] : reasons;
}

/** Among consoleAReasons(): that console A's address changed, rather than one of its ports the native bridge uses. */
const saysConsoleAMoved = (consoleA: readonly GateReason[]): boolean => consoleA.some((reason) => reason.kind !== "port");

function consoleAMoves(change: RoutingChange): GateReason[] {
  const { before, after } = change;
  const { host } = before;
  if (!host) {
    return [];
  }
  const routedToA = devicesStayOnA(change);
  if (host !== after.host) {
    const aMoved = `console A moved (${host} -> ${after.host || "none"})`;
    // How many are connected is told with what the listeners' restart cuts off (toldWith), here and for its ports.
    const [routed, found] = [`${aMoved} while devices are routed to it`, `${aMoved} while tablets find the bridge through it`];
    if (routedToA) {
      return [{ kind: "console-a", text: routed, told: toldBy(routed, [wholeOf(before), wholeOf(after)]) }];
    }
    return discoveryStays(change) ? [{ kind: "discovery-host", text: found, told: toldBy(found, [before.discoveryPort, after.discoveryPort]) }] : [];
  }
  const reasons: GateReason[] = [];
  // A port missing on either side (a record saved by an older server) is not compared.
  // Only the OSC bridge talks to that port: with the native one alone, nothing moves.
  if (devicesStayOnA(change, ["osc"]) && before.oscPort !== undefined && after.oscPort !== undefined && before.oscPort !== after.oscPort) {
    const text = `console A moved (${host}:${before.oscPort} -> ${host}:${after.oscPort}) while devices are routed to it`;
    reasons.push({ kind: "console-a", text, told: toldBy(text, routesOfBoth(before, after)) });
  }
  if (routedToA && portMoved(before, after, NATIVE_PORT)) {
    reasons.push(portChange(before, after, NATIVE_PORT, { console: "A", host, while: "devices are routed to it" }));
  }
  if (portMoved(before, after, DISCOVERY_PORT)) {
    reasons.push(portChange(before, after, DISCOVERY_PORT, { console: "A", host, while: "tablets find the bridge through it" }));
  }
  return reasons;
}

/** Devices are routed to console A before and after, on a bridge with a listener (of `kinds`) on. */
function devicesStayOnA({ previous, next, before, after, turnedOn }: RoutingChange, kinds: readonly BridgeListener[] = BRIDGE_LISTENERS.map(({ kind }) => kind)): boolean {
  // Turned on: by the listeners it comes back with; running: by those it had. Its host cleared alone does not count as one off.
  const served = turnedOn ? { ...next, host: before.host } : previous;
  return BRIDGE_LISTENERS.some((listener) => kinds.includes(listener.kind) && listener.on(served)) && viewRoutesToA(before) && viewRoutesToA(after);
}

/**
 * The bridge answers discovery as console A before and after, wherever the devices are routed. Console A's
 * host cleared while it runs stops it (that counts); cleared while it was off, nothing answers before or after.
 */
function discoveryStays({ next, before, turnedOn }: RoutingChange): boolean {
  return before.discoveryPort !== undefined && DISCOVERY_PORT.inUse(turnedOn ? next : { ...next, host: before.host }) !== undefined;
}

/**
 * Devices are routed to console B before and after, and it had an address. With no host for B before, the
 * devices already routed to B were turned away (fail closed), and setting one lets them reach B, which is
 * what routing them there asked for (confirmed then, in show mode): nobody is moved off a console they were
 * on, so it asks for nothing.
 */
const devicesStayOnB = ({ before, after }: RoutingChange): boolean => viewRoutesToB(after) && viewRoutesToB(before) && before.peerHost !== "";

/** Console B moving under the devices routed to it. */
function peerMoved(change: RoutingChange): boolean {
  const peer = (v: BridgeRoutingView) => consoleAddress(v.peerHost, v.peerOscPort);
  return change.devicesRouted && devicesStayOnB(change) && peer(change.before) !== peer(change.after);
}

/** Console B keeping its host, its OSC port alone changing: only the OSC bridge talks to it. */
const peerPortAlone = ({ before, after }: RoutingChange): boolean => before.peerHost === after.peerHost;

/**
 * The connected devices the routing of a change cuts off, no listener of the bridge restarting, by the listener
 * that serves them: each one sent to the other console (it reconnects there), whatever else sends devices where, and
 * each one on console B when that moves; one that is both, once. Undefined: it changes neither where devices go
 * nor where console B is, or nobody could be on the bridge.
 */
export function devicesRerouted(previous: WingConfig, next: WingConfig, gate: () => BridgeRoutingGateOptions): ConnectedDevices | undefined {
  if (!previous.bridgeEnabled || !next.bridgeEnabled || !listenersRun(previous)) {
    return undefined;
  }
  const change = routingChange(previous, next, routingViewOfConfig(previous), { listens: () => true, serves: () => true }, () => gate().identities?.() ?? []);
  const bMoved = peerMoved(change);
  if (!bMoved && reroutedReasons(change).length === 0) {
    return undefined;
  }
  const { osc } = change.connectedWhere((from, to) => from !== to || (bMoved && from === "B"));
  const { native } = change.connectedWhere((from, to) => from !== to || (bMoved && from === "B" && !peerPortAlone(change)));
  return { osc, native };
}

/** Console B, or the native port it serves tablets at, moving under the devices routed to it. */
function peerReasons(change: RoutingChange): GateReason[] {
  const { before, after } = change;
  if (peerMoved(change)) {
    // The port alone: said, "10.0.0.2 -> 10.0.0.2" telling nothing. Only the OSC bridge talks to it.
    const portAlone = peerPortAlone(change);
    const [from, to] = portAlone ? [`:${before.peerOscPort}`, `:${after.peerOscPort}`] : ["", ""];
    // None of the bridge's parts ran: nobody is on it to cut off.
    const { osc, native } = listenersRun(change.previous) ? change.connectedWhere((was) => was === "B") : { osc: 0, native: 0 };
    const devices = portAlone ? osc : osc + native;
    const text = `console B moved (${before.peerHost}${from} -> ${after.peerHost || "none"}${to}) while devices are routed to it`;
    return [{ kind: "console-b", text, told: toldBy(text, [consoleAddress(before.peerHost, before.peerOscPort), consoleAddress(after.peerHost, after.peerOscPort), routesOfBoth(before, after)], devices) }];
  }
  return devicesStayOnB(change) && portMoved(before, after, NATIVE_PORT)
    ? [portChange(before, after, NATIVE_PORT, { console: "B", host: before.peerHost, while: "devices are routed to it" })]
    : [];
}

/**
 * The native and discovery ports moved that `consoleA` and `peer` (consoleAReasons, peerReasons) do not
 * say. A port is in a listener's key all the same when no device reaches a console through it (every one
 * on console B, which has no address yet): the listener restarts, or is back at another port.
 */
function untoldPortReasons(change: RoutingChange, consoleA: readonly GateReason[], peer: readonly GateReason[]): GateReason[] {
  if (saysConsoleAMoved(consoleA)) {
    return [];
  }
  const { before, after } = change;
  const told = (port: BridgedPort): boolean =>
    (port === NATIVE_PORT && devicesStayOnB(change)) || [...consoleA, ...peer].some((reason) => reason.kind === "port" && reason.port === port.port);
  return [NATIVE_PORT, DISCOVERY_PORT]
    .filter((port) => !told(port) && portMoved(before, after, port))
    .map((port) => portChange(before, after, port, { console: "A", host: before.host || after.host, while: `the bridge runs with it (${port.what})` }));
}

/** What comes first when the bridge, or the first of its listeners, is turned on with another routing (`reasons`) than it last ran with. */
function backOnReasons(change: RoutingChange, reasons: readonly GateReason[], rerouted: boolean): GateReason[] {
  const { previous, next, turnedOn, listenerBackOn } = change;
  const backOn = (text: string, tab?: "config"): GateReason[] => [{ kind: "bridge-on", tab, text, told: toldBy(text, [wholeOf(change.before), wholeOf(change.after)]) }];
  // Only its own settings changed since: no device is routed elsewhere, and their words say it all.
  if (turnedOn && !onlyListenerSettings(reasons)) {
    return backOn("bridge turned on with a routing other than the one it last ran with");
  }
  if (listenerBackOn && (rerouted || peerMoved(change))) {
    const oscOnly = previous.bridgeOsc !== next.bridgeOsc && previous.bridgeNative === next.bridgeNative;
    return backOn("a part of the bridge turned back on with a routing other than the one it last ran with", oscOnly ? "config" : undefined);
  }
  return [];
}

/**
 * A listener turned on whose last run the record held and no longer says (lostParts): nothing is compared
 * with a part that is gone, so it is asked about as such. What concerns only a listener that stays off, or
 * one that has run all along, is not.
 */
function lostRecordReasons(previous: WingConfig, next: WingConfig): GateReason[] {
  const kinds = BRIDGE_LISTENERS.filter((listener) => listener.on(next) && !(previous.bridgeEnabled && listener.on(previous))).map(({ kind }) => kind);
  const concerns = (part: RecordPart): boolean => {
    switch (part) {
      case "lastListeners":
        return true;
      case "oscPort":
        // What the bridge ran with as it was turned off; running, the config says it.
        return !previous.bridgeEnabled;
      case "lastRouting":
        return !listenersRun(previous);
      case "lastConsoleA.osc":
      case "lastListeners.osc":
        return kinds.includes("osc");
      case "nativePort":
      case "lastNativePort":
      case "lastConsoleA.native":
      case "lastListeners.native":
        return kinds.includes("native");
      case "discoveryPort":
      case "lastDiscoveryPort":
      case "lastConsoleA.discovery":
      case "lastListeners.discovery":
        return kinds.includes("discovery");
      case "lastRights":
      case "lastRights.safes":
      case "lastRights.profiles":
        // The rights gate's.
        return false;
      default:
        exhaustive(part);
        return true;
    }
  };
  if (kinds.length === 0 || !lostParts(previous).some(concerns)) {
    return [];
  }
  const turnedOn = previous.bridgeEnabled ? "a part of the bridge turned back on" : "bridge turned on";
  const text = `${turnedOn}, and part of what it last ran with cannot be read from the saved config: its devices may go to another console, or no longer find it`;
  return [{ kind: "bridge-on", text, told: toldBy(text, wholeOf(routingViewOfConfig(next))) }];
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
 *   (lastConsoleA, lastListeners), or without those settings being known, or part of the record being lost;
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
    const text = "bridge turned on, and the routing it last ran with cannot be read from the saved config";
    return unreadableRecord(previous) ? [{ kind: "bridge-on", text, told: toldBy(text, wholeOf(routingViewOfConfig(next))) }] : [];
  }
  const notListening = opts.notListening?.() ?? [];
  const on = { listens: (kind: BridgeListener) => !notListening.includes(kind), serves: (kind: "osc" | "native") => !opts.connected || opts.connected()[kind] > 0 };
  const change = routingChange(previous, next, ran, on, () => opts.identities?.() ?? []);
  const rerouted = reroutedReasons(change);
  const consoleA = consoleAReasons(change);
  const peer = peerReasons(change);
  const reasons = [
    ...rerouted,
    ...consoleA,
    ...listenerSettingChanges(change),
    ...turnedOffUnderDevices(previous, next, connected),
    ...peer,
    ...untoldPortReasons(change, consoleA, peer),
  ];
  const lost = lostRecordReasons(previous, next);
  if (reasons.length === 0) {
    return lost;
  }
  const moved = opts.movedClients?.(change.before, change.after) ?? [];
  return [...lost, ...backOnReasons(change, reasons, rerouted.length > 0), ...reasons, ...(moved.length > 0 ? [movingReason(moved)] : [])];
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
