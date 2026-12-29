import dgram from "node:dgram";
import net from "node:net";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { WingBridgeOsc, type BridgeBlockedWrite, type BridgeOscClientInfo, type WingBridgeOscStats } from "./wing-bridge-osc.js";
import { countSafes, type ClientPolicy, type SafeRules } from "./wing-bridge-safes.js";
import { BridgeConsoleSide, type BridgeSideHost, type MixStrip } from "./wing-bridge-side.js";
import { clock as identityClock, GroupedLruMap, IDENTITIES_PER_ADDRESS, IDENTITY_CACHE_LIMIT, MAC_CACHE_MS, MacResolver, matchProfile, normalizeMac, parseDeviceModel, type ClientIdentity } from "./wing-bridge-identity.js";
import type { BridgeMeterStatus } from "./wing-bridge-meters.js";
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
import { BRIDGE_CONSOLES, bridgeHttpPortClash, BridgeProfileSchema, emptyBridgeSafes, type BridgeConsole, type BridgeProfile, type BridgeSafes, type HttpListen, type WingConfig } from "./wing-config.js";
import { consoleAddress, consoleHost } from "./wing-console-address.js";
import { errnoCode } from "./wing-error-status.js";
import { errorMessage, exhaustive, shownReasons, WingConfigValueError, WingConfirmRequiredError, WingValueError, type FieldProblem } from "./wing-errors.js";
import { AUX_COUNT, BUS_COUNT, CHANNEL_COUNT, DCA_COUNT, MAIN_COUNT, MATRIX_COUNT } from "./wing-node-paths.js";
import type { WingConfigPatch, WingPluginContext } from "./wing-plugin.js";
import type { WingOscClient, WingParamChange } from "./wing-osc-client.js";
import type { WingStateCache } from "./wing-state-cache.js";
import { clearConfigChange, parseRoutingView, type BridgeRoutingGateOptions, type BridgeRoutingView } from "./wing-show-mode.js";

/** The bridge settings in force, plus where the consoles are (the proxies forward there). */
export interface BridgeSettings {
  enabled: boolean;
  osc: boolean;
  native: boolean;
  oscPort: number;
  nativePort: number;
  discovery: boolean;
  bindAddress: string;
  name: string;
  advertiseHost: string;
  serialMode: "derived" | "real";
  protectGlobal: boolean;
  safes: BridgeSafes;
  safesMode: "blacklist" | "whitelist";
  safesScope: "mix" | "full";
  profiles: BridgeProfile[];
  consoleHost: string;
  consoleOscPort: number;
  /** The console's native TCP port (the server's meter connection uses it too). */
  consoleNativePort: number;
  consoleDiscoveryPort: number;
  /** The console a device no profile matches is served by. Absent: "A". */
  defaultConsole?: BridgeConsole;
  /** Extra browser origins allowed on the native WebSocket (WING-Q's own always is). Absent: none. */
  allowedOrigins?: string[];
  /**
   * How devices were routed when the bridge was last on, as saved (config.bridgeLastActiveRouting):
   * the show-mode gate compares turning it on with that, across restarts. Absent: not known.
   */
  lastActiveRouting?: BridgeRoutingView | null;
  /** Console B (the Sync settings' peer); empty: not configured, devices routed to it are refused. */
  peerHost?: string;
  peerOscPort?: number;
  peerNativePort?: number;
  /**
   * Why the native listener must not bind (it is this server's own HTTP port, see bridgeHttpPortClash):
   * reported as its listen error, the port never taken. Absent or null: it binds.
   */
  nativeRefusal?: string | null;
}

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

/** BridgeStatus.listenErrors: one per listener, each shown next to its own port. */
export interface BridgeListenErrors {
  osc: string | null;
  native: string | null;
  discovery: string | null;
}

/**
 * Why a listener could not bind, in the operator's words: the code's meaning first, Node's message
 * (which names the address) after it.
 */
export function listenFailure(what: string, port: number, err: unknown): string {
  return `The ${what} could not listen: ${listenFailureReason(port, err)}.`;
}

/** listenFailure's reason alone (a dry run says it as "would not listen"). */
function listenFailureReason(port: number, err: unknown): string {
  const code = errnoCode(err);
  return (
    code === "EADDRINUSE"
      ? `port ${port} is already in use (by another program, or by this server itself): pick another port`
      : code === "EACCES"
        ? `this server may not use port ${port} (ports under 1024 need administrator rights): pick a port above 1024`
        : code === "EADDRNOTAVAIL"
          ? "the bridge's interface address is not one of this machine's: check the bridge interface"
          : errorMessage(err)
  );
}

/** The bridge's three listeners. */
type ListenerKind = "osc" | "native" | "discovery";

/** Where a listener binds: its protocol, port (as configured: 0 is any) and interface address. */
interface ListenerEndpoint {
  protocol: "tcp" | "udp";
  port: number;
  host: string;
}

function sameEndpoint(a: ListenerEndpoint, b: ListenerEndpoint): boolean {
  return a.protocol === b.protocol && a.port === b.port && a.host === b.host;
}

/** Binds a throwaway socket on `port` and closes it at once: null when it could bind, the error otherwise. */
async function probeBind(protocol: "tcp" | "udp", port: number, host: string): Promise<unknown> {
  if (protocol === "tcp") {
    const server = net.createServer();
    return new Promise<unknown>((resolve) => {
      server.once("error", (err) => resolve(err));
      server.listen({ port, host, exclusive: true }, () => server.close(() => resolve(null)));
    });
  }
  const socket = dgram.createSocket({ type: "udp4", reuseAddr: false });
  return new Promise<unknown>((resolve) => {
    socket.once("error", (err) => {
      socket.close();
      resolve(err);
    });
    socket.bind({ port, address: host, exclusive: true }, () => socket.close(() => resolve(null)));
  });
}

/** Who a client is, as far as the bridge can tell, and which profile that gives it. */
export interface BridgeClientIdentityStatus {
  mac: string | null;
  model: string | null;
  /** The matching profile's id, or null for the global safes; undefined while still identifying. */
  profile: string | null | undefined;
}

/** `http`: where this server's own HTTP endpoint listens (null: not served), so the native bridge never takes its port. */
export function bridgeSettingsFromConfig(config: WingConfig, http: HttpListen | null = null): BridgeSettings {
  return {
    enabled: config.bridgeEnabled,
    osc: config.bridgeOsc,
    native: config.bridgeNative,
    oscPort: config.bridgeOscPort,
    nativePort: config.bridgeNativePort,
    discovery: config.bridgeDiscovery,
    bindAddress: config.bridgeBindAddress,
    name: config.bridgeName,
    advertiseHost: config.bridgeAdvertiseHost,
    serialMode: config.bridgeSerialMode,
    protectGlobal: config.bridgeProtectGlobal,
    safes: config.bridgeSafes,
    safesMode: config.bridgeSafesMode,
    safesScope: config.bridgeSafesScope,
    profiles: config.bridgeProfiles,
    consoleHost: config.host,
    consoleOscPort: config.oscPort,
    consoleNativePort: config.meterTcpPort,
    consoleDiscoveryPort: config.discoveryPort,
    defaultConsole: config.bridgeDefaultConsole,
    allowedOrigins: config.bridgeAllowedOrigins,
    lastActiveRouting: parseRoutingView(config.bridgeLastActiveRouting),
    // Whether or not sync itself is on: the peer is where console B is.
    peerHost: config.sync?.peerHost ?? "",
    peerOscPort: config.sync?.peerOscPort ?? 2223,
    // Console B's native port is not configurable: the WING serves it where console A does.
    peerNativePort: config.meterTcpPort,
    nativeRefusal: bridgeHttpPortClash(config, http),
  };
}

