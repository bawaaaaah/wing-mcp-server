// TCP:2222 control + UDP level-meter stream client for a WING console's binary metering protocol.
// Completely separate from the OSC control plane (see wing-osc-client.ts, owned by another module).

import { EventEmitter } from "node:events";
import net from "node:net";
import dgram from "node:dgram";
import crypto from "node:crypto";
import {
  encodeChannelSelect,
  encodeMeterCollection,
  encodeReportId,
  encodeUdpPortAnnouncement,
  escapeBytes,
  flattenRequests,
  meterGroupWordCount,
  type MeterIoSizes,
  parseMeterUdpPacket,
  type FlattenedGroup,
  WingChannelDemuxer,
} from "./wing-meter-protocol.js";
import type { MeterRequest, MeterSnapshot } from "./wing-meter-types.js";

const METER_CHANNEL_ID = 3;
const DEFAULT_TCP_PORT = 2222;
const DEFAULT_UDP_LISTEN_PORT = 14135;
const DEFAULT_KEEPALIVE_INTERVAL_MS = 3000;
const RECONNECT_CAP_MS = 10000;
const RECONNECT_JITTER_MS = 250;
// A connection that gets torn down again within this window doesn't count as "recovered" — the
// backoff keeps escalating instead of resetting to zero on every fresh TCP connect. Without this,
// a console that accepts the TCP connection but immediately resets it (observed in practice after
// the console was left holding several stale metering sessions from prior ungraceful disconnects)
// causes an unthrottled ~1s reconnect storm instead of backing off.
const RECONNECT_STABLE_AFTER_MS = 3000;

export type WingMeterClientStatus = "connected" | "disconnected" | "reconnecting";

export interface WingMeterClientOptions {
  host: string;
  /** default 2222 */
  tcpPort?: number;
  /** default 14135 — fixed (not ephemeral) so it can be published in docker-compose; 0: any free port */
  udpListenPort?: number;
  /** default 3000 — must stay comfortably under the console's ~5s subscription window */
  keepaliveIntervalMs?: number;
}

/**
 * Client for the WING binary metering protocol: opens a TCP control connection on port 2222,
 * selects the meter channel (ChID 3), announces a local UDP port for the level-meter stream, and
 * keeps a report-id "subscription" alive via periodic keepalive writes.
 *
 * Events: "snapshot" (MeterSnapshot), "status" ("connected"|"disconnected"|"reconnecting"), "error" (Error),
 * "raw" (Buffer — every UDP packet received, verbatim, before parsing/report-id filtering; tapped by
 * wing-osc-mirror.ts), "frame" (MeterFrameEvent — every packet of the current subscription with the
 * word offset of each group, base and extra; only built while someone listens).
 */
/** Where one group's words sit in a packet of the current subscription (offsets in words, after the id). */
export interface MeterGroupSlot {
  offset: number;
  wordCount: number;
}

export interface MeterFrameEvent {
  reportId: number;
  receivedAt: number;
  packet: Buffer;
  /** Keyed by `meterGroupKey()`: "channel:3", "rta", ... */
  layout: ReadonlyMap<string, MeterGroupSlot>;
}

export function meterGroupKey(group: FlattenedGroup): string {
  return group.index === undefined ? group.type : `${group.type}:${group.index}`;
}

/**
 * Groups whose word count the spec gives but nothing here has verified on hardware go last, so a
 * wrong count can only shift what follows them — never the server's own (base) groups.
 */
const UNVERIFIED_SIZE_GROUPS = new Set(["source", "output", "monitor", "fx"]);

export class WingMeterClient extends EventEmitter {
  private readonly host: string;
  private readonly tcpPort: number;
  private readonly udpListenPort: number;
  private readonly keepaliveIntervalMs: number;

  private tcpSocket: net.Socket | null = null;
  /** A TCP connect under way (connectTcp): disconnect() aborts it, so it neither connects nor fails later. */
  private pendingTcpSocket: net.Socket | null = null;
  private udpSocket: dgram.Socket | null = null;
  /** A UDP bind under way (bindUdpSocket): disconnect() aborts it, so the listen port is never left bound. */
  private pendingUdpSocket: dgram.Socket | null = null;
  private readonly demuxer = new WingChannelDemuxer();

  private reportId: number | null = null;
  private flattenedGroups: FlattenedGroup[] = [];
  private lastRequests: MeterRequest[] | null = null;
  /** Requested on top of the base subscription for someone else (the tablet bridge's meter fan-out). */
  private extraGroups: FlattenedGroup[] = [];
  /** What was asked for, kept so groups waiting on `ioSizes` join once the sizes are known. */
  private requestedExtras: MeterRequest[] = [];
  private ioSizes: MeterIoSizes | null = null;
  private layout: Map<string, MeterGroupSlot> = new Map();

