import { WingBridgeOsc, type BridgeBlockedWrite, type BridgeOscClientInfo, type WingBridgeOscStats } from "./wing-bridge-osc.js";
import { BridgeIdentityDirectory, type BridgeClient, type ConnectedClient } from "./wing-bridge-directory.js";
import { BridgeListeners, LISTENER_KINDS, type BridgeListenErrors } from "./wing-bridge-listeners.js";
import { countSafes, INSERTS_GIVEN, type ClientPolicy, type InsertKind, type SafeRules } from "./wing-bridge-safes.js";
import { consoleUnder, peerEndpointKey, routingViewOfSettings, type BridgeSettings } from "./wing-bridge-settings.js";
import { BridgeConsoleSide, type BridgeSideHost, type InsertNode, type InsertStrip } from "./wing-bridge-side.js";
import { matchProfile, parseDeviceModel, type ClientIdentity } from "./wing-bridge-identity.js";
import type { BridgeMeterStatus, WingBridgeMeters } from "./wing-bridge-meters.js";
import { WingNativeProxy, type NativeConsoleStatus, type NativeMeterSession, type NativeProxyStatus } from "./wing-bridge-native.js";
import { WingDiscoveryResponder, type DiscoveryResponderStatus } from "./wing-bridge-discovery.js";
import {
  POLICY_GLOBAL,
  POLICY_PENDING,
  ROUTE_IDENTIFYING,
  assertNever,
  invalidRoute,
  isConsoleId,
  refusedRoute,
  requireConfigured,
  routedTo,
  type RouteDecision,
  type RoutePolicy,
  type TransportRoute,
} from "./wing-bridge-route.js";
import type { WingDiscoveryResult } from "./wing-discovery.js";
import { WingMeterClient } from "./wing-meter-client.js";
import { BRIDGE_CONSOLES, emptyBridgeSafes, type BridgeConsole, type BridgeProfile, type BridgeSafes } from "./wing-config.js";
import { consoleAddress } from "./wing-console-address.js";
import { errorMessage, exhaustive, type FieldProblem } from "./wing-errors.js";
import type { WingOscClient, WingParamChange } from "./wing-osc-client.js";
import type { WingStateCache } from "./wing-state-cache.js";
import { SYNC_SCENE_CHANGE_PATHS } from "./wing-sync.js";
import type { BridgeRoutingGateOptions, BridgeRoutingView } from "./wing-show-mode.js";

export { listenFailure, type BridgeListenErrors } from "./wing-bridge-listeners.js";
export {
  applyProfilesChange,
  applySafesChange,
  BRIDGE_CONFIGURE_SHAPE,
  BRIDGE_PROFILES_SHAPE,
  BRIDGE_SAFES_SHAPE,
  configureBridge,
  setBridgeProfiles,
  setBridgeSafes,
  WingBridgeConfirmRequiredError,
  type BridgeChangeHow,
  type BridgeConfigureInput,
  type BridgeProfilesMode,
  type BridgeSafesChange,
  type BridgeSafesMode,
} from "./wing-bridge-ops.js";
export { bridgeNeedsPeer, bridgeRoutesToB, bridgeRoutingIssue, bridgeSettingsFromConfig, consoleUnder, type BridgeSettings } from "./wing-bridge-settings.js";
export { BRIDGE_OSC_ANSWER_WITHIN_MS, oscReachability } from "./wing-bridge-side.js";

/** One console as the bridge sees it: where it is, and what of the bridge is on it. */
export interface BridgeConsoleStatus {
  /** False while the console has no address (B: no sync peer host): devices routed to it are refused. */
  configured: boolean;
  host: string;
  /** Devices no profile matches go here. */
  isDefault: boolean;
  /** Profiles routing their devices here. */
  profiles: string[];
  /** Connected clients (OSC and native) served by it. */
  clients: number;
  /** The native proxy's connection to it and its node map (null while the native bridge is off). */
  native: NativeConsoleStatus | null;
  /** OSC upstream sockets open towards it. */
  oscUpstreamSockets: number;
  /** Console B only: whether the server's OSC client to it (shared with sync) is attached. */
  oscClient: "attached" | "none";
  /**
   * Whether the console answers the server's OSC client (the plugin reads a leaf of each console it
   * has a client for every 7 s): "reachable" when something came from it within
   * BRIDGE_OSC_ANSWER_WITHIN_MS, "unreachable" when nothing did although the client has been open that
   * long, "unknown" with no client or one opened since.
   */
  oscReachable: "reachable" | "unreachable" | "unknown";
  /** When the console last answered the server's OSC client (ms since the epoch); null: never yet, or no client. */
  oscLastAnswerAt: number | null;
  safesState: "none" | "resolving" | "ready";
}

