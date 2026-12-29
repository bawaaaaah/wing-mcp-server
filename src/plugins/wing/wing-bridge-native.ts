// The native half of the tablet bridge: WING-Q / Co-Pilot / WING Edit connect here (the console's
// port 2222 protocol, raw over TCP or inside a WebSocket — WING-Q uses the latter) and all of them
// share ONE upstream connection to the console.
//
// How sharing one connection works (design and the assumptions behind it: docs/bridge.md):
// - Every tablet has its own navigation position. Each request or write it sends goes upstream as one
//   self-contained unit — the position replayed (`0xd7 id`, or its exact steps), then the action — so
//   tablets never inherit each other's position.
// - Requests are answered in order. Definition records and the closing 0xde go back to whoever asked;
//   values (`0xd7 id value`) go to every tablet: they are state, the same thing the console pushes to
//   every client when anything changes.
// - A tablet's accepted write is passed on to the other tablets at once (the console does not echo a
//   connection's own write to it, so on a shared connection nobody else would hear of it) and read
//   back shortly after so everyone converges on what the console actually stored.
// - With safes set, a write to a protected node never leaves the bridge; the node is read back
//   instead, which snaps the tablet's control back to the real value.

import type { ConsoleFailure } from "#shared/console-failure.js";
import { TimerSet } from "../../core/timer-set.js";
import { EventEmitter } from "node:events";
import http from "node:http";
import net from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import { encodeChannelSelect, escapeBytes, WingChannelDemuxer } from "./wing-meter-protocol.js";
import {
  CONTROL_CHANNEL_ID,
  encodeNodeId,
  frameControl,
  isNavToken,
  isValueToken,
  isWriteToken,
  NativeTokenizer,
  TOKEN_DATA_REQUEST,
  TOKEN_DEF_REQUEST,
  TOKEN_REQUEST_END,
  TOKEN_ROOT,
  type NativeNodeDef,
  type NativeToken,
} from "./wing-native-codec.js";
import { NativeNodeMap, NativePosition, nativeWriteVerdict, walkNodeMap } from "./wing-native-node-map.js";
import type { ClientPolicy } from "./wing-bridge-safes.js";
import { plainIpv4 } from "./wing-bridge-discovery.js";
import { clock, crowdVictim, truncateUserAgent } from "./wing-bridge-identity.js";
import type { ConsoleId } from "./wing-config.js";
import { failedRouteLookup, invalidRouteRefusal, providedRoute, providedRouteForBound, requireConfigured, routedTo, type TransportRoute } from "./wing-bridge-route.js";
import { consoleFailureOf } from "./wing-error-status.js";
import { errorMessage, exhaustive } from "./wing-errors.js";
import { consoleAddress, consoleLabel } from "./wing-console-address.js";

const METER_CHANNEL_ID = 3;
const KEEPALIVE_MS = 5000;
const REQUEST_TIMEOUT_MS = 3000;
const MAX_CONSECUTIVE_TIMEOUTS = 3;
const IN_FLIGHT_WINDOW = 64;
const SESSION_IDLE_MS = 30_000;
const UPSTREAM_LINGER_MS = 30_000;
const READBACK_DELAY_MS = 250;
const SNAPBACK_DELAY_MS = 150;
/** Tablets held at once in all (identified or not). */
const MAX_SESSIONS = 64;
/** Tablets one console may serve: a crowd on one console never locks the other out. */
const MAX_SESSIONS_PER_CONSOLE = 32;
/**
 * Connections one source address may hold. A tablet opens one (how many WING-Q opens per app is
 * still to check on the bench), but several devices can share an address (behind NAT), so the cap is
 * generous; past it the address's least recently active connection is closed to make room (a client
 * that reconnects without closing its old socket is never locked out), as on the OSC side.
 */
export const MAX_SESSIONS_PER_ADDRESS = 16;
/** How long opening a console connection may take: a console that does not answer (unplugged, SYNs dropped) is given up on. */
const CONNECT_TIMEOUT_MS = 2500;
/**
 * A write made while its console connection is still opening is sent once it opens only if it is
 * this recent: a write must never land late on a console that comes back. Older ones are dropped
 * (counted as refused).
 */
const MAX_PENDING_WRITE_AGE_MS = 2000;
/** The largest WebSocket message a tablet may send (its start-up burst is a few hundred bytes). */
const MAX_WS_PAYLOAD = 1024 * 1024;
/** How long a new connection may stay silent before it is taken as raw TCP rather than a WebSocket. */
const SNIFF_MS = 300;
/**
 * How long a connection may take to become a tablet (sniffed as raw TCP, or its WebSocket upgrade
 * done). One that only sends "GET " and waits is closed past it.
 */
const HANDSHAKE_TIMEOUT_MS = 2000;
/**
 * Connections not yet a tablet (sniffing, WebSocket upgrade), from one address (as many as it may
 * hold tablets: they all connect at once after a network blip) and in all.
 */
export const MAX_HANDSHAKES_PER_ADDRESS = MAX_SESSIONS_PER_ADDRESS;
export const MAX_HANDSHAKES = 64;
/**
 * Tablets connected but not routed yet (being identified): they hold no console slot, so they are
 * capped apart; past it, one of them from the address holding the most goes (see crowdVictim).
 */
export const MAX_UNROUTED_SESSIONS = 64;
const MAX_BUFFERED_BYTES = 1024 * 1024;
/**
 * Requests one tablet may have queued or in flight at once. Apps read the root once at start-up and
 * then single nodes (A5, A9 in docs/bridge.md), so this is far above any real use; a tablet past it
 * is flooding (each 0xdc byte is a request) and is let go.
 */
export const MAX_PENDING_PER_SESSION = 256;
/**
 * Requests waiting on one console connection, all tablets together. Past it, the tablets asking are
 * no longer read (their sockets are paused) until the queue drains to half of it.
 */
export const MAX_WAITING_REQUESTS = 2048;

/** A connected tablet as the policy sees it. */
export interface NativeClientInfo {
  address: string;
  port: number;
  /** WING-Q's WebView sends one (it names the device model); a raw TCP client none. */
  userAgent?: string;
}

/** The consoles a tablet can be served by: "A" (the server's own) and "B" (the sync peer). */
export type NativeConsoleId = ConsoleId;

/** Where one console's native protocol answers. */
export interface NativeEndpoint {
  host: string;
  port: number;
}

/** What decides which writes are refused. Owned by the bridge; may change at any time. */
export interface NativeSafety {
  /** Anything restricted for anyone (global safes or device profiles): writes then wait for the map. */
  hasSafes(): boolean;
  /**
   * This tablet's policy on `console` (the one its session is tied to), or null while it is being
   * identified or when it is now routed elsewhere (its writes are refused meanwhile).
   */
  policyFor(client: NativeClientInfo, console: NativeConsoleId): ClientPolicy | null;
  /** Node patterns to map on `console` before writes are allowed: "/ch/5/**", "/ch/*\/send/3/**", ... */
  walkTargets(console: NativeConsoleId): string[];
  /**
   * The console this tablet goes to, `identifying` while it is being identified (nothing of it goes
   * upstream meanwhile), or `refused` (it is let go). Never a fallback to another console. Absent:
   * every tablet goes to console A.
   */
  routeFor?(client: NativeClientInfo): TransportRoute;
  /**
   * A device a profile names by IP or MAC (not by model alone, which any client can claim). When a
   * cap is reached, such a device's connection is never closed to make room for an unknown one.
   * Absent: no device is known.
   */
  isKnown?(client: NativeClientInfo): boolean;
}

/** Per-tablet meter handling (channel 3); the bridge's meter fan-out provides it. */
export interface NativeMeterSession {
  feedByte(byte: number): void;
  close(): void;
}

export interface NativeProxyOptions {
  /** Console A. */
  consoleHost: () => string;
  consolePort: () => number;
  /** Console B, or null while it is not configured: tablets routed to it are then refused. */
  peerEndpoint?: () => NativeEndpoint | null;
  listenPort: number;
  bindAddress?: string;
  safety: NativeSafety;
  createMeterSession?: (peer: { address: string; port: number }, console: NativeConsoleId) => NativeMeterSession;
  /**
   * Browser origins allowed to open the WebSocket besides the built-in ones (see originAllowed); read
   * on every upgrade.
   */
  allowedOrigins?: () => readonly string[];
  /** Test hooks. */
  timing?: Partial<{
    keepaliveMs: number;
    requestTimeoutMs: number;
    readbackDelayMs: number;
    snapbackDelayMs: number;
    upstreamLingerMs: number;
    sessionIdleMs: number;
    /** How long a tablet may stay unidentified before it is let go. */
    identifyTimeoutMs: number;
    /** How long opening a console connection may take before its tablets are refused. */
    connectTimeoutMs: number;
    /** How long a connection may take to become a tablet (HANDSHAKE_TIMEOUT_MS). */
    handshakeTimeoutMs: number;
  }>;
  /** Test hooks: the request queue's caps (MAX_PENDING_PER_SESSION, MAX_WAITING_REQUESTS). */
  limits?: Partial<NativeQueueLimits>;
}

/** How many requests the proxy queues for the console. */
export interface NativeQueueLimits {
  maxPendingPerSession: number;
  maxWaiting: number;
}

