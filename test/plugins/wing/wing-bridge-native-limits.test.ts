import { expect } from "chai";
import net from "node:net";
import { WebSocket } from "ws";
import { ROUTE_IDENTIFYING, refusedRoute, routedTo } from "../../../src/plugins/wing/wing-bridge-route.js";
import { MAX_USER_AGENT_LENGTH } from "../../../src/plugins/wing/wing-bridge-identity.js";
import {
  MAX_HANDSHAKES,
  MAX_HANDSHAKES_PER_ADDRESS,
  MAX_PENDING_PER_SESSION,
  MAX_SESSIONS_PER_ADDRESS,
  MAX_UNROUTED_SESSIONS,
  WingNativeProxy,
  type NativeSafety,
} from "../../../src/plugins/wing/wing-bridge-native.js";
import { originAllowed } from "../../../src/plugins/wing/wing-bridge-origins.js";
import { encodeFloat, encodeNodeId, TOKEN_DATA_REQUEST } from "../../../src/plugins/wing/wing-native-codec.js";
import { NativeTestClient, WingNativeMock } from "./wing-native-mock.js";

async function waitFor(condition: () => boolean, timeoutMs = 3000, what = "condition"): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`waitFor: ${what} not met within ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const openSafety: NativeSafety = {
  hasSafes: () => false,
  policyFor: () => ({ profile: null, empty: true, refusalFor: () => null, allowsUnmapped: true, walkPatterns: () => [] }),
  walkTargets: () => [],
};

/** What a client may make the native proxy hold: user agents, queued requests, connections. */
describe("WingNativeProxy limits (untrusted tablets)", () => {
  let mock: WingNativeMock;
  let proxy: WingNativeProxy;
  const clients: NativeTestClient[] = [];

  async function setup(opts: Partial<ConstructorParameters<typeof WingNativeProxy>[0]> = {}, mockOpts: ConstructorParameters<typeof WingNativeMock>[0] = {}) {
    mock = new WingNativeMock(mockOpts);
    const { port } = await mock.start();
    proxy = new WingNativeProxy({
      consoleHost: () => "127.0.0.1",
      consolePort: () => port,
      listenPort: 0,
      bindAddress: "127.0.0.1",
      safety: openSafety,
      ...opts,
    });
    await proxy.start();
  }

  /** Connections the proxy's server holds (tablets and handshakes alike). */
  function connections(): Promise<number> {
    const server = (proxy as unknown as { server: net.Server }).server;
    return new Promise((resolve) => server.getConnections((_err, n) => resolve(n)));
  }

  afterEach(async () => {
    for (const c of clients.splice(0)) {
      c.close();
    }
    await proxy?.stop();
    await mock?.stop();
  });

  it("keeps at most MAX_USER_AGENT_LENGTH characters of a tablet's user agent", async () => {
    await setup();
    const ua = "Mozilla/5.0 (Linux; Android 16; SM-X700 Build/BP2A; wv)" + " ".repeat(10_000) + "x";
    const c = await new NativeTestClient().connectWebSocket(proxy.port, "127.0.0.1", { userAgent: ua });
    clients.push(c);
    await waitFor(() => proxy.getStatus().sessions.length === 1, 2000, "tablet registered");
    const kept = proxy.getStatus().sessions[0]?.userAgent ?? "";
    expect(kept).to.have.lengthOf(MAX_USER_AGENT_LENGTH);
    expect(ua.startsWith(kept)).to.equal(true);
  });

  /** The proxy's console-A request queue, read from outside (no status field carries it). */
  function queueA(): { waiting: number; inFlight: number } {
    const lane = (proxy as unknown as { lanes: { A: { upstream: { waiting: unknown[]; inFlight: unknown[] } } } }).lanes.A;
    return { waiting: lane.upstream.waiting.length, inFlight: lane.upstream.inFlight.length };
  }

  it("closes a tablet that queues more than MAX_PENDING_PER_SESSION requests: 400 kB of 0xdc stays bounded", async () => {
    await setup();
    const flood = await new NativeTestClient().connect(proxy.port);
    clients.push(flood);
    await waitFor(() => proxy.getStatus().sessions.length === 1, 2000, "tablet registered");
    const heapBefore = process.memoryUsage().heapUsed;
    const fdr = mock.idOf("ch/1/fdr");
    flood.send(encodeNodeId(fdr), Buffer.alloc(400_000, TOKEN_DATA_REQUEST));
    let peak = 0;
    const started = Date.now();
    while (Date.now() - started < 1000 && !flood.closed) {
      const now = queueA();
      peak = Math.max(peak, now.waiting + now.inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await waitFor(() => flood.closed, 2000, "flooding tablet let go");
    const q = queueA();
    peak = Math.max(peak, q.waiting + q.inFlight);
    expect(peak).to.be.at.most(MAX_PENDING_PER_SESSION);
    expect(q.waiting).to.equal(0);
    expect(process.memoryUsage().heapUsed - heapBefore).to.be.lessThan(40 * 1024 * 1024);
    expect(proxy.getStatus().lastError).to.match(/requests/);
    // Other tablets are still served.
    const other = await new NativeTestClient().connect(proxy.port);
    clients.push(other);
    other.send(encodeNodeId(fdr), [TOKEN_DATA_REQUEST]);
    await waitFor(() => other.count("end") === 1, 2000, "a well-behaved tablet answered");
  });

  /**
   * Two tablets tied to A, its connection open: each request then goes out at once up to the in-flight
   * window, so a first batch as large as the queue's cap never fills it alone. (Under load, a connection
   * still opening held the whole batch waiting, and paused the first tablet too.)
   */
  async function twoTabletsOnA(): Promise<[NativeTestClient, NativeTestClient]> {
    const first = await new NativeTestClient().connect(proxy.port);
    const second = await new NativeTestClient().connect(proxy.port);
    clients.push(first, second);
    await waitFor(
      () => {
        const status = proxy.getStatus();
        return status.upstream === "connected" && status.sessions.length === 2 && status.sessions.every((s) => s.console === "A");
      },
      10_000,
      "tablets tied to a connected console A",
    );
    return [first, second];
  }

  it("stops reading from tablets while the shared queue is full, and reads again once it drains", async () => {
    // Replies never end: requests pile up in the queue as they would behind a slow console.
    await setup({ limits: { maxPendingPerSession: 400, maxWaiting: 250 } }, { dataReplyEnd: false });
    const fdr = mock.idOf("ch/1/fdr");
    const [first, second] = await twoTabletsOnA();
    first.send(encodeNodeId(fdr), Buffer.alloc(250, TOKEN_DATA_REQUEST));
    await waitFor(() => queueA().waiting + queueA().inFlight === 250, 2000, "first batch queued");
    second.send(encodeNodeId(fdr), Buffer.alloc(100, TOKEN_DATA_REQUEST));
    await waitFor(() => queueA().waiting + queueA().inFlight === 350, 2000, "second batch queued");
    // The queue is past its cap: the second tablet's next batch is not read meanwhile.
    second.send(encodeNodeId(fdr), Buffer.alloc(100, TOKEN_DATA_REQUEST));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(queueA().waiting + queueA().inFlight).to.equal(350);
    expect(second.closed).to.equal(false);
    // The first tablet leaves: its queued requests go, and the second one is read again.
    first.close();
    await waitFor(() => queueA().waiting + queueA().inFlight === 264, 2000, "second tablet read again");
    expect(second.closed).to.equal(false);
  });

  function upstreamA(): { pending: Map<unknown, number>; paused: Set<unknown> } {
    return (proxy as unknown as { lanes: { A: { upstream: { pending: Map<unknown, number>; paused: Set<unknown> } } } }).lanes.A.upstream;
  }

  it("answers more than MAX_PENDING_PER_SESSION requests made one batch after another on one tablet", async () => {
    await setup();
    const fdr = mock.idOf("ch/1/fdr");
    const c = await new NativeTestClient().connect(proxy.port);
    clients.push(c);
    for (let batch = 1; batch <= 3; batch += 1) {
      c.send(encodeNodeId(fdr), Buffer.alloc(100, TOKEN_DATA_REQUEST));
      await waitFor(() => c.count("end") === batch * 100, 3000, `batch ${batch} answered`);
    }
    expect(3 * 100).to.be.above(MAX_PENDING_PER_SESSION);
    expect(c.closed).to.equal(false);
    expect(upstreamA().pending.size).to.equal(0);
  });

  it("reads a paused tablet again as soon as replies drain the queue", async () => {
    await setup({ limits: { maxPendingPerSession: 1000, maxWaiting: 10 } });
    const fdr = mock.idOf("ch/1/fdr");
    const c = await new NativeTestClient().connect(proxy.port);
    clients.push(c);
    c.send(encodeNodeId(fdr), Buffer.alloc(200, TOKEN_DATA_REQUEST));
    await waitFor(() => c.count("end") === 200, 3000, "first burst answered");
    // Paused by that burst: read again once replies drained the queue, not only when someone leaves.
    c.send(encodeNodeId(fdr), Buffer.alloc(50, TOKEN_DATA_REQUEST));
    await waitFor(() => c.count("end") === 250, 3000, "second burst read and answered");
    expect(upstreamA().paused.size).to.equal(0);
  });

  it("a tablet that leaves while the queue is full leaves nothing behind, nor does a closed console link", async () => {
    await setup({ limits: { maxPendingPerSession: 400, maxWaiting: 250 } }, { dataReplyEnd: false });
    const fdr = mock.idOf("ch/1/fdr");
    const [first, second] = await twoTabletsOnA();
    first.send(encodeNodeId(fdr), Buffer.alloc(250, TOKEN_DATA_REQUEST));
    await waitFor(() => queueA().waiting + queueA().inFlight === 250, 2000, "first batch queued");
    second.send(encodeNodeId(fdr), Buffer.alloc(100, TOKEN_DATA_REQUEST));
    await waitFor(() => queueA().waiting + queueA().inFlight === 350, 2000, "second batch queued");
    expect(upstreamA().paused.size).to.equal(1);
    second.close();
    await waitFor(() => queueA().waiting + queueA().inFlight === 250, 2000, "second tablet's requests dropped");
    // The queue is still full of the first one's: the second is neither counted nor held paused.
    expect(upstreamA().pending.size).to.equal(1);
    expect(upstreamA().paused.size).to.equal(0);
    await mock.stop();
    await waitFor(() => first.closed, 2000, "first tablet let go with its console link");
    expect(upstreamA().pending.size).to.equal(0);
    expect(upstreamA().paused.size).to.equal(0);
  });

  describe("WebSocket Origin", () => {
    it("lets WING-Q's origins, no origin and file:// pages in; refuses other web pages and null unless listed", () => {
      for (const origin of [undefined, "", "file://", "http://localhost", "HTTP://LocalHost/", "https://localhost", "http://localhost:80", "https://localhost:443", "capacitor://localhost"]) {
        expect(originAllowed(origin), String(origin)).to.equal(true);
      }
      // "null": a sandboxed iframe on any web page sends it. Not an origin at all: refused too.
      for (const origin of ["null", "NULL", "http://evil.example", "http://localhost:3000", "https://localhost:80", "https://ipad.local", "http://127.0.0.1", "null, http://evil.example", "evil", "http:/x"]) {
        expect(originAllowed(origin), origin).to.equal(false);
      }
      expect(originAllowed("https://iPad.local", ["https://ipad.local/"])).to.equal(true);
      expect(originAllowed("https://ipad.local:443", ["https://ipad.local"])).to.equal(true);
      expect(originAllowed("http://ipad.local:80", ["http://ipad.local"])).to.equal(true);
      expect(originAllowed("http://ipad.local", ["http://ipad.local:80/"])).to.equal(true);
      expect(originAllowed("null", ["null"])).to.equal(true);
      expect(originAllowed("null", ["https://ipad.local"])).to.equal(false);
    });

    it("refuses an Origin longer than 200 characters before reading it, in linear time", () => {
      expect(originAllowed(`http://localhost${"/".repeat(185)}`)).to.equal(false);
      expect(originAllowed(`http://localhost${"/".repeat(180)}`)).to.equal(true);
      const slashes = `http://${"/".repeat(16_000)}x`;
      const trailing = `http://localhost${"/".repeat(16_000)}`;
      const started = process.hrtime.bigint();
      expect(originAllowed(slashes, [trailing])).to.equal(false);
      expect(originAllowed(trailing, [trailing])).to.equal(false);
      expect(Number(process.hrtime.bigint() - started) / 1e6).to.be.below(5);
    });

    async function webPage(origin: string | undefined): Promise<{ ws: WebSocket; status: number | null }> {
      const ws = new WebSocket(`ws://127.0.0.1:${proxy.port}/`, origin === undefined ? {} : { origin });
      ws.on("error", () => undefined);
      return new Promise((resolve) => {
        ws.once("open", () => resolve({ ws, status: 101 }));
        ws.once("unexpected-response", (_req, res) => resolve({ ws, status: res.statusCode ?? null }));
        ws.once("close", () => resolve({ ws, status: null }));
      });
    }

    it("refuses a web page's WebSocket (foreign Origin) with 403: nothing it sends reaches the console", async () => {
      await setup();
      const { ws, status } = await webPage("http://evil.example");
      ws.terminate();
      expect(status).to.equal(403);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(proxy.getStatus().sessions).to.have.length(0);
      expect(mock.connectionsAccepted).to.equal(0);
      expect(proxy.blocked[0]).to.deep.include({ session: true, console: null });
      expect(proxy.blocked[0]?.reason).to.match(/Origin "http:\/\/evil\.example"/);
    });

    it("refuses a sandboxed iframe's WebSocket (Origin: null) with 403 unless bridgeAllowedOrigins lists \"null\"", async () => {
      const allowed: string[] = [];
      await setup({ allowedOrigins: () => allowed });
      const refused = await webPage("null");
      refused.ws.terminate();
      expect(refused.status).to.equal(403);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(proxy.getStatus().sessions).to.have.length(0);
      expect(mock.connectionsAccepted).to.equal(0);
      expect(proxy.blocked[0]?.reason).to.match(/Origin "null"/);
      allowed.push("null");
      const opened = await webPage("null");
      opened.ws.terminate();
      expect(opened.status).to.equal(101);
    });

    it("accepts WING-Q's origin, a client sending none, and an origin listed in bridgeAllowedOrigins", async () => {
      const allowed: string[] = [];
      await setup({ allowedOrigins: () => allowed });
      for (const origin of ["http://localhost", "https://localhost", undefined]) {
        const opened = await webPage(origin);
        opened.ws.terminate();
        expect(opened.status, String(origin)).to.equal(101);
      }
      expect((await webPage("https://console.example")).status).to.equal(403);
      allowed.push("https://console.example");
      const { ws, status } = await webPage("https://console.example");
      expect(status).to.equal(101);
      await waitFor(() => proxy.connectedOrigins().includes("https://console.example"), 3000, "its origin known, for show mode's gate");
      ws.terminate();
      await waitFor(() => !proxy.connectedOrigins().includes("https://console.example"), 3000, "gone with it");
    });
  });

  describe("connection caps", () => {
    /** `perAddress` tablets from each of `hosts` (127.0.0.x), recognised as raw TCP. */
    async function crowd(hosts: number[], perAddress: number): Promise<NativeTestClient[]> {
      const before = proxy.getStatus().sessions.length;
      const made: NativeTestClient[] = [];
      for (const host of hosts) {
        for (let i = 0; i < perAddress; i += 1) {
          made.push(await new NativeTestClient().connect(proxy.port, "127.0.0.1", `127.0.0.${host}`));
        }
      }
      clients.push(...made);
      await waitFor(() => proxy.getStatus().sessions.length === before + made.length, 3000, "crowd served");
      return made;
    }

    async function newcomer(): Promise<NativeTestClient> {
      const c = await new NativeTestClient().connect(proxy.port, "127.0.0.1", "127.0.0.100");
      clients.push(c);
      return c;
    }

    async function served(c: NativeTestClient): Promise<void> {
      c.send(encodeNodeId(mock.idOf("ch/1/fdr")), [TOKEN_DATA_REQUEST]);
      await waitFor(() => c.count("end") === 1, 2000, "newcomer answered");
      expect(c.closed).to.equal(false);
    }

    it("ties each tablet to its console as it is served: one that is not fails here at once, never hangs the caps", async () => {
      await setup();
      const first = await newcomer();
      await waitFor(() => proxy.getStatus().sessions.some((s) => s.console === "A"), 2000, "the tablet tied to console A");
      await served(first);
      // Past the per-console cap, the caps let tablets go in bounded steps, whatever state they are in.
      const idle = [...(await crowd([2], 16)), ...(await crowd([3], 15))];
      await served(await newcomer());
      await waitFor(() => idle.some((c) => c.closed), 2000, "one idle tablet let go");
      expect(proxy.getStatus().sessions.every((s) => s.console === "A")).to.equal(true);
    });

    it("makes room in bounded steps even should a tablet let go stay listed in its lane (the event loop never spins)", async () => {
      await setup();
      const idle = [...(await crowd([2], 16)), ...(await crowd([3], 16))];
      // Break the invariant the cap loops rely on: a tablet closed stays in its lane's list.
      const lane = (proxy as unknown as { lanes: { A: { remove(session: unknown): void } } }).lanes.A;
      const remove = lane.remove.bind(lane);
      lane.remove = () => undefined;
      try {
        const late = await newcomer();
        await waitFor(() => idle.some((c) => c.closed), 5000, "an idle tablet let go");
        // Timers still fire: the caps made a bounded number of steps and returned.
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(late.closed).to.equal(false);
      } finally {
        lane.remove = remove;
      }
    });

    it("a console full of idle tablets from two addresses makes room for a new one (its least recently active goes)", async () => {
      await setup();
      const idle = await crowd([2, 3], 16);
      await served(await newcomer());
      expect(idle.filter((c) => c.closed)).to.have.length(1);
      expect(idle[0]?.closed).to.equal(true);
      expect(proxy.getStatus().sessions).to.have.length(32);
    });

    it("3 idle tablets, then 32 connections from 2 addresses: the crowd makes room from itself, the tablets stay", async () => {
      await setup();
      const tablets = await crowd([50, 51, 52], 1);
      const flood: NativeTestClient[] = [];
      for (const host of [2, 3]) {
        for (let i = 0; i < 16; i += 1) {
          flood.push(await new NativeTestClient().connect(proxy.port, "127.0.0.1", `127.0.0.${host}`));
        }
      }
      clients.push(...flood);
      await waitFor(() => flood.filter((c) => c.closed).length === 3, 3000, "three of the crowd let go");
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(tablets.map((c) => c.closed)).to.deep.equal([false, false, false]);
      expect(proxy.getStatus().sessions).to.have.length(32);
      for (const tablet of tablets) {
        await served(tablet);
      }
    });

    it("3 idle tablets, then 32 connections from 32 addresses: no tablet is let go, the last newcomers are refused", async () => {
      await setup();
      const tablets = await crowd([250, 251, 252], 1);
      const flood: NativeTestClient[] = [];
      for (let host = 2; host <= 33; host += 1) {
        flood.push(await new NativeTestClient().connect(proxy.port, "127.0.0.1", `127.0.0.${host}`));
      }
      clients.push(...flood);
      await waitFor(() => flood.filter((c) => c.closed).length === 3, 3000, "three newcomers refused");
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(tablets.map((c) => c.closed)).to.deep.equal([false, false, false]);
      expect(flood.slice(29).map((c) => c.closed)).to.deep.equal([true, true, true]);
      expect(proxy.getStatus().sessions).to.have.length(32);
      expect(proxy.getStatus().lastError).to.match(/already serves 32 tablets/);
      for (const tablet of tablets) {
        await served(tablet);
      }
    });

    it("a newcomer from a crowded address makes room from that address, never from a smaller one", async () => {
      await setup();
      const small = await crowd([50, 51], 1);
      const big = await crowd([2], 16);
      const mid = await crowd([3], 14);
      // 2 + 16 + 14 = 32: full. One more from .3 (15 with it): .2 holds more, so .2 pays.
      const extra = await new NativeTestClient().connect(proxy.port, "127.0.0.1", "127.0.0.3");
      clients.push(extra);
      await waitFor(() => big.some((c) => c.closed), 2000, "one of .2 let go");
      await served(extra);
      expect(big.filter((c) => c.closed)).to.have.length(1);
      expect(big[0]?.closed).to.equal(true);
      expect(mid.some((c) => c.closed)).to.equal(false);
      expect(small.some((c) => c.closed)).to.equal(false);
    });

    it("a raw-TCP newcomer still sniffing survives a churn of half-open connections from 8 addresses", async () => {
      await setup();
      // Counted after the proxy's own handler: each one has been through its handshake caps.
      let handled = 0;
      (proxy as unknown as { server: net.Server }).server.on("connection", () => (handled += 1));
      const raw = await newcomer();
      await waitFor(() => handled === 1, 1000, "newcomer taken on");
      const churn: net.Socket[] = [];
      const halfOpen = (host: number): Promise<void> =>
        new Promise((resolve) => {
          const s = net.connect({ port: proxy.port, host: "127.0.0.1", localAddress: `127.0.0.${host}` });
          s.on("error", () => undefined);
          s.on("connect", () => {
            s.write("GET ");
            resolve();
          });
          churn.push(s);
        });
      try {
        // 96 half-open WebSocket handshakes from 8 addresses (12 each), opened while the newcomer is
        // silent: past 64, each one lets an older handshake go, never the newcomer's.
        for (let round = 0; round < 3; round += 1) {
          const opened: Promise<void>[] = [];
          for (let host = 2; host <= 9; host += 1) {
            for (let i = 0; i < 4; i += 1) {
              opened.push(halfOpen(host));
            }
          }
          await Promise.all(opened);
        }
        await waitFor(() => handled === 1 + churn.length, 2000, "every churn connection taken on");
        await waitFor(() => proxy.getStatus().sessions.some((s) => s.address.startsWith("127.0.0.100:")), 2000, "newcomer recognised as a raw tablet");
        expect(raw.closed, String(proxy.getStatus().lastError)).to.equal(false);
        await served(raw);
      } finally {
        for (const s of churn) {
          s.destroy();
        }
      }
    });

    it("recheckRoutes(address) routes again the tablets at that address only", async () => {
      const asked: string[] = [];
      await setup({ safety: { ...openSafety, routeFor: (c) => (asked.push(c.address), routedTo("A")) } });
      await crowd([2, 3], 2);
      asked.length = 0;
      proxy.recheckRoutes("127.0.0.3");
      expect(asked).to.deep.equal(["127.0.0.3", "127.0.0.3"]);
      asked.length = 0;
      proxy.recheckRoutes();
      expect(asked.sort()).to.deep.equal(["127.0.0.2", "127.0.0.2", "127.0.0.3", "127.0.0.3"]);
    });

    it("a known newcomer gets in at a tie: the least recently active unknown tablet makes room", async () => {
      await setup({ safety: { ...openSafety, isKnown: (c) => c.address === "127.0.0.100" || c.address === "127.0.0.2" } });
      const hosts = Array.from({ length: 32 }, (_, i) => i + 2);
      const all = await crowd(hosts, 1);
      // .2 (known) is the least recently active; .3 the least recently active unknown one.
      for (const c of all.slice(2)) {
        await served(c);
      }
      const known = await newcomer();
      await served(known);
      expect(all[0]?.closed).to.equal(false);
      expect(all[1]?.closed).to.equal(true);
      expect(all.filter((c) => c.closed)).to.have.length(1);
    });

    it("a known device's further connections make room from its own, never from more unknown tablets", async () => {
      await setup({ safety: { ...openSafety, isKnown: (c) => c.address === "127.0.0.100" } });
      const all = await crowd(Array.from({ length: 32 }, (_, i) => i + 2), 1);
      for (const c of all) {
        await served(c);
      }
      // Its first connection gets in at the tie, for the least recently active unknown tablet.
      await served(await newcomer());
      expect(all.filter((c) => c.closed)).to.have.length(1);
      // Four more from the same device: each takes the place of one of its own.
      const more: NativeTestClient[] = [];
      for (let i = 0; i < 4; i += 1) {
        const c = await newcomer();
        await served(c);
        more.push(c);
      }
      expect(all.filter((c) => c.closed)).to.have.length(1);
      expect(proxy.getStatus().sessions.filter((s) => s.address.startsWith("127.0.0.100:"))).to.have.length(1);
    });

    it("a known newcomer replaces a known tablet only from a more crowded address; at a tie of known ones it is refused", async () => {
      await setup({ safety: { ...openSafety, isKnown: () => true } });
      const big = await crowd([2], 16);
      const other = await crowd([3], 16);
      const known = await newcomer();
      await served(known);
      expect(big.filter((c) => c.closed)).to.have.length(1);
      expect(other.some((c) => c.closed)).to.equal(false);
    });

    it("known newcomer, every tablet known and alone on its address: refused, nobody let go", async () => {
      await setup({ safety: { ...openSafety, isKnown: () => true } });
      const all = await crowd(Array.from({ length: 32 }, (_, i) => i + 2), 1);
      const known = await newcomer();
      await waitFor(() => known.closed, 2000, "known newcomer refused at a tie of known tablets");
      expect(all.some((c) => c.closed)).to.equal(false);
    });

    it("never closes a known device's tablet for an unknown one: then the newcomer is refused", async () => {
      await setup({ safety: { ...openSafety, isKnown: (c) => c.address !== "127.0.0.100" } });
      const known = await crowd([2, 3], 16);
      const stranger = await newcomer();
      // It speaks at once: nothing of it may reach the console before it is refused.
      stranger.send(encodeNodeId(mock.idOf("ch/1/fdr")), encodeFloat(-33), [TOKEN_DATA_REQUEST]);
      await waitFor(() => stranger.closed, 2000, "stranger refused");
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(known.filter((c) => c.closed)).to.have.length(0);
      expect(proxy.getStatus().lastError).to.match(/already serves 32 tablets/);
      expect(mock.writes.filter((w) => w.value === -33)).to.deep.equal([]);
      expect(mock.get("ch/1/fdr")).to.not.equal(-33);
      expect(stranger.tokens).to.deep.equal([]);
    });

    it("all 64 tablet slots taken (32 per console): a new tablet still gets in", async () => {
      const mockB = new WingNativeMock();
      const { port: portB } = await mockB.start();
      try {
        const toB = new Set(["127.0.0.4", "127.0.0.5"]);
        await setup({
          peerEndpoint: () => ({ host: "127.0.0.1", port: portB }),
          safety: { ...openSafety, routeFor: (c) => routedTo(toB.has(c.address) ? "B" : "A") },
        });
        await crowd([2, 3, 4, 5], 16);
        expect(proxy.getStatus().sessions).to.have.length(64);
        await served(await newcomer());
        expect(proxy.getStatus().sessions.length).to.be.at.most(64);
      } finally {
        for (const c of clients.splice(0)) {
          c.close();
        }
        await mockB.stop();
      }
    });

    /** 64 tablets, 32 on each console (.2 and .3 on A, .4 and .5 on B); `routeFor` decides the newcomer's (.100) route. */
    async function fullHouse(newcomerRoute: () => ReturnType<NonNullable<NativeSafety["routeFor"]>>): Promise<{ crowd: NativeTestClient[]; stopB: () => Promise<void> }> {
      const mockB = new WingNativeMock();
      const { port: portB } = await mockB.start();
      const toB = new Set(["127.0.0.4", "127.0.0.5"]);
      await setup({
        peerEndpoint: () => ({ host: "127.0.0.1", port: portB }),
        safety: { ...openSafety, routeFor: (c) => (c.address === "127.0.0.100" ? newcomerRoute() : routedTo(toB.has(c.address) ? "B" : "A")) },
        timing: { identifyTimeoutMs: 200 },
      });
      const all = await crowd([2, 3, 4, 5], 16);
      expect(proxy.getStatus().sessions).to.have.length(64);
      return { crowd: all, stopB: () => mockB.stop() };
    }

    for (const [what, route] of [
      ["refused", () => refusedRoute({ code: "mac_unknown" }, "not for this bridge")],
      ["never identified", () => ROUTE_IDENTIFYING],
    ] as const) {
      it(`a full house: a newcomer that is then ${what} costs no tablet its slot`, async () => {
        const { crowd: all, stopB } = await fullHouse(route);
        try {
          const stranger = await newcomer();
          await waitFor(() => stranger.closed, 2000, "newcomer let go");
          await new Promise((resolve) => setTimeout(resolve, 100));
          expect(all.filter((c) => c.closed)).to.have.length(0);
          expect(proxy.getStatus().sessions).to.have.length(64);
        } finally {
          for (const c of clients.splice(0)) {
            c.close();
          }
          await stopB();
        }
      });
    }

    it("a full house: the caps make room in bounded steps even should a tablet let go stay listed (the event loop never spins)", async () => {
      const { crowd: all, stopB } = await fullHouse(() => routedTo("A"));
      // Break the invariant the cap loops rely on: a tablet closed stays listed, in its lane and in all.
      const internals = proxy as unknown as { sessionClosed(session: unknown): void };
      const sessionClosed = internals.sessionClosed.bind(proxy);
      internals.sessionClosed = () => undefined;
      try {
        const late = await newcomer();
        await waitFor(() => all.some((c) => c.closed), 5000, "a tablet let go");
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(late.closed).to.equal(false);
      } finally {
        internals.sessionClosed = sessionClosed;
        for (const c of clients.splice(0)) {
          c.close();
        }
        await stopB();
      }
    });

    it("16 from one address: a 17th makes room in bounded steps even should the one let go stay listed", async () => {
      await setup();
      const same = await crowd([2], 16);
      const internals = proxy as unknown as { sessionClosed(session: unknown): void };
      const sessionClosed = internals.sessionClosed.bind(proxy);
      internals.sessionClosed = () => undefined;
      try {
        const late = await new NativeTestClient().connect(proxy.port, "127.0.0.1", "127.0.0.2");
        clients.push(late);
        await waitFor(() => same.some((c) => c.closed), 5000, "the least recently active let go");
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(late.closed).to.equal(false);
      } finally {
        internals.sessionClosed = sessionClosed;
      }
    });

    it("a full house: a newcomer whose console cannot be reached costs no tablet its slot", async () => {
      const { crowd: all, stopB } = await fullHouse(() => routedTo("B"));
      try {
        const laneB = (proxy as unknown as { lanes: { B: { upstream: { connect: () => Promise<void> } } } }).lanes.B;
        laneB.upstream.connect = () => Promise.reject(new Error("console B is down"));
        const stranger = await newcomer();
        await waitFor(() => stranger.closed, 2000, "newcomer let go");
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(all.filter((c) => c.closed)).to.have.length(0);
        expect(proxy.blocked.at(-1)?.reason).to.match(/cannot reach console B: console B is down/);
      } finally {
        for (const c of clients.splice(0)) {
          c.close();
        }
        await stopB();
      }
    });

    it("tablets still being identified are capped apart: past 64, one from the most crowded address makes room", async () => {
      await setup({ safety: { ...openSafety, routeFor: () => ROUTE_IDENTIFYING }, timing: { identifyTimeoutMs: 10_000 } });
      const waiting: NativeTestClient[] = [];
      for (const host of [2, 3, 4, 5]) {
        for (let i = 0; i < 16; i += 1) {
          waiting.push(await new NativeTestClient().connect(proxy.port, "127.0.0.1", `127.0.0.${host}`));
        }
      }
      clients.push(...waiting);
      await waitFor(() => proxy.getStatus().sessions.length === 64, 3000, "64 waiting");
      const late = await newcomer();
      await waitFor(() => waiting.some((c) => c.closed), 2000, "one waiting tablet let go");
      expect(waiting.filter((c) => c.closed)).to.have.length(1);
      expect(late.closed).to.equal(false);
      expect(proxy.getStatus().sessions).to.have.length(64);
      expect(proxy.getStatus().sessions.map((s) => s.address.replace(/:\d+$/, ""))).to.include("127.0.0.100");
    });

    it("64 handshakes from 64 addresses: a 65th connection is closed, none of theirs", async () => {
      await setup();
      const half: net.Socket[] = [];
      for (let host = 2; host <= 65; host += 1) {
        const s = net.connect({ port: proxy.port, host: "127.0.0.1", localAddress: `127.0.0.${host}` });
        s.on("error", () => undefined);
        s.on("connect", () => s.write("GET "));
        half.push(s);
      }
      try {
        await waitFor(() => half.every((s) => s.readyState !== "opening"), 2000, "all connected");
        await waitFor(() => (proxy as unknown as { handshakes: Map<unknown, unknown> }).handshakes.size === MAX_HANDSHAKES, 2000, "64 handshakes");
        const late = net.connect({ port: proxy.port, host: "127.0.0.1", localAddress: "127.0.0.100" });
        late.on("error", () => undefined);
        let lateClosed = false;
        late.on("close", () => (lateClosed = true));
        await waitFor(() => lateClosed, 2000, "the 65th closed");
        expect(half.filter((s) => s.destroyed || s.closed)).to.have.length(0);
        expect(proxy.getStatus().lastError).to.match(/64 connections from as many addresses/);
      } finally {
        for (const s of half) {
          s.destroy();
        }
      }
    });

    it("64 tablets being identified from 64 addresses: a 65th is refused, none of them let go", async () => {
      await setup({ safety: { ...openSafety, routeFor: () => ROUTE_IDENTIFYING }, timing: { identifyTimeoutMs: 10_000 } });
      const waiting: NativeTestClient[] = [];
      for (let host = 2; host <= 65; host += 1) {
        waiting.push(await new NativeTestClient().connect(proxy.port, "127.0.0.1", `127.0.0.${host}`));
      }
      clients.push(...waiting);
      await waitFor(() => proxy.getStatus().sessions.length === 64, 3000, "64 waiting");
      const late = await newcomer();
      await waitFor(() => late.closed, 2000, "the 65th refused");
      expect(waiting.filter((c) => c.closed)).to.have.length(0);
      expect(proxy.getStatus().lastError).to.match(/64 tablets already waiting to be routed/);
    });

    it("a connection dropped from the handshake caps is never taken as a raw tablet afterwards", async () => {
      await setup();
      const s = net.connect({ port: proxy.port, host: "127.0.0.1" });
      s.on("error", () => undefined);
      const handshakes = (proxy as unknown as { handshakes: Map<net.Socket, unknown> }).handshakes;
      try {
        await waitFor(() => handshakes.size === 1, 1000, "handshake started");
        const [serverSide] = [...handshakes.keys()];
        if (!serverSide) {
          throw new Error("no handshake");
        }
        // Its "close" (which would also stop the sniff) comes late, as it may under load.
        serverSide.removeAllListeners("close");
        (proxy as unknown as { dropHandshake(socket: net.Socket): void }).dropHandshake(serverSide);
        await new Promise((resolve) => setTimeout(resolve, 500));
        expect(proxy.getStatus().sessions).to.have.length(0);
        expect((proxy as unknown as { nextSessionId: number }).nextSessionId).to.equal(1);
      } finally {
        s.destroy();
      }
    });

    it("a tablet outlives the handshake timeout: raw TCP silent or speaking first, and a WebSocket", async () => {
      await setup({ timing: { handshakeTimeoutMs: 400 } });
      const fdr = mock.idOf("ch/1/fdr");
      const silent = await new NativeTestClient().connect(proxy.port);
      const speaking = await new NativeTestClient().connect(proxy.port);
      speaking.send(encodeNodeId(fdr), [TOKEN_DATA_REQUEST]);
      const ws = await new NativeTestClient().connectWebSocket(proxy.port);
      clients.push(silent, speaking, ws);
      await new Promise((resolve) => setTimeout(resolve, 1000));
      expect([silent.closed, speaking.closed, ws.closed]).to.deep.equal([false, false, false]);
      for (const c of [silent, speaking, ws]) {
        const before = c.count("end");
        c.send(encodeNodeId(fdr), [TOKEN_DATA_REQUEST]);
        await waitFor(() => c.count("end") === before + 1, 2000, "answered after the handshake timeout");
      }
    });

    it("holds at most MAX_HANDSHAKES_PER_ADDRESS half-open connections from one address", async () => {
      await setup();
      const half: net.Socket[] = [];
      for (let i = 0; i < 30; i += 1) {
        const s = net.connect({ port: proxy.port, host: "127.0.0.1", localAddress: "127.0.0.2" });
        s.on("error", () => undefined);
        s.on("connect", () => s.write("GET "));
        half.push(s);
      }
      try {
        await waitFor(() => half.every((s) => s.readyState !== "opening"), 2000, "all connected");
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect((proxy as unknown as { handshakes: Map<unknown, unknown> }).handshakes.size).to.equal(MAX_HANDSHAKES_PER_ADDRESS);
        expect(await connections()).to.equal(MAX_HANDSHAKES_PER_ADDRESS);
      } finally {
        for (const s of half) {
          s.destroy();
        }
      }
    });

    it("backs the caps with an OS-level connection limit", async () => {
      await setup();
      // 64 tablets, 64 being identified, 64 handshakes, and one address's margin.
      expect((proxy as unknown as { server: net.Server }).server.maxConnections).to.equal(64 + MAX_UNROUTED_SESSIONS + MAX_HANDSHAKES + MAX_SESSIONS_PER_ADDRESS);
    });

    it("closes connections that never finish their WebSocket upgrade, and caps how many may be pending", async () => {
      await setup({ timing: { handshakeTimeoutMs: 300 } });
      const half: net.Socket[] = [];
      for (let i = 0; i < 100; i += 1) {
        const s = net.connect({ port: proxy.port, host: "127.0.0.1", localAddress: `127.0.0.${2 + (i % 10)}` });
        s.on("error", () => undefined);
        s.on("connect", () => s.write("GET "));
        half.push(s);
      }
      try {
        await waitFor(() => half.every((s) => s.readyState !== "opening"), 2000, "all connected");
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(await connections()).to.be.at.most(MAX_HANDSHAKES);
        // A tablet still gets in meanwhile.
        await served(await newcomer());
        await waitFor(() => half.every((s) => s.destroyed || s.closed), 2000, "half-open connections closed");
        expect(await connections()).to.equal(1);
      } finally {
        for (const s of half) {
          s.destroy();
        }
      }
    });
  });
});