export interface BridgeStatus {
  enabled: boolean;
  osc: (WingBridgeOscStats & { enabled: boolean }) | null;
  /** `port`: the configured native port (bridgeNativePort), also while the proxy is off (`proxy` null). */
  native: { enabled: boolean; available: true; port: number; proxy: NativeProxyStatus | null; meters: BridgeMeterStatus };
  /** `name` is the configured one; empty means the default, "<console name>-BR". */
  discovery: { enabled: boolean; available: true; name: string; responder: DiscoveryResponderStatus | null };
  bindAddress: string;
  protectGlobal: boolean;
  safes: BridgeSafes;
  /** How `safes` reads: protected strips (blacklist) or the only writable ones (whitelist). */
  safesMode: "blacklist" | "whitelist";
  safesScope: "mix" | "full";
  safeCount: number;
  /** "ready" once every safe channel/aux's input patch is known; until then all of /io/in is refused. */
  safesState: "none" | "resolving" | "ready";
  protectedRoots: string[];
  profiles: BridgeProfile[];
  /** The console a device no profile matches is served by. */
  defaultConsole: BridgeConsole;
  /** Each console's side of the bridge. */
  consoles: Record<BridgeConsole, BridgeConsoleStatus>;
  clients: (BridgeOscClientInfo & { transport: "osc" | "native"; identity: BridgeClientIdentityStatus })[];
  recentBlocks: BridgeBlockedWrite[];
  /** Setups that work but may not do what was meant (a profile on B matching on model only, ...). */
  warnings: string[];
  /**
   * Why each listener is not listening although it should (its port taken, say), in plain words; null
   * when it listens or is off. Cleared when it starts, is turned off, or its settings change.
   */
  listenErrors: BridgeListenErrors;
  /** listenErrors in one line (WingBridge.listenErrorSummary), for a reader that shows one: null when every listener that should listen does. */
  listenError: string | null;
  /** The last other failure (console B's meters, a console's subscription); cleared when the consoles move. */
  lastError: string | null;
}

/** Who a client is, as far as the bridge can tell, and which profile that gives it. */
export interface BridgeClientIdentityStatus {
  mac: string | null;
  model: string | null;
  /** The matching profile's id, or null for the global safes; undefined while still identifying. */
  profile: string | null | undefined;
}

const MAX_RECENT_BLOCKS = 50;

/** A push on one of these, for a safe strip, means its input patch changed: resolve it again. */
const CONN_PATH_RE = /^\/(ch|aux)\/(\d+)\/in\/conn\/(grp|in|altgrp|altin)$/;
/** How long console B's meter connection stays open after its last tablet stops metering. */
const PEER_METER_LINGER_MS = 30_000;

/**
 * What the bridge's `lastError` (console B's meters, a console's subscription or I/O sizes) is about:
 * only a change here makes it history; a safe or a profile name edited does not.
 */
function consolesKey(s: BridgeSettings | null): string {
  return s ? JSON.stringify([s.enabled, s.osc, s.native, consoleAddress(s.consoleHost, s.consoleOscPort), s.consoleNativePort, peerEndpointKey(s)]) : "";
}

/** What decides which console each device reaches: a change re-points (or lets go) connected ones. */
function routingKey(s: BridgeSettings): string {
  return JSON.stringify([s.defaultConsole ?? "A", s.profiles.map((p) => [p.id, p.match, p.console]), peerEndpointKey(s)]);
}

/** The status's `identity.profile`: undefined while identifying or pending, null when refused or under the global safes. */
function statusProfile(route: RouteDecision): string | null | undefined {
  switch (route.kind) {
    case "identifying":
      return undefined;
    case "refused":
      return null;
    case "routed": {
      // A routed decision built without a policy (plain JS, a cast) is shown as pending, never thrown.
      const policy = route.policy as RoutePolicy | null | undefined;
      switch (policy?.kind) {
        case undefined:
        case "pending":
          return undefined;
        case "global":
          return null;
        case "profile":
          return policy.id;
        default:
          exhaustive(policy);
          return undefined;
      }
    }
    default:
      return assertNever(route, "route");
  }
}

/** `live`, when its console A (native) is `started`'s as compared (consoleAddress); otherwise null. */
function sameConsole(started: BridgeSettings, live: BridgeSettings | null): BridgeSettings | null {
  return live && consoleAddress(live.consoleHost, live.consoleNativePort) === consoleAddress(started.consoleHost, started.consoleNativePort) ? live : null;
}

/** Which FX an insert holds: an allow-list may give that FX's parameters, so the bridge follows it. */
const INSERT_PATH_RE = /^\/(ch|aux|bus|main|mtx)\/(\d+)\/(preins|postins)\/ins$/;

/** A processing model leaf: changing it gives the nodes below its parent new ids (assumed, A15). */
const MODEL_PATH_RE = /^(.*)\/\$?mdl$/i;

/**
 * How long a device whose console depends on its MAC address is held while that MAC is unknown
 * (ARP not answering yet) before it is refused. The native proxy holds a tablet as long.
 */
export const IDENTIFY_HOLD_MS = 5000;

/**
 * Tablets and OSC apps connect to this server instead of the console, so the console sees one
 * connection, and strips marked safe cannot be changed from them. Owned by WingPlugin for the
 * process lifetime like the OSC mirror, and wired to whichever OSC client is current
 * (`attachClient`). Safes bind only bridged clients: MCP tools and the dashboard are not affected.
 *
 * Three listeners, each started and stopped on its own: `osc` (OSC apps), `native` (WING-Q,
 * Co-Pilot, WING Edit: all of them on one console connection, meters served from the server's own
 * subscription by `meters`) and `discovery` (answers WING? so those apps list the bridge).
 *
 * Two consoles: each device is routed, by its profile (or `defaultConsole`), to console A (the
 * server's own) or B (the sync peer, `attachPeerClient`), and everything of it — requests, writes,
 * values, meters, safes — stays on that console. A device routed to a console that is not
 * configured or not reachable is refused, never served by the other one.
 */
