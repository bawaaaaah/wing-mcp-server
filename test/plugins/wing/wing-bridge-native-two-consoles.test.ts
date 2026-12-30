// The native proxy serving two consoles at once: each tablet tied to the console its route names
// (A or B), everything of it (requests, writes, values pushed or passed on, read-backs, the node map
// its safes are judged on) kept on that console, and a tablet routed to a console that is missing
// or down refused rather than served by the other one.

import { expect } from "chai";
import net from "node:net";
import { encodeFloat, encodeInt, encodeNodeId, TOKEN_DATA_REQUEST } from "../../../src/plugins/wing/wing-native-codec.js";
import { WingNativeProxy, type NativeClientInfo, type NativeConsoleId, type NativeSafety } from "../../../src/plugins/wing/wing-bridge-native.js";
import type { ClientPolicy } from "../../../src/plugins/wing/wing-bridge-safes.js";
import { ROUTE_IDENTIFYING, routedTo, type TransportRoute } from "../../../src/plugins/wing/wing-bridge-route.js";
import { encodeChannelSelect } from "../../../src/plugins/wing/wing-meter-protocol.js";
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

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A port nothing listens on: console B "down". */
async function deadPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/** A policy protecting /ch/1 (sends excepted), or nothing. */
function policy(protectCh1: boolean): ClientPolicy {
  return {
    profile: null,
    empty: !protectCh1,
    refusalFor: (path: string) => (protectCh1 && /^\/ch\/1\//i.test(path) && !/^\/ch\/1\/(send|main)\//i.test(path) ? "protected" : null),
    allowsUnmapped: true,
    walkPatterns: () => (protectCh1 ? ["/ch/1/**"] : []),
  };
}

/**
 * Routes by the tablet's source address: 127.0.0.1 -> A, 127.0.0.2 -> B (overridable per test).
 * `safeOn` lists the consoles on which channel 1 is safe.
 */
function routing(opts: { safeOn?: NativeConsoleId[] } = {}) {
  const state = {
    routes: new Map<string, TransportRoute>([
      ["127.0.0.1", routedTo("A")],
      ["127.0.0.2", routedTo("B")],
    ]),
    safeOn: new Set<NativeConsoleId>(opts.safeOn ?? []),
    policyAsked: [] as { address: string; console: NativeConsoleId }[],
  };
  const routeOf = (client: NativeClientInfo): TransportRoute => state.routes.get(client.address) ?? routedTo("A");
  const safety: NativeSafety = {
    hasSafes: () => state.safeOn.size > 0,
    routeFor: routeOf,
    policyFor: (client, console) => {
      state.policyAsked.push({ address: client.address, console });
      const route = routeOf(client);
      if (route.kind !== "routed" || route.console !== console) {
        return null;
      }
      return policy(state.safeOn.has(console));
    },
    walkTargets: (console) => (state.safeOn.has(console) ? ["/ch/1/**"] : []),
  };
  return { state, safety };
}

describe("WingNativeProxy with two consoles (tablets routed to A or B)", () => {
  let mockA: WingNativeMock;
  let mockB: WingNativeMock;
  let portA: number;
  let portB: number;
  let proxy: WingNativeProxy;
  let peer: { host: string; port: number } | null;
  const clients: NativeTestClient[] = [];

  async function setup(safety: NativeSafety, opts: { peer?: "up" | "unset" | "down" } = {}): Promise<void> {
    mockA = new WingNativeMock();
    mockB = new WingNativeMock();
    ({ port: portA } = await mockA.start());
    ({ port: portB } = await mockB.start());
    // Same strips, same node ids, different data.
    mockB.node("ch/2/fdr").value = -5;
    mockB.node("ch/2/name").value = "B-Two";
    const mode = opts.peer ?? "up";
    peer = mode === "unset" ? null : { host: "127.0.0.1", port: mode === "down" ? await deadPort() : portB };
    proxy = new WingNativeProxy({
      consoleHost: () => "127.0.0.1",
      consolePort: () => portA,
      peerEndpoint: () => peer,
      listenPort: 0,
      bindAddress: "127.0.0.1",
      safety,
      timing: { readbackDelayMs: 20, snapbackDelayMs: 20, upstreamLingerMs: 50 },
    });
    await proxy.start();
  }

  async function tablet(from: "127.0.0.1" | "127.0.0.2", expectRouted = true): Promise<NativeTestClient> {
    const c = await new NativeTestClient().connect(proxy.port, "127.0.0.1", from);
    clients.push(c);
    if (expectRouted) {
      await waitFor(() => proxy.getStatus().sessions.some((s) => s.address.startsWith(from) && s.console !== null), 2000, `${from} routed`);
    }
    return c;
  }

  afterEach(async () => {
    for (const c of clients.splice(0)) {
      c.close();
    }
    await proxy?.stop();
    await mockA?.stop();
    await mockB?.stop();
  });

  it("serves each tablet from its own console, one connection per console", async () => {
    const { safety } = routing();
    await setup(safety);
    const onA = await tablet("127.0.0.1");
    const onB = await tablet("127.0.0.2");
    const fdr = mockA.idOf("ch/2/fdr");
    expect(mockB.idOf("ch/2/fdr")).to.equal(fdr);
    onA.send(encodeNodeId(fdr), [TOKEN_DATA_REQUEST]);
    onB.send(encodeNodeId(fdr), [TOKEN_DATA_REQUEST]);
    await waitFor(() => onA.count("end") >= 1 && onB.count("end") >= 1, 2000, "both answered");
    expect(onA.valuesFor(fdr)).to.deep.equal([-144]);
    expect(onB.valuesFor(fdr)).to.deep.equal([-5]);
    expect(mockA.connectionsAccepted).to.equal(1);
    expect(mockB.connectionsAccepted).to.equal(1);
    const status = proxy.getStatus();
    expect(status.sessions.map((s) => s.console).sort()).to.deep.equal(["A", "B"]);
    expect(status.consoles.A).to.deep.include({ configured: true, upstream: "connected", sessions: 1 });
    expect(status.consoles.B).to.deep.include({ configured: true, upstream: "connected", sessions: 1, endpoint: `127.0.0.1:${portB}` });
  });

  it("keeps writes, passed-on values, read-backs and desk pushes on their own console", async () => {
    const { safety } = routing();
    await setup(safety);
    const a1 = await tablet("127.0.0.1");
    const a2 = await tablet("127.0.0.1");
    const b1 = await tablet("127.0.0.2");
    const mute = mockA.idOf("ch/3/mute");
    a1.send(encodeNodeId(mute), encodeInt(1));
    await waitFor(() => mockA.get("ch/3/mute") === 1, 2000, "A's write applied on A");
    await waitFor(() => a2.valuesFor(mute).includes(1), 2000, "the other tablet on A hears it");
    b1.send(encodeNodeId(mockB.idOf("ch/4/fdr")), encodeFloat(-12));
    await waitFor(() => mockB.get("ch/4/fdr") === -12, 2000, "B's write applied on B");
    mockA.setFromDesk("ch/1/fdr", -30);
    mockB.setFromDesk("ch/1/fdr", -40);
    await waitFor(() => a1.valuesFor(mockA.idOf("ch/1/fdr")).includes(-30) && b1.valuesFor(mockB.idOf("ch/1/fdr")).includes(-40), 2000, "desk pushes");
    await sleep(100); // read-backs (20 ms) have come and gone
    expect(mockB.get("ch/3/mute")).to.equal(0);
    expect(mockA.get("ch/4/fdr")).to.equal(-144);
    expect(b1.valuesFor(mute)).to.deep.equal([]);
    expect(b1.valuesFor(mockA.idOf("ch/1/fdr"))).to.deep.equal([-40]);
    expect(a1.valuesFor(mockA.idOf("ch/1/fdr"))).to.deep.equal([-30]);
    expect(a2.valuesFor(mockB.idOf("ch/4/fdr"))).to.deep.equal([]);
    // Console B never received anything of A's tablets, nor A of B's.
    expect(mockB.writes.map((w) => w.path)).to.deep.equal(["ch/4/fdr"]);
    expect(mockA.writes.map((w) => w.path)).to.deep.equal(["ch/3/mute"]);
  });

  it("judges a write on the safes of the tablet's own console, with that console's node map", async () => {
    const { state, safety } = routing({ safeOn: ["B"] });
    await setup(safety);
    const onA = await tablet("127.0.0.1");
    const onB = await tablet("127.0.0.2");
    await waitFor(() => proxy.getStatus().consoles.B.map.state === "ready", 3000, "B mapped");
    onA.send(encodeNodeId(mockA.idOf("ch/1/fdr")), encodeFloat(-3));
    onB.send(encodeNodeId(mockB.idOf("ch/1/fdr")), encodeFloat(-3));
    await waitFor(() => mockA.get("ch/1/fdr") === -3, 2000, "ch 1 writable on A");
    await waitFor(() => proxy.blocked.length === 1, 2000, "ch 1 refused on B");
    expect(mockB.get("ch/1/fdr")).to.equal(-144);
    expect(proxy.blocked[0]).to.deep.include({ console: "B", path: "/ch/1/fdr", reason: "protected" });
    // B's map was walked on B; A never needed one.
    expect(proxy.mapOf("B").idOf("/ch/1/fdr")).to.equal(mockB.idOf("ch/1/fdr"));
    expect(state.policyAsked.every((p) => (p.address === "127.0.0.2" ? p.console === "B" : p.console === "A"))).to.equal(true);
  });

  it("refuses a tablet routed to console B while B is not configured, and never opens console A for it", async () => {
    const { safety } = routing();
    await setup(safety, { peer: "unset" });
    const onB = await tablet("127.0.0.2", false);
    onB.send(encodeNodeId(mockA.idOf("ch/2/mute")), encodeInt(1));
    await waitFor(() => onB.closed, 2000, "tablet let go");
    await sleep(50);
    expect(mockA.connectionsAccepted).to.equal(0);
    expect(mockA.get("ch/2/mute")).to.equal(0);
    expect(proxy.getStatus().consoles.B).to.deep.include({ configured: false, endpoint: null, sessions: 0 });
    expect(proxy.blocked[0]).to.deep.include({ session: true, console: null });
    expect(proxy.blocked[0].reason).to.match(/console B, which is not configured/);
    // A tablet on A is served as usual meanwhile.
    const onA = await tablet("127.0.0.1");
    onA.send(encodeNodeId(mockA.idOf("ch/2/mute")), encodeInt(1));
    await waitFor(() => mockA.get("ch/2/mute") === 1, 2000, "A still served");
  });

  it("lets a tablet on B go when B is down, and never falls back to A", async () => {
    const { safety } = routing();
    await setup(safety, { peer: "down" });
    const onB = await tablet("127.0.0.2", false);
    onB.send(encodeNodeId(mockA.idOf("ch/2/mute")), encodeInt(1));
    await waitFor(() => onB.closed, 3000, "tablet let go");
    expect(mockA.connectionsAccepted).to.equal(0);
    expect(mockA.get("ch/2/mute")).to.equal(0);
    expect(proxy.getStatus().consoles.B.lastError).to.match(/cannot reach console B/);
  });

  it("a console's failure comes with its code, one with none without, and goes once it connects", async () => {
    const { safety } = routing();
    await setup(safety, { peer: "down" });
    expect(proxy.getStatus().consoles.B.failure).to.equal(null);
    const onB = await tablet("127.0.0.2", false);
    await waitFor(() => onB.closed, 3000, "tablet let go");
    const down = proxy.getStatus().consoles.B;
    expect(down.lastError).to.match(/^cannot reach console B: connect ECONNREFUSED /);
    expect(down.failure).to.deep.equal({ code: "ECONNREFUSED" });
    const lane = (proxy as unknown as { lanes: { B: { upstream: { emit(event: string): void } } } }).lanes.B;
    lane.upstream.emit("desync");
    expect(proxy.getStatus().consoles.B).to.deep.include({ lastError: "replies from the console stopped matching requests; reconnecting", failure: null });
    lane.upstream.emit("open");
    expect(proxy.getStatus().consoles.B).to.deep.include({ lastError: null, failure: null });
  });

  it("sends nothing upstream while a tablet is identified, then plays its start-up on its console", async () => {
    const { state, safety } = routing();
    state.routes.set("127.0.0.2", ROUTE_IDENTIFYING);
    await setup(safety);
    const onB = await tablet("127.0.0.2", false);
    const fdr = mockB.idOf("ch/2/fdr");
    onB.send(encodeNodeId(fdr), [TOKEN_DATA_REQUEST]);
    onB.send(encodeNodeId(mockB.idOf("ch/3/fdr")), encodeFloat(-9));
    await sleep(80);
    expect(mockA.connectionsAccepted + mockB.connectionsAccepted).to.equal(0);
    expect(proxy.getStatus().sessions[0].console).to.equal(null);
    state.routes.set("127.0.0.2", routedTo("B"));
    await waitFor(() => onB.valuesFor(fdr).includes(-5), 2000, "request answered by B");
    await waitFor(() => mockB.get("ch/3/fdr") === -9, 2000, "early write played on B");
    expect(mockA.connectionsAccepted).to.equal(0);
  });

  it("lets a tablet go when its profile moves it to the other console; it is served there on reconnect", async () => {
    const { state, safety } = routing();
    await setup(safety);
    const first = await tablet("127.0.0.2");
    state.routes.set("127.0.0.2", routedTo("A"));
    proxy.recheckRoutes();
    await waitFor(() => first.closed, 2000, "re-pointed tablet let go");
    expect(proxy.blocked[0].reason).to.match(/now routed to console A/);
    const again = await tablet("127.0.0.2");
    const fdr = mockA.idOf("ch/2/fdr");
    again.send(encodeNodeId(fdr), [TOKEN_DATA_REQUEST]);
    await waitFor(() => again.count("end") >= 1, 2000, "answered");
    expect(again.valuesFor(fdr)).to.deep.equal([-144]);
    // B's connection goes after the linger, A's stays for its tablet.
    await waitFor(() => proxy.getStatus().consoles.B.upstream === "disconnected", 2000, "B closed after linger");
    expect(proxy.getStatus().consoles.A.upstream).to.equal("connected");
  });

  it("refuses a write once its tablet is routed elsewhere, even before it is let go", async () => {
    const { state, safety } = routing();
    await setup(safety);
    const onB = await tablet("127.0.0.2");
    state.routes.set("127.0.0.2", routedTo("A"));
    onB.send(encodeNodeId(mockB.idOf("ch/2/mute")), encodeInt(1));
    await waitFor(() => proxy.blocked.length === 1, 2000, "write refused");
    expect(mockB.get("ch/2/mute")).to.equal(0);
    expect(mockA.get("ch/2/mute")).to.equal(0);
  });

  it("resets console B's side when B moves to another address", async () => {
    const { safety } = routing();
    await setup(safety);
    const onA = await tablet("127.0.0.1");
    const onB = await tablet("127.0.0.2");
    peer = null;
    proxy.recheckRoutes();
    await waitFor(() => onB.closed, 2000, "B's tablet let go");
    expect(onA.closed).to.equal(false);
    expect(proxy.getStatus().consoles.B).to.deep.include({ configured: false, upstream: "disconnected" });
    expect(proxy.getStatus().consoles.A.upstream).to.equal("connected");
  });

  it("feeds each tablet's meter request to its own console's meter fan-out", async () => {
    const { safety } = routing();
    const asked: NativeConsoleId[] = [];
    await setup(safety);
    await proxy.stop();
    proxy = new WingNativeProxy({
      consoleHost: () => "127.0.0.1",
      consolePort: () => portA,
      peerEndpoint: () => peer,
      listenPort: 0,
      bindAddress: "127.0.0.1",
      safety,
      createMeterSession: (_peer, console) => {
        asked.push(console);
        return { feedByte: () => undefined, close: () => undefined };
      },
    });
    await proxy.start();
    const onB = await tablet("127.0.0.2");
    const onA = await tablet("127.0.0.1");
    // Channel 3 select, then a byte.
    onB.sendRaw(Buffer.concat([encodeChannelSelect(3), Buffer.from([0x01])]));
    await waitFor(() => asked.length === 1, 2000, "B's meters");
    onA.sendRaw(Buffer.concat([encodeChannelSelect(3), Buffer.from([0x01])]));
    await waitFor(() => asked.length === 2, 2000, "A's meters");
    expect(asked).to.deep.equal(["B", "A"]);
  });
});