export interface NativeBlockedWrite {
  at: number;
  client: string;
  path: string | null;
  /** The node id written, when the position was resolved (useful when `path` is not known). */
  id: number | null;
  reason: string;
  /** The console the tablet is tied to (null: refused before it was routed). */
  console: NativeConsoleId | null;
  /** Set when the tablet itself was refused or let go (not one write). */
  session?: true;
}

export interface NativeSessionStatus {
  id: number;
  address: string;
  transport: "tcp" | "websocket";
  userAgent: string | null;
  since: number;
  requests: number;
  writesForwarded: number;
  writesBlocked: number;
  metering: boolean;
  /** The console this tablet is served by; null while it is being identified. */
  console: NativeConsoleId | null;
}

export interface NativeMapStatus {
  state: "idle" | "walking" | "ready" | "error";
  nodes: number;
  stale: boolean;
  lastError: string | null;
}

/** One console's side of the proxy: its connection, node map and tablets. */
export interface NativeConsoleStatus {
  /** False for console B while no peer host is set: tablets routed there are refused. */
  configured: boolean;
  endpoint: string | null;
  upstream: "connected" | "connecting" | "disconnected";
  sessions: number;
  map: NativeMapStatus;
  /** The last failure of this console's connection; null once it connects again. */
  lastError: string | null;
  /** `lastError` as a code (see consoleFailureOf); null when it has none (no answer in time, say), or with no failure. */
  failure?: ConsoleFailure | null;
  /** The last informational event (console moved, ...), kept apart from failures. */
  notice: NativeLaneNotice | null;
}

/** An informational event on one console's side of the proxy. */
export interface NativeLaneNotice {
  message: string;
  at: number;
}

export interface NativeProxyStatus {
  listening: boolean;
  listenPort: number;
  /** Console A's connection (kept for a single-console reading; see `consoles`). */
  upstream: "connected" | "connecting" | "disconnected";
  sessions: NativeSessionStatus[];
  /** Console A's node map (see `consoles`). */
  map: NativeMapStatus;
  consoles: Record<NativeConsoleId, NativeConsoleStatus>;
  lastError: string | null;
}

/**
 * Who a request's reply goes to. An internal requester's `onEnd` says whether the reply really ended
 * (`completed`: the console's 0xde arrived) or was cut short (timed out, connection dropped): a cut
 * listing is partial and must never be taken as a node's full child list.
 */
type Requester =
  | { kind: "session"; session: NativeSession }
  | { kind: "internal"; onDef: (def: NativeNodeDef) => void; onEnd: (completed: boolean) => void };

interface PendingRequest {
  action: "data" | "def";
  /** The node the request was made on, when known (for attributing a reply value, and marking a list complete). */
  targetId: number | null;
  /** True when made on the root (0xda): its definition records name the root id. */
  atRoot: boolean;
  requester: Requester;
  bytes: Buffer;
  timer: NodeJS.Timeout | null;
}

/** NativeUpstream's events and their arguments. */
interface NativeUpstreamEvents {
  /** The connection opened (the control channel is selected): requests start going out. */
  open: [];
  /** The connection is gone (closed, dropped or given up on); every request waiting or in flight was dropped. */
  closed: [];
  /** A socket error (the connection also closes, or never opened). */
  error: [Error];
  /** Too many requests in a row timed out: replies no longer match requests, and the connection is closed. */
  desync: [];
  /** A node's value the console sent (a reply, or a change it pushes): `bytes` is the value token. */
  value: [id: number, bytes: Buffer];
  /** A node definition the console sent, with the request at the head of the queue when it came. */
  def: [def: NativeNodeDef, head: PendingRequest | undefined];
  /** A definition request's reply ended with the console's 0xde (its listing is complete). */
  listed: [request: PendingRequest];
}

/**
 * One console's control-channel connection, shared by every tablet of its lane (ConsoleLane) and by
 * the proxy's own node-map walk. The console answers requests in order, one reply after another, so
 * requests are queued (`waiting`), at most IN_FLIGHT_WINDOW sent at a time (`inFlight`), round-robin
 * across requesters, each reply routed back to its requester; writes skip the queue (no reply). A
 * request unanswered within `requestTimeoutMs` ends its requester's reply cut short; too many in a
 * row ("desync") close the connection. Bounded: per tablet (`limits.maxPendingPerSession`) and in all
 * (`limits.maxWaiting`, past which the tablet filling it stops being read until it drains). Opened by
 * connect(), at most `connectTimeoutMs` to answer; kept alive by re-selecting the control channel
 * every `keepaliveMs`; to `endpoint()` read when it opens (endpointKey says where it went).
 */
class NativeUpstream extends EventEmitter<NativeUpstreamEvents> {
  private socket: net.Socket | null = null;
  /** The connection being opened, until it connects (so close() can stop it). */
  private opening: net.Socket | null = null;
  private readonly demuxer = new WingChannelDemuxer();
  private readonly tokenizer = new NativeTokenizer();
  /** The keepalive, while connected (cleared when the connection closes). */
  private readonly timers = new TimerSet();
  private readonly waiting: PendingRequest[] = [];
  private readonly inFlight: PendingRequest[] = [];
  /** Requests queued or in flight, per tablet (kept as counts: the queue itself is not scanned). */
  private readonly pending = new Map<NativeSession, number>();
  /** Tablets no longer read while the queue is full (see MAX_WAITING_REQUESTS). */
  private readonly paused = new Set<NativeSession>();
  /** Writes made while the connection was still opening. */
  private readonly pendingWrites: { bytes: Buffer; at: number; settle: (sent: boolean) => void }[] = [];
  /** Node of the last `0xd7` received, until the reply it belongs to ends. */
  private rxNode: number | null = null;
  private consecutiveTimeouts = 0;
  /** The connection's state, as NativeConsoleStatus.upstream reports it. */
  state: "connected" | "connecting" | "disconnected" = "disconnected";
  private connecting: Promise<void> | null = null;

  /** "host:port" the open (or opening) connection goes to. */
  endpointKey: string | null = null;

  constructor(
    private readonly opts: {
      endpoint: () => NativeEndpoint | null;
      keepaliveMs: number;
      requestTimeoutMs: number;
      connectTimeoutMs: number;
      limits: NativeQueueLimits;
    },
  ) {
    super();
  }