export class WingBridge {
  private settings: BridgeSettings | null = null;
  private readonly listeners: BridgeListeners<{ osc: WingBridgeOsc; native: WingNativeProxy; discovery: WingDiscoveryResponder }>;
  private routingKeyInUse = "";
  /** How devices were routed when the bridge was last on (in this process): see bridgeRoutingChangesNeedingConfirm. */
  private lastActiveRouting: BridgeRoutingView | null = null;
  private readonly sides: Record<BridgeConsole, BridgeConsoleSide>;
  /** Console B's meter connection, opened for the first tablet on B that asks for meters. */
  private peerMeterClient: WingMeterClient | null = null;
  private peerMeterLinger: NodeJS.Timeout | null = null;
  /** Who each client is, from its address, user agent and MAC. */
  private readonly identities: BridgeIdentityDirectory;
  private readonly recentBlocks: BridgeBlockedWrite[] = [];
  private lastError: string | null = null;

  /** `now`: the clock identity ages are on (absent: the identity clock; a test's own). */
  constructor(
    private readonly cache: WingStateCache,
    now?: () => number,
  ) {
    const host: BridgeSideHost = {
      configured: () => this.settings !== null,
      enabled: () => !!this.settings?.enabled,
      usesB: () => this.usesB(),
      safeStrips: (kind) => this.safeStrips(kind),
      insertStrips: () => this.insertStrips(),
      rulesChanged: () => this.rebuildRules(),
      noteError: (message) => (this.lastError = message),
      onPush: (consoleId, msg) => this.osc?.handleConsolePush(msg.address, msg.args, consoleId),
      onChange: (consoleId, change) => this.onConsoleChange(consoleId, change),
    };
    this.identities = new BridgeIdentityDirectory(
      {
        profiles: () => this.settings?.profiles ?? [],
        connected: () => this.connectedClients(),
        identityChanged: (address) => this.recheckRoutes(address),
      },
      now,
    );
    this.listeners = new BridgeListeners({
      osc: {
        create: (settings) => this.createOsc(settings),
        stop: (osc) => osc.close(),
        // Console B may have moved while the listener was starting.
        started: (osc) => osc.setPeer(this.peerOscEndpoint()),
        kept: (osc, settings) => osc.retype(settings.consoleHost, this.peerOscEndpoint()),
      },
      native: { create: (settings) => this.createNative(settings), stop: (native) => native.stop() },
      discovery: {
        create: (settings) => this.createDiscovery(settings),
        stop: (discovery) => discovery.close(),
        started: (discovery) => this.setMeterSender((packet, port, address) => discovery.send(packet, port, address)),
        stopping: () => this.setMeterSender(null),
      },
    });
    // Console A's changes come from the plugin's own subscription (onParamChange); B's from the side's.
    this.sides = { A: new BridgeConsoleSide("A", host, { cache: this.cache, subscribes: false }), B: new BridgeConsoleSide("B", host, { cache: null, subscribes: true }) };
  }

  /** The OSC listener, null while it is not listening; as the two below. */
  private get osc(): WingBridgeOsc | null {
    return this.listeners.get("osc");
  }

  private get native(): WingNativeProxy | null {
    return this.listeners.get("native");
  }

  private get discovery(): WingDiscoveryResponder | null {
    return this.listeners.get("discovery");
  }

  /** Console A's side (the single-console bridge, as before). */
  private get rules(): SafeRules {
    return this.sides.A.rules;
  }

  /** Applies `next`; restarts the OSC listener only when its port, interface or console changed. Never throws. */
  configure(next: BridgeSettings): Promise<void> {
    const previous = this.settings;
    this.settings = next;
    // An earlier failure describes the consoles it happened with: moved (or the bridge turned off or on), it is history.
    if (consolesKey(previous) !== consolesKey(next)) {
      this.lastError = null;
    }
    this.identities.profilesChanged();
    const peerMoved = peerEndpointKey(previous) !== peerEndpointKey(next);
    if (peerMoved) {
      this.closePeerMeters();
    }
    if (
      !previous ||
      peerMoved ||
      // Turned on: what was read while it was off (or never read: a console back meanwhile, no retry
      // running while off) is read again.
      (next.enabled && !previous.enabled) ||
      JSON.stringify(previous.safes) !== JSON.stringify(next.safes) ||
      previous.protectGlobal !== next.protectGlobal ||
      previous.safesMode !== next.safesMode ||
      previous.safesScope !== next.safesScope ||
      (previous.defaultConsole ?? "A") !== (next.defaultConsole ?? "A") ||
      JSON.stringify(previous.profiles) !== JSON.stringify(next.profiles)
    ) {
      if (previous && next.enabled && !previous.enabled) {
        // Nothing followed the consoles meanwhile: closed until read, not as it was before.
        for (const side of Object.values(this.sides)) {
          side.forgetReads();
        }
      }
      this.rebuildRules();
      void this.resolveSources();
      void this.resolveInserts();
    }
    if (next.enabled) {
      this.lastActiveRouting = routingViewOfSettings(next);
    } else {
      // Off since the process started: the routing it last ran with is the one saved (a restart).
      this.lastActiveRouting ??= next.lastActiveRouting ?? null;
      for (const side of Object.values(this.sides)) {
        side.turnedOff();
      }
    }
    this.identities.updateRecheck(next.enabled);
    const route = routingKey(next);
    if (route !== this.routingKeyInUse) {
      this.routingKeyInUse = route;
      // In place: a device whose console changed is re-pointed (OSC) or let go to reconnect (native).
      const osc = this.osc;
      void osc?.setPeer(this.peerOscEndpoint()).then(() => osc.recheckRoutes());
      osc?.recheckRoutes();
      this.native?.recheckRoutes();
    }
    return this.listeners.apply(next);
  }

