import { expect } from "chai";
import { WebSocket } from "ws";
import { MAX_USER_AGENT_LENGTH } from "../../../src/plugins/wing/wing-bridge-identity.js";
import { MAX_PENDING_PER_SESSION, originAllowed, WingNativeProxy, type NativeSafety } from "../../../src/plugins/wing/wing-bridge-native.js";
import { encodeNodeId, TOKEN_DATA_REQUEST } from "../../../src/plugins/wing/wing-native-codec.js";
import { NativeTestClient, WingNativeMock } from "./wing-native-mock.js";

async function waitFor(condition: () => boolean, timeoutMs = 3000, what = "condition"): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error(`waitFor: ${what} not met within ${timeoutMs}ms`);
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

  afterEach(async () => {
    for (const c of clients.splice(0)) c.close();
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

  it("stops reading from tablets while the shared queue is full, and reads again once it drains", async () => {
    // Replies never end: requests pile up in the queue as they would behind a slow console.
    await setup({ limits: { maxPendingPerSession: 400, maxWaiting: 250 } }, { dataReplyEnd: false });
    const fdr = mock.idOf("ch/1/fdr");
    const first = await new NativeTestClient().connect(proxy.port);
    const second = await new NativeTestClient().connect(proxy.port);
    clients.push(first, second);
    await waitFor(() => proxy.getStatus().sessions.length === 2, 2000, "tablets registered");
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

  describe("WebSocket Origin", () => {
    it("lets WING-Q's origin, no origin, null and file:// pages in; refuses other web pages unless listed", () => {
      for (const origin of [undefined, "", "null", "file://", "http://localhost", "HTTP://LocalHost/", "capacitor://localhost"]) {
        expect(originAllowed(origin), String(origin)).to.equal(true);
      }
      for (const origin of ["http://evil.example", "https://localhost", "http://localhost:3000", "https://ipad.local", "http://127.0.0.1"]) {
        expect(originAllowed(origin), origin).to.equal(false);
      }
      expect(originAllowed("https://iPad.local", ["https://ipad.local/"])).to.equal(true);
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

    it("accepts WING-Q's origin, a client sending none, and an origin listed in bridgeAllowedOrigins", async () => {
      const allowed: string[] = [];
      await setup({ allowedOrigins: () => allowed });
      for (const origin of ["http://localhost", undefined]) {
        const opened = await webPage(origin);
        opened.ws.terminate();
        expect(opened.status, String(origin)).to.equal(101);
      }
      expect((await webPage("https://console.example")).status).to.equal(403);
      allowed.push("https://console.example");
      const { ws, status } = await webPage("https://console.example");
      ws.terminate();
      expect(status).to.equal(101);
    });
  });
});