  private keepaliveTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectStableTimer: NodeJS.Timeout | null = null;
  private reconnectAttempts = 0;

  private explicitlyDisconnected = false;
  /** disconnect() calls so far: a connect() waiting for one that a disconnect() cut short gives up on a later one. */
  private disconnects = 0;
  private connecting: Promise<void> | null = null;

  constructor(opts: WingMeterClientOptions) {
    super();
    this.host = opts.host;
    this.tcpPort = opts.tcpPort ?? DEFAULT_TCP_PORT;
    this.udpListenPort = opts.udpListenPort ?? DEFAULT_UDP_LISTEN_PORT;
    this.keepaliveIntervalMs = opts.keepaliveIntervalMs ?? DEFAULT_KEEPALIVE_INTERVAL_MS;
  }

  /**
   * Connects: the TCP control connection, then the UDP listen port, then the subscription asked so
   * far (see subscribe()). Rejects when that fails (the reconnect loop then keeps trying), except
   * when disconnect() cut it short: it then resolves without connecting, as the owner asked last (a
   * subscribe() chained on it is kept for the next connect(), see subscribe()). Called while a
   * connect that a disconnect() cut short is still settling, it waits for it to let go of its
   * sockets, then connects afresh, unless disconnect() is called again meanwhile.
   */
  async connect(): Promise<void> {
    const cutShort = this.explicitlyDisconnected ? this.connecting : null;
    if (cutShort) {
      const disconnects = this.disconnects;
      await cutShort;
      return this.disconnects === disconnects ? this.connect() : undefined;
    }
    if (this.connecting) {
      return this.connecting;
    }
    this.explicitlyDisconnected = false;
    const promise = this.doConnect().catch((err: unknown) => {
      if (!this.explicitlyDisconnected) {
        throw err;
      }
    });
    this.connecting = promise.finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private async doConnect(): Promise<void> {
    // Carries no state across connections: a stream that dropped mid-escape-sequence would
    // otherwise make the first byte of this one look like a channel selector.
    this.demuxer.reset();
    await this.connectTcp();
    const socket = this.tcpSocket;
    if (!socket) {
      // connectTcp() resolves on "connect", but handleTcpClosed() nulls tcpSocket on "close" — and
      // a console that accepts the connection then immediately resets it is the documented case
      // (see RECONNECT_STABLE_AFTER_MS above). Asserting non-null here surfaced that as an opaque
      // TypeError; reconnectNow() catches this and backs off like any other connection failure.
      throw new Error("WING meter TCP connection closed before the metering channel could be selected");
    }
    socket.write(encodeChannelSelect(METER_CHANNEL_ID));
    try {
      await this.bindUdpSocket();
      // Closed meanwhile (by the console, or disconnect()): not connected. A close by the console has
      // scheduled the reconnect (handleTcpClosed), which binds nothing again (the port stays bound).
      if (this.tcpSocket !== socket) {
        throw new Error("WING meter TCP connection closed while its UDP listen port was being bound");
      }
    } catch (err) {
      // The listen port could not be bound (another program holds it, say): a connection without a
      // meter stream is no connection. Dropping it schedules the reconnect (handleTcpClosed), which
      // tries the bind again with the usual backoff, rather than sitting connected and deaf.
      if (this.tcpSocket === socket) {
        socket.destroy();
      }
      throw err;
    }
    // The port actually bound: the configured one, or the one the OS picked for port 0.
    const bound = this.udpSocket?.address().port ?? this.udpListenPort;
    this.writeChannelPayload(encodeUdpPortAnnouncement(bound));
    // What subscribe() was asked, on this connection too: asked before it (or before a connect that
    // failed, the reconnect loop's), or on the one before it (a reconnect).
    if (this.lastRequests) {
      await this.subscribe(this.lastRequests);
    }
    this.clearReconnectStableTimer();
    this.reconnectStableTimer = setTimeout(() => {
      this.reconnectStableTimer = null;
      this.reconnectAttempts = 0;
    }, RECONNECT_STABLE_AFTER_MS);
    this.emit("status", "connected" satisfies WingMeterClientStatus);
  }

  private clearReconnectStableTimer(): void {
    if (this.reconnectStableTimer) {
      clearTimeout(this.reconnectStableTimer);
      this.reconnectStableTimer = null;
    }
  }

  private connectTcp(): Promise<void> {
    // The disconnect() calls before this connection: one called after it has let go of it.
    const disconnects = this.disconnects;
    return new Promise((resolve, reject) => {
      const socket = new net.Socket();
      this.pendingTcpSocket = socket;
      let settled = false;
      const settle = (err?: Error): void => {
        if (settled) {
          return;
        }
        settled = true;
        if (this.pendingTcpSocket === socket) {
          this.pendingTcpSocket = null;
        }
        if (err) {
          reject(err);
        } else {
          resolve();
        }
      };

      // Not after disconnect(): it destroys the pending socket, which then never connects.
      socket.once("connect", () => {
        this.tcpSocket = socket;
        settle();
      });

      socket.on("error", (err) => {
        // While connecting, connect() rejects with it (its caller reports it): reported once.
        if (settled) {
          this.emitError(err);
        } else {
          settle(err);
        }
      });

      socket.on("close", () => {
        // Closed before "connect" without an error: aborted by disconnect().
        settle(new Error("WING meter TCP connection closed before it was established"));
        // Let go of by disconnect() (closeSockets), its close may come once a connect() made after it
        // holds another connection (disconnect() not awaited): that one is not dropped, and no
        // reconnect is scheduled for it.
        if (this.disconnects === disconnects) {
          this.handleTcpClosed();
        }
      });

      socket.on("data", (chunk: Buffer) => {
        // Nothing meaningful is expected back on the meter control channel today, but the stream
        // must still be consumed (and correctly de-escaped/demuxed) to avoid backpressure stalls.
        this.demuxer.feed(chunk, () => {
          /* no-op */
        });
      });

      socket.connect(this.tcpPort, this.host);
    });
  }

  private bindUdpSocket(): Promise<void> {
    if (this.udpSocket) {
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const socket = dgram.createSocket("udp4");
      this.pendingUdpSocket = socket;
      let settled = false;
      const settle = (err?: Error): void => {
        if (settled) {
          return;
        }
        settled = true;
        if (this.pendingUdpSocket === socket) {
          this.pendingUdpSocket = null;
        }
        if (err) {
          reject(err);
        } else {
          resolve();
        }
      };

      socket.on("error", (err) => {
        if (!settled) {
          // The bind failed: connect() rejects with it (reported once), nothing to keep.
          settle(err);
          closeQuietly(socket);
          return;
        }
        this.emitError(err);
        this.handleUdpFailure(socket);
      });

      // Closed before it was bound: aborted by disconnect() (a socket closed while binding never binds).
      socket.once("close", () => settle(new Error("WING meter UDP socket closed before it was bound")));

      // Deliberately not filtered by source address, unlike the OSC socket: frames arrive on a port
      // the console pushes to, which under Docker Desktop's port forwarding shows up as coming from
      // the VM's gateway rather than the console. A frame is only accepted when it carries the random
      // 32-bit report id of the current subscription (handleUdpMessage), which already rules out
      // blind injection from elsewhere on the network.
      socket.on("message", (msg) => {
        this.handleUdpMessage(msg);
      });

      // Bound: never after the socket failed to bind or was closed (by disconnect(), which closes a
      // socket still binding at once, see closeSockets).
      socket.bind(this.udpListenPort, () => {
        this.udpSocket = socket;
        settle();
      });
    });
  }