  /**
   * Whether `next`'s listeners could bind (a dry run), judged only on what the save changes (see
   * BridgeListeners.probe): null when all could; otherwise why the first could not, and its setting.
   */
  probeListeners(next: BridgeSettings): Promise<FieldProblem | null> {
    return this.listeners.probe(next);
  }

  /**
   * Why the listeners that should listen do not, in one line (their listen errors, OSC first); null
   * when they all do. The one reading for every summary: the status tool, the health check, the status.
   */
  listenErrorSummary(): string | null {
    return this.listeners.errorSummary();
  }

  /** The plugin's current meter client (null while disconnected): tablets on console A get their meters from it. */
  attachMeterClient(client: WingMeterClient | null): void {
    this.sides.A.meters.attachMeterClient(client);
  }

  /** True when a discovery result is this bridge answering, so a console search can leave it out. */
  isOwnDiscoveryReply(result: WingDiscoveryResult): boolean {
    return this.discovery?.isOwnReply(result) ?? false;
  }

  /** The plugin's current OSC client (or null while disconnected): its pushes feed subscribed clients on A. */
  attachClient(client: WingOscClient | null): void {
    this.sides.A.attach(client);
  }

  /** The client attached is connected: what it could not read before (attachClient comes first) is read now. */
  clientConnected(): void {
    this.sides.A.linkOpened();
  }

  /**
   * Console A's pushes may have been lost until now (the plugin's subscription just opened, or dead for
   * a while then renewed; the console silent, or back; a scene loaded): what the rules were built from is
   * forgotten, then read again (BridgeConsoleSide.pushesMayBeLost). To be called once the subscription is
   * (re)sent and the state cache dropped.
   */
  pushesMayBeLost(): void {
    this.sides.A.pushesMayBeLost();
  }

  /** A scene was loaded on console A: pushesMayBeLost, and the inserts read once more when it has settled (BridgeConsoleSide.sceneLoaded). */
  sceneLoaded(): void {
    this.sides.A.sceneLoaded();
  }

  /** Console A answered a heartbeat: the inserts are checked, whether or not a push was lost (BridgeConsoleSide.checkInserts). */
  consoleAnswered(): void {
    this.sides.A.checkInserts();
  }

  /** The same for console B. */
  peerLinkAnswered(): void {
    this.sides.B.checkInserts();
  }

  /** Console B silent or back: as pushesMayBeLost, its side renewing its own subscription first. */
  peerLinkInDoubt(): void {
    this.sides.B.linkInDoubt();
  }

  /**
   * Console B's OSC client (the one sync uses too; the plugin opens it while sync is on or a device
   * is routed to B), or null. The bridge keeps a subscription on it of its own, so its OSC apps hear
   * B's pushes and a re-patch of a safe strip on B is followed, with sync on or off.
   */
  attachPeerClient(client: WingOscClient | null): void {
    this.sides.B.attach(client);
  }

  /** Every subscription push of console A, so a re-patch of a safe strip moves its protected source with it. */
  onParamChange(change: WingParamChange): void {
    this.onConsoleChange("A", change);
  }

  private onConsoleChange(consoleId: BridgeConsole, change: WingParamChange): void {
    const processor = MODEL_PATH_RE.exec(change.path)?.[1];
    if (processor !== undefined && this.native && this.hasRestrictions()) {
      this.native.forgetSubtree(processor, consoleId);
    }
    // Any strip's: an FX moved to one nobody follows is no longer in the one it was in.
    const insert = INSERT_PATH_RE.exec(change.path);
    if (insert) {
      this.sides[consoleId].insertChanged({ kind: insert[1] as InsertKind, index: Number(insert[2]), node: insert[3] as InsertNode, value: change.value });
    } else if (consoleId === "B" && SYNC_SCENE_CHANGE_PATHS.has(change.path)) {
      // A scene rewrites most of the console at once: not every push of it is sure to be heard (console
      // A's, the plugin says, once it has dropped the state cache).
      this.sides.B.sceneLoaded();
    }
    const match = CONN_PATH_RE.exec(change.path);
    if (!match || !this.settings) {
      return;
    }
    const kind = match[1] as "ch" | "aux";
    if (!this.safeStrips(kind).includes(Number(match[2]))) {
      return;
    }
    void this.resolveSources(consoleId);
  }

  /** Anything restricted for anyone: global safes, or a device profile. */
  private hasRestrictions(): boolean {
    return !this.sides.A.globalPolicy.empty || (this.settings?.profiles.length ?? 0) > 0;
  }

  /** Console B is used by some device, so its patches and FX are worth reading. */
  private usesB(): boolean {
    const s = this.settings;
    return !!s && ((s.defaultConsole ?? "A") === "B" || s.profiles.some((p) => p.console === "B"));
  }

  /** The strips an allow-list (the global one, a profile's) gives the inserted FX of: those FX are followed (resolveInserts). */
  private insertStrips(): InsertStrip[] {
    const strips = new Map<string, InsertStrip>();
    const s = this.settings;
    const give = (allow: BridgeSafes, scope: "mix" | "full"): void => {
      for (const kind of INSERTS_GIVEN[scope]) {
        for (const index of allow[kind]) {
          strips.set(`${kind}:${index}`, { kind, index });
        }
      }
    };
    if (s?.safesMode === "whitelist") {
      give(s.safes, s.safesScope);
    }
    for (const profile of s?.profiles ?? []) {
      if (profile.mode === "allow") {
        give(profile.allow, profile.scope);
      }
    }
    return [...strips.values()];
  }