  /**
   * Opens the connection to `endpoint()` (the one being opened, if any, is shared). Rejects when the
   * console is not configured, does not answer within `connectTimeoutMs`, or the connection fails or
   * closes while opening. Once open: "open", the writes made meanwhile that are still recent sent.
   */
  connect(): Promise<void> {
    if (this.state === "connected") {
      return Promise.resolve();
    }
    if (this.connecting) {
      return this.connecting;
    }
    const endpoint = this.opts.endpoint();
    // No address: refused here rather than handed to net.connect, which would read "" as localhost.
    if (!endpoint || !endpoint.host) {
      return Promise.reject(new Error("console not configured"));
    }
    this.state = "connecting";
    this.endpointKey = consoleAddress(endpoint.host, endpoint.port);
    this.connecting = new Promise<void>((resolve, reject) => {
      const socket = net.connect(endpoint.port, endpoint.host);
      this.opening = socket;
      let settled = false;
      socket.setNoDelay(true);
      // A console that never answers (powered off, unplugged: SYNs dropped) would leave this opening
      // for the OS's minutes-long timeout, its tablets neither served nor told.
      const giveUp = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        reject(new Error(`no answer from ${endpoint.host}:${endpoint.port} within ${(this.opts.connectTimeoutMs / 1000).toFixed(1)} s`));
        socket.destroy();
      }, this.opts.connectTimeoutMs);
      giveUp.unref?.();
      socket.once("connect", () => {
        clearTimeout(giveUp);
        // Closed (or replaced) while it was opening, or given up on: this connection is no longer wanted.
        if (this.opening !== socket || settled) {
          socket.destroy();
          return;
        }
        settled = true;
        this.opening = null;
        this.socket = socket;
        this.state = "connected";
        this.emit("open");
        this.demuxer.reset();
        this.tokenizer.reset();
        socket.write(encodeChannelSelect(CONTROL_CHANNEL_ID));
        this.timers.interval(() => socket.write(encodeChannelSelect(CONTROL_CHANNEL_ID)), this.opts.keepaliveMs);
        resolve();
        // What tablets wrote while it was opening, if recent enough; older writes are dropped.
        const now = Date.now();
        // Settled after resolve(): a dropped write's snap-back read (see ConsoleLane.write) can go out.
        for (const pending of this.pendingWrites.splice(0)) {
          const fresh = now - pending.at <= MAX_PENDING_WRITE_AGE_MS;
          if (fresh) {
            socket.write(escapeBytes(pending.bytes));
          }
          pending.settle(fresh);
        }
        this.pump();
      });
      socket.on("data", (chunk: Buffer) =>
        this.demuxer.feed(chunk, (ch, byte) => {
          if (ch === CONTROL_CHANNEL_ID) {
            this.tokenizer.feedByte(byte, (token) => this.onToken(token));
          }
        }),
      );
      socket.on("error", (err) => {
        clearTimeout(giveUp);
        this.emit("error", err);
        if (!settled) {
          settled = true;
          reject(err);
        }
      });
      socket.on("close", () => {
        clearTimeout(giveUp);
        if (!settled) {
          settled = true;
          reject(new Error("connection closed while opening"));
        }
        const current = this.socket === socket || this.opening === socket;
        if (this.opening === socket) {
          this.opening = null;
        }
        // A connection closed earlier (and already replaced) must not take the current one down.
        if (current) {
          this.onClosed();
        }
      });
    }).finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  /** Closes the connection, or stops the one opening: everything waiting is dropped ("closed"). */
  close(): void {
    const socket = this.socket ?? this.opening;
    this.opening = null;
    socket?.destroy();
    this.onClosed();
  }

  /**
   * The connection is gone, however: pending writes settled as not sent, requests waiting or in flight
   * dropped (an internal one ends cut short), paused tablets read again, then "closed". Once.
   */
  private onClosed(): void {
    if (this.state === "disconnected") {
      return;
    }
    this.state = "disconnected";
    this.socket = null;
    this.endpointKey = null;
    for (const pending of this.pendingWrites.splice(0)) {
      pending.settle(false);
    }
    this.timers.clearAll();
    const dropped = [...this.inFlight.splice(0), ...this.waiting.splice(0)];
    this.pending.clear();
    for (const request of dropped) {
      if (request.timer) {
        clearTimeout(request.timer);
      }
      if (request.requester.kind === "internal") {
        request.requester.onEnd(false);
      }
    }
    // No tablet stays paused on a queue that is gone (its lane also lets them go on "closed").
    this.resumePaused();
    this.emit("closed");
  }

  /**
   * A write: no reply, so it skips the request queue — order on the wire is all that matters.
   * `settle` says whether it was sent: at once while connected; while the connection is opening,
   * once it opens if the write is still recent (MAX_PENDING_WRITE_AGE_MS), never if it fails.
   */
  write(position: Buffer, value: Buffer, settle: (sent: boolean) => void): void {
    const bytes = Buffer.concat([position, value]);
    if (this.socket) {
      this.socket.write(escapeBytes(bytes));
      settle(true);
    } else if (this.state === "connecting") {
      this.pendingWrites.push({ bytes, at: Date.now(), settle });
    } else {
      settle(false);
    }
  }

  /**
   * Queues a request. A tablet's request is refused (false) when it already has
   * `maxPendingPerSession` waiting or in flight; one that fills the queue stops being read until it
   * drains.
   */
  request(request: Omit<PendingRequest, "timer">): boolean {
    const { requester } = request;
    if (requester.kind === "session") {
      const count = this.pending.get(requester.session) ?? 0;
      if (count >= this.opts.limits.maxPendingPerSession) {
        return false;
      }
      this.pending.set(requester.session, count + 1);
    }
    this.waiting.push({ ...request, timer: null });
    this.pump();
    if (requester.kind === "session" && this.waiting.length >= this.opts.limits.maxWaiting && !this.paused.has(requester.session)) {
      this.paused.add(requester.session);
      requester.session.pause();
    }
    return true;
  }

  /** One of a tablet's requests is over (answered, timed out, or dropped from the queue). */
  private settled(request: PendingRequest): void {
    if (request.requester.kind !== "session") {
      return;
    }
    const { session } = request.requester;
    const count = (this.pending.get(session) ?? 0) - 1;
    if (count > 0) {
      this.pending.set(session, count);
    } else {
      this.pending.delete(session);
    }
  }

  /** Reads the paused tablets again once the queue has drained to half its cap. */
  private resumePaused(): void {
    if (this.paused.size === 0 || this.waiting.length >= this.opts.limits.maxWaiting / 2) {
      return;
    }
    const paused = [...this.paused];
    this.paused.clear();
    for (const session of paused) {
      session.resume();
    }
  }

  /** Waiting requests are sent round-robin across requesters, so one tablet's start-up sync can't starve the rest. */
  private pump(): void {
    while (this.socket && this.inFlight.length < IN_FLIGHT_WINDOW && this.waiting.length > 0) {
      const last = this.inFlight[this.inFlight.length - 1]?.requester;
      let index = this.waiting.findIndex((r) => r.requester !== last);
      if (index < 0) {
        index = 0;
      }
      const [request] = this.waiting.splice(index, 1);
      this.inFlight.push(request);
      this.socket.write(escapeBytes(request.bytes));
      this.armTimer();
    }
    this.resumePaused();
  }

  /** Times the request at the head of `inFlight` (the one the console answers next), once. */
  private armTimer(): void {
    const head = this.inFlight[0];
    if (!head || head.timer) {
      return;
    }
    head.timer = setTimeout(() => {
      head.timer = null;
      this.consecutiveTimeouts += 1;
      this.finishHead(false);
      if (this.consecutiveTimeouts >= MAX_CONSECUTIVE_TIMEOUTS) {
        // Replies no longer line up with requests: nothing routed from here on could be trusted.
        this.emit("desync");
        this.close();
      }
    }, this.opts.requestTimeoutMs);
  }

  /** `completed`: the reply's 0xde arrived (false: the request timed out). */
  private finishHead(completed: boolean): void {
    const head = this.inFlight.shift();
    if (!head) {
      return;
    }
    this.settled(head);
    if (head.timer) {
      clearTimeout(head.timer);
    }
    this.rxNode = null;
    if (head.requester.kind === "internal") {
      head.requester.onEnd(completed);
    } else {
      head.requester.session.deliverEnd();
    }
    this.armTimer();
    this.pump();
  }

  /**
   * One token of the console's control channel: a node id (0xd7) names the node of the value that
   * follows; a value goes out as "value"; a definition as "def", and to the head request's requester
   * when that one listed definitions; the end of a reply (0xde) ends the head request.
   */
  private onToken(token: NativeToken): void {
    const head = this.inFlight[0];
    if (token.kind === "navId") {
      this.rxNode = token.id;
      return;
    }
    if (isValueToken(token)) {
      // A value with no 0xd7 before it can only be the reply to a data request on a single node.
      const id = this.rxNode ?? (head?.action === "data" ? head.targetId : null);
      // One value per 0xd7: a later bare value belongs to the head request, not to this node.
      this.rxNode = null;
      if (id !== null) {
        this.emit("value", id, token.bytes);
      }
      return;
    }
    if (token.kind === "def") {
      if (token.def) {
        this.emit("def", token.def, head);
      }
      if (head?.action === "def") {
        if (head.requester.kind === "internal") {
          if (token.def) {
            head.requester.onDef(token.def);
          }
        } else {
          head.requester.session.deliver(token.bytes);
        }
      }
      return;
    }
    if (token.kind === "end") {
      this.consecutiveTimeouts = 0;
      if (head?.action === "def") {
        this.emit("listed", head);
      }
      this.finishHead(true);
    }
  }

  /** Requests of `session` waiting or in flight. */
  pendingFor(session: NativeSession): number {
    return this.pending.get(session) ?? 0;
  }

  /** Drops `session`'s waiting requests (it is gone); one in flight is still answered, to nobody. */
  forget(session: NativeSession): void {
    this.paused.delete(session);
    for (let i = this.waiting.length - 1; i >= 0; i--) {
      const request = this.waiting[i];
      const r = request.requester;
      if (r.kind === "session" && r.session === session) {
        this.waiting.splice(i, 1);
        this.settled(request);
      }
    }
    this.resumePaused();
  }
}

/**
 * How a tablet is connected. The console serves the native stream two ways on the same port, and so
 * does the bridge: raw over TCP (WING Edit, libwing), or as binary messages of a WebSocket opened on
 * "/" (WING-Q, a WebView app — found by capture). The bytes inside are the same.
 */
interface TabletLink {
  kind: "tcp" | "websocket";
  peer: { address: string; port: number };
  userAgent?: string;
  send(bytes: Buffer): void;
  /** Bytes queued and not yet sent. */
  backlog(): number;
  destroy(): void;
  /** Stops reading from the tablet (its bytes wait in the OS buffers), until resume(). */
  pause(): void;
  resume(): void;
  onData(listener: (chunk: Buffer) => void): void;
  onClose(listener: () => void): void;
}

function tcpLink(socket: net.Socket): TabletLink {
  socket.setNoDelay(true);
  return {
    kind: "tcp",
    peer: { address: plainIpv4(socket.remoteAddress ?? ""), port: socket.remotePort ?? 0 },
    send: (bytes) => socket.write(bytes),
    backlog: () => socket.writableLength,
    destroy: () => socket.destroy(),
    pause: () => socket.pause(),
    resume: () => socket.resume(),
    onData: (listener) => socket.on("data", listener),
    onClose: (listener) => {
      socket.on("close", listener);
      socket.on("error", listener);
    },
  };
}

function webSocketLink(ws: WebSocket, req: http.IncomingMessage): TabletLink {
  return {
    kind: "websocket",
    peer: { address: plainIpv4(req.socket.remoteAddress ?? ""), port: req.socket.remotePort ?? 0 },
    // Cut at capture: it is read on every routing decision (see MAX_USER_AGENT_LENGTH).
    userAgent: truncateUserAgent(req.headers["user-agent"]),
    send: (bytes) => ws.send(bytes, { binary: true }),
    backlog: () => ws.bufferedAmount,
    destroy: () => ws.terminate(),
    pause: () => ws.pause(),
    resume: () => ws.resume(),
    onData: (listener) =>
      ws.on("message", (data: Buffer, isBinary: boolean) => {
        // Only binary messages carry the native stream; nothing else has been seen from WING-Q.
        if (isBinary) {
          listener(data);
        }
      }),
    onClose: (listener) => {
      ws.on("close", listener);
      ws.on("error", listener);
    },
  };
}

