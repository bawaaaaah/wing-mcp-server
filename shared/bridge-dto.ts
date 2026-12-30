// The Bridge API's payloads (GET/POST /api/plugins/wing/bridge…), as the dashboard reads them: tablets
// and OSC apps connected through the server, and the strips they may not change. A part of the server's
// own BridgeStatus (src/plugins/wing/wing-bridge.ts), which says more (the native proxy's per-console
// detail, for one): test/web/bridge-contract.types.ts checks the server's fits here.

import type { ToldAsk } from "./change-asks.js";
import type { ConsoleFailure } from "./console-failure.js";
import type { ConsoleId } from "./console-id.js";
import type { RouteRefusal } from "./route-refusal.js";

export type BridgeSafeKind = "ch" | "aux" | "bus" | "main" | "mtx" | "dca";
export type BridgeSafes = Record<BridgeSafeKind, number[]>;
/** The console ("table") a device is served by: A is the server's own, B the Sync settings' second one. */
export type BridgeConsole = ConsoleId;

export interface BridgeClient {
  transport: "osc" | "native";
  address: string;
  port: number;
  firstSeenAt: number;
  lastSeenAt: number;
  messages: number;
  writesForwarded: number;
  writesBlocked: number;
  subscription: "/*s" | "/*S" | null;
  /** The console serving it; null while it is being identified or refused (`routeError` says why). */
  console?: BridgeConsole | null;
  routeError?: string | null;
  /** `routeError` as a code, for the page to say in its own words; absent from an older server. */
  routeRefusal?: RouteRefusal | null;
  /** MAC (ARP), model (WING-Q's user agent) and the matched profile id; profile undefined while identifying. */
  identity: { mac: string | null; model: string | null; profile?: string | null };
}

/** Rights for one device; mirrors BridgeProfileSchema in src/plugins/wing/wing-config.ts. */
export interface BridgeProfile {
  id: string;
  name: string;
  match: { ip?: string; mac?: string; model?: string };
  mode: "allow" | "safes";
  scope: "mix" | "full";
  /** "allow" only: whether the global safe strips still hold for this device. */
  applyGlobal: boolean;
  allow: BridgeSafes;
  safes: BridgeSafes;
  /** The console all of the device's traffic goes to. */
  console: BridgeConsole;
}

export interface BridgeBlockedWrite {
  at: number;
  transport: "osc" | "native";
  client: string;
  path: string;
  reason: string;
  console?: BridgeConsole | null;
}

type NativeLink = "connected" | "connecting" | "disconnected";
type NativeMap = { state: "idle" | "walking" | "ready" | "error"; nodes: number; stale: boolean; lastError: string | null };

/** One console's side of the bridge; mirrors BridgeConsoleStatus in src/plugins/wing/wing-bridge.ts. */
export interface BridgeConsoleStatus {
  configured: boolean;
  host: string;
  isDefault: boolean;
  profiles: string[];
  clients: number;
  /** `failure`: `lastError` as a code, for the page to say in its own words; absent from an older server. */
  native: { configured: boolean; endpoint: string | null; upstream: NativeLink; sessions: number; map: NativeMap; lastError: string | null; failure?: ConsoleFailure | null; notice: { message: string; at: number } | null } | null;
  oscUpstreamSockets: number;
  oscClient: "attached" | "none";
  /** Whether the console answers the server's OSC client: unknown with no client or one opened in the last 15 s. */
  oscReachable: "reachable" | "unreachable" | "unknown";
  /** When it last answered (ms since the epoch); null: never yet. */
  oscLastAnswerAt: number | null;
  safesState: "none" | "resolving" | "ready";
}

export interface BridgeStatus {
  enabled: boolean;
  osc: {
    enabled: boolean;
    listening: boolean;
    port: number;
    upstreamSockets: number;
    messagesIn: number;
    forwarded: number;
    blocked: number;
    pushesSent: number;
    dropped: number;
    lastError: string | null;
  } | null;
  native: {
    enabled: boolean;
    available: true;
    /** The configured native port, also while native apps are off (`proxy` null). */
    port: number;
    proxy: {
      listening: boolean;
      listenPort: number;
      upstream: NativeLink;
      sessions: { id: number; address: string; transport: "tcp" | "websocket"; since: number; requests: number; writesForwarded: number; writesBlocked: number; metering: boolean; console?: BridgeConsole | null }[];
      map: NativeMap;
      lastError: string | null;
    } | null;
    meters: {
      perTablet: { address: string; udpPort: number | null; unknownTokens: number[]; subscriptions: { reportId: number; groups: string; words: number; live: boolean; ageMs: number }[] }[];
      tablets: number;
      streaming: number;
      extraGroups: number;
      packetsSent: number;
      lastError: string | null;
    };
  };
  discovery: {
    enabled: boolean;
    available: true;
    /** The configured name; empty means the default, "<console name>-BR". */
    name: string;
    responder: {
      listening: boolean;
      port: number;
      queries: number;
      lastQueryFrom: string | null;
      identity: { ip: string; name: string; model: string; serial: string; firmware: string } | null;
      advertised: { name: string; serial: string } | null;
      lastError: string | null;
    } | null;
  };
  bindAddress: string;
  protectGlobal: boolean;
  safes: BridgeSafes;
  safesMode: "blacklist" | "whitelist";
  safesScope: "mix" | "full";
  safeCount: number;
  safesState: "none" | "resolving" | "ready";
  protectedRoots: string[];
  profiles: BridgeProfile[];
  /** The console a device no profile matches is served by. */
  defaultConsole: BridgeConsole;
  /** Each console's side of the bridge. */
  consoles: Record<BridgeConsole, BridgeConsoleStatus>;
  clients: BridgeClient[];
  recentBlocks: BridgeBlockedWrite[];
  /** Why each listener is not listening although it should, in words; absent from an older server. */
  listenErrors?: { osc: string | null; native: string | null; discovery: string | null };
  /** listenErrors in one line (null: every listener that should listen does). */
  listenError?: string | null;
  lastError: string | null;
  /** Configuration problems the server noticed (a profile that matches by model only, …); plain text. */
  warnings: string[];
}

export interface BridgeConfigureRequest {
  enabled?: boolean;
  osc?: boolean;
  oscPort?: number;
  native?: boolean;
  nativePort?: number;
  discovery?: boolean;
  name?: string;
  advertiseHost?: string;
  serialMode?: "derived" | "real";
  bindAddress?: string;
  protectGlobal?: boolean;
  safesMode?: "blacklist" | "whitelist";
  safesScope?: "mix" | "full";
  defaultConsole?: BridgeConsole;
  /** Show mode: moving devices to another console answers 403 without it. */
  confirm?: boolean;
  /** With it: how many connected devices the operator was told are cut off; more by then, asked again. */
  confirmedDevices?: number;
  /** With it: what the operator was told the change does (a dry run's `asks.told`, a 403's `told`); something new by then, asked again. */
  confirmedAsks?: readonly ToldAsk[];
  /** Only check the change (422 for what a save would refuse); nothing saved, what show mode asks about it answered (`asks`). */
  dryRun?: boolean;
}

export interface BridgeSafesRequest extends Partial<BridgeSafes> {
  mode?: "replace" | "add" | "remove";
  /** Show mode: the operator said yes (a strip that becomes read-only), to `confirmedAsks`. */
  confirm?: boolean;
  confirmedAsks?: readonly ToldAsk[];
  /** Nothing saved: what show mode asks about it is answered (`asks`). */
  dryRun?: boolean;
}