  /** Reads which FX slot each insert of those strips holds on each console (BridgeConsoleSide.resolveInserts). */
  private async resolveInserts(): Promise<void> {
    await Promise.all(BRIDGE_CONSOLES.map((id) => this.sides[id].resolveInserts()));
  }

  /** Channels/auxes made safe globally or by a profile: their input patch decides what /io/in protects. */
  private safeStrips(kind: "ch" | "aux"): number[] {
    const s = this.settings;
    if (!s) {
      return [];
    }
    // A whitelist lists writable strips, not safe ones: no input to protect for them.
    const global = s.safesMode === "blacklist" ? s.safes[kind] : [];
    return [...new Set([...global, ...s.profiles.flatMap((p) => (p.mode === "safes" ? p.safes[kind] : []))])];
  }

  /**
   * Which console a client goes to and under which policy, or why it is refused. With no device
   * profile, every client goes to the default console with the global safes. Otherwise the client is
   * identified — IP, model from its user agent, and MAC from the ARP table when a profile asks for
   * one — and its profile's console is used, or the default one when none matches.
   *
   * When its console depends on who it is (some device is routed to console B) it is held
   * (`identifying`: nothing of it goes anywhere) until it is identified; while a profile keys on MAC
   * and its MAC is unknown, it is held for IDENTIFY_HOLD_MS and then refused — never sent to the
   * default console, which could be the wrong one. With everything on one console, it goes there at
   * once and only its policy waits (`pending`, writes refused meanwhile; an unknown MAC then means
   * "no MAC").
   */
  decideRoute(client: BridgeClient): RouteDecision {
    const profiles = this.settings?.profiles ?? [];
    const fallback = this.settings?.defaultConsole ?? "A";
    if (profiles.length === 0) {
      return routedTo(fallback, POLICY_GLOBAL);
    }
    const routed = this.usesB();
    const identity = this.identities.identify(client);
    if (!identity && !routed) {
      return routedTo(fallback, POLICY_PENDING);
    }
    if (!identity || (routed && identity.mac === null && this.identities.needsMac())) {
      if (this.identities.heldFor(client) < IDENTIFY_HOLD_MS) {
        return ROUTE_IDENTIFYING;
      }
      if (identity === null) {
        return refusedRoute(
          { code: "mac_not_looked_up" },
          "MAC address not looked up yet (too many ARP lookups waiting: a crowd of new addresses) while a profile keyed on MAC decides its console: " +
            "refused rather than served by the default console",
        );
      }
      return refusedRoute(
        { code: "mac_unknown" },
        "MAC address unknown (not in this server's ARP table: another subnet, NAT or no arp tool) while a profile keyed on MAC decides its console: " +
          "refused rather than served by the default console",
      );
    }
    const profile = matchProfile(profiles, identity);
    return profile ? routedTo(profile.console, { kind: "profile", id: profile.id }) : routedTo(fallback, POLICY_GLOBAL);
  }

  /**
   * The policy for one client, on the console it is routed to (or, given `console`, only if it is
   * routed there: null otherwise, so a write is never judged by the other console's rules). Null
   * too while the client is being identified or is refused: its writes are refused, never let through.
   */
  policyFor(client: BridgeClient, consoleId?: BridgeConsole): ClientPolicy | null {
    // Never throws (it is read from socket handlers): anything not routed under a known policy is null.
    const route = this.decideRoute(client);
    switch (route.kind) {
      case "identifying":
      case "refused":
        return null;
      case "routed":
        if (consoleId && route.console !== consoleId) {
          return null;
        }
        return this.routedPolicy(route.console, route.policy);
      default:
        exhaustive(route);
        return null;
    }
  }

  /** The policy judging writes of a client routed to `consoleId` under `policy`; null fails closed. */
  private routedPolicy(consoleId: BridgeConsole, policy: RoutePolicy): ClientPolicy | null {
    // A routed decision built without a policy (plain JS, a cast) has none to read: no policy.
    const given = policy as RoutePolicy | undefined | null;
    // A console that is neither A nor B (a cast, plain JS, a prototype key) has no side: no policy.
    if (!isConsoleId(consoleId)) {
      return null;
    }
    const side = this.sides[consoleId];
    switch (given?.kind) {
      case undefined:
      case "pending":
        return null;
      case "global":
        return side.globalPolicy;
      case "profile":
        // A profile with no policy built (yet): nothing passes, never the global safes instead.
        return side.profilePolicy(given.id) ?? null;
      default:
        exhaustive(given);
        return null;
    }
  }

  /** Whether `client` is a device some profile names, from what is known of it (see BridgeIdentityDirectory.isKnown). */
  isKnownDevice(client: BridgeClient): boolean {
    return this.identities.isKnown(client);
  }

  /** Re-routes every connected client, or those at `address` (OSC re-pointed, native let go when its console changed). */
  private recheckRoutes(address?: string): void {
    this.osc?.recheckRoutes(address);
    this.native?.recheckRoutes(address);
  }