/**
 * Origins WING-Q's WebView may send: `http://localhost` (A1 in docs/bridge.md), and
 * `https://localhost`, the default of newer Android WebView app shells. No remote page can hold
 * either: a browser gives a page its own origin.
 */
const BUILT_IN_ORIGINS = ["http://localhost", "https://localhost"];

/** The longest Origin header read at all (a real one is a scheme and a host name); longer is refused. */
export const MAX_ORIGIN_LENGTH = 200;

/**
 * "HTTP://LocalHost:80/" -> "http://localhost": how two origins are compared (case, trailing
 * slashes and the scheme's default port do not count). Linear: the trailing slashes are stripped by
 * a loop, never a backtracking regex.
 */
export function normalizeOrigin(origin: string): string {
  const lower = origin.trim().toLowerCase();
  let end = lower.length;
  // Down to the scheme's own "://" at most ("file://" stays a scheme).
  while (end > 0 && lower.charCodeAt(end - 1) === 0x2f && !(end >= 3 && lower.startsWith("://", end - 3))) {
    end -= 1;
  }
  const bare = lower.slice(0, end);
  if (bare.startsWith("http://") && bare.endsWith(":80")) {
    return bare.slice(0, -3);
  }
  if (bare.startsWith("https://") && bare.endsWith(":443")) {
    return bare.slice(0, -4);
  }
  return bare;
}

/**
 * May a WebSocket with this Origin header open? A browser sets Origin to the page that opens the
 * socket and a page cannot change it, so an http(s) origin is a web page: refused unless it is
 * WING-Q's own or listed in `allowed`. "null" is what a sandboxed iframe on any web page sends:
 * refused unless `allowed` lists "null". No Origin (native clients) and non-web schemes (file://,
 * app schemes) are not a page someone could be lured to. Anything that is not an origin at all
 * (two joined headers, no scheme) or is longer than MAX_ORIGIN_LENGTH is refused.
 */
export function originAllowed(origin: string | undefined, allowed: readonly string[] = []): boolean {
  if (origin === undefined) {
    return true;
  }
  if (origin.length > MAX_ORIGIN_LENGTH) {
    return false;
  }
  const normalized = normalizeOrigin(origin);
  if (normalized === "") {
    return true;
  }
  const listed = (candidates: readonly string[]): boolean => candidates.some((entry) => entry.length <= MAX_ORIGIN_LENGTH && normalizeOrigin(entry) === normalized);
  if (normalized === "null") {
    return listed(allowed);
  }
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//.exec(normalized)?.[1];
  if (scheme === undefined) {
    return false;
  }
  if (scheme !== "http" && scheme !== "https") {
    return true;
  }
  return listed(BUILT_IN_ORIGINS) || listed(allowed);
}

/** Bytes a tablet may send before it is routed (its start-up burst is a few hundred). */
const MAX_UNROUTED_BYTES = 256 * 1024;
const ROUTE_RETRY_MS = 20;
const IDENTIFY_TIMEOUT_MS = 5000;

/** One connected tablet. */
class NativeSession {
  readonly id: number;
  readonly address: string;
  readonly peer: { address: string; port: number };
  readonly since = Date.now();
  private readonly demuxer = new WingChannelDemuxer();
  private readonly tokenizer = new NativeTokenizer();
  /** The console this tablet is tied to, from the moment it was identified; null until then. */
  lane: ConsoleLane | null = null;
  private positionInLane: NativePosition | null = null;
  /** What it sent before it was routed: replayed, in order, once it is (nothing goes upstream before). */
  private unrouted: Buffer[] = [];
  private unroutedBytes = 0;
  private meters: NativeMeterSession | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  /** When it last sent anything (or connected): the per-address cap lets the least active one go. */
  lastActiveAt = Date.now();
  requests = 0;
  writesForwarded = 0;
  writesBlocked = 0;
  closed = false;

  constructor(
    id: number,
    readonly link: TabletLink,
    private readonly proxy: WingNativeProxy,
    private readonly idleMs: number,
  ) {
    this.id = id;
    this.peer = link.peer;
    this.address = `${this.peer.address}:${this.peer.port}`;
    link.onData((chunk) => this.onData(chunk));
    link.onClose(() => this.close());
    this.touch();
  }

  /** Who it is, as routing and the safe rules see it: its address and port, and its user agent (WebSocket only). */
  get client(): NativeClientInfo {
    return { ...this.peer, userAgent: this.link.userAgent };
  }

  /** Its navigation position on its console's node map (only once routed). */
  get position(): NativePosition {
    if (!this.positionInLane) {
      throw new Error("tablet not routed yet");
    }
    return this.positionInLane;
  }

  /** Whether it opened a meter session (NativeSessionStatus.metering). */
  get metering(): boolean {
    return this.meters !== null;
  }

  /** Ties the tablet to `lane` for good, then plays what it sent meanwhile. */
  route(lane: ConsoleLane): void {
    if (this.closed || this.lane) {
      return;
    }
    this.lane = lane;
    this.positionInLane = new NativePosition(lane.map);
    const pending = this.unrouted;
    this.unrouted = [];
    this.unroutedBytes = 0;
    for (const chunk of pending) {
      this.feed(chunk);
    }
  }

  private touch(): void {
    this.lastActiveAt = Date.now();
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
    }
    this.idleTimer = setTimeout(() => this.close(), this.idleMs);
    this.idleTimer.unref?.();
  }

  private onData(chunk: Buffer): void {
    // A closed tablet's late data must not re-arm its idle timer.
    if (this.closed) {
      return;
    }
    this.touch();
    if (!this.lane) {
      this.unroutedBytes += chunk.length;
      if (this.unroutedBytes > MAX_UNROUTED_BYTES) {
        this.proxy.noteSessionError(this, "sent too much before it could be identified");
        this.close();
        return;
      }
      this.unrouted.push(chunk);
      return;
    }
    this.feed(chunk);
  }

  /**
   * Plays `chunk` through the proxy. Never throws (it runs in the socket's data handler, and in
   * route()): a token that cannot be handled (a policy lookup that throws) lets this tablet go.
   */
  private feed(chunk: Buffer): void {
    try {
      this.demuxer.feed(chunk, (ch, byte) => {
        if (this.closed) {
          return;
        }
        if (ch === CONTROL_CHANNEL_ID) {
          this.tokenizer.feedByte(byte, (token) => this.proxy.handleToken(this, token));
        } else if (ch === METER_CHANNEL_ID) {
          this.meters ??= this.proxy.createMeters(this);
          this.meters?.feedByte(byte);
        }
        // Other channels are not used by the console (spec: n/u) — dropped.
      });
    } catch (err) {
      this.proxy.noteSessionError(this, `could not be handled: ${errorMessage(err)}`);
      this.close();
    }
  }

  /** Sends logical control-channel bytes to the tablet. */
  deliver(logical: Buffer): void {
    if (this.closed) {
      return;
    }
    if (this.link.backlog() > MAX_BUFFERED_BYTES) {
      // A tablet that stopped reading: dropping it beats buffering the console's traffic forever.
      this.close();
      return;
    }
    this.link.send(frameControl(logical));
  }

  /** Ends a reply to the tablet (the console's 0xde, or one in its place for a reply cut short). */
  deliverEnd(): void {
    this.deliver(Buffer.from([TOKEN_REQUEST_END]));
  }

  /** Stops reading from the tablet while its console's request queue is full. */
  pause(): void {
    if (!this.closed) {
      this.link.pause();
    }
  }

  /** Reads from the tablet again once its console's request queue has drained. */
  resume(): void {
    if (!this.closed) {
      this.link.resume();
    }
  }

  /** Closes the link and lets the tablet go (its meters too); the proxy forgets it. Once. */
  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
    }
    this.unrouted = [];
    this.meters?.close();
    this.link.destroy();
    this.proxy.sessionClosed(this);
  }
}

/**
 * One console's side of the proxy: its own upstream connection (opened when its first tablet is
 * routed to it, closed a linger after its last one leaves), its own node map (the strip numbering
 * is the same on both consoles, what they hold is not), its own tablets. Values, passed-on writes
 * and read-backs never leave a lane: a tablet on A hears nothing of B.
 */
class ConsoleLane {
  readonly upstream: NativeUpstream;
  readonly map = new NativeNodeMap();
  readonly sessions = new Set<NativeSession>();
  mapState: NativeMapStatus["state"] = "idle";
  mapStale = false;
  mapError: string | null = null;
  /** What went wrong with this console's connection, and as a code when it has one; cleared when it connects. */
  private failed: { message: string; failure: ConsoleFailure | null } | null = null;
  /** Something the operator should know that is not a failure ("console moved to ..."). */
  notice: NativeLaneNotice | null = null;
  /**
   * The console address ("host:port") the node map and connection belong to; null while nothing is
   * mapped. Kept after the connection closes (the map outlives it), so a console that moved while
   * its lane was idle is noticed, and its map is not used for another console.
   */
  boundTo: string | null = null;
  private walking: Promise<void> | null = null;
  private lingerTimer: NodeJS.Timeout | null = null;
  private readonly readbacks = new Map<number, NodeJS.Timeout>();
  private readonly snapbacks = new Map<number, NodeJS.Timeout>();