  /**
   * An error on the UDP socket *after* a successful bind used to be emitted and then ignored. That
   * left a dead socket in place — and `bindUdpSocket()` short-circuits whenever `udpSocket` is
   * non-null (deliberately, so a reconnect doesn't hit EADDRINUSE on the fixed listen port), so it
   * was treated as valid forever: the TCP side stayed up, the status stayed "connected",
   * getHealth() kept reporting HEALTHY, and not one further meter frame ever arrived. Dropping the
   * socket and tearing down TCP routes recovery through the reconnect path, which re-binds.
   */
  private handleUdpFailure(socket: dgram.Socket): void {
    if (this.udpSocket !== socket) {
      return;
    }
    this.udpSocket = null;
    try {
      socket.close();
    } catch {
      // Already closing or never bound — nothing left to release.
    }
    if (this.explicitlyDisconnected) {
      return;
    }
    const tcp = this.tcpSocket;
    if (tcp) {
      // "close" -> handleTcpClosed(), which emits the status change and schedules the reconnect.
      tcp.destroy();
    } else {
      this.scheduleReconnect();
    }
  }

  private handleUdpMessage(msg: Buffer): void {
    this.emit("raw", msg);
    try {
      // Extra groups only ever follow the base ones, so the base parse reads the same words either way.
      const snapshot = parseMeterUdpPacket(msg, this.flattenedGroups);
      if (snapshot !== null && this.reportId !== null && snapshot.reportId === this.reportId) {
        this.emit("snapshot", snapshot satisfies MeterSnapshot);
        if (this.listenerCount("frame") > 0) {
          this.emit("frame", { reportId: this.reportId, receivedAt: snapshot.receivedAt, packet: msg, layout: this.layout } satisfies MeterFrameEvent);
        }
      }
      // Non-null snapshots with a stale reportId (leftover from a previous subscription) are
      // silently dropped — expected during resubscribe races, not worth logging.
    } catch (err) {
      console.error("wing-meter-client: error handling UDP meter message:", err);
    }
  }