  /** The clients connected now, as the identity directory reads them. */
  private connectedClients(): ConnectedClient[] {
    return [
      ...(this.osc?.getClients() ?? []).map((c) => ({ address: c.address, userAgent: undefined, session: false })),
      ...(this.native?.getStatus().sessions ?? []).map((s) => ({ address: s.address.replace(/:\d+$/, ""), userAgent: s.userAgent ?? undefined, session: true })),
    ];
  }

  private identityStatus(client: BridgeClient): BridgeClientIdentityStatus {
    const identity = this.identities.identify(client);
    const route = this.decideRoute(client);
    const model = identity?.model ?? parseDeviceModel(client.userAgent);
    return { mac: identity?.mac ?? null, model, profile: statusProfile(route) };
  }

  /** Who a connected client is, as known now: nothing is looked up. */
  private knownIdentity(client: BridgeClient): ClientIdentity {
    return this.identities.cached(client) ?? { ip: client.address, mac: null, model: parseDeviceModel(client.userAgent) };
  }

  /**
   * What the show-mode gate needs from the running bridge: the routing it last ran with, how many
   * devices are connected and who they are, which listeners could not listen, and which devices a routing change would
   * move (from what is known of them; nothing is looked up).
   */
  routingGate(): BridgeRoutingGateOptions {
    return {
      lastActive: this.lastActiveRouting,
      connected: () => ({ osc: this.osc?.getClients().length ?? 0, native: this.native?.getStatus().sessions.length ?? 0 }),
      notListening: () => LISTENER_KINDS.filter((kind) => this.listeners.errors[kind] !== null),
      identities: () => this.connectedClients().map((client) => ({ ...this.knownIdentity(client), listener: client.session ? "native" : "osc" })),
      origins: () => this.native?.connectedOrigins() ?? [],
      movedClients: (before, after) => {
        const moved: string[] = [];
        for (const client of this.connectedClients()) {
          const identity = this.knownIdentity(client);
          const from = consoleUnder(before, identity);
          const to = consoleUnder(after, identity);
          if (from !== to) {
            moved.push(`${client.address}${identity.model ? ` (${identity.model})` : ""}: ${from} -> ${to}`);
          }
        }
        return moved;
      },
    };
  }

  getRules(consoleId: BridgeConsole = "A"): SafeRules {
    return this.sides[consoleId].rules;
  }

  private peerOscEndpoint(): { host: string; port: number } | null {
    const s = this.settings;
    return s?.peerHost ? { host: s.peerHost, port: s.peerOscPort ?? 2223 } : null;
  }

  private peerNativeEndpoint(): { host: string; port: number } | null {
    const s = this.settings;
    return s?.peerHost ? { host: s.peerHost, port: s.peerNativePort ?? s.consoleNativePort } : null;
  }

  getStatus(): BridgeStatus {
    const s = this.settings;
    const safes = s?.safes ?? emptyBridgeSafes();
    const safeCount = countSafes(safes);
    const nativeStatus = this.native?.getStatus() ?? null;
    const clients: BridgeStatus["clients"] = [
      ...(this.osc?.getClients() ?? []).map((client) => ({ ...client, transport: "osc" as const, identity: this.identityStatus(client) })),
      ...(nativeStatus?.sessions ?? []).map((session) => {
        const refused = session.console === null ? this.nativeRefusal(session) : null;
        return {
          address: session.address.replace(/:\d+$/, ""),
          port: Number(session.address.split(":").pop()),
          firstSeenAt: session.since,
          lastSeenAt: Date.now(),
          messages: session.requests + session.writesForwarded + session.writesBlocked,
          writesForwarded: session.writesForwarded,
          writesBlocked: session.writesBlocked,
          subscription: null,
          console: session.console,
          routeError: refused?.reason ?? null,
          routeRefusal: refused?.refusal ?? null,
          transport: "native" as const,
          identity: this.identityStatus({ address: session.address.replace(/:\d+$/, ""), userAgent: session.userAgent ?? undefined }),
        };
      }),
    ];
    const defaultConsole = s?.defaultConsole ?? "A";
    const consoleStatus = (id: BridgeConsole): BridgeConsoleStatus => {
      const host = id === "A" ? (s?.consoleHost ?? "") : (s?.peerHost ?? "");
      return {
        configured: !!host,
        host,
        isDefault: defaultConsole === id,
        profiles: (s?.profiles ?? []).filter((p) => p.console === id).map((p) => p.id),
        clients: clients.filter((c) => c.console === id).length,
        native: nativeStatus?.consoles[id] ?? null,
        oscUpstreamSockets: this.osc?.getStats().consoles?.[id].upstreamSockets ?? 0,
        oscClient: this.sides[id].client ? "attached" : "none",
        ...this.sides[id].reachability(Date.now()),
        safesState: this.sides[id].safesState(safeCount),
      };
    };
    return {
      enabled: s?.enabled ?? false,
      osc: this.osc ? { enabled: true, ...this.osc.getStats() } : s ? { enabled: false, ...idleOscStats(s.oscPort) } : null,
      native: { enabled: s?.native ?? false, available: true, port: s?.nativePort ?? 2222, proxy: nativeStatus, meters: this.sides.A.meters.getStatus() },
      discovery: { enabled: s?.discovery ?? false, available: true, name: s?.name ?? "", responder: this.discovery?.getStatus() ?? null },
      bindAddress: s?.bindAddress ?? "",
      protectGlobal: s?.protectGlobal ?? true,
      safes,
      safesMode: s?.safesMode ?? "blacklist",
      safesScope: s?.safesScope ?? "mix",
      safeCount,
      safesState: this.sides.A.safesState(safeCount),
      protectedRoots: this.rules.walkTargets(),
      profiles: s?.profiles ?? [],
      defaultConsole,
      consoles: { A: consoleStatus("A"), B: consoleStatus("B") },
      clients,
      recentBlocks: [...this.recentBlocks].reverse(),
      warnings: [...bridgeWarnings(s), ...this.identities.warnings()],
      listenErrors: { ...this.listeners.errors },
      listenError: this.listenErrorSummary(),
      lastError: this.lastError,
    };
  }

