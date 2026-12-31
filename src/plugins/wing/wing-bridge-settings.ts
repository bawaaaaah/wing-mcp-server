// The bridge's settings in force, read from the config, and what follows from them alone: where its
// consoles are, how its devices are routed. What the running bridge (wing-bridge.ts), its listeners
// and the changes made to it (wing-bridge-ops.ts) all read.

import type { FieldProblem } from "#shared/field-problem.js";
import { macProblem } from "#shared/device-match.js";
import { matchProfile, type ClientIdentity } from "./wing-bridge-identity.js";
import { bridgeHttpPortClash, type BridgeConsole, type BridgeProfile, type BridgeSafes, type HttpListen, type WingConfig } from "./wing-config.js";
import { consoleHost } from "./wing-console-address.js";
import { parseRoutingView, type BridgeRoutingView } from "./wing-show-mode.js";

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

/** `http`: where this server's own HTTP endpoint listens (null: not served), so the native bridge never takes its port. */
export function bridgeSettingsFromConfig(config: WingConfig, http: HttpListen | null = null): BridgeSettings {
  return {
    enabled: config.bridgeEnabled,
    osc: config.bridgeOsc,
    native: config.bridgeNative,
    oscPort: config.bridgeOscPort,
    nativePort: config.bridgeNativePort,
    discovery: config.bridgeDiscovery,
    bindAddress: config.bridgeBindAddress.trim(),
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

/**
 * The profiles' MACs that are none ("zz"): such a profile recognises no device. One in `stored` as it is
 * (saved before this was checked) is left alone, so that it blocks no other save.
 */
export function profileMacProblems(profiles: readonly BridgeProfile[], stored: readonly BridgeProfile[]): FieldProblem[] {
  return profiles.flatMap(({ id, name, match }, i) => {
    const problem = stored.some((profile) => profile.id === id && profile.match.mac === match.mac) ? null : macProblem(match.mac);
    return problem === null ? [] : [{ field: `bridgeProfiles.${i}.match.mac`, message: `MAC of "${name}": ${problem}` }];
  });
}

/** True when the bridge sends anything to console B: some device is routed there. */
export function bridgeRoutesToB(config: Pick<WingConfig, "bridgeDefaultConsole" | "bridgeProfiles">): boolean {
  return config.bridgeDefaultConsole === "B" || config.bridgeProfiles.some((p) => p.console === "B");
}

/** The bridge needs an OSC connection to console B (pushes, safes' input patches, I/O sizes). */
export function bridgeNeedsPeer(config: WingConfig): boolean {
  return config.bridgeEnabled && (config.bridgeOsc || config.bridgeNative) && bridgeRoutesToB(config) && !!config.sync?.peerHost;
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

/** Where console B is, as compared (its OSC and native ports with it); empty: it has no address. */
export function peerEndpointKey(s: BridgeSettings | null): string {
  const host = s?.peerHost ? consoleHost(s.peerHost) : "";
  return s && host ? JSON.stringify([host, s.peerOscPort ?? 2223, s.peerNativePort ?? s.consoleNativePort]) : "";
}

/** How devices are routed under `s`, as the show-mode gate compares it. */
export function routingViewOfSettings(s: BridgeSettings): BridgeRoutingView {
  const host = consoleHost(s.consoleHost);
  // Without console A's address the native bridge does not run.
  const native = s.native && host !== "";
  return {
    host,
    oscPort: s.consoleOscPort,
    ...(native ? { nativePort: s.consoleNativePort } : {}),
    ...(native && s.discovery ? { discoveryPort: s.consoleDiscoveryPort } : {}),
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