/** True when the bridge sends anything to console B: some device is routed there. */
export function bridgeRoutesToB(config: Pick<WingConfig, "bridgeDefaultConsole" | "bridgeProfiles">): boolean {
  return config.bridgeDefaultConsole === "B" || config.bridgeProfiles.some((p) => p.console === "B");
}

/** The bridge needs an OSC connection to console B (pushes, safes' input patches, I/O sizes). */
export function bridgeNeedsPeer(config: WingConfig): boolean {
  return config.bridgeEnabled && (config.bridgeOsc || config.bridgeNative) && bridgeRoutesToB(config) && !!config.sync?.peerHost;
}

const MAX_RECENT_BLOCKS = 50;

/**
 * One client's identity as known: `since` is when it was first seen (the hold counts from there),
 * `macFoundAt` when ARP last found its MAC (a MAC kept from an earlier answer lasts PROFILE_MAC_TTL_MS
 * from then, see liveIdentity). Its times are on the identity clock (see clock).
 */
interface IdentityEntry {
  identity: ClientIdentity | null;
  /** NEVER: not answered yet. */
  at: number;
  looking: boolean;
  since: number;
  /** NEVER: never. */
  macFoundAt: number;
  /** The MAC it was answered until that aged out (see identify), while it is looked up again. */
  lostMac?: string;
}
/** A push on one of these, for a safe strip, means its input patch changed: resolve it again. */
const CONN_PATH_RE = /^\/(ch|aux)\/(\d+)\/in\/conn\/(grp|in|altgrp|altin)$/;
/** How long console B's meter connection stays open after its last tablet stops metering. */
const PEER_METER_LINGER_MS = 30_000;

/**
 * Only these change what the OSC listener is: the rest (safes, protection, routing) apply in place.
 * Every console host in a key goes through consoleAddress: "WING.local" retyped as "wing.local" is
 * the same console and restarts nothing (its tablets stay connected).
 */
function listenerKey(s: BridgeSettings): string {
  return JSON.stringify([s.enabled && s.osc, s.oscPort, s.bindAddress, consoleAddress(s.consoleHost, s.consoleOscPort)]);
}

function nativeKey(s: BridgeSettings): string {
  return JSON.stringify([s.enabled && s.native, s.nativePort, s.bindAddress, consoleAddress(s.consoleHost, s.consoleNativePort), s.nativeRefusal ?? null]);
}

function discoveryKey(s: BridgeSettings): string {
  return JSON.stringify([
    s.enabled && s.native && s.discovery,
    s.nativePort,
    consoleAddress(s.consoleHost, s.consoleDiscoveryPort),
    s.name,
    s.advertiseHost,
    s.serialMode,
  ]);
}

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

function identityKey(client: { address: string; userAgent?: string }): string {
  return `${client.address}|${client.userAgent ?? ""}`;
}

function peerEndpointKey(s: BridgeSettings | null): string {
  const host = s?.peerHost ? consoleHost(s.peerHost) : "";
  return s && host ? JSON.stringify([host, s.peerOscPort ?? 2223, s.peerNativePort ?? s.consoleNativePort]) : "";
}

/** Which FX an insert holds: a mix profile may set that FX's parameters, so the bridge follows it. */
const INSERT_PATH_RE = /^\/(bus|main|mtx)\/(\d+)\/(preins|postins)\/ins$/;

/** A processing model leaf: changing it gives the nodes below its parent new ids (assumed, A15). */
const MODEL_PATH_RE = /^(.*)\/\$?mdl$/i;

/**
 * How long a device whose console depends on its MAC address is held while that MAC is unknown
 * (ARP not answering yet) before it is refused. The native proxy holds a tablet as long.
 */
export const IDENTIFY_HOLD_MS = 5000;
export { BRIDGE_OSC_ANSWER_WITHIN_MS, oscReachability } from "./wing-bridge-side.js";

/** While a needed MAC is unknown, the ARP table is asked again this often (it is a minute otherwise). */
const MAC_RETRY_MS = 1000;
/** ARP lookups that must all come back empty before the status warns that MACs cannot be read here. */
const MAC_LOOKUPS_BEFORE_WARNING = 3;
const IDENTITY_REFRESH_MS = 60_000;
/**
 * How long a profile's MAC stays pinned to the IP ARP last found it at (see profileMacAt), and how
 * long a client's MAC is kept once ARP no longer finds it there (see liveIdentity).
 */
const PROFILE_MAC_TTL_MS = 5 * 60_000;
/** "Never" on the identity clock (its 0 is the process's start, not long ago). */
const NEVER = Number.NEGATIVE_INFINITY;

/** A MAC kept from an earlier answer that ARP has not found there for PROFILE_MAC_TTL_MS. */
function macAged(entry: IdentityEntry | undefined, now: number): boolean {
  return entry?.identity?.mac != null && now - entry.macFoundAt > PROFILE_MAC_TTL_MS;
}

/**
 * An entry's identity, none (not answered) once its MAC has aged (see macAged): never "no MAC",
 * which only ARP answering none means.
 */