  /** Why a native tablet not tied to a console is held: being identified, or its console is not configured. */
  private nativeRefusal(session: { address: string; userAgent: string | null }): Extract<TransportRoute, { kind: "refused" }> | null {
    const decided = this.decideRoute({ address: session.address.replace(/:\d+$/, ""), userAgent: session.userAgent ?? undefined });
    // The transports' rule, from this side: a console with no endpoint refuses (A always has one here,
    // B once it has an address; requireConfigured refuses any other id before asking).
    const route = requireConfigured(decided, (consoleId) => consoleId === "A" || (consoleId === "B" && Boolean(this.settings?.peerHost)));
    switch (route.kind) {
      case "identifying":
      case "routed":
        return null;
      case "refused":
        return route;
      default:
        exhaustive(route);
        return invalidRoute(route);
    }
  }

  async close(): Promise<void> {
    this.attachClient(null);
    this.attachPeerClient(null);
    this.identities.stopRecheck();
    // A read of its patches or inserts still running (or a retry due) must not land, nor schedule another, once closed.
    for (const side of Object.values(this.sides)) {
      side.abandonReads();
    }
    this.routingKeyInUse = "";
    await this.listeners.close();
    for (const side of Object.values(this.sides)) {
      side.close();
    }
    this.closePeerMeters();
  }

  /** A tablet's meter session, fed from the meter stream of the console it is routed to. */
  private createMeterSession(peer: { address: string; port: number }, consoleId: BridgeConsole): NativeMeterSession {
    if (consoleId === "B") {
      this.ensurePeerMeters();
    }
    const session = this.sides[consoleId].meters.createSession(peer);
    if (consoleId !== "B") {
      return session;
    }
    return {
      feedByte: (byte) => session.feedByte(byte),
      close: () => {
        session.close();
        if (this.sides.B.meters.getStatus().tablets === 0) {
          this.schedulePeerMetersClose();
        }
      },
    };
  }

  /** Opens console B's meter connection (its own; the server meters console A only). */
  private ensurePeerMeters(): void {
    if (this.peerMeterLinger) {
      clearTimeout(this.peerMeterLinger);
      this.peerMeterLinger = null;
    }
    const endpoint = this.peerNativeEndpoint();
    if (this.peerMeterClient || !endpoint) {
      return;
    }
    // UDP port 0: any free port, announced to the console (the server's own meter port is A's).
    const client = new WingMeterClient({ host: endpoint.host, tcpPort: endpoint.port, udpListenPort: 0 });
    client.on("error", (err: Error) => (this.lastError = `console B meters: ${err.message}`));
    this.peerMeterClient = client;
    this.sides.B.meters.attachMeterClient(client);
    client
      .connect()
      .then(() => client.subscribe([]))
      .catch((err: unknown) => {
        this.lastError = `console B meters: ${errorMessage(err)}`;
      });
  }

  private schedulePeerMetersClose(): void {
    if (this.peerMeterLinger || !this.peerMeterClient) {
      return;
    }
    this.peerMeterLinger = setTimeout(() => {
      this.peerMeterLinger = null;
      if (this.sides.B.meters.getStatus().tablets === 0) {
        this.closePeerMeters();
      }
    }, PEER_METER_LINGER_MS);
    this.peerMeterLinger.unref?.();
  }

  private closePeerMeters(): void {
    if (this.peerMeterLinger) {
      clearTimeout(this.peerMeterLinger);
    }
    this.peerMeterLinger = null;
    const client = this.peerMeterClient;
    this.peerMeterClient = null;
    this.sides.B.meters.attachMeterClient(null);
    if (client) {
      void client
        .disconnect()
        .catch(() => undefined)
        .finally(() => client.removeAllListeners("error").on("error", () => undefined));
    }
  }

  /** Every tablet's meters go out from the discovery responder's socket (the port the tablet knows), none while it is not listening. */
  private setMeterSender(send: Parameters<WingBridgeMeters["setSender"]>[0]): void {
    for (const side of Object.values(this.sides)) {
      side.meters.setSender(send);
    }
  }

  private createOsc(settings: BridgeSettings): WingBridgeOsc {
    return new WingBridgeOsc({
      port: settings.oscPort,
      bindAddress: settings.bindAddress,
      consoleHost: settings.consoleHost,
      consolePort: settings.consoleOscPort,
      peer: this.peerOscEndpoint(),
      routeFor: (client) => this.decideRoute(client),
      getPolicy: (client, consoleId) => this.policyFor(client, consoleId),
      isKnown: (client) => this.identities.isKnown(client),
      identify: (client) => this.identities.whenIdentified(client),
      onBlocked: (blocked) => this.noteBlocked(blocked),
    });
  }