  /**
   * Subscribes `requests`: now when connected, and on every connection made later (connect(), the
   * reconnect loop's), so it may be called before connect(), after one that failed, or after
   * disconnect() (for the next connect(), one already waiting included). Kept until unsubscribe() or
   * disconnect().
   */
  async subscribe(requests: MeterRequest[]): Promise<void> {
    this.lastRequests = requests;
    this.flattenedGroups = flattenRequests(requests);
    // A new id every time, deliberately. handleUdpMessage() drops packets whose report id is not
    // the current one, which is the only guard against decoding an in-flight packet from the
    // previous subscription against the new `flattenedGroups` — positional decoding would turn it
    // into plausible-looking levels attributed to the wrong strips. Reusing the id made that guard
    // dead code: the id never changed, so a stale packet always matched.
    this.reportId = crypto.randomInt(0, 2 ** 32);
    this.writeSubscription();
    // Without a connection there is nothing to keep alive: the next connection subscribes again.
    if (this.tcpSocket) {
      this.startKeepalive();
    }
  }

  /**
   * Adds meter groups to the subscription on behalf of someone else, after the base groups given to
   * subscribe(). Groups the base already has are not requested twice. A change resubscribes (new
   * report id), so callers should debounce; an unchanged set is a no-op. Kept across reconnects.
   */
  setExtraRequests(extra: MeterRequest[]): void {
    this.requestedExtras = extra;
    const base = new Set(this.flattenedGroups.map(meterGroupKey));
    const seen = new Set<string>();
    const next = flattenRequests(extra)
      .filter((group) => {
        const key = meterGroupKey(group);
        if (base.has(key) || seen.has(key)) {
          return false;
        }
        // A group whose size is unknown would shift every word after it: wait for setIoSizes().
        if (meterGroupWordCount(group, this.ioSizes) === null) {
          return false;
        }
        seen.add(key);
        return true;
      })
      .sort((a, b) => Number(UNVERIFIED_SIZE_GROUPS.has(a.type)) - Number(UNVERIFIED_SIZE_GROUPS.has(b.type)));
    if (next.map(meterGroupKey).join(" ") === this.extraGroups.map(meterGroupKey).join(" ")) {
      return;
    }
    this.extraGroups = next;
    if (this.lastRequests) {
      void this.subscribe(this.lastRequests);
    }
  }

  /** Sizes of the I/O groups, which `source` and `output` meters depend on (see meterGroupWordCount). */
  setIoSizes(sizes: MeterIoSizes): void {
    this.ioSizes = sizes;
    // Recomputed from what was asked: groups that waited on the sizes join, and a resubscribe
    // rebuilds the layout with the new sizes.
    this.extraGroups = [];
    this.setExtraRequests(this.requestedExtras);
  }

  getIoSizes(): MeterIoSizes | null {
    return this.ioSizes;
  }

  /** Every group on the wire, in packet order: the base subscription, then the extras. */
  getSubscribedGroups(): FlattenedGroup[] {
    return [...this.flattenedGroups, ...this.extraGroups];
  }

  private writeSubscription(): void {
    const groups = this.getSubscribedGroups();
    this.layout = new Map();
    let offset = 0;
    for (const group of groups) {
      const wordCount = meterGroupWordCount(group, this.ioSizes) ?? 0;
      this.layout.set(meterGroupKey(group), { offset, wordCount });
      offset += wordCount;
    }
    if (!this.tcpSocket || this.reportId === null) {
      return;
    }
    this.writeChannelPayload(encodeReportId(this.reportId));
    this.writeChannelPayload(encodeMeterCollection(regroup(groups)));
  }

  private writeChannelPayload(payload: Buffer): void {
    if (!this.tcpSocket) {
      return;
    }
    this.tcpSocket.write(escapeBytes(payload));
  }