  constructor(
    readonly consoleId: NativeConsoleId,
    private readonly owner: WingNativeProxy,
    private readonly endpoint: () => NativeEndpoint | null,
    private readonly timing: Required<NonNullable<NativeProxyOptions["timing"]>>,
  ) {
    this.upstream = new NativeUpstream({
      endpoint,
      keepaliveMs: timing.keepaliveMs,
      requestTimeoutMs: timing.requestTimeoutMs,
      connectTimeoutMs: timing.connectTimeoutMs,
      limits: owner.limits,
    });
    this.upstream.on("open", () => {
      // Whatever went wrong before is over. The map and connection now belong to this address, even
      // with no safes (a map learned from tablets' own listings must be reset if the console moves).
      this.failed = null;
      this.boundTo = this.upstream.endpointKey;
    });
    this.upstream.on("value", (id: number, value: Buffer) => this.broadcast(Buffer.concat([encodeNodeId(id), value])));
    this.upstream.on("def", (def: NativeNodeDef) => this.map.learn(def));
    this.upstream.on("listed", (request: PendingRequest) => {
      // A tablet's own listing completes the map too — only when it really ended, never on a timeout.
      if (request.requester.kind === "session" && request.targetId !== null && !request.atRoot) {
        this.map.markComplete(request.targetId);
      }
    });
    this.upstream.on("error", (err: Error) => this.noteFailure(err.message, err));
    this.upstream.on("desync", () => this.noteFailure("replies from the console stopped matching requests; reconnecting"));
    this.upstream.on("closed", () => {
      // Every tablet's view now lags the console; closing makes them reconnect and resync, as after a
      // console reboot. The map is kept: ids are stable for a firmware.
      for (const session of [...this.sessions]) {
        session.close();
      }
      this.markMapStale();
    });
  }

  /** "host:port" this lane would connect to now, as compared (consoleAddress); null when its console is not configured. */
  endpointKey(): string | null {
    const endpoint = this.endpoint();
    return endpoint && endpoint.host ? consoleAddress(endpoint.host, endpoint.port) : null;
  }

  /** "host:port" this lane would connect to now, the host as typed (the status shows it); null when not configured. */
  private endpointLabel(): string | null {
    const endpoint = this.endpoint();
    return endpoint && endpoint.host ? consoleLabel(endpoint.host, endpoint.port) : null;
  }

  /**
   * Resets the lane when its console's address is no longer the one its connection and node map
   * belong to (connected or not). True when it was reset.
   */
  checkEndpoint(): boolean {
    const key = this.endpointKey();
    const bound = this.upstream.endpointKey ?? this.boundTo;
    if (bound === null || bound === key) {
      return false;
    }
    this.notice = {
      message: key === null ? "console no longer configured: its tablets were let go" : `console moved to ${this.endpointLabel() ?? key}: its tablets were let go`,
      at: Date.now(),
    };
    this.reset();
    return true;
  }

  /** A tablet routed to this console: the connection, lingering after the last one left, is kept. */
  add(session: NativeSession): void {
    if (this.lingerTimer) {
      clearTimeout(this.lingerTimer);
      this.lingerTimer = null;
    }
    this.sessions.add(session);
  }

  /** A tablet gone: its waiting requests dropped; the last one gone, the connection closes after `upstreamLingerMs`. */
  remove(session: NativeSession): void {
    if (!this.sessions.delete(session)) {
      return;
    }
    this.upstream.forget(session);
    if (this.sessions.size === 0 && !this.lingerTimer) {
      this.lingerTimer = setTimeout(() => {
        this.lingerTimer = null;
        if (this.sessions.size === 0) {
          this.upstream.close();
        }
      }, this.timing.upstreamLingerMs);
      this.lingerTimer.unref?.();
    }
  }

  /** Lets every tablet go and closes the connection (console re-pointed, or the proxy stopping). */
  reset(): void {
    for (const session of [...this.sessions]) {
      session.close();
    }
    for (const timer of [...this.readbacks.values(), ...this.snapbacks.values()]) {
      clearTimeout(timer);
    }
    this.readbacks.clear();
    this.snapbacks.clear();
    if (this.lingerTimer) {
      clearTimeout(this.lingerTimer);
    }
    this.lingerTimer = null;
    this.upstream.close();
    // Another console may sit at the new address: what was mapped says nothing about it.
    this.map.clear();
    this.boundTo = null;
    this.mapState = "idle";
    this.mapStale = false;
  }

  /** This console's side as BridgeConsoleStatus.native reports it. */
  status(): NativeConsoleStatus {
    return {
      configured: this.endpointKey() !== null,
      endpoint: this.endpointLabel(),
      upstream: this.upstream.state,
      sessions: this.sessions.size,
      map: { state: this.mapState, nodes: this.map.size, stale: this.mapStale, lastError: this.mapError },
      lastError: this.failed?.message ?? null,
      failure: this.failed?.failure ?? null,
      notice: this.notice,
    };
  }

  /** This console's connection failed: `message` says it, `err` (when an error did it) gives its code. */
  noteFailure(message: string, err?: unknown): void {
    this.failed = { message, failure: consoleFailureOf(err) };
  }

  /** What is protected, or the console, changed: the map is walked again (now, when tablets are on it). */
  markMapStale(): void {
    this.mapStale = true;
    if (this.sessions.size > 0) {
      void this.ensureMap();
    }
  }

  /** A node whose children change (a model loaded in an FX slot): its subtree is listed again. */
  forgetSubtree(path: string): void {
    const id = this.map.idOf(path);
    if (id !== null) {
      this.map.forgetBelow(id);
    }
    this.markMapStale();
  }

  /** Maps this console's safe targets; resolves when done (or failed — writes then stay blocked). */
  ensureMap(): Promise<void> {
    if (!this.owner.safety.hasSafes()) {
      this.mapState = "ready";
      this.mapStale = false;
      return Promise.resolve();
    }
    if (this.walking) {
      return this.walking;
    }
    if (this.mapState === "ready" && !this.mapStale) {
      return Promise.resolve();
    }
    this.mapState = "walking";
    this.walking = (async () => {
      try {
        await this.upstream.connect();
        this.boundTo = this.upstream.endpointKey;
        // A stale map is re-walked from scratch for the targets: lists already complete are reused,
        // forgotten ones (forgetSubtree) are listed again.
        this.mapStale = false;
        await walkNodeMap(this.map, (target) => this.requestDefinitions(target), this.owner.safety.walkTargets(this.consoleId));
        this.mapState = this.mapStale ? "walking" : "ready";
        this.mapError = null;
      } catch (err) {
        this.mapState = "error";
        this.mapError = errorMessage(err);
      } finally {
        this.walking = null;
      }
      if (this.mapStale && this.sessions.size > 0) {
        await this.ensureMap();
      }
    })();
    return this.walking;
  }

  /** The children of `target` (the root's with "root") as the console lists them; rejects on a listing cut short. */
  private requestDefinitions(target: number | "root"): Promise<NativeNodeDef[]> {
    return new Promise((resolve, reject) => {
      if (this.upstream.state !== "connected") {
        reject(new Error("console connection lost while mapping the safe strips"));
        return;
      }
      const defs: NativeNodeDef[] = [];
      this.upstream.request({
        action: "def",
        targetId: target === "root" ? null : target,
        atRoot: target === "root",
        requester: {
          kind: "internal",
          onDef: (def) => defs.push(def),
          // A listing cut short is partial: failing the walk keeps writes blocked (map state "error")
          // rather than letting walkNodeMap mark an incomplete child list complete.
          onEnd: (completed) =>
            completed ? resolve(defs) : reject(new Error("a definition listing from the console was cut short (timed out or connection lost)")),
        },
        bytes: Buffer.concat([target === "root" ? Buffer.from([TOKEN_ROOT]) : encodeNodeId(target), Buffer.from([TOKEN_DEF_REQUEST])]),
      });
    });
  }

  /** Values are state: every tablet of THIS console hears them, none of the other's. */
  broadcast(logical: Buffer, except?: NativeSession): void {
    for (const session of this.sessions) {
      if (session !== except) {
        session.deliver(logical);
      }
    }
  }

  /**
   * A tablet's data (0xdc) or definition (0xdd) request, at its own position (replayed upstream):
   * queued on this console's connection, its reply routed back to it. A tablet past
   * maxPendingPerSession requests waiting for replies is let go.
   */
  request(session: NativeSession, token: NativeToken): void {
    session.requests += 1;
    const queued = this.upstream.request({
      action: token.kind === "reqData" ? "data" : "def",
      targetId: session.position.unresolved ? null : session.position.id,
      atRoot: session.position.id !== null && session.position.id === this.map.rootId,
      requester: { kind: "session", session },
      bytes: Buffer.concat([session.position.replay(), Buffer.from([token.kind === "reqData" ? TOKEN_DATA_REQUEST : TOKEN_DEF_REQUEST])]),
    });
    if (!queued) {
      // Flooding: every 0xdc byte is a request, and the queue must not hold the console's work for it.
      this.owner.noteSessionError(session, `more than ${this.owner.limits.maxPendingPerSession} requests waiting for replies: let go`);
      session.close();
    }
  }