  private createNative(settings: BridgeSettings): WingNativeProxy {
    const native = new WingNativeProxy({
      // As typed now when it is still the same console (a case retyped restarts nothing): the status shows it.
      consoleHost: () => sameConsole(settings, this.settings)?.consoleHost ?? settings.consoleHost,
      consolePort: () => settings.consoleNativePort,
      // Read live: console B's address changes in place (recheckRoutes), never restarting A's tablets.
      peerEndpoint: () => this.peerNativeEndpoint(),
      listenPort: settings.nativePort,
      bindAddress: settings.bindAddress || "0.0.0.0",
      safety: {
        hasSafes: () => this.hasRestrictions(),
        policyFor: (client, consoleId) => this.policyFor(client, consoleId),
        routeFor: (client) => this.decideRoute(client),
        isKnown: (client) => this.identities.isKnown(client),
        walkTargets: (consoleId) => {
          if (!isConsoleId(consoleId)) {
            return [];
          }
          return this.sides[consoleId].walkTargets();
        },
      },
      createMeterSession: (peer, consoleId) => this.createMeterSession(peer, consoleId),
      // Read live: a list changed in the config applies to the next connection, no restart.
      allowedOrigins: () => this.settings?.allowedOrigins ?? [],
    });
    // A console's native link just opened: it answers, so patches and inserts it did not give earlier may come now.
    native.on("connected", (consoleId, resumed) => {
      if (!isConsoleId(consoleId)) {
        return;
      }
      this.sides[consoleId].linkOpened(resumed);
    });
    native.on("blocked", (entry) =>
      this.noteBlocked({
        at: entry.at,
        transport: "native",
        client: entry.client,
        path: entry.session ? "(connected app)" : (entry.path ?? (entry.id !== null ? `(node 0x${entry.id.toString(16)}, not mapped)` : "(position unknown)")),
        reason: entry.reason,
        console: entry.console,
      }),
    );
    return native;
  }

  private createDiscovery(settings: BridgeSettings): WingDiscoveryResponder {
    // One advertised bridge, whichever consoles its tablets end up on: it answers as console A.
    return new WingDiscoveryResponder({
      port: settings.nativePort,
      consoleHost: settings.consoleHost,
      consoleDiscoveryPort: settings.consoleDiscoveryPort,
      name: settings.name,
      advertiseHost: settings.advertiseHost,
      serialMode: settings.serialMode,
    });
  }

  private noteBlocked(blocked: BridgeBlockedWrite): void {
    this.recentBlocks.push(blocked);
    if (this.recentBlocks.length > MAX_RECENT_BLOCKS) {
      this.recentBlocks.shift();
    }
  }

  /** Builds each console's rules and policies from its own input patches and inserted FX. */
  private rebuildRules(): void {
    const s = this.settings;
    if (!s) {
      return;
    }
    for (const side of Object.values(this.sides)) {
      side.rebuild(s);
    }
    // What is protected moved: native writes wait until the node map covers it again.
    this.native?.markMapStale();
  }

  /**
   * Reads the input patch of every safe channel/aux on each console (or `only` that one): console
   * A from the state cache when it holds it, otherwise from the console. A strip that cannot be
   * read stays unknown, which keeps all of `/io/in` protected rather than guessing.
   */
  private async resolveSources(only?: BridgeConsole): Promise<void> {
    await Promise.all((only ? [only] : BRIDGE_CONSOLES).map((id) => this.sides[id].resolveSources()));
  }
}

/** See BridgeStatus.warnings. */
function bridgeWarnings(s: BridgeSettings | null): string[] {
  if (!s) {
    return [];
  }
  const warnings: string[] = [];
  // An "allow" profile restricts only the devices it recognises; with nothing restricted globally,
  // the same tablet unrecognised (an OSC app or WING Edit on it, no user agent, another model sent)
  // or any guest writes everything, scene recall included: the profile fails open.
  const allowProfiles = s.profiles.filter((p) => p.mode === "allow");
  if (allowProfiles.length > 0 && s.safesMode === "blacklist" && countSafes(s.safes) === 0) {
    const names = allowProfiles.map((p) => `"${p.name}"`).join(", ");
    const [subject, unrecognised, keyed] =
      allowProfiles.length === 1
        ? [`profile ${names} only lets its devices change what it lists`, "the profile does not recognise", "the profile"]
        : [`profiles ${names} only let their devices change what they list`, "none of them recognises", "the profiles"];
    warnings.push(
      `${subject}, but nothing is safe for the other devices: a device ${unrecognised} (the same tablet through an OSC app or WING Edit, which send no model, ` +
        "or one sending another model) and any guest may change everything, scene recall included. Make the strips marked " +
        `for every device the only ones writable, or mark strips safe, and key ${keyed} on IP and MAC.`,
    );
  }
  for (const profile of s.profiles) {
    if ((profile.console ?? "A") === (s.defaultConsole ?? "A")) {
      continue;
    }
    const { ip, mac, model } = profile.match;
    if (model && !ip && !mac) {
      warnings.push(
        `profile "${profile.name}" sends devices to console ${profile.console} on their model only: WING-Q sends its model, OSC apps and WING Edit do not, ` +
          `so an OSC app on the same tablet goes to console ${s.defaultConsole ?? "A"}. Add the device's IP (and MAC) to keep it whole.`,
      );
    }
  }
  return warnings;
}

function idleOscStats(port: number): WingBridgeOscStats {
  return { listening: false, port, upstreamSockets: 0, messagesIn: 0, forwarded: 0, blocked: 0, pushesSent: 0, dropped: 0, lastError: null };
}
