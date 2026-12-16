// Three latent defects on the metering path, none of which had any coverage.
//
// Not covered here: doConnect() used to dereference `this.tcpSocket!` right after connectTcp()
// resolved, which throws an opaque TypeError if the console accepts the connection and resets it
// immediately — the exact case RECONNECT_STABLE_AFTER_MS documents. It now throws a named
// connection error instead. Reproducing that window reliably needs the "close" event to land
// between two microtasks, and a test that races is worse than none, so the fix is defensive only.

import { expect } from "chai";
import dgram from "node:dgram";
import net from "node:net";
import { EventBus } from "../../../src/core/event-bus.js";
import { WingMeterClient } from "../../../src/plugins/wing/wing-meter-client.js";
import { WingChannelDemuxer } from "../../../src/plugins/wing/wing-meter-protocol.js";
import { WingPlugin } from "../../../src/plugins/wing/wing-plugin.js";
import { WingMeterSimulator } from "./wing-meter-simulator.js";
import { WingMockServer } from "./wing-mock-server.js";

async function waitFor(condition: () => boolean, timeoutMs = 3000, intervalMs = 20): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`waitFor: condition not met within ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

let nextUdpListenPort = 26400 + Math.floor(Math.random() * 2000);

describe("WingMeterClient recovery paths", () => {
  let simulator: WingMeterSimulator;
  let client: WingMeterClient | null = null;

  beforeEach(() => {
    simulator = new WingMeterSimulator({ keepaliveTimeoutMs: 2000, meterIntervalMs: 25 });
  });

  afterEach(async () => {
    if (client) {
      await client.disconnect();
      client = null;
    }
    await simulator.stop();
  });

  async function connectedClient(): Promise<WingMeterClient> {
    const { tcpPort } = await simulator.start();
    const created = new WingMeterClient({
      host: "127.0.0.1",
      tcpPort,
      udpListenPort: nextUdpListenPort++,
      keepaliveIntervalMs: 200,
    });
    // An unhandled "error" event on an EventEmitter throws; these tests provoke one on purpose.
    created.on("error", () => undefined);
    client = created;
    await created.connect();
    return created;
  }

  it("announces a fresh report id on every subscribe", async () => {
    // The id is the only thing separating a packet from the previous subscription from one that
    // belongs to the current `flattenedGroups`. Decoding is positional, so a stale packet read
    // against a new collection yields plausible levels attributed to the wrong strips.
    // handleUdpMessage() has always filtered on it — but the id never changed, so it never fired.
    const meter = await connectedClient();

    await meter.subscribe([{ type: "channel", indices: [1, 2] }]);
    await waitFor(() => simulator.currentReportId !== null);
    const first = simulator.currentReportId;

    await meter.subscribe([{ type: "channel", indices: [3, 4, 5] }]);
    await waitFor(() => simulator.currentReportId !== first);

    expect(first).to.be.a("number");
    expect(simulator.currentReportId).to.be.a("number").and.not.equal(first);
  });

  it("recovers from a UDP socket error instead of going quietly deaf", async () => {
    // bindUdpSocket() short-circuits whenever udpSocket is non-null, so a socket left dead after a
    // post-bind error was treated as valid forever: TCP up, status "connected", health HEALTHY,
    // and not one further meter frame. The error is emitted on the real socket, through the real
    // handler, exactly as Node would deliver it.
    const meter = await connectedClient();
    await meter.subscribe([{ type: "channel", indices: [1] }]);

    const statuses: string[] = [];
    meter.on("status", (status: string) => statuses.push(status));

    const socket = (meter as unknown as { udpSocket: dgram.Socket | null }).udpSocket;
    expect(socket, "the client should hold a bound UDP socket once connected").to.not.equal(null);
    socket?.emit("error", new Error("simulated ICMP storm"));

    // It must not stay silently "connected": the dead socket is dropped and recovery runs.
    await waitFor(() => statuses.includes("disconnected") || statuses.includes("reconnecting"));
    expect((meter as unknown as { udpSocket: dgram.Socket | null }).udpSocket).to.equal(null);

    // And it actually comes back, re-binding the listen port on the way.
    await waitFor(() => statuses.includes("connected"), 8000);
  });
});

describe("WingMeterClient disconnect() during a connect", () => {
  // The plugin starts the meter connect without awaiting it (an unreachable console's connect can sit
  // on the OS timeout) and, on stop or a host change, calls disconnect(), then lets go of its "error"
  // listener. disconnect() used to close only the sockets already connected: a connect still under way
  // went on. Refused, it emitted "error" with no listener left: an uncaught exception, the server down.
  // Accepted, it connected and bound the fixed UDP listen port after disconnect() had returned, and
  // nothing ever released them (the replacement client then failed to bind that port).

  const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

  /** A local port nothing listens on (the connect is refused). */
  async function refusedPort(): Promise<number> {
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as net.AddressInfo;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    return port;
  }

  /** A TCP server that accepts every connection and counts them (a console that answers); open(): those it holds; dropAll() closes them, resetAll() resets them. */
  async function acceptingServer(): Promise<{ port: number; accepted: () => number; open: () => number; dropAll: () => void; resetAll: () => void; close: () => Promise<void> }> {
    const sockets = new Set<net.Socket>();
    let accepted = 0;
    const server = net.createServer((socket) => {
      accepted++;
      sockets.add(socket);
      socket.on("error", () => undefined);
      socket.on("close", () => sockets.delete(socket));
      socket.resume(); // reads what it is sent, as a console does: a connection the client closes ends here too
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    return {
      port: (server.address() as net.AddressInfo).port,
      accepted: () => accepted,
      open: () => sockets.size,
      dropAll: () => {
        for (const socket of sockets) {
          socket.destroy();
        }
      },
      resetAll: () => {
        for (const socket of sockets) {
          socket.resetAndDestroy();
        }
      },
      close: async () => {
        for (const socket of sockets) {
          socket.destroy();
        }
        await new Promise<void>((resolve) => server.close(() => resolve()));
      },
    };
  }

  /** Binds a UDP socket to `port` (0: any): the socket, or the bind's error. */
  async function bindUdp(port: number): Promise<dgram.Socket | Error> {
    const socket = dgram.createSocket("udp4");
    return new Promise((resolve) => {
      socket.once("error", (err) => {
        socket.close();
        resolve(err);
      });
      socket.bind(port, () => resolve(socket));
    });
  }

  async function closeUdp(socket: dgram.Socket): Promise<void> {
    await new Promise<void>((resolve) => socket.close(() => resolve()));
  }

  /** A UDP port free right now (bound, then released). */
  async function freeUdpPort(): Promise<number> {
    const socket = await bindUdp(0);
    if (socket instanceof Error) {
      throw socket;
    }
    const { port } = socket.address();
    await closeUdp(socket);
    return port;
  }

  /** Whether `port` can be bound now (released by whoever held it). */
  async function udpPortFree(port: number): Promise<boolean> {
    const socket = await bindUdp(port);
    if (socket instanceof Error) {
      return false;
    }
    await closeUdp(socket);
    return true;
  }

  /** How `promise` stands after `ms`: "resolved", "rejected" or "pending". */
  async function outcome(promise: Promise<unknown>, ms = 1000): Promise<string> {
    return Promise.race([promise.then(() => "resolved", () => "rejected"), sleep(ms).then(() => "pending")]);
  }

  const internals = (meter: WingMeterClient) =>
    meter as unknown as {
      tcpSocket: net.Socket | null;
      udpSocket: dgram.Socket | null;
      keepaliveTimer: NodeJS.Timeout | null;
      reconnectTimer: NodeJS.Timeout | null;
      lastRequests: unknown;
    };

  it("refused after disconnect() and after the owner let go of its listener: no error emitted, no uncaught exception", async () => {
    const meter = new WingMeterClient({ host: "127.0.0.1", tcpPort: await refusedPort(), udpListenPort: await freeUdpPort() });
    const onError = (): void => undefined;
    meter.on("error", onError);
    const connecting = meter.connect();
    await meter.disconnect();
    meter.off("error", onError); // as the plugin does once disconnect() has settled
    // Cut short by disconnect(): settles, without connecting. A refusal on loopback lands at once:
    // had it been emitted, the root hook (test/setup/no-unhandled-errors.ts) fails this test.
    expect(await outcome(connecting)).to.equal("resolved");
    await sleep(100);
    expect(internals(meter).reconnectTimer).to.equal(null);
  });

  it("accepted after disconnect(): nothing connects, nothing subscribed on any connection (the requests asked after it kept for the next connect()), the UDP listen port is free", async () => {
    const server = await acceptingServer();
    const udpListenPort = await freeUdpPort();
    const meter = new WingMeterClient({ host: "127.0.0.1", tcpPort: server.port, udpListenPort });
    meter.on("error", () => undefined);
    const statuses: string[] = [];
    meter.on("status", (status: string) => statuses.push(status));
    try {
      // Chained on the connect disconnect() cuts short: connect, then subscribe.
      const requests = [{ type: "channel" as const, indices: [1] }];
      const connecting = meter.connect().then(() => meter.subscribe(requests));
      await meter.disconnect();
      expect(await outcome(connecting)).to.equal("resolved");
      await sleep(150); // a connect left alive would have connected, bound and subscribed by now
      expect(statuses).to.deep.equal([]);
      expect(server.accepted()).to.equal(0);
      expect(internals(meter).tcpSocket).to.equal(null);
      expect(internals(meter).udpSocket).to.equal(null);
      expect(internals(meter).keepaliveTimer).to.equal(null);
      expect(internals(meter).lastRequests, "asked after disconnect(): for the next connect()").to.deep.equal(requests);
      expect(await udpPortFree(udpListenPort)).to.equal(true);
    } finally {
      await meter.disconnect();
      await server.close();
    }
  });

  it("disconnect() while the UDP listen port is being bound: nothing reported, the port is free once disconnect() resolves", async () => {
    const server = await acceptingServer();
    const udpListenPort = await freeUdpPort();
    const meter = new WingMeterClient({ host: "127.0.0.1", tcpPort: server.port, udpListenPort });
    meter.on("error", () => undefined);
    const statuses: string[] = [];
    meter.on("status", (status: string) => statuses.push(status));
    // disconnect() runs right after the client starts binding its listen port, before the bind lands.
    const bind = Object.getOwnPropertyDescriptor(dgram.Socket.prototype, "bind");
    const pending: { disconnect: Promise<void> | null } = { disconnect: null };
    Object.defineProperty(dgram.Socket.prototype, "bind", {
      ...bind,
      value: function (this: dgram.Socket, ...args: unknown[]): unknown {
        const result: unknown = (bind?.value as (...a: unknown[]) => unknown).apply(this, args);
        pending.disconnect ??= meter.disconnect();
        return result;
      },
    });
    try {
      const connecting = meter.connect();
      await waitFor(() => pending.disconnect !== null);
      Object.defineProperty(dgram.Socket.prototype, "bind", bind ?? {});
      await pending.disconnect;
      expect(await udpPortFree(udpListenPort)).to.equal(true);
      expect(await outcome(connecting)).to.equal("resolved");
      await sleep(100);
      expect(statuses).to.deep.equal([]);
      expect(internals(meter).udpSocket).to.equal(null);
    } finally {
      Object.defineProperty(dgram.Socket.prototype, "bind", bind ?? {});
      await meter.disconnect();
      await server.close();
    }
  });

  it("disconnect() while a slow bind of the UDP listen port is under way: the socket is closed unbound, the port never taken, connect() settles", async () => {
    // A bind still under way once the TCP connection has closed (an address to look up, a busy event
    // loop): disconnect() reaches the UDP socket while it binds, and closes it there.
    const server = await acceptingServer();
    const udpListenPort = await freeUdpPort();
    const meter = new WingMeterClient({ host: "127.0.0.1", tcpPort: server.port, udpListenPort });
    meter.on("error", () => undefined);
    const bind = Object.getOwnPropertyDescriptor(dgram.Socket.prototype, "bind");
    const realBind = bind?.value as (this: dgram.Socket, ...args: unknown[]) => unknown;
    const pending: { disconnect: Promise<void> | null } = { disconnect: null };
    let listened = 0;
    Object.defineProperty(dgram.Socket.prototype, "bind", {
      ...bind,
      value: function (this: dgram.Socket, ...args: unknown[]): dgram.Socket {
        Object.defineProperty(dgram.Socket.prototype, "bind", bind ?? {}); // only the meter's bind is slow
        let closed = false;
        this.once("close", () => (closed = true));
        this.once("listening", () => (listened += 1));
        pending.disconnect = meter.disconnect();
        // Lands 50 ms later; as Node does for a socket closed while its address was looked up, a socket
        // closed meanwhile is not bound.
        setTimeout(() => {
          if (!closed) {
            realBind.apply(this, args);
          }
        }, 50);
        return this;
      },
    });
    try {
      const connecting = meter.connect();
      await waitFor(() => pending.disconnect !== null);
      await pending.disconnect;
      expect(await outcome(connecting)).to.equal("resolved");
      await sleep(150); // past the slow bind
      expect(listened, "the listen port was never bound").to.equal(0);
      expect(internals(meter).udpSocket).to.equal(null);
      expect(await udpPortFree(udpListenPort)).to.equal(true);
    } finally {
      Object.defineProperty(dgram.Socket.prototype, "bind", bind ?? {});
      await meter.disconnect();
      await server.close();
    }
  });

  it("an error with nobody listening is logged, not thrown (an \"error\" emitted with no listener throws)", async () => {
    const server = await acceptingServer();
    const meter = new WingMeterClient({ host: "127.0.0.1", tcpPort: server.port, udpListenPort: await freeUdpPort() });
    const logged: unknown[] = [];
    const consoleError = console.error;
    console.error = (...args: unknown[]) => void logged.push(args);
    try {
      await meter.connect();
      internals(meter).udpSocket?.emit("error", new Error("simulated ICMP storm"));
      expect(logged.map(String)).to.deep.equal(["wing-meter-client:,Error: simulated ICMP storm"]);
    } finally {
      console.error = consoleError;
      await meter.disconnect();
      await server.close();
    }
  });

  // An error is reported once: a connect that fails rejects with it (the caller reports it: the
  // plugin logs it, the reconnect loop emits it), its socket does not emit it as well.
  it("a connect that fails rejects with its error, which is not emitted as well", async () => {
    const meter = new WingMeterClient({ host: "127.0.0.1", tcpPort: await refusedPort(), udpListenPort: await freeUdpPort() });
    const errors: unknown[] = [];
    meter.on("error", (err: unknown) => errors.push(err));
    try {
      const failure = await meter.connect().then(
        () => null,
        (err: unknown) => err,
      );
      expect(failure).to.have.property("code", "ECONNREFUSED");
      expect(errors).to.deep.equal([]);
    } finally {
      await meter.disconnect();
    }
  });

  it("a connect whose UDP listen port cannot be bound rejects with the bind's error, which is not emitted as well; the socket is closed", async () => {
    const server = await acceptingServer();
    const holder = await bindUdp(0);
    if (holder instanceof Error) {
      throw holder;
    }
    const meter = new WingMeterClient({ host: "127.0.0.1", tcpPort: server.port, udpListenPort: holder.address().port });
    const errors: unknown[] = [];
    meter.on("error", (err: unknown) => errors.push(err));
    const bind = Object.getOwnPropertyDescriptor(dgram.Socket.prototype, "bind");
    let closed: boolean | null = null;
    Object.defineProperty(dgram.Socket.prototype, "bind", {
      ...bind,
      value: function (this: dgram.Socket, ...args: unknown[]): unknown {
        Object.defineProperty(dgram.Socket.prototype, "bind", bind ?? {}); // the meter's socket only
        closed = false;
        this.once("close", () => (closed = true));
        return (bind?.value as (...a: unknown[]) => unknown).apply(this, args);
      },
    });
    try {
      const failure = await meter.connect().then(
        () => null,
        (err: unknown) => err,
      );
      expect(failure).to.have.property("code", "EADDRINUSE");
      expect(errors).to.deep.equal([]);
      await sleep(50);
      expect(closed, "the socket that could not bind is closed, not left open").to.equal(true);
    } finally {
      Object.defineProperty(dgram.Socket.prototype, "bind", bind ?? {});
      await meter.disconnect();
      await closeUdp(holder);
      await server.close();
    }
  });

  it("an error on a connection made is emitted (once)", async () => {
    const server = await acceptingServer();
    const meter = new WingMeterClient({ host: "127.0.0.1", tcpPort: server.port, udpListenPort: await freeUdpPort() });
    const errors: unknown[] = [];
    meter.on("error", (err: unknown) => errors.push(err));
    try {
      await meter.connect();
      await waitFor(() => server.accepted() > 0);
      server.resetAll();
      await waitFor(() => errors.length > 0);
      await sleep(50);
      expect(errors.map((err) => (err as NodeJS.ErrnoException).code)).to.deep.equal(["ECONNRESET"]);
    } finally {
      await meter.disconnect();
      await server.close();
    }
  });

  it("a reconnect that fails emits its error once", async () => {
    const server = await acceptingServer();
    const meter = new WingMeterClient({ host: "127.0.0.1", tcpPort: server.port, udpListenPort: await freeUdpPort() });
    const errors: unknown[] = [];
    meter.on("error", (err: unknown) => errors.push(err));
    let before = -1;
    meter.on("status", (status: string) => {
      if (status === "reconnecting" && before < 0) {
        before = errors.length;
      }
    });
    try {
      await meter.connect();
      await server.close(); // the console goes away: its port refuses from now on
      await waitFor(() => before >= 0 && errors.length > before, 4000);
      await sleep(200);
      expect(errors.slice(before).map((err) => (err as NodeJS.ErrnoException).code)).to.deep.equal(["ECONNREFUSED"]);
    } finally {
      await meter.disconnect();
    }
  });

  it("the console drops the connection while the UDP listen port is being bound: connect() rejects, not reported connected, and the reconnect loop takes over", async () => {
    const server = await acceptingServer();
    const meter = new WingMeterClient({ host: "127.0.0.1", tcpPort: server.port, udpListenPort: await freeUdpPort() });
    meter.on("error", () => undefined);
    const statuses: string[] = [];
    meter.on("status", (status: string) => statuses.push(status));
    const bind = Object.getOwnPropertyDescriptor(dgram.Socket.prototype, "bind");
    const realBind = bind?.value as (this: dgram.Socket, ...args: unknown[]) => unknown;
    Object.defineProperty(dgram.Socket.prototype, "bind", {
      ...bind,
      value: function (this: dgram.Socket, ...args: unknown[]): dgram.Socket {
        Object.defineProperty(dgram.Socket.prototype, "bind", bind ?? {}); // only the meter's bind is slow
        // Lands once the console has dropped the connection and the client has seen it close.
        void (async () => {
          await waitFor(() => server.accepted() > 0);
          server.dropAll();
          await waitFor(() => internals(meter).tcpSocket === null);
          realBind.apply(this, args);
        })();
        return this;
      },
    });
    try {
      const failure = await meter.connect().then(
        () => null,
        (err: unknown) => err,
      );
      expect(String(failure)).to.equal("Error: WING meter TCP connection closed while its UDP listen port was being bound");
      expect(statuses).to.deep.equal(["disconnected"]);
      expect(internals(meter).reconnectTimer, "the reconnect loop takes over").to.not.equal(null);
    } finally {
      Object.defineProperty(dgram.Socket.prototype, "bind", bind ?? {});
      await meter.disconnect();
      await server.close();
    }
  });

  it("a listen port another program holds at boot: the connection is dropped and tried again, not left connected and deaf; freed, the subscription asked after the failed connect streams", async () => {
    const simulator = new WingMeterSimulator({ keepaliveTimeoutMs: 2000, meterIntervalMs: 25 });
    const { tcpPort } = await simulator.start();
    const holder = await bindUdp(0);
    if (holder instanceof Error) {
      throw holder;
    }
    const meter = new WingMeterClient({ host: "127.0.0.1", tcpPort, udpListenPort: holder.address().port, keepaliveIntervalMs: 200 });
    meter.on("error", () => undefined);
    const statuses: string[] = [];
    meter.on("status", (status: string) => statuses.push(status));
    let snapshots = 0;
    meter.on("snapshot", () => snapshots++);
    try {
      const failure = await meter.connect().then(
        () => null,
        (err: unknown) => err,
      );
      expect(failure).to.have.property("code", "EADDRINUSE");
      // Asked once the connect failed: kept, and subscribed by the connection the reconnect loop makes.
      await meter.subscribe([{ type: "channel", indices: [1, 2] }]);
      await waitFor(() => statuses.includes("disconnected"));
      expect(internals(meter).tcpSocket).to.equal(null);
      expect(internals(meter).keepaliveTimer, "no keepalive without a connection").to.equal(null);
      await closeUdp(holder);
      await waitFor(() => statuses.includes("connected"), 5000); // the first retry comes after ~1 s
      await waitFor(() => snapshots >= 3, 3000);
      expect(simulator.currentReportId).to.be.a("number");
    } finally {
      await meter.disconnect();
      await simulator.stop();
    }
  });

  it("the console's meter port refused at boot, up later: the subscription asked before connect() streams once the reconnect loop connects", async () => {
    const tcpPort = await refusedPort();
    const meter = new WingMeterClient({ host: "127.0.0.1", tcpPort, udpListenPort: await freeUdpPort(), keepaliveIntervalMs: 200 });
    meter.on("error", () => undefined);
    const statuses: string[] = [];
    meter.on("status", (status: string) => statuses.push(status));
    let snapshots = 0;
    meter.on("snapshot", () => snapshots++);
    const simulator = new WingMeterSimulator({ keepaliveTimeoutMs: 2000, meterIntervalMs: 25 });
    try {
      // As the plugin does: the requests first (kept), then the connect, which fails.
      await meter.subscribe([{ type: "channel", indices: [1, 2] }]);
      expect(internals(meter).keepaliveTimer, "no keepalive without a connection").to.equal(null);
      const failure = await meter.connect().then(
        () => null,
        (err: unknown) => err,
      );
      expect(failure).to.have.property("code", "ECONNREFUSED");
      await simulator.start({ tcpPort });
      await waitFor(() => statuses.includes("connected"), 5000); // the first retry comes after ~1 s
      await waitFor(() => snapshots >= 3, 3000);
      expect(statuses.filter((status) => status === "connected")).to.have.length(1);
    } finally {
      await meter.disconnect();
      await simulator.stop();
    }
  });

  it("connect(), disconnect(), connect() in one tick: the last connect connects (once the first let go), and streams what is subscribed", async () => {
    const simulator = new WingMeterSimulator({ keepaliveTimeoutMs: 2000, meterIntervalMs: 25 });
    const { tcpPort } = await simulator.start();
    const meter = new WingMeterClient({ host: "127.0.0.1", tcpPort, udpListenPort: await freeUdpPort(), keepaliveIntervalMs: 200 });
    meter.on("error", () => undefined);
    const statuses: string[] = [];
    meter.on("status", (status: string) => statuses.push(status));
    let snapshots = 0;
    meter.on("snapshot", () => snapshots++);
    try {
      const first = meter.connect();
      const disconnecting = meter.disconnect();
      const second = meter.connect();
      expect(await outcome(first)).to.equal("resolved");
      await disconnecting;
      expect(await outcome(second)).to.equal("resolved");
      expect(statuses).to.deep.equal(["connected"]);
      expect(internals(meter).tcpSocket).to.not.equal(null);
      await meter.subscribe([{ type: "channel", indices: [1] }]);
      await waitFor(() => snapshots >= 3, 3000);
    } finally {
      await meter.disconnect();
      await simulator.stop();
    }
  });

  it("connect(), disconnect(), connect(), subscribe() in one tick (K1): the last connect subscribes what was asked, and streams", async () => {
    const simulator = new WingMeterSimulator({ keepaliveTimeoutMs: 2000, meterIntervalMs: 25 });
    const { tcpPort } = await simulator.start();
    const meter = new WingMeterClient({ host: "127.0.0.1", tcpPort, udpListenPort: await freeUdpPort(), keepaliveIntervalMs: 200 });
    meter.on("error", () => undefined);
    let snapshots = 0;
    meter.on("snapshot", () => snapshots++);
    try {
      const first = meter.connect();
      const disconnecting = meter.disconnect();
      const second = meter.connect();
      const subscribing = meter.subscribe([{ type: "channel", indices: [1] }]);
      await Promise.all([first, disconnecting, second, subscribing]);
      await waitFor(() => snapshots >= 3, 3000);
      expect(internals(meter).keepaliveTimer, "kept alive").to.not.equal(null);
    } finally {
      await meter.disconnect();
      await simulator.stop();
    }
  });

  it("subscribe() after an awaited disconnect(), then connect() (K2): that connect subscribes it, and streams", async () => {
    const simulator = new WingMeterSimulator({ keepaliveTimeoutMs: 2000, meterIntervalMs: 25 });
    const { tcpPort } = await simulator.start();
    const meter = new WingMeterClient({ host: "127.0.0.1", tcpPort, udpListenPort: await freeUdpPort(), keepaliveIntervalMs: 200 });
    meter.on("error", () => undefined);
    let snapshots = 0;
    meter.on("snapshot", () => snapshots++);
    try {
      await meter.connect();
      await meter.disconnect();
      await meter.subscribe([{ type: "channel", indices: [1] }]);
      expect(internals(meter).keepaliveTimer, "no keepalive without a connection").to.equal(null);
      await meter.connect();
      await waitFor(() => snapshots >= 3, 3000);
    } finally {
      await meter.disconnect();
      await simulator.stop();
    }
  });

  it("subscribe(), then disconnect(): what was asked is let go; the next connect() subscribes nothing", async () => {
    const simulator = new WingMeterSimulator({ keepaliveTimeoutMs: 2000, meterIntervalMs: 25 });
    const { tcpPort } = await simulator.start();
    const meter = new WingMeterClient({ host: "127.0.0.1", tcpPort, udpListenPort: await freeUdpPort(), keepaliveIntervalMs: 200 });
    meter.on("error", () => undefined);
    let snapshots = 0;
    meter.on("snapshot", () => snapshots++);
    try {
      await meter.subscribe([{ type: "channel", indices: [1] }]);
      await meter.connect();
      await waitFor(() => snapshots >= 1, 3000);
      await meter.disconnect();
      expect(internals(meter).lastRequests).to.equal(null);
      await meter.connect();
      const streamed = snapshots;
      await sleep(250);
      expect(snapshots, "nothing subscribed").to.equal(streamed);
      expect(internals(meter).keepaliveTimer).to.equal(null);
    } finally {
      await meter.disconnect();
      await simulator.stop();
    }
  });

  it("connected and subscribed, disconnect() not awaited and connect() at once (K4): the old connection closing does not drop the new one (no reconnect scheduled), which streams; disconnect() then leaves the console no connection", async () => {
    const simulator = new WingMeterSimulator({ keepaliveTimeoutMs: 2000, meterIntervalMs: 25 });
    const { tcpPort } = await simulator.start();
    const meter = new WingMeterClient({ host: "127.0.0.1", tcpPort, udpListenPort: await freeUdpPort(), keepaliveIntervalMs: 200 });
    meter.on("error", () => undefined);
    const statuses: string[] = [];
    meter.on("status", (status: string) => statuses.push(status));
    let snapshots = 0;
    meter.on("snapshot", () => snapshots++);
    try {
      await meter.subscribe([{ type: "channel", indices: [1] }]);
      await meter.connect();
      await waitFor(() => snapshots >= 1, 3000);
      const disconnecting = meter.disconnect();
      const connecting = meter.connect();
      await Promise.all([disconnecting, connecting]);
      await meter.subscribe([{ type: "channel", indices: [1] }]);
      const before = snapshots;
      await sleep(300);
      expect(statuses, "never dropped").to.deep.equal(["connected", "connected"]);
      expect(internals(meter).tcpSocket, "connected").to.not.equal(null);
      expect(internals(meter).reconnectTimer, "no reconnect scheduled").to.equal(null);
      expect(snapshots - before, "streams").to.be.at.least(3);
    } finally {
      await meter.disconnect();
      await simulator.stop();
    }
  });

  it("the same (K4) against a console that counts its connections: once disconnect() resolves, the console holds none (nothing leaked)", async () => {
    const server = await acceptingServer();
    const meter = new WingMeterClient({ host: "127.0.0.1", tcpPort: server.port, udpListenPort: await freeUdpPort() });
    meter.on("error", () => undefined);
    const statuses: string[] = [];
    meter.on("status", (status: string) => statuses.push(status));
    try {
      await meter.connect();
      await waitFor(() => server.open() === 1);
      const disconnecting = meter.disconnect();
      const connecting = meter.connect();
      await Promise.all([disconnecting, connecting]);
      await sleep(100);
      expect(server.accepted(), "connected again once").to.equal(2);
      expect(statuses, "never dropped").to.deep.equal(["connected", "connected"]);
      expect(internals(meter).tcpSocket, "holds the new connection").to.not.equal(null);
      expect(internals(meter).udpSocket, "and its listen port").to.not.equal(null);
      await meter.disconnect();
      await waitFor(() => server.open() === 0, 1000);
      expect(internals(meter).reconnectTimer).to.equal(null);
    } finally {
      await meter.disconnect();
      await server.close();
    }
  });

  it("connect(), disconnect(), connect(), disconnect() in one tick: the last word is disconnect(): nothing connects", async () => {
    const server = await acceptingServer();
    const udpListenPort = await freeUdpPort();
    const meter = new WingMeterClient({ host: "127.0.0.1", tcpPort: server.port, udpListenPort });
    meter.on("error", () => undefined);
    const statuses: string[] = [];
    meter.on("status", (status: string) => statuses.push(status));
    try {
      const connects = [meter.connect()];
      const disconnects = [meter.disconnect()];
      connects.push(meter.connect());
      disconnects.push(meter.disconnect());
      for (const connect of connects) {
        expect(await outcome(connect)).to.equal("resolved");
      }
      await Promise.all(disconnects);
      await sleep(150);
      expect(statuses).to.deep.equal([]);
      expect(internals(meter).tcpSocket).to.equal(null);
      expect(internals(meter).reconnectTimer).to.equal(null);
      expect(await udpPortFree(udpListenPort)).to.equal(true);
    } finally {
      await meter.disconnect();
      await server.close();
    }
  });
});

describe("WingPlugin's meter stream when its first meter connect fails", function () {
  this.timeout(15000);

  /** A local TCP port nothing listens on yet. */
  async function closedTcpPort(): Promise<number> {
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as net.AddressInfo;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    return port;
  }

  async function freeUdp(): Promise<{ port: number; socket: dgram.Socket }> {
    const socket = dgram.createSocket("udp4");
    await new Promise<void>((resolve) => socket.bind(0, () => resolve()));
    return { port: socket.address().port, socket };
  }

  /** A real plugin on a mock console (OSC) whose meter endpoint is `meterTcpPort`; `body` gets the meter events it publishes. */
  async function withPlugin(meterTcpPort: number, meterUdpPort: number, body: (meters: () => number) => Promise<void>): Promise<void> {
    const mock = new WingMockServer();
    const { oscPort } = await mock.start();
    let disk: unknown = { host: "127.0.0.1", oscPort, meterTcpPort, meterUdpPort, warmCacheOnConnect: false };
    const bus = new EventBus();
    let meters = 0;
    const unsubscribe = bus.subscribe((event) => {
      if (event.type === "meters") {
        meters++;
      }
    });
    const plugin = new WingPlugin({ get: () => disk, set: async (config: unknown) => void (disk = config) }, bus);
    const consoleError = console.error;
    console.error = () => undefined; // the failed connects are logged, as they should be
    try {
      await plugin.start();
      await body(() => meters);
    } finally {
      await plugin.stop();
      unsubscribe();
      console.error = consoleError;
      await mock.stop();
    }
  }

  it("the console's meter port refused at boot, up later: meters are published once the meter client's reconnect loop connects", async () => {
    const tcpPort = await closedTcpPort();
    const udp = await freeUdp();
    await new Promise<void>((resolve) => udp.socket.close(() => resolve()));
    const simulator = new WingMeterSimulator({ keepaliveTimeoutMs: 2000, meterIntervalMs: 25 });
    try {
      await withPlugin(tcpPort, udp.port, async (meters) => {
        await new Promise((resolve) => setTimeout(resolve, 200)); // the first connect is refused
        await simulator.start({ tcpPort });
        await waitFor(() => meters() >= 3, 6000);
      });
    } finally {
      await simulator.stop();
    }
  });

  it("the meter listen port held by another program at boot, freed later: meters are published once the meter client's reconnect loop binds it", async () => {
    const simulator = new WingMeterSimulator({ keepaliveTimeoutMs: 2000, meterIntervalMs: 25 });
    const { tcpPort } = await simulator.start();
    const holder = await freeUdp();
    try {
      await withPlugin(tcpPort, holder.port, async (meters) => {
        await new Promise((resolve) => setTimeout(resolve, 200)); // the first connect fails to bind
        await new Promise<void>((resolve) => holder.socket.close(() => resolve()));
        await waitFor(() => meters() >= 3, 6000);
      });
    } finally {
      await simulator.stop();
    }
  });
});

describe("WingChannelDemuxer.reset", () => {
  it("drops a half-consumed escape sequence so the next stream starts clean", () => {
    const demuxer = new WingChannelDemuxer();
    const bytes: { channel: number; byte: number }[] = [];
    const collect = (channel: number, byte: number): void => {
      bytes.push({ channel, byte });
    };

    // A connection that drops mid-escape leaves the demuxer expecting the escape's second byte.
    demuxer.feed(Buffer.from([0xdf]), collect);
    expect(bytes).to.deep.equal([]);

    demuxer.reset();

    // Without the reset, this first byte of the new connection would be eaten as a channel
    // selector instead of being delivered as data.
    demuxer.feed(Buffer.from([0x41]), collect);
    expect(bytes).to.deep.equal([{ channel: 0, byte: 0x41 }]);
  });

  it("clears the selected channel as well", () => {
    const demuxer = new WingChannelDemuxer();
    const seen: number[] = [];
    // 0xdf <selector> switches channel; anything after lands on it.
    demuxer.feed(Buffer.from([0xdf, 0xd3, 0x41]), (channel) => seen.push(channel));
    expect(seen).to.have.lengthOf(1);
    const selected = seen[0] as number;
    expect(selected).to.not.equal(0);

    demuxer.reset();
    demuxer.feed(Buffer.from([0x42]), (channel) => seen.push(channel));
    expect(seen[1], "a reset stream starts back on channel 0").to.equal(0);
  });
});