  /**
   * A tablet's write, judged on this console's safe rules (nativeWriteVerdict): refused, it never
   * leaves the bridge and the node is read back (snap-back); allowed, it goes upstream at the tablet's
   * position, is passed on to this console's other tablets and read back shortly after. A write the
   * connection could not send in time (still opening) is dropped and reported, never sent late.
   */
  write(session: NativeSession, token: NativeToken): void {
    const verdict = nativeWriteVerdict({
      map: this.map,
      position: session.position,
      // Judged on this lane's console: the policy says null if the tablet is now routed elsewhere.
      policy: this.owner.safety.policyFor(session.client, this.consoleId),
      mapReady: this.mapState === "ready",
      mapStale: this.mapStale,
    });
    const id = session.position.unresolved ? null : session.position.id;
    if (!verdict.allow) {
      session.writesBlocked += 1;
      this.owner.noteBlocked({ at: Date.now(), client: session.address, path: verdict.path, id, reason: verdict.reason, console: this.consoleId });
      if (id !== null) {
        this.scheduleRead(this.snapbacks, id, this.timing.snapbackDelayMs);
      }
      return;
    }
    this.upstream.write(session.position.replay(), token.bytes, (sent) => {
      if (!sent) {
        // Its console connection was still opening and took too long (or failed): never sent late.
        session.writesBlocked += 1;
        this.owner.noteBlocked({
          at: Date.now(),
          client: session.address,
          path: verdict.path,
          id,
          reason: `console ${this.consoleId} not connected in time: write dropped`,
          console: this.consoleId,
        });
        // The tablet's control still shows the value it wrote: read the node back so it snaps to the
        // console's (only possible once the connection is open: dropped for age, not for a failure).
        if (id !== null && this.upstream.state === "connected") {
          this.scheduleRead(this.snapbacks, id, this.timing.snapbackDelayMs);
        }
        return;
      }
      session.writesForwarded += 1;
      if (id !== null) {
        if (isValueToken(token)) {
          this.broadcast(Buffer.concat([encodeNodeId(id), token.bytes]), session);
        }
        this.scheduleRead(this.readbacks, id, this.timing.readbackDelayMs);
      }
    });
  }

  /** A trailing read of `id`: its reply reaches every tablet of this console, so they all settle on its value. */
  private scheduleRead(timers: Map<number, NodeJS.Timeout>, id: number, delayMs: number): void {
    const existing = timers.get(id);
    if (existing) {
      clearTimeout(existing);
    }
    const timer = setTimeout(() => {
      timers.delete(id);
      if (this.upstream.state !== "connected") {
        return;
      }
      this.upstream.request({
        action: "data",
        targetId: id,
        atRoot: false,
        requester: { kind: "internal", onDef: () => undefined, onEnd: () => undefined },
        bytes: Buffer.concat([encodeNodeId(id), Buffer.from([TOKEN_DATA_REQUEST])]),
      });
    }, delayMs);
    timer.unref?.();
    timers.set(id, timer);
  }
}

/** WingNativeProxy's events and their arguments. */
export interface WingNativeProxyEvents {
  /** A tablet connected ("address:port"). */
  session: [address: string];
  /** A console's connection opened (the bridge reads that console's safe patches again then). */
  connected: [consoleId: ConsoleId];
  /** A write, or a whole connection, refused (also kept in `blocked`). */
  blocked: [entry: NativeBlockedWrite];
}

/**
 * The native bridge: listens for tablets (raw TCP or WebSocket on one port), ties each to its console
 * before anything of it goes upstream (NativeSafety.routeFor; refused, never served by the other
 * console), and serves each console's tablets over that console's one shared connection
 * (ConsoleLane, NativeUpstream), the safe rules judged on that console. Bounded throughout: tablets
 * per address and in all, connections in their handshake, bytes before routing, requests per tablet
 * and per console. start() listens, stop() lets everything go; getStatus() for the Bridge tab.
 */