function liveIdentity(entry: IdentityEntry | undefined, now: number): ClientIdentity | null {
  return macAged(entry, now) ? null : (entry?.identity ?? null);
}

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
  private osc: WingBridgeOsc | null = null;
  private oscKey = "";
  private native: WingNativeProxy | null = null;
  private nativeKeyInUse = "";
  private discovery: WingDiscoveryResponder | null = null;
  private discoveryKeyInUse = "";
  private routingKeyInUse = "";
  /** How devices were routed when the bridge was last on (in this process): see bridgeRoutingChangesNeedingConfirm. */
  private lastActiveRouting: BridgeRoutingView | null = null;
  private readonly sides: Record<BridgeConsole, BridgeConsoleSide>;
  /** Console B's meter connection, opened for the first tablet on B that asks for meters. */
  private peerMeterClient: WingMeterClient | null = null;
  private peerMeterLinger: NodeJS.Timeout | null = null;
  private readonly macResolver = new MacResolver();
  /** Looks up again the clients whose MAC a profile needs and is not known (see updateMacRecheck). */
  private macRecheck: NodeJS.Timeout | null = null;
  /**
   * Identities by "ip|user agent", looked up once (MAC from ARP) and refreshed after a minute (see identify). Capped
   * (least recently used dropped): the user agent is client-supplied, so IDENTITIES_PER_ADDRESS per IP, and
   * IDENTITY_CACHE_LIMIT IPs: a flood of user agents churns its own IP's entries, never another's. One
   * pushed out meanwhile is answered from what ARP found at its IP lately (see lastFoundIdentity).
   */
  private readonly identities = new GroupedLruMap<string, IdentityEntry>(IDENTITY_CACHE_LIMIT, IDENTITIES_PER_ADDRESS, (key) => key.slice(0, key.indexOf("|")));
  /**
   * The IP each MAC a profile names was last seen at (from ARP): what isKnownDevice reads, so a
   * device a profile names by MAC stays known however many user agents churn `identities`. Only
   * profiles' MACs are kept (pruned on configure): bounded by the profiles. Forgotten
   * PROFILE_MAC_TTL_MS after ARP last found it there: an IP reused by another device is not known for good.
   */
  private readonly profileMacAt = new Map<string, { ip: string; at: number }>();
  /**
   * Profiles' MACs a client at an IP was answered until they aged, which ARP then no longer found
   * there: that client is served as unknown (no MAC), which the status warns about (see macWarnings)
   * until ARP finds it again or PROFILE_MAC_TTL_MS after it last did not. Bounded by the profiles.
   */
  private readonly lostProfileMacs = new Map<string, { ip: string; at: number }>();
  private readonly recentBlocks: BridgeBlockedWrite[] = [];
  private lastError: string | null = null;
  private readonly listenErrors: BridgeListenErrors = { osc: null, native: null, discovery: null };
  /**
   * Where each listener was last started (live or failed: its listen error then says why), null while
   * it is off or was not tried: a dry run only tries what a save changes against these (probeListeners).
   */
  private readonly endpoints: Record<ListenerKind, ListenerEndpoint | null> = { osc: null, native: null, discovery: null };
  /** Serializes listener restarts (and dry runs): two quick config saves must not race to bind the same port. */
  private chain: Promise<void> = Promise.resolve();

  /** `now`: the clock identity ages are on (identityClock; a test's own). */
  constructor(
    private readonly cache: WingStateCache,
    private readonly now: () => number = identityClock,
  ) {
    const host: BridgeSideHost = {
      configured: () => this.settings !== null,
      enabled: () => !!this.settings?.enabled,
      usesB: () => this.usesB(),
      safeStrips: (kind) => this.safeStrips(kind),
      mixStrips: () => this.mixStrips(),
      rulesChanged: () => this.rebuildRules(),
      noteError: (message) => (this.lastError = message),
      onPush: (consoleId, msg) => this.osc?.handleConsolePush(msg.address, msg.args, consoleId),
      onChange: (consoleId, change) => this.onConsoleChange(consoleId, change),
    };
    // Console A's changes come from the plugin's own subscription (onParamChange); B's from the side's.
    this.sides = { A: new BridgeConsoleSide("A", host, { cache: this.cache, subscribes: false }), B: new BridgeConsoleSide("B", host, { cache: null, subscribes: true }) };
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
    const macs = this.profileMacs();
    for (const mac of [...this.profileMacAt.keys()]) {
      if (!macs.has(mac)) {
        this.profileMacAt.delete(mac);
      }
    }
    for (const mac of [...this.lostProfileMacs.keys()]) {
      if (!macs.has(mac)) {
        this.lostProfileMacs.delete(mac);
      }
    }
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
        side.cancelSourcesRetry();
      }
    }
    this.updateMacRecheck();
    const route = routingKey(next);
    if (route !== this.routingKeyInUse) {
      this.routingKeyInUse = route;
      // In place: a device whose console changed is re-pointed (OSC) or let go to reconnect (native).
      const osc = this.osc;
      void osc?.setPeer(this.peerOscEndpoint()).then(() => osc.recheckRoutes());
      osc?.recheckRoutes();
      this.native?.recheckRoutes();
    }
    const steps: (() => Promise<void>)[] = [];
    // Which listeners this save restarts, told in the queue by its first step: every one of them is
    // stopped before any starts, so one may take a port another gives up (the OSC and native ports
    // swapped with discovery on), as the dry run counts on (probeListeners).
    const restart = { osc: false, native: false, discovery: false };
    // A listener that failed to bind is tried again at the next save, its settings unchanged or not
    // (the port may have been freed meanwhile); one refused (nativeRefusal) only says so again. Its
    // listen error is read in the queue, not here: a restart queued ahead (an earlier save) may clear
    // it first, and two quick saves would otherwise restart the listener twice.
    const key = listenerKey(next);
    const oscChanged = key !== this.oscKey;
    this.oscKey = key;
    const nKey = nativeKey(next);
    const nativeChanged = nKey !== this.nativeKeyInUse;
    this.nativeKeyInUse = nKey;
    const dKey = discoveryKey(next);
    const discoveryChanged = dKey !== this.discoveryKeyInUse;
    this.discoveryKeyInUse = dKey;
    steps.push(async () => {
      restart.osc = oscChanged || this.listenErrors.osc !== null;
      restart.native = nativeChanged || this.listenErrors.native !== null;
      // The responder announces the native port: it follows the native listener (restartDiscovery).
      restart.discovery = discoveryChanged || restart.native || this.listenErrors.discovery !== null;
      await Promise.all([restart.osc && this.stopOsc(), restart.native && this.stopNative(), restart.discovery && this.stopDiscovery()]);
    });
    steps.push(async () => {
      if (restart.osc) {
        await this.restartOsc(next);
      } else {
        // Behind a restart still running, it retypes the listener that restart starts.
        this.osc?.retype(next.consoleHost, this.peerOscEndpoint());
      }
    });
    steps.push(async () => {
      if (restart.native) {
        await this.restartNative(next);
      }
    });
    steps.push(async () => {
      if (restart.discovery) {
        await this.restartDiscovery(next);
      }
    });
    for (const step of steps) {
      const run = this.chain.then(step);
      this.chain = run.catch(() => undefined);
    }
    return this.chain;
  }

  /**
   * Whether `next`'s listeners could bind (a dry run), judged only on what the save changes: a listener
   * whose endpoint (protocol, port, interface) is the one it was last started on is not tried (live,
   * the save restarts it as is; failed, its listen error already says why, and refusing every other
   * change for it would leave the dashboard no way out). A changed one is tried on a throwaway socket,
   * closed at once: its port on its interface, or, when the port is one the save frees first (held by a
   * live listener of the same protocol, this one or another, that does not keep it: the save stops all
   * it restarts before starting any), port 0 on the new interface (it exists on this machine). Run in the restart queue: a restart still running has its
   * listeners as they will be, never half-stopped. Null when all could; otherwise why the first could
   * not, and its setting.
   */
  probeListeners(next: BridgeSettings): Promise<FieldProblem | null> {
    const run = this.chain.then(() => this.probeChanged(next));
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async probeChanged(next: BridgeSettings): Promise<FieldProblem | null> {
    if (!next.enabled) {
      return null;
    }
    const host = next.bindAddress || "0.0.0.0";
    const checks: { kind: ListenerKind; field: string; what: string; endpoint: ListenerEndpoint }[] = [];
    if (next.osc) {
      checks.push({ kind: "osc", field: "bridgeOscPort", what: "OSC bridge", endpoint: { protocol: "udp", port: next.oscPort, host } });
    }
    if (next.native && next.consoleHost && !next.nativeRefusal) {
      checks.push({ kind: "native", field: "bridgeNativePort", what: "native bridge", endpoint: { protocol: "tcp", port: next.nativePort, host } });
      if (next.discovery) {
        checks.push({ kind: "discovery", field: "bridgeNativePort", what: "discovery responder (UDP)", endpoint: { protocol: "udp", port: next.nativePort, host: "0.0.0.0" } });
      }
    }
    const live = { osc: this.osc !== null, native: this.native !== null, discovery: this.discovery !== null };
    // The endpoints the save frees before binding any: each live listener's, unless it is started there again.
    const freedEndpoints = (Object.keys(this.endpoints) as ListenerKind[]).flatMap((kind) => {
      const held = live[kind] ? this.endpoints[kind] : null;
      const again = checks.find((check) => check.kind === kind)?.endpoint;
      return held && !(again && sameEndpoint(held, again)) ? [held] : [];
    });
    for (const check of checks) {
      const wanted = check.endpoint;
      const current = this.endpoints[check.kind];
      if (current && sameEndpoint(current, wanted)) {
        continue;
      }
      const onPort = freedEndpoints.filter((e) => e.protocol === wanted.protocol && e.port === wanted.port);
      const freed = onPort.find((e) => e.host === wanted.host) ?? onPort[0] ?? null;
      if (freed && freed.host === wanted.host) {
        continue;
      }
      // Freed on another interface: only that the new interface is one of this machine's is tried.
      const err = await probeBind(wanted.protocol, freed ? 0 : wanted.port, wanted.host);
      if (err) {
        return { field: check.field, message: `the ${check.what} would not listen: ${listenFailureReason(wanted.port, err)}.` };
      }
    }
    return null;
  }

  /**
   * Why the listeners that should listen do not, in one line (their listen errors, OSC first); null
   * when they all do. The one reading for every summary: the status tool, the health check, the status.
   */
  listenErrorSummary(): string | null {
    const errors = [this.listenErrors.osc, this.listenErrors.native, this.listenErrors.discovery].filter((e): e is string => e !== null);
    return errors.length > 0 ? errors.join(" ") : null;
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
    const model = MODEL_PATH_RE.exec(change.path);
    if (model && this.native && this.hasRestrictions()) {
      this.native.forgetSubtree(model[1], consoleId);
    }
    const insert = INSERT_PATH_RE.exec(change.path);
    if (insert && this.mixStrips().some((strip) => strip.kind === insert[1] && strip.index === Number(insert[2]))) {
      void this.resolveInserts(consoleId);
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

  /** Buses/mains/matrices a "mix" profile allows: the FX inserted in them is followed (resolveInserts). */
  private mixStrips(): MixStrip[] {
    const strips = new Map<string, MixStrip>();
    const s = this.settings;
    if (s?.safesMode === "whitelist" && s.safesScope === "mix") {
      for (const kind of ["bus", "main", "mtx"] as const) {
        for (const index of s.safes[kind]) {
          strips.set(`${kind}:${index}`, { kind, index });
        }
      }
    }
    for (const profile of this.settings?.profiles ?? []) {
      if (profile.mode !== "allow" || profile.scope !== "mix") {
        continue;
      }
      for (const kind of ["bus", "main", "mtx"] as const) {
        for (const index of profile.allow[kind]) {
          strips.set(`${kind}:${index}`, { kind, index });
        }
      }
    }
    return [...strips.values()];
  }

  /**
   * Reads which FX slot each insert of those strips holds on each console (or `only` that one) —
   * console A's state cache first, then the console itself. A strip that cannot be read keeps no
   * FX writable rather than guessing.
   */
  private async resolveInserts(only?: BridgeConsole): Promise<void> {
    await Promise.all((only ? [only] : BRIDGE_CONSOLES).map((id) => this.sides[id].resolveInserts()));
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
  decideRoute(client: { address: string; userAgent?: string }): RouteDecision {
    const profiles = this.settings?.profiles ?? [];
    const fallback = this.settings?.defaultConsole ?? "A";
    if (profiles.length === 0) {
      return routedTo(fallback, POLICY_GLOBAL);
    }
    const routed = this.usesB();
    const identity = this.identify(client);
    if (!identity && !routed) {
      return routedTo(fallback, POLICY_PENDING);
    }
    if (!identity || (routed && identity.mac === null && this.needsMac())) {
      const since = this.identities.get(identityKey(client))?.since ?? this.now();
      if (this.now() - since < IDENTIFY_HOLD_MS) {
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
  policyFor(client: { address: string; userAgent?: string }, consoleId?: BridgeConsole): ClientPolicy | null {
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

  private needsMac(): boolean {
    return (this.settings?.profiles ?? []).some((p) => p.match.mac);
  }

  /**
   * The client's identity. Its MAC is looked up (ARP) the first time it is seen, profiles or not, so
   * the Bridge tab can show it and a profile can be keyed on it, then refreshed every minute — every
   * second while a profile needs it and it is not known. A MAC once known is kept when a refresh
   * finds nothing (an ARP entry ages out while the device is idle), for PROFILE_MAC_TTL_MS after ARP
   * last found it (see liveIdentity); another MAC replaces it at once, and unpins any other MAC there.
   * Returns null (being identified) only while a profile needs the MAC and no lookup has answered
   * since the client was first seen or since its MAC aged (a lookup not started yet, past the
   * resolver's caps, is asked again at the client's next datagram or retry); `{ mac: null }` only
   * once ARP answered none. While ARP keeps answering none where a profile's MAC was, the status
   * warns of it (see lostProfileMacs). A change from what was answered re-checks the routes of the
   * clients at that address only.
   * `lane`: "reserved" for a client that is no forgery (a tablet holding a TCP session), which may
   * use the lookups kept in reserve (see MacResolver.tryLookup), as an IP a profile names always may.
   */
  private identify(client: { address: string; userAgent?: string }, lane: "normal" | "reserved" = "normal"): ClientIdentity | null {
    const model = parseDeviceModel(client.userAgent);
    const key = identityKey(client);
    let entry = this.identities.get(key);
    // Its MAC aged (a device quiet for minutes, nothing looked it up): it is identified again, held
    // from now and looked up at once; until ARP answers it is answered nothing (a profile keyed on
    // MAC: identifying), never "no MAC" (judged by the global safes, or refused for good).
    if (entry && macAged(entry, this.now())) {
      entry = { identity: null, at: NEVER, looking: entry.looking, since: this.now(), macFoundAt: NEVER, lostMac: entry.identity?.mac ?? undefined };
      this.identities.set(key, entry);
    }
    const needsMac = this.needsMac();
    const live = liveIdentity(entry, this.now());
    const refreshMs = needsMac && live && live.mac === null ? MAC_RETRY_MS : IDENTITY_REFRESH_MS;
    // What this call answers if it knows nothing of its own: what ARP found at the address lately
    // (within its cache's minute: the device found then is likely the one still there).
    const fallback = this.lastFoundIdentity(client.address, model, MAC_CACHE_MS);
    const due = (!entry || this.now() - entry.at > refreshMs) && !entry?.looking;
    const lookup = due ? this.macResolver.tryLookup(client.address, lane === "reserved" || this.profileIps().has(client.address)) : null;
    // Refused (the resolver's caps): first seen now all the same, so the hold counts from here.
    if (due && lookup === null && !entry) {
      this.identities.set(key, { identity: null, at: NEVER, looking: false, since: this.now(), macFoundAt: NEVER });
    }
    if (lookup !== null) {
      const since = entry?.since ?? this.now();
      this.identities.set(key, { identity: entry?.identity ?? null, at: entry?.at ?? NEVER, looking: true, since, macFoundAt: entry?.macFoundAt ?? NEVER, lostMac: entry?.lostMac });
      void lookup.then((found) => {
        const current = this.identities.get(key);
        const previous = liveIdentity(current, this.now());
        const mac = found ?? previous?.mac ?? null;
        const macFoundAt = found !== null ? this.now() : (current?.macFoundAt ?? NEVER);
        // The MAC ARP no longer finds there: kept while it answers none (each answer renews the
        // warning below), also one that aged while this lookup ran.
        const lostMac = found !== null ? undefined : (current?.lostMac ?? (macAged(current, this.now()) ? (current?.identity?.mac ?? undefined) : undefined));
        this.identities.set(key, { identity: { ip: client.address, mac, model }, at: this.now(), looking: false, since, macFoundAt, lostMac });
        // Seen there only when ARP found it now (not a MAC kept from an earlier answer): only the MAC
        // found stays pinned to that IP (another one found there: DHCP gave it to another device).
        if (found !== null) {
          for (const [pinned, pin] of this.profileMacAt) {
            if (pin.ip === client.address) {
              this.profileMacAt.delete(pinned);
            }
          }
          if (this.profileMacs().has(found)) {
            this.profileMacAt.set(found, { ip: client.address, at: this.now() });
          }
          for (const [lost, seen] of this.lostProfileMacs) {
            if (lost === found || seen.ip === client.address) {
              this.lostProfileMacs.delete(lost);
            }
          }
        } else if (lostMac && this.profileMacs().has(lostMac)) {
          // A profile's MAC ARP no longer finds there: what is at that IP is served as unknown, said in the status.
          this.lostProfileMacs.set(lostMac, { ip: client.address, at: this.now() });
        }
        // What identify() answered meanwhile: being identified while a profile needs the MAC, else no MAC.
        const answered = previous ?? fallback ?? (needsMac ? null : { mac: null, model });
        if (!answered || answered.mac !== mac || answered.model !== model) {
          this.recheckRoutes(client.address);
        }
      });
    }
    const known = liveIdentity(this.identities.get(key), this.now()) ?? fallback;
    if (known) {
      return known;
    }
    return needsMac ? null : { ip: client.address, mac: null, model };
  }

  /**
   * What ARP found at `ip` within `maxAgeMs`, for a client whose own entry is gone or not answered
   * yet: null if nothing. Routing reads it for MAC_CACHE_MS (a minute on, the IP may be another
   * device's: it is looked up again instead); isKnownDevice as long as a pin lasts (PROFILE_MAC_TTL_MS).
   */
  private lastFoundIdentity(ip: string, model: string | null, maxAgeMs: number): ClientIdentity | null {
    const mac = this.macResolver.lastFound(ip, maxAgeMs);
    return mac === null ? null : { ip, mac, model };
  }

  /**
   * The client's identity as known, nothing looked up: its own entry, else what ARP found at its IP
   * within `maxAgeMs` (see lastFoundIdentity).
   */
  private cachedIdentity(client: { address: string; userAgent?: string }, maxAgeMs: number): ClientIdentity | null {
    return liveIdentity(this.identities.get(identityKey(client)), this.now()) ?? this.lastFoundIdentity(client.address, parseDeviceModel(client.userAgent), maxAgeMs);
  }

  /**
   * While the bridge is on and a profile keys on MAC, the connected clients whose MAC is not known
   * yet are looked up again every MAC_RETRY_MS, whether or not they send anything: an OSC app that
   * was refused (MAC unknown) and then stays quiet is served as soon as its MAC shows up in the ARP
   * table, not at its next message. Those whose MAC is known are looked up again every minute (see
   * identify), so a profile's MAC stays pinned for a connected device ARP still finds, idle or not.
   * Nothing is sent to the device to make it appear.
   */
  private updateMacRecheck(): void {
    const wanted = !!this.settings?.enabled && this.needsMac();
    if (!wanted) {
      this.stopMacRecheck();
      return;
    }
    if (this.macRecheck) {
      return;
    }
    this.macRecheck = setInterval(() => this.recheckUnknownMacs(), MAC_RETRY_MS);
    this.macRecheck.unref?.();
  }

  private stopMacRecheck(): void {
    if (this.macRecheck) {
      clearInterval(this.macRecheck);
    }
    this.macRecheck = null;
  }

  private recheckUnknownMacs(): void {
    const clients = [
      ...(this.osc?.getClients() ?? []).map((c) => ({ address: c.address, userAgent: undefined as string | undefined, session: false })),
      ...(this.native?.getStatus().sessions ?? []).map((s) => ({ address: s.address.replace(/:\d+$/, ""), userAgent: s.userAgent ?? undefined, session: true })),
    ];
    // The longest unanswered first (never answered, or refused by the lookup caps, first of all): the
    // caps let a few lookups run at once, and every client gets its turn, not the first few listed.
    const lastAnswered = (client: { address: string; userAgent?: string }) => this.identities.get(identityKey(client))?.at ?? NEVER;
    // Compared, not subtracted: NEVER - NEVER is NaN, which no sort reads as "equal".
    const order = clients.map((client) => ({ client, at: lastAnswered(client) })).sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
    // identify() asks ARP again once the last answer is older than MAC_RETRY_MS (a minute for a MAC
    // known: a device still connected, idle maybe, keeps its profile's MAC pinned there while ARP
    // finds it). A tablet holding a TCP session is no forgery: it may use the lookups kept in reserve.
    for (const { client } of order) {
      this.identify(client, client.session ? "reserved" : "normal");
    }
  }

  /**
   * See BridgeStatus.warnings: MAC lookups that never find anything while a profile needs one, and
   * profiles' MACs ARP no longer finds where a client was known by them (see lostProfileMacs).
   */
  private macWarnings(): string[] {
    if (!this.needsMac()) {
      return [];
    }
    const lost: string[] = [];
    for (const [mac, seen] of this.lostProfileMacs) {
      if (this.now() - seen.at > PROFILE_MAC_TTL_MS) {
        this.lostProfileMacs.delete(mac);
        continue;
      }
      const names = (this.settings?.profiles ?? []).filter((p) => normalizeMac(p.match.mac) === mac).map((p) => `"${p.name}"`);
      lost.push(
        `profile ${names.join(", ")}'s MAC ${mac} is no longer in this server's ARP table at ${seen.ip} (not found for over ${PROFILE_MAC_TTL_MS / 60_000} minutes): ` +
          "a device there is served as unknown (no MAC) until ARP finds it again",
      );
    }
    const { lookups, found } = this.macResolver.stats;
    if (lookups < MAC_LOOKUPS_BEFORE_WARNING || found > 0) {
      return lost;
    }
    return [
      ...lost,
      `a profile is keyed on MAC address, but none of this server's ${lookups} ARP lookups found one: the devices may be on another subnet, behind NAT, ` +
        "or this server cannot read its ARP table (/proc/net/arp, or the arp tool). Devices those profiles route to another console are refused; key them on IP instead.",
    ];
  }

  /**
   * A device some profile names by IP or MAC, from what is known of it (nothing is looked up): when a
   * transport's client cap is reached, its connection is never closed for an unknown one. A model
   * alone does not count: any client can send one. Nor does an IP a profile names with a MAC while that
   * MAC is not found there: a forger at an absent device's IP is not taken for it.
   */
  isKnownDevice(client: { address: string; userAgent?: string }): boolean {
    const naming = (this.settings?.profiles ?? []).filter((p) => p.match.ip || p.match.mac);
    if (naming.length === 0) {
      return false;
    }
    const cached = this.cachedIdentity(client, PROFILE_MAC_TTL_MS);
    const model = cached?.model ?? parseDeviceModel(client.userAgent);
    const identities = [cached ?? { ip: client.address, mac: null, model }];
    // A profile's MAC last seen at this IP, whatever the cache still holds of this user agent.
    for (const [mac, seen] of this.profileMacAt) {
      if (this.now() - seen.at > PROFILE_MAC_TTL_MS) {
        this.profileMacAt.delete(mac);
      } else if (seen.ip === client.address) {
        identities.push({ ip: client.address, mac, model });
      }
    }
    return identities.some((identity) => naming.some((profile) => matchProfile([profile], identity) !== null));
  }

  /**
   * For the OSC listener at its global cap: a newcomer whose MAC a profile may name, not known yet, is
   * answered from the last read of the whole neighbour table, or the next (see MacResolver.tryHeldLookup:
   * one read answers every newcomer waiting, reads start 200 ms apart, so a flood of forged ones neither
   * runs `arp` without end nor keeps a real one waiting); an IP a profile names is looked up in the reserved
   * lane. This resolves once that answered (a MAC found is kept, so isKnownDevice reads it); null when
   * there is nothing to wait for (no profile keys on MAC, or no lookup is due or could start).
   */
  private whenIdentified(client: { address: string }): Promise<void> | null {
    if (!this.needsMac()) {
      return null;
    }
    if (this.profileIps().has(client.address)) {
      this.identify(client, "reserved");
      // Once it settles, the resolver holds the answer: cachedIdentity reads it (see lastFoundIdentity).
      return this.macResolver.running(client.address)?.then(() => undefined) ?? null;
    }
    return this.macResolver.tryHeldLookup(client.address)?.then(() => undefined) ?? null;
  }

  /** The IPs the profiles name: their lookups may use those kept in reserve. */
  private profileIps(): Set<string> {
    return new Set((this.settings?.profiles ?? []).flatMap((profile) => (profile.match.ip ? [profile.match.ip] : [])));
  }

  /** The MACs the profiles name, normalised as ARP's are. */
  private profileMacs(): Set<string> {
    const macs = new Set<string>();
    for (const profile of this.settings?.profiles ?? []) {
      const mac = normalizeMac(profile.match.mac);
      if (mac) {
        macs.add(mac);
      }
    }
    return macs;
  }

  /** Re-routes every connected client, or those at `address` (OSC re-pointed, native let go when its console changed). */
  private recheckRoutes(address?: string): void {
    this.osc?.recheckRoutes(address);
    this.native?.recheckRoutes(address);
  }

  private identityStatus(client: { address: string; userAgent?: string }): BridgeClientIdentityStatus {
    const identity = this.identify(client);
    const route = this.decideRoute(client);
    const model = identity?.model ?? parseDeviceModel(client.userAgent);
    return { mac: identity?.mac ?? null, model, profile: statusProfile(route) };
  }

  /**
   * What the show-mode gate needs from the running bridge: the routing it last ran with, and which
   * connected clients a routing change would move (from what is known of them; nothing is looked up).
   */
  routingGate(): BridgeRoutingGateOptions {
    return {
      lastActive: this.lastActiveRouting,
      movedClients: (before, after) => {
        const moved = new Set<string>();
        const seen = [
          ...(this.osc?.getClients() ?? []).map((c) => ({ address: c.address, userAgent: undefined as string | undefined })),
          ...(this.native?.getStatus().sessions ?? []).map((s) => ({ address: s.address.replace(/:\d+$/, ""), userAgent: s.userAgent ?? undefined })),
        ];
        for (const client of seen) {
          const identity = this.cachedIdentity(client, PROFILE_MAC_TTL_MS) ?? { ip: client.address, mac: null, model: parseDeviceModel(client.userAgent) };
          const from = consoleUnder(before, identity);
          const to = consoleUnder(after, identity);
          if (from !== to) {
            moved.add(`${client.address}${identity.model ? ` (${identity.model})` : ""}: ${from} -> ${to}`);
          }
        }
        return [...moved];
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
      warnings: [...bridgeWarnings(s), ...this.macWarnings()],
      listenErrors: { ...this.listenErrors },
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
    this.stopMacRecheck();
    // A patch read still running (or a retry due) must not land, nor schedule another, once closed.
    for (const side of Object.values(this.sides)) {
      side.abandonSourceReads();
    }
    this.oscKey = "";
    this.nativeKeyInUse = "";
    this.discoveryKeyInUse = "";
    this.routingKeyInUse = "";
    const run = this.chain.then(async () => {
      await this.stopOsc();
      await this.stopNative();
      await this.stopDiscovery();
      this.endpoints.osc = null;
      this.endpoints.native = null;
      this.endpoints.discovery = null;
    });
    this.chain = run.catch(() => undefined);
    await this.chain;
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

  private async restartNative(settings: BridgeSettings): Promise<void> {
    await this.stopNative();
    this.listenErrors.native = null;
    this.endpoints.native = null;
    if (!settings.enabled || !settings.native || !settings.consoleHost) {
      return;
    }
    if (settings.nativeRefusal) {
      // Never bound: at startup the HTTP server is not listening yet, and the bridge would take its port.
      this.listenErrors.native = `The native bridge was not started: ${settings.nativeRefusal.replace(/^bridgeNativePort: /, "")}`;
      console.error(`[wing-bridge] native bridge not started on port ${settings.nativePort}: it is this server's own HTTP port`);
      return;
    }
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
        isKnown: (client) => this.isKnownDevice(client),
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
    // A console's native link just opened: it answers, so patches it did not give earlier may come now.
    native.on("connected", (consoleId) => {
      if (!isConsoleId(consoleId)) {
        return;
      }
      this.sides[consoleId].retryUnresolvedSources();
    });
    native.on("blocked", (entry) =>
      this.noteBlocked({
        at: entry.at,
        transport: "native",
        client: entry.client,
        path: entry.session ? "(tablet connection)" : (entry.path ?? (entry.id !== null ? `(node 0x${entry.id.toString(16)}, not mapped)` : "(position unknown)")),
        reason: entry.reason,
        console: entry.console,
      }),
    );
    this.endpoints.native = { protocol: "tcp", port: settings.nativePort, host: settings.bindAddress || "0.0.0.0" };
    try {
      await native.start();
      this.native = native;
    } catch (err) {
      await native.stop().catch(() => undefined);
      this.listenErrors.native = listenFailure("native bridge", settings.nativePort, err);
      console.error(`[wing-bridge] native bridge could not listen on port ${settings.nativePort}: ${errorMessage(err)}`);
    }
  }

  private async stopNative(): Promise<void> {
    const native = this.native;
    this.native = null;
    if (native) {
      await native.stop();
    }
  }

  private async restartDiscovery(settings: BridgeSettings): Promise<void> {
    await this.stopDiscovery();
    this.listenErrors.discovery = null;
    this.endpoints.discovery = null;
    if (!settings.enabled || !settings.native || !settings.discovery || !settings.consoleHost) {
      return;
    }
    // It announces the native port: not while the native listener is not listening (refused as this
    // server's own HTTP port, or failed to bind), whose listen error says why. Restarted with it.
    if (this.native === null) {
      this.listenErrors.discovery = "Discovery is not answered, so tablets do not list the bridge: it announces the native bridge, which is not listening.";
      return;
    }
    // One advertised bridge, whichever consoles its tablets end up on: it answers as console A.
    const discovery = new WingDiscoveryResponder({
      port: settings.nativePort,
      consoleHost: settings.consoleHost,
      consoleDiscoveryPort: settings.consoleDiscoveryPort,
      name: settings.name,
      advertiseHost: settings.advertiseHost,
      serialMode: settings.serialMode,
    });
    this.endpoints.discovery = { protocol: "udp", port: settings.nativePort, host: "0.0.0.0" };
    try {
      await discovery.start();
      this.discovery = discovery;
      for (const side of Object.values(this.sides)) {
        side.meters.setSender((packet, port, address) => discovery.send(packet, port, address));
      }
    } catch (err) {
      await discovery.close().catch(() => undefined);
      this.listenErrors.discovery = listenFailure("discovery responder (UDP)", settings.nativePort, err);
      console.error(`[wing-bridge] discovery could not listen on UDP ${settings.nativePort}: ${errorMessage(err)}`);
    }
  }

  private async stopDiscovery(): Promise<void> {
    const discovery = this.discovery;
    this.discovery = null;
    for (const side of Object.values(this.sides)) {
      side.meters.setSender(null);
    }
    if (discovery) {
      await discovery.close();
    }
  }

  private async restartOsc(settings: BridgeSettings): Promise<void> {
    await this.stopOsc();
    this.listenErrors.osc = null;
    this.endpoints.osc = null;
    if (!settings.enabled || !settings.osc) {
      return;
    }
    this.endpoints.osc = { protocol: "udp", port: settings.oscPort, host: settings.bindAddress || "0.0.0.0" };
    const osc = new WingBridgeOsc({
      port: settings.oscPort,
      bindAddress: settings.bindAddress,
      consoleHost: settings.consoleHost,
      consolePort: settings.consoleOscPort,
      peer: this.peerOscEndpoint(),
      routeFor: (client) => this.decideRoute(client),
      getPolicy: (client, consoleId) => this.policyFor(client, consoleId),
      isKnown: (client) => this.isKnownDevice(client),
      identify: (client) => this.whenIdentified(client),
      onBlocked: (blocked) => this.noteBlocked(blocked),
    });
    try {
      await osc.start();
      this.osc = osc;
      // Console B may have moved while the listener was starting.
      await osc.setPeer(this.peerOscEndpoint());
    } catch (err) {
      await osc.close().catch(() => undefined);
      this.listenErrors.osc = listenFailure("OSC bridge", settings.oscPort, err);
      console.error(`[wing-bridge] OSC bridge could not listen on port ${settings.oscPort}: ${errorMessage(err)}`);
    }
  }

  private async stopOsc(): Promise<void> {
    const osc = this.osc;
    this.osc = null;
    if (osc) {
      await osc.close();
    }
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
    warnings.push(
      `${allowProfiles.length === 1 ? "profile" : "profiles"} ${allowProfiles.map((p) => `"${p.name}"`).join(", ")} only let their devices change what they list, ` +
        "but nothing is safe for the other devices: a device the profile does not recognise (the same tablet through an OSC app or WING Edit, which send no model, " +
        "or one sending another model) and any guest may change everything, scene recall included. Make the global safes a whitelist " +
        '(bridgeSafesMode "whitelist") or mark strips safe, and key the profiles on IP and MAC.',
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

// ---------------------------------------------------------------------------------------------
// Changing the bridge from a tool or the dashboard. Both persist through ctx.updateConfig, the same
// path as the Config tab, so the change survives a restart and the next config save keeps it.

/** What `wing_bridge_configure` and `POST /bridge` accept. */
export const BRIDGE_CONFIGURE_SHAPE = {
  enabled: z.boolean().optional().describe("Turn the bridge on or off."),
  osc: z.boolean().optional().describe("Serve OSC apps (TouchOSC, Companion...)."),
  oscPort: z.number().int().min(1).max(65535).optional().describe("UDP port OSC apps connect to (2223 by default, like the console)."),
  native: z.boolean().optional().describe("Serve the console's own apps (WING-Q, Co-Pilot, WING Edit), all on one console connection."),
  nativePort: z.number().int().min(1).max(65535).optional().describe("TCP port native apps connect to (2222 by default, like the console)."),
  discovery: z.boolean().optional().describe("Answer WING? discovery (UDP, native port) so native apps list the bridge."),
  name: z.string().max(16).optional().describe('Name native apps see. Empty: the console\'s name followed by "-BR".'),
  advertiseHost: z.string().optional().describe("Address put in discovery replies. Empty: the interface facing each app."),
  serialMode: z.enum(["derived", "real"]).optional().describe('"derived" (default) advertises "<serial>-BR" so apps keep the bridge and the console apart; "real" the console\'s own.'),
  bindAddress: z.string().optional().describe("Interface to listen on, e.g. the tablet-side NIC. Empty: every interface."),
  safesMode: z
    .enum(["blacklist", "whitelist"])
    .optional()
    .describe('How the safe strips list reads for devices no profile matches: "blacklist" (default), those strips are protected; "whitelist", only those may be changed.'),
  safesScope: z.enum(["mix", "full"]).optional().describe('Reach of a whitelist, as for a profile: "mix" (default) or "full".'),
  protectGlobal: z
    .boolean()
    .optional()
    .describe("While any strip is safe, also refuse scene recall (/$ctl/lib) and /cfg writes from bridged clients."),
  defaultConsole: z
    .enum(BRIDGE_CONSOLES)
    .optional()
    .describe(
      'The console a device no profile matches is served by: "A" (default, this server\'s console) or "B" (the Sync settings\' second console, sync.peerHost; ' +
        "needed while the bridge is on). Never falls back to the other one.",
    ),
  confirm: z.boolean().optional().describe("Required while show mode is on when the change moves devices to another console."),
  dryRun: z
    .boolean()
    .optional()
    .describe(
      "Only check the change (the same refusals as a save: the native port on this server's own HTTP port, console B unset...; " +
        "and each listener it moves to a new port or interface tried on a throwaway socket, closed at once: a port taken) and answer the status as it is: nothing saved, no show-mode question. " +
        "A forecast, not a promise: the save may still be refused (show mode, another client's save meanwhile) or pass where this refused (a save never refuses a taken port: it reports the listener's error).",
    ),
};

const indexList = (max: number) => z.array(z.number().int().min(1).max(max)).optional();

/** What `wing_bridge_set_safes` and `PUT|POST /bridge/safes` accept. */
export const BRIDGE_SAFES_SHAPE = {
  mode: z
    .enum(["replace", "add", "remove"])
    .optional()
    .describe("replace (default): the lists given become the whole set, kinds left out are cleared. add/remove: change only what is listed."),
  ch: indexList(CHANNEL_COUNT),
  aux: indexList(AUX_COUNT),
  bus: indexList(BUS_COUNT),
  main: indexList(MAIN_COUNT),
  mtx: indexList(MATRIX_COUNT),
  dca: indexList(DCA_COUNT),
};

export type BridgeConfigureInput = { [K in keyof typeof BRIDGE_CONFIGURE_SHAPE]?: z.infer<(typeof BRIDGE_CONFIGURE_SHAPE)[K]> };
export type BridgeSafesMode = "replace" | "add" | "remove";
export type BridgeSafesChange = Partial<BridgeSafes>;

export function applySafesChange(current: BridgeSafes, mode: BridgeSafesMode, change: BridgeSafesChange): BridgeSafes {
  const next = emptyBridgeSafes();
  for (const kind of Object.keys(next) as (keyof BridgeSafes)[]) {
    const given = change[kind];
    const have = current[kind] ?? [];
    let values: number[];
    if (mode === "replace") {
      values = given ?? [];
    } else if (mode === "add") {
      values = [...have, ...(given ?? [])];
    } else {
      values = have.filter((n) => !(given ?? []).includes(n));
    }
    next[kind] = [...new Set(values)].sort((a, b) => a - b);
  }
  return next;
}

function routingViewOfSettings(s: BridgeSettings): BridgeRoutingView {
  return {
    host: consoleHost(s.consoleHost),
    oscPort: s.consoleOscPort,
    ...(s.native ? { nativePort: s.consoleNativePort } : {}),
    ...(s.native && s.discovery ? { discoveryPort: s.consoleDiscoveryPort } : {}),
    defaultConsole: s.defaultConsole ?? "A",
    profiles: s.profiles.map(({ id, name, match, console }) => ({ id, name, match, console })),
    peerHost: consoleHost(s.peerHost ?? ""),
    peerOscPort: s.peerOscPort ?? 2223,
  };
}

/** The console `identity` reaches under `view` (the console it would be refused on counts as that one). */
export function consoleUnder(view: BridgeRoutingView, identity: ClientIdentity): BridgeConsole {
  return matchProfile(view.profiles, identity)?.console ?? view.defaultConsole;
}

/** A routing change show mode refuses without `confirm: true` (the dashboard answers it with 403). */
export class WingBridgeConfirmRequiredError extends WingConfirmRequiredError {
  constructor(reasons: string[]) {
    const shown = shownReasons(reasons);
    super(`Show mode is on and this bridge change moves devices to another console (${shown}). Confirm with the operator, then send it again with confirm: true.`, reasons);
  }
}

/**
 * Console B is where the Sync settings say it is: routing a device there with no peer host would
 * leave it refused everything. Refused at save time while the bridge is on; allowed while it is
 * off (as sync allows an empty peer while off), and refused at run time either way (fail closed).
 */
export function bridgeRoutingIssue(config: WingConfig): string | null {
  if (!config.bridgeEnabled || !bridgeRoutesToB(config) || config.sync?.peerHost) {
    return null;
  }
  const where = [
    ...(config.bridgeDefaultConsole === "B" ? ["the default console"] : []),
    ...config.bridgeProfiles.filter((p) => p.console === "B").map((p) => `profile "${p.name}"`),
  ].join(", ");
  return `Console B is the Sync settings' second console, and it has no host (sync.peerHost) yet: set it in the Sync tab first (sync may stay off), or turn the bridge off to save this anyway. Routed to B: ${where}.`;
}

/** The config's schema refusing the change, as the value error the tools and the routes read (its settings in `problems`); any other error as it is. */
function asConfigValueError(err: unknown): unknown {
  return err instanceof z.ZodError ? WingConfigValueError.fromIssues(err.issues, "config") : err;
}

async function persist(ctx: WingPluginContext, patch: WingConfigPatch, opts: { confirm?: boolean | undefined; dryRun?: boolean | undefined } = {}): Promise<BridgeStatus> {
  const current = ctx.getConfig();
  const fields = typeof patch === "function" ? patch(current) : patch;
  const next = { ...current, ...fields } as WingConfig;
  const routingIssue = bridgeRoutingIssue(next);
  // Only when this change brings it on: an unrelated save does not trip over a state saved while off.
  if (routingIssue && (bridgeRoutingIssue(current) === null || "bridgeProfiles" in fields || "bridgeDefaultConsole" in fields)) {
    throw new WingValueError(routingIssue);
  }
  if (opts.dryRun) {
    // What the save would refuse, before the dashboard asks the operator anything (a port move drops apps).
    // Its schema and its checks beyond it (hosts, the HTTP port), over the config in force, every refusal at once.
    let parsed: WingConfig;
    try {
      parsed = ctx.parseConfigChange(next);
    } catch (err) {
      throw asConfigValueError(err);
    }
    // A port taken (by another program): tried for real, as the save would, on a socket closed at once.
    const taken = await ctx.bridge.probeListeners(bridgeSettingsFromConfig(parsed, ctx.httpListen));
    if (taken) {
      throw new WingConfigValueError([taken]);
    }
    return ctx.bridge.getStatus();
  }
  // Show mode: every config gate (wing-show-mode.ts); a bridge patch only ever finds routing reasons.
  const clearance = clearConfigChange(
    { previous: current, patch: fields },
    { bridgeRouting: () => ctx.bridge.routingGate() },
    { confirm: opts.confirm, refuse: (reasons) => new WingBridgeConfirmRequiredError(reasons) },
  );
  try {
    // Checked here (confirm given, or nothing re-pointed); the plugin checks again only if the config changed first.
    await ctx.updateConfig(patch, { clearance });
  } catch (err) {
    throw asConfigValueError(err);
  }
  return ctx.bridge.getStatus();
}

export function configureBridge(ctx: WingPluginContext, input: BridgeConfigureInput): Promise<BridgeStatus> {
  const patch: Partial<WingConfig> = {};
  if (input.enabled !== undefined) {
    patch.bridgeEnabled = input.enabled;
  }
  if (input.osc !== undefined) {
    patch.bridgeOsc = input.osc;
  }
  if (input.oscPort !== undefined) {
    patch.bridgeOscPort = input.oscPort;
  }
  if (input.native !== undefined) {
    patch.bridgeNative = input.native;
  }
  if (input.nativePort !== undefined) {
    patch.bridgeNativePort = input.nativePort;
  }
  if (input.discovery !== undefined) {
    patch.bridgeDiscovery = input.discovery;
  }
  if (input.name !== undefined) {
    patch.bridgeName = input.name.trim();
  }
  if (input.advertiseHost !== undefined) {
    patch.bridgeAdvertiseHost = input.advertiseHost.trim();
  }
  if (input.serialMode !== undefined) {
    patch.bridgeSerialMode = input.serialMode;
  }
  if (input.bindAddress !== undefined) {
    patch.bridgeBindAddress = input.bindAddress.trim();
  }
  if (input.protectGlobal !== undefined) {
    patch.bridgeProtectGlobal = input.protectGlobal;
  }
  if (input.safesMode !== undefined) {
    patch.bridgeSafesMode = input.safesMode;
  }
  if (input.safesScope !== undefined) {
    patch.bridgeSafesScope = input.safesScope;
  }
  if (input.defaultConsole !== undefined) {
    patch.bridgeDefaultConsole = input.defaultConsole;
  }
  if (Object.keys(patch).length === 0) {
    throw new WingValueError(`Nothing to change: pass at least one of ${Object.keys(BRIDGE_CONFIGURE_SHAPE).filter((k) => k !== "confirm" && k !== "dryRun").join(", ")}.`);
  }
  return persist(ctx, patch, { confirm: input.confirm, dryRun: input.dryRun });
}

/** What `wing_bridge_set_profiles` and the profile routes accept. */
export const BRIDGE_PROFILES_SHAPE = {
  mode: z
    .enum(["replace", "upsert", "remove"])
    .optional()
    .describe("replace (default): `profiles` becomes the whole list. upsert: add or update `profiles` by id. remove: delete the profiles whose id is in `ids`."),
  profiles: z.array(BridgeProfileSchema).optional(),
  ids: z.array(z.string()).optional(),
  confirm: z.boolean().optional().describe("Required while show mode is on when the change moves devices to another console (a profile's `console`)."),
};

export type BridgeProfilesMode = "replace" | "upsert" | "remove";

export function applyProfilesChange(current: BridgeProfile[], mode: BridgeProfilesMode, profiles: BridgeProfile[] = [], ids: string[] = []): BridgeProfile[] {
  if (mode === "replace") {
    return profiles;
  }
  if (mode === "remove") {
    return current.filter((p) => !ids.includes(p.id));
  }
  const next = [...current];
  for (const profile of profiles) {
    const at = next.findIndex((p) => p.id === profile.id);
    if (at >= 0) {
      next[at] = profile;
    } else {
      next.push(profile);
    }
  }
  return next;
}

export function setBridgeProfiles(
  ctx: WingPluginContext,
  mode: BridgeProfilesMode,
  profiles?: BridgeProfile[],
  ids?: string[],
  opts: { confirm?: boolean | undefined } = {},
): Promise<BridgeStatus> {
  if (mode === "remove" && !ids?.length) {
    throw new WingValueError("remove needs `ids`.");
  }
  if (mode !== "remove" && !profiles) {
    throw new WingValueError(`${mode} needs \`profiles\`.`);
  }
  // "Only these strips" with none: the device could change nothing (the table said "only nothing").
  // Refused when sent new or changed; one stored as it is stays (a list resent whole still saves).
  const stored = ctx.getConfig().bridgeProfiles;
  const emptyAllow = (profiles ?? []).filter((p) => p.mode === "allow" && countSafes(p.allow) === 0 && !stored.some((s) => isDeepStrictEqual(s, p)));
  if (emptyAllow.length > 0) {
    const names = emptyAllow.map((p) => `"${p.name}"`).join(", ");
    throw new WingValueError(`${names}: "Only these strips" needs at least one strip; to protect strips instead, use "Extra safe strips".`);
  }
  // From the list in force when the plugin saves it: a profile saved meanwhile is kept.
  return persist(ctx, (config) => ({ bridgeProfiles: applyProfilesChange(config.bridgeProfiles, mode, profiles, ids) }), opts);
}

export function setBridgeSafes(ctx: WingPluginContext, mode: BridgeSafesMode, change: BridgeSafesChange): Promise<BridgeStatus> {
  return persist(ctx, (config) => ({ bridgeSafes: applySafesChange(config.bridgeSafes, mode, change) }));
}