  private startKeepalive(): void {
    this.stopKeepalive();
    this.keepaliveTimer = setInterval(() => {
      if (this.reportId !== null) {
        this.writeChannelPayload(encodeReportId(this.reportId));
      }
    }, this.keepaliveIntervalMs);
  }

  private stopKeepalive(): void {
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
  }

  async unsubscribe(): Promise<void> {
    this.stopKeepalive();
    this.lastRequests = null;
    this.flattenedGroups = [];
    this.reportId = null;
  }

  async disconnect(): Promise<void> {
    this.explicitlyDisconnected = true;
    this.disconnects++;
    this.clearReconnectTimer();
    this.clearReconnectStableTimer();
    this.stopKeepalive();
    this.lastRequests = null;
    this.flattenedGroups = [];
    this.reportId = null;
    await this.closeSockets();
  }

  /**
   * Closes both sockets, and aborts a connect or a bind still under way: left alone, it would connect
   * (or fail) after disconnect() returned, holding a connection and the fixed UDP listen port that
   * nothing releases (a replacement client then fails to bind it), or emit an error after the owner
   * let go of its listener. All of them at once, the ones of this moment: a connect() made before
   * this resolves (disconnect() not awaited) has sockets of its own, which it keeps, and the listen
   * port is free for it. Resolves once every socket has closed.
   */
  private async closeSockets(): Promise<void> {
    const tcpSockets = [this.pendingTcpSocket, this.tcpSocket].filter((socket) => socket !== null);
    const udpSockets = [this.pendingUdpSocket, this.udpSocket].filter((socket) => socket !== null);
    this.pendingTcpSocket = null;
    this.tcpSocket = null;
    this.pendingUdpSocket = null;
    this.udpSocket = null;
    await Promise.all([
      ...tcpSockets.map(
        (tcp) =>
          new Promise<void>((resolve) => {
            tcp.once("close", () => resolve());
            tcp.destroy();
          }),
      ),
      ...udpSockets.map((udp) => new Promise<void>((resolve) => closeQuietly(udp, resolve))),
    ]);
  }

  /**
   * Reports `err` to the "error" listeners, or logs it when there are none (the owner may have let go
   * of its listener, as the plugin does once disconnect() has settled): an "error" emitted with no
   * listener throws, from a socket's event an uncaught exception that takes the server down.
   */
  private emitError(err: unknown): void {
    const error = err instanceof Error ? err : new Error(String(err));
    if (this.listenerCount("error") === 0) {
      console.error("wing-meter-client:", error);
      return;
    }
    this.emit("error", error);
  }

  private handleTcpClosed(): void {
    // Node never re-emits "close" for a socket that's already closed/destroyed — closeSockets()
    // awaits exactly that event, so leaving `tcpSocket` pointing at this now-dead socket would make
    // a disconnect() called during the "disconnected"/reconnecting window hang forever.
    this.tcpSocket = null;
    if (this.explicitlyDisconnected) {
      return;
    }
    this.clearReconnectStableTimer();
    this.stopKeepalive();
    this.emit("status", "disconnected" satisfies WingMeterClientStatus);
    this.scheduleReconnect();
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.explicitlyDisconnected || this.reconnectTimer) {
      return;
    }
    const attempt = this.reconnectAttempts++;
    const delay = Math.min(RECONNECT_CAP_MS, 1000 * 2 ** attempt) + Math.random() * RECONNECT_JITTER_MS;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.reconnectNow();
    }, delay);
  }

  private async reconnectNow(): Promise<void> {
    if (this.explicitlyDisconnected) {
      return;
    }
    this.emit("status", "reconnecting" satisfies WingMeterClientStatus);
    try {
      await this.connect(); // subscribes what was asked (see doConnect)
    } catch (err) {
      this.emitError(err);
      this.scheduleReconnect();
    }
  }
}

/** Closes a UDP socket that may be closed already (then `done` runs at once). */
function closeQuietly(socket: dgram.Socket, done?: () => void): void {
  try {
    socket.close(done);
  } catch {
    // Already closed: nothing left to release.
    done?.();
  }
}

/** Back to requests, merging runs of one type, so the base collection encodes exactly as it always has. */
function regroup(groups: FlattenedGroup[]): MeterRequest[] {
  const requests: MeterRequest[] = [];
  for (const group of groups) {
    const last = requests[requests.length - 1];
    if (group.index === undefined) {
      requests.push({ type: group.type });
    } else if (last && last.type === group.type && last.indices) {
      last.indices.push(group.index);
    } else {
      requests.push({ type: group.type, indices: [group.index] });
    }
  }
  return requests;
}