export class WingNativeProxy extends EventEmitter<WingNativeProxyEvents> {
  private server: net.Server | null = null;
  /** Upgrades the connections that open with an HTTP GET (WING-Q) to WebSockets. */
  private readonly upgrades = http.createServer((_req, res) => {
    res.writeHead(426, { "Content-Type": "text/plain" });
    res.end("WebSocket only");
  });
  private readonly webSockets = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: MAX_WS_PAYLOAD });
  private readonly sessions = new Set<NativeSession>();
  private nextSessionId = 1;
  private readonly lanes: Record<NativeConsoleId, ConsoleLane>;
  private lastError: string | null = null;
  readonly blocked: NativeBlockedWrite[] = [];
  private readonly timing: Required<NonNullable<NativeProxyOptions["timing"]>>;
  /** @internal */
  readonly limits: NativeQueueLimits;
  /** Routing retries of tablets still being identified: cleared by stop(). */
  private readonly routeTimers = new TimerSet();
  /** Connections not yet a tablet, oldest first, with their deadline (see HANDSHAKE_TIMEOUT_MS). */
  private readonly handshakes = new Map<net.Socket, { address: string; timer: NodeJS.Timeout; startedAt: number }>();

  constructor(private readonly opts: NativeProxyOptions) {
    super();
    this.timing = {
      keepaliveMs: KEEPALIVE_MS,
      requestTimeoutMs: REQUEST_TIMEOUT_MS,
      readbackDelayMs: READBACK_DELAY_MS,
      snapbackDelayMs: SNAPBACK_DELAY_MS,
      upstreamLingerMs: UPSTREAM_LINGER_MS,
      sessionIdleMs: SESSION_IDLE_MS,
      identifyTimeoutMs: IDENTIFY_TIMEOUT_MS,
      connectTimeoutMs: CONNECT_TIMEOUT_MS,
      handshakeTimeoutMs: HANDSHAKE_TIMEOUT_MS,
      ...opts.timing,
    };
    this.limits = { maxPendingPerSession: MAX_PENDING_PER_SESSION, maxWaiting: MAX_WAITING_REQUESTS, ...opts.limits };
    this.lanes = {
      A: new ConsoleLane("A", this, () => ({ host: opts.consoleHost(), port: opts.consolePort() }), this.timing),
      B: new ConsoleLane("B", this, () => opts.peerEndpoint?.() ?? null, this.timing),
    };
  }

  /** @internal */
  get safety(): NativeSafety {
    return this.opts.safety;
  }

  /** Console A's node map. */
  get map(): NativeNodeMap {
    return this.lanes.A.map;
  }

  /** One console's node map. */
  mapOf(console: NativeConsoleId): NativeNodeMap {
    return this.lanes[console].map;
  }

  /**
   * Listens on `listenPort` (`bindAddress`): a connection that opens with an HTTP GET is a WebSocket
   * (its Origin checked: originAllowed), any other a raw native stream. Rejects when it cannot listen.
   */
  async start(): Promise<void> {
    this.upgrades.on("upgrade", (req: http.IncomingMessage, socket: net.Socket, head: Buffer) => {
      const origin = req.headers.origin;
      if (!originAllowed(origin, this.opts.allowedOrigins?.() ?? [])) {
        const address = `${plainIpv4(req.socket.remoteAddress ?? "")}:${req.socket.remotePort ?? 0}`;
        const reason = `WebSocket from a web page refused (Origin ${JSON.stringify(String(origin).slice(0, 100))} is not WING-Q's nor in bridgeAllowedOrigins)`;
        this.lastError = `${address}: ${reason}`;
        this.noteBlocked({ at: Date.now(), client: address, path: null, id: null, reason, console: null, session: true });
        socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        socket.destroySoon?.();
        return;
      }
      this.webSockets.handleUpgrade(req, socket, head, (ws) => {
        this.endHandshake(socket);
        this.accept(webSocketLink(ws, req));
      });
    });
    const server = net.createServer((socket) => {
      socket.on("error", () => socket.destroy());
      if (!this.startHandshake(socket)) {
        return;
      }
      // The first bytes tell the transports apart: a WebSocket opens with an HTTP request. A raw
      // client may wait to be spoken to, so silence past a moment means raw TCP.
      const asRaw = setTimeout(() => {
        socket.off("data", onFirst);
        // Dropped from the handshake caps (or timed out) meanwhile, its "close" not seen yet: never a tablet.
        if (socket.destroyed || !this.handshakes.has(socket)) {
          return;
        }
        this.endHandshake(socket);
        this.accept(tcpLink(socket));
      }, SNIFF_MS);
      const onFirst = (first: Buffer): void => {
        clearTimeout(asRaw);
        if (socket.destroyed || !this.handshakes.has(socket)) {
          return;
        }
        socket.pause();
        socket.unshift(first);
        if (first.subarray(0, 4).toString("latin1") === "GET ") {
          // Still a handshake until the upgrade is done (or HANDSHAKE_TIMEOUT_MS passes).
          this.upgrades.emit("connection", socket);
        } else {
          this.endHandshake(socket);
          this.accept(tcpLink(socket));
        }
        socket.resume();
      };
      socket.once("data", onFirst);
      socket.once("close", () => clearTimeout(asRaw));
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.opts.listenPort, this.opts.bindAddress ?? "0.0.0.0", () => {
        server.off("error", reject);
        resolve();
      });
    });
    server.on("error", (err) => (this.lastError = err.message));
    // A backstop under the caps below (tablets, handshakes), which close the least useful
    // connection first: past it the OS-level accept closes new connections at once.
    server.maxConnections = MAX_SESSIONS + MAX_UNROUTED_SESSIONS + MAX_HANDSHAKES + MAX_SESSIONS_PER_ADDRESS;
    this.server = server;
  }

  /** The port listened on (the one bound when listenPort was 0); the configured one while not listening. */
  get port(): number {
    return (this.server?.address() as net.AddressInfo | null)?.port ?? this.opts.listenPort;
  }

  /** Lets every tablet and handshake go, closes both consoles' connections and stops listening. */
  async stop(): Promise<void> {
    this.routeTimers.clearAll();
    for (const socket of [...this.handshakes.keys()]) {
      socket.destroy();
    }
    for (const session of [...this.sessions]) {
      session.close();
    }
    for (const lane of Object.values(this.lanes)) {
      lane.reset();
    }
    for (const ws of this.webSockets.clients) {
      ws.terminate();
    }
    const server = this.server;
    this.server = null;
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  /** The proxy as BridgeStatus.native.proxy reports it: listening, tablets, each console's side. */
  getStatus(): NativeProxyStatus {
    const a = this.lanes.A.status();
    return {
      listening: this.server !== null,
      listenPort: this.port,
      upstream: a.upstream,
      sessions: [...this.sessions].map((s) => ({
        id: s.id,
        address: s.address,
        transport: s.link.kind,
        userAgent: s.link.userAgent ?? null,
        since: s.since,
        requests: s.requests,
        writesForwarded: s.writesForwarded,
        writesBlocked: s.writesBlocked,
        metering: s.metering,
        console: s.lane?.consoleId ?? null,
      })),
      map: a.map,
      consoles: { A: a, B: this.lanes.B.status() },
      lastError: this.lastError,
    };
  }

  /**
   * The safes changed, or something under them did (a model change renumbers nodes; a re-patch moves
   * a channel's source): writes wait until the targets are mapped again. Without `console`, both.
   */
  markMapStale(console?: NativeConsoleId): void {
    for (const lane of console ? [this.lanes[console]] : Object.values(this.lanes)) {
      lane.markMapStale();
    }
  }

  /** Called when a console's node tree under `path` changed shape (e.g. `/ch/5/dyn/mdl` was set). */
  forgetSubtree(path: string, console: NativeConsoleId = "A"): void {
    this.lanes[console].forgetSubtree(path);
  }

  /** Maps console A's safe targets (or `console`'s); resolves when done (or failed). */
  ensureMap(console: NativeConsoleId = "A"): Promise<void> {
    return this.lanes[console].ensureMap();
  }

  /**
   * Routing settings changed (profiles, default console, console B's address): each tablet whose
   * console is no longer the one it is tied to is let go, so it reconnects and is routed afresh — a
   * session never moves to another console with the first one's position, map or pending replies.
   * A console whose address changed is reset (its tablets let go, its connection closed). With
   * `address`, only the tablets at that IP are routed again (its identity was just resolved).
   */
  recheckRoutes(address?: string): void {
    // Connected or idle: a lane whose map was built for another address starts afresh.
    for (const lane of Object.values(this.lanes)) {
      lane.checkEndpoint();
    }
    for (const session of [...this.sessions]) {
      const lane = session.lane;
      if (!lane || (address !== undefined && session.peer.address !== address)) {
        continue;
      }
      try {
        this.recheckRoute(session, lane);
      } catch (err) {
        // Whatever went wrong for this tablet: it is let go, and the loop goes on to the next one.
        this.noteSessionError(session, `route could not be checked again: ${errorMessage(err)}`);
        session.close();
      }
    }
  }

  /** One tablet tied to `lane`, routed again: kept, or let go (refused, or now routed elsewhere). */
  private recheckRoute(session: NativeSession, lane: ConsoleLane): void {
    // Already tied to a console: a lookup that finds nothing lets it go (see providedRouteForBound).
    const route = this.routeOf(session, true);
    switch (route.kind) {
      case "identifying":
        break;
      case "refused":
        this.noteSessionError(session, route.reason);
        session.close();
        break;
      case "routed":
        if (route.console !== lane.consoleId) {
          this.noteSessionError(session, `now routed to console ${route.console}: disconnected so it reconnects there`);
          session.close();
        }
        break;
      default:
        // A route of no known kind (a cast, plain JS): this tablet is let go (fail closed).
        exhaustive(route);
        this.noteSessionError(session, invalidRouteRefusal(route));
        session.close();
    }
  }

  /**
   * The tablet's route; one to a console with no address is refused, never sent to the other
   * console. `bound`: the tablet is already tied to a console (a recheck), so a nullish route lets
   * it go rather than holding it. A lookup that throws refuses it, never thrown from here.
   */
  private routeOf(session: NativeSession, bound = false): TransportRoute {
    // Without routeFor, console A; with it, only what it says: nothing it returns falls back to A.
    const { safety } = this.opts;
    let route: TransportRoute;
    try {
      route = safety.routeFor ? (bound ? providedRouteForBound : providedRoute)(safety.routeFor(session.client)) : routedTo("A");
    } catch (err) {
      return failedRouteLookup(err);
    }
    // Only A and B have a lane (requireConfigured asks about nothing else).
    return requireConfigured(route, (consoleId) => Object.hasOwn(this.lanes, consoleId) && this.lanes[consoleId].endpointKey() !== null);
  }

  /**
   * A new connection, not yet a tablet: closed if it is not one within the handshake timeout. Past
   * the caps, the oldest handshake from the same address, or (all handshakes taken) the oldest from
   * the address holding the most (see crowdVictim), is closed to make room, so half-open connections
   * can neither pile up nor a churn from a few addresses starve another's. With 64 addresses holding
   * one each, the new one is closed instead (false).
   */
  private startHandshake(socket: net.Socket): boolean {
    const address = plainIpv4(socket.remoteAddress ?? "");
    const sameAddress = [...this.handshakes].filter(([, h]) => h.address === address);
    const oldestFromAddress = sameAddress.length >= MAX_HANDSHAKES_PER_ADDRESS ? sameAddress[0]?.[0] : undefined;
    if (oldestFromAddress) {
      this.dropHandshake(oldestFromAddress);
    }
    if (this.handshakes.size >= MAX_HANDSHAKES) {
      const victim = crowdVictim(this.handshakes, address, { address: ([, h]) => h.address, lastActive: ([, h]) => h.startedAt });
      if (!victim) {
        // One handshake per address everywhere: this one waits its turn (closed), nobody else's goes.
        this.lastError = `${address}:${socket.remotePort ?? 0}: refused, ${MAX_HANDSHAKES} connections from as many addresses still being set up`;
        socket.destroy();
        return false;
      }
      this.dropHandshake(victim[0]);
    }
    const timer = setTimeout(() => {
      this.lastError = `${address}:${socket.remotePort ?? 0}: closed, not a tablet within ${this.timing.handshakeTimeoutMs} ms`;
      socket.destroy();
    }, this.timing.handshakeTimeoutMs);
    timer.unref?.();
    this.handshakes.set(socket, { address, timer, startedAt: Date.now() });
    socket.once("close", () => this.endHandshake(socket));
    return true;
  }

  /** Closes a connection still in its handshake, making room at once (its "close" comes later). */
  private dropHandshake(socket: net.Socket): void {
    this.endHandshake(socket);
    socket.destroy();
  }

  /** A connection's handshake is over (it became a tablet, or closed): its deadline and its slot go. */
  private endHandshake(socket: net.Socket): void {
    const handshake = this.handshakes.get(socket);
    if (!handshake) {
      return;
    }
    clearTimeout(handshake.timer);
    this.handshakes.delete(socket);
  }

  /**
   * The connection to close so that `client` fits, among `candidates` (all of them at a cap): from
   * the address holding the most, the least recently active there (see crowdVictim), never a known
   * device's (see NativeSafety.isKnown) for an unknown newcomer. A known newcomer's first connection
   * gets in even at a tie, for an unknown tablet (for a known one only from a more crowded address);
   * its next ones make room from its own (or a more crowded address), never from unknown tablets at
   * a tie. Null: none may go, the newcomer is refused.
   */
  private makeRoomFor(client: NativeClientInfo, candidates: NativeSession[]): NativeSession | null {
    const isKnown = (c: NativeClientInfo): boolean => this.opts.safety.isKnown?.(c) ?? false;
    const pick = (eligible: (s: NativeSession) => boolean, breakTies = false): NativeSession | null =>
      crowdVictim(candidates, client.address, { address: (s) => s.peer.address, lastActive: (s) => s.lastActiveAt, eligible, breakTies });
    const unknown = (s: NativeSession): boolean => !isKnown(s.client);
    const victim = pick(unknown);
    if (victim !== null || !isKnown(client)) {
      return victim;
    }
    // Holding some already: its own least recently active (no unknown address is more crowded, see above).
    const own = (s: NativeSession): boolean => s.peer.address === client.address;
    if (candidates.some(own)) {
      return pick(own);
    }
    return pick(unknown, true) ?? pick(() => true);
  }

  /**
   * A new tablet, not routed yet: it takes no console slot until it is served (see makeRoom), so no
   * tablet already served is let go for one that is then refused or cannot reach its console. Those waiting
   * are capped apart (MAX_UNROUTED_SESSIONS).
   */
  private accept(link: TabletLink): void {
    const unrouted = [...this.sessions].filter((s) => s.lane === null);
    if (unrouted.length >= MAX_UNROUTED_SESSIONS) {
      const victim = crowdVictim(unrouted, link.peer.address, { address: (s) => s.peer.address, lastActive: (s) => s.lastActiveAt });
      if (!victim) {
        this.lastError = `${link.peer.address}:${link.peer.port}: refused, ${MAX_UNROUTED_SESSIONS} tablets already waiting to be routed`;
        link.destroy();
        return;
      }
      this.noteSessionError(victim, `${MAX_UNROUTED_SESSIONS} tablets waiting to be routed: one of the most crowded address was closed for ${link.peer.address}`);
      victim.close();
    }
    const session = new NativeSession(this.nextSessionId++, link, this, this.timing.sessionIdleMs);
    this.sessions.add(session);
    this.emit("session", session.address);
    // On the identity clock (see clock): a wall clock set back does not stretch the wait.
    this.routeSession(session, clock());
  }

  /** Tablets tied to a console (open ones). */
  private routedSessions(): NativeSession[] {
    return [...this.sessions].filter((s) => s.lane !== null);
  }

  /**
   * Why `session` could never fit on `lane` (a cap reached and no tablet there may make room for
   * it: known devices only), or null. Asked before anything is opened for it.
   */
  private noRoomFor(session: NativeSession, lane: ConsoleLane): string | null {
    if (lane.sessions.size >= MAX_SESSIONS_PER_CONSOLE && this.makeRoomFor(session.client, [...lane.sessions]) === null) {
      return `console ${lane.consoleId} already serves ${MAX_SESSIONS_PER_CONSOLE} tablets`;
    }
    const routed = this.routedSessions();
    if (routed.length >= MAX_SESSIONS && this.makeRoomFor(session.client, routed) === null) {
      return `refused, ${MAX_SESSIONS} tablets already (none of them may be closed for it)`;
    }
    return null;
  }

  /**
   * `session` is served (routed, its console reached): past a cap, other tablets make room for it
   * now (see makeRoomFor), never before. False: none may, and it is let go instead.
   */
  private makeRoom(session: NativeSession, lane: ConsoleLane): boolean {
    const others = (list: Iterable<NativeSession>): NativeSession[] => [...list].filter((s) => s !== session);
    const closeFor = (victim: NativeSession | null, why: string, refusal: string): boolean => {
      if (!victim) {
        this.noteSessionError(session, refusal);
        session.close();
        return false;
      }
      this.noteSessionError(victim, why);
      victim.close();
      return true;
    };
    // Each loop makes one step per tablet it started with at most: bounded even should a tablet let
    // go stay listed (it never spins; a tablet never tied to its lane would).
    for (let left = lane.sessions.size; lane.sessions.size > MAX_SESSIONS_PER_CONSOLE && left > 0; left -= 1) {
      const victim = this.makeRoomFor(session.client, others(lane.sessions));
      const why = `console ${lane.consoleId} serves ${MAX_SESSIONS_PER_CONSOLE} tablets: the least recently active one was closed for ${session.address}`;
      if (!closeFor(victim, why, `console ${lane.consoleId} already serves ${MAX_SESSIONS_PER_CONSOLE} tablets`)) {
        return false;
      }
    }
    for (let left = this.sessions.size; this.routedSessions().length > MAX_SESSIONS && left > 0; left -= 1) {
      const victim = this.makeRoomFor(session.client, others(this.routedSessions()));
      const why = `${MAX_SESSIONS} tablets: the least recently active one was closed for ${session.address}`;
      if (!closeFor(victim, why, `refused, ${MAX_SESSIONS} tablets already (none of them may be closed for it)`)) {
        return false;
      }
    }
    // The newcomer is the one wanted (a client reconnecting before its old socket times out): that
    // address's least recently active connection makes room, whatever it is doing (native has no "in use").
    const sameAddress = (): NativeSession[] => others(this.routedSessions()).filter((s) => s.peer.address === session.peer.address);
    for (let same = sameAddress(), left = same.length; same.length >= MAX_SESSIONS_PER_ADDRESS && left > 0; same = sameAddress(), left -= 1) {
      const idlest = same.reduce((a, b) => (b.lastActiveAt < a.lastActiveAt ? b : a));
      closeFor(idlest, `${MAX_SESSIONS_PER_ADDRESS} connections from ${session.peer.address}: the least recently active one was closed for a new one`, "");
    }
    return true;
  }

  /**
   * Ties a new tablet to its console before anything of it goes upstream. While it is being
   * identified (a profile keyed on MAC waits for the ARP lookup), it is asked again shortly. Never
   * throws (accept and retry-timer handlers): a route that cannot be read lets the tablet go.
   */
  private routeSession(session: NativeSession, since: number): void {
    try {
      this.routeSessionOnce(session, since);
    } catch (err) {
      this.noteSessionError(session, `route could not be read: ${errorMessage(err)}`);
      session.close();
    }
  }

  /** routeSession's one try: held (asked again after ROUTE_RETRY_MS, up to identifyTimeoutMs), refused, or routed to its lane. */
  private routeSessionOnce(session: NativeSession, since: number): void {
    if (session.closed) {
      return;
    }
    const route = this.routeOf(session);
    switch (route.kind) {
      case "identifying": {
        if (clock() - since > this.timing.identifyTimeoutMs) {
          this.noteSessionError(session, "could not be identified in time");
          session.close();
          return;
        }
        this.routeTimers.timeout(() => this.routeSession(session, since), ROUTE_RETRY_MS);
        return;
      }
      case "refused":
        // Fail closed: never served by the other console instead.
        this.noteSessionError(session, route.reason);
        session.close();
        return;
      case "routed":
        break;
      default:
        // A route of no known kind (a cast, plain JS): let go (fail closed), never thrown from the
        // accept or retry-timer handler.
        exhaustive(route);
        this.noteSessionError(session, invalidRouteRefusal(route));
        session.close();
        return;
    }
    const lane = this.lanes[route.console];
    // Its console moved while its lane was idle: the old map says nothing about the new one.
    lane.checkEndpoint();
    // A known device's tablet is never closed for an unknown one: refused before anything opens.
    const noRoom = this.noRoomFor(session, lane);
    if (noRoom !== null) {
      this.noteSessionError(session, noRoom);
      session.close();
      return;
    }
    lane.add(session);
    // Opening first: what the tablet sent meanwhile (played now) waits for it, briefly (see write()).
    const opening = lane.upstream.connect();
    // Handled before anything of the tablet is played: whatever route() does, never unhandled.
    void opening.then(
      () => {
        this.emit("connected", lane.consoleId);
        void lane.ensureMap();
        // Served: only now may the caps let another tablet go for it.
        if (!session.closed) {
          this.makeRoom(session, lane);
        }
      },
      (err: unknown) => {
        const message = `cannot reach console ${lane.consoleId}: ${errorMessage(err)}`;
        lane.noteFailure(message, err);
        // Refused with the reason, never left waiting (its lane's other tablets go too: see "closed").
        this.noteSessionError(session, message);
        session.close();
      },
    );
    session.route(lane);
  }

  /** @internal A tablet refused or let go for a reason the operator should see. */
  noteSessionError(session: NativeSession, reason: string): void {
    this.lastError = `${session.address}: ${reason}`;
    this.noteBlocked({ at: Date.now(), client: session.address, path: null, id: null, reason, console: session.lane?.consoleId ?? null, session: true });
  }

  /** @internal */
  noteBlocked(entry: NativeBlockedWrite): void {
    this.blocked.unshift(entry);
    this.blocked.length = Math.min(this.blocked.length, 20);
    this.emit("blocked", entry);
  }

  /** @internal */
  sessionClosed(session: NativeSession): void {
    this.sessions.delete(session);
    session.lane?.remove(session);
  }

  /** @internal */
  createMeters(session: NativeSession): NativeMeterSession | null {
    if (!session.lane) {
      return null;
    }
    return this.opts.createMeterSession?.(session.peer, session.lane.consoleId) ?? null;
  }

  /** @internal Every control-channel token a tablet sends (only once it is routed). */
  handleToken(session: NativeSession, token: NativeToken): void {
    const lane = session.lane;
    if (!lane) {
      return;
    }
    if (isNavToken(token)) {
      session.position.apply(token);
      return;
    }
    if (token.kind === "reqData" || token.kind === "reqDef") {
      lane.request(session, token);
      return;
    }
    if (isWriteToken(token)) {
      lane.write(session, token);
      return;
    }
    if (token.kind === "unknown") {
      // The tablet's stream no longer parses: a write could be hiding in what follows.
      this.lastError = `closed ${session.address}: unknown token 0x${token.byte.toString(16)}`;
      session.close();
    }
    // end / def from a tablet mean nothing to the console — dropped.
  }
}
