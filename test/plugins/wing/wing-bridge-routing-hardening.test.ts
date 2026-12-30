// Regression tests for the review of per-profile console routing (two consoles behind one bridge).
// Each one reproduced a way a tablet could end up on the wrong console, a write land late on one,
// or a move between consoles skip show mode's confirmation; they now hold the fixed behaviour.

import { expect } from "chai";
import { spawn, spawnSync } from "node:child_process";
import dgram from "node:dgram";
import { EventEmitter } from "node:events";
import osc from "osc";
import type { OscArgument } from "osc";
import { MacResolver } from "../../../src/plugins/wing/wing-bridge-identity.js";
import { MAX_SESSIONS_PER_ADDRESS, WingNativeProxy } from "../../../src/plugins/wing/wing-bridge-native.js";
import { WingBridgeOsc } from "../../../src/plugins/wing/wing-bridge-osc.js";
import { POLICY_GLOBAL, POLICY_PENDING, ROUTE_IDENTIFYING, routedTo, type TransportRoute } from "../../../src/plugins/wing/wing-bridge-route.js";
import type { ClientPolicy } from "../../../src/plugins/wing/wing-bridge-safes.js";
import { WingBridge, type BridgeSettings } from "../../../src/plugins/wing/wing-bridge.js";
import { routingViewOfConfig } from "../../../src/plugins/wing/wing-show-mode.js";
import { bridgeRoutingChangesNeedingConfirm } from "./gate-reasons.js";
import { BridgeProfileSchema, WingConfigSchema, emptyBridgeSafes, type BridgeProfile, type WingConfig } from "../../../src/plugins/wing/wing-config.js";
import { encodeFloat, encodeNodeId } from "../../../src/plugins/wing/wing-native-codec.js";
import { WingStateCache } from "../../../src/plugins/wing/wing-state-cache.js";
import { NativeTestClient, WingNativeMock } from "./wing-native-mock.js";
import { bridgeInternals } from "./bridge-internals.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(condition: () => boolean, timeoutMs = 3000, what = "condition"): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`waitFor: ${what} not met within ${timeoutMs}ms`);
    }
    await sleep(10);
  }
}

const profile = (o: Partial<BridgeProfile> & { id: string }): BridgeProfile => BridgeProfileSchema.parse({ name: o.id, mode: "safes", ...o });

const emptyPolicy = { profile: null, empty: true, refusalFor: () => null, allowsUnmapped: true, walkPatterns: () => [] } as unknown as ClientPolicy;

/** The identity clock (performance.now, monotonic): tests let time pass on it as on Date.now. */
const realPerf = performance.now.bind(performance);
const restorePerf = (): void => {
  delete (performance as { now?: unknown }).now;
};

describe("Bridge routing hardening (review of per-profile console routing)", () => {
  describe("show-mode gate", () => {
    const cfg = (o: Partial<WingConfig> & Record<string, unknown> = {}): WingConfig =>
      WingConfigSchema.parse({ host: "10.0.0.1", showMode: true, bridgeEnabled: true, sync: { enabled: false, peerHost: "10.0.0.2" }, ...o });

    it("gates a B profile's criteria changing (it now takes other devices)", () => {
      const a = cfg({ bridgeProfiles: [profile({ id: "mon", match: { ip: "10.0.0.21" }, console: "B" })] });
      const b = cfg({ bridgeProfiles: [profile({ id: "mon", match: { ip: "10.0.0.22" }, console: "B" })] });
      expect(bridgeRoutingChangesNeedingConfirm(a, b).join("; ")).to.match(/"mon" now matches other devices/);
    });

    it("gates a more specific profile on the default console taking a device off B, and its removal", () => {
      const a = cfg({ bridgeProfiles: [profile({ id: "tabs", match: { model: "SM-X700" }, console: "B" })] });
      const b = cfg({ bridgeProfiles: [...a.bridgeProfiles, profile({ id: "one", match: { ip: "10.0.0.21", model: "SM-X700" }, console: "A" })] });
      expect(bridgeRoutingChangesNeedingConfirm(a, b)).to.not.deep.equal([]);
      expect(bridgeRoutingChangesNeedingConfirm(b, a)).to.not.deep.equal([]);
    });

    it("gates profiles being reordered while a device is routed to B", () => {
      const x = profile({ id: "x", match: { model: "SM-X700" }, console: "B" });
      const y = profile({ id: "y", match: { ip: "10.0.0.21" }, console: "A" });
      expect(bridgeRoutingChangesNeedingConfirm(cfg({ bridgeProfiles: [x, y] }), cfg({ bridgeProfiles: [y, x] })).join()).to.match(/reordered/);
    });

    it("gates console A's host changing while devices are routed to it", () => {
      expect(bridgeRoutingChangesNeedingConfirm(cfg(), cfg({ host: "10.0.0.99" })).join()).to.match(/console A moved/);
    });

    it("gates turning the bridge back on after its routing was changed while it was off; never gates turning it off", () => {
      const a = cfg({ bridgeProfiles: [profile({ id: "mon", match: { ip: "10.0.0.21" }, console: "B" })] });
      const off = cfg({ bridgeEnabled: false, bridgeProfiles: [profile({ id: "mon", match: { ip: "10.0.0.21" }, console: "A" })] });
      const on = cfg({ bridgeProfiles: off.bridgeProfiles });
      expect(bridgeRoutingChangesNeedingConfirm(a, off)).to.deep.equal([]);
      const reasons = bridgeRoutingChangesNeedingConfirm(off, on, { lastActive: routingViewOfConfig(a) });
      expect(reasons.join("; ")).to.match(/turned on.*"mon" console B -> A/);
      // Back on as it last ran: nothing moves.
      expect(bridgeRoutingChangesNeedingConfirm(off, cfg({ bridgeProfiles: a.bridgeProfiles }), { lastActive: routingViewOfConfig(a) })).to.deep.equal([]);
    });

    it("lists the connected clients a change moves", () => {
      const a = cfg({ bridgeProfiles: [profile({ id: "mon", match: { ip: "10.0.0.21" }, console: "B" })] });
      const b = cfg({ bridgeProfiles: [profile({ id: "mon", match: { ip: "10.0.0.22" }, console: "B" })] });
      const reasons = bridgeRoutingChangesNeedingConfirm(a, b, { movedClients: () => ["10.0.0.21: B -> A"] });
      expect(reasons[reasons.length - 1]).to.equal("connected now and moving: 10.0.0.21: B -> A");
    });

    it("leaves single-console profile edits alone (nobody changes console)", () => {
      const a = cfg({ bridgeProfiles: [profile({ id: "p", match: { ip: "10.0.0.21" } })] });
      const b = cfg({ bridgeProfiles: [profile({ id: "p", match: { ip: "10.0.0.22" } }), profile({ id: "q", match: { model: "iPad" } })] });
      expect(bridgeRoutingChangesNeedingConfirm(a, b)).to.deep.equal([]);
    });
  });

  describe("identity", () => {
    const realNow = Date.now;
    afterEach(() => {
      Date.now = realNow;
      restorePerf();
    });

    const settings = (profiles: BridgeProfile[]): BridgeSettings => ({
      enabled: false,
      osc: false,
      native: false,
      oscPort: 0,
      nativePort: 0,
      discovery: false,
      bindAddress: "",
      name: "",
      advertiseHost: "",
      serialMode: "derived",
      protectGlobal: false,
      safes: emptyBridgeSafes(),
      safesMode: "blacklist",
      safesScope: "mix",
      consoleHost: "10.0.0.1",
      consoleOscPort: 2223,
      consoleNativePort: 2222,
      consoleDiscoveryPort: 2222,
      defaultConsole: "A",
      peerHost: "10.0.0.2",
      profiles,
    });
    const macOnB = [profile({ id: "mon", match: { mac: "aa:bb:cc:00:00:01" }, console: "B" })];
    const bridgeWith = (arp: () => string): WingBridge => {
      const bridge = new WingBridge(new WingStateCache());
      (bridgeInternals(bridge) as unknown as { macResolver: MacResolver }).macResolver = new MacResolver(async () => arp());
      return bridge;
    };

    it("holds a device whose MAC decides its console while ARP knows nothing, then refuses it — never the default console", async () => {
      const bridge = bridgeWith(() => "");
      await bridge.configure(settings(macOnB));
      expect(bridge.decideRoute({ address: "10.0.0.21" }).kind).to.equal("identifying");
      await sleep(5);
      expect(bridge.decideRoute({ address: "10.0.0.21" }).kind).to.equal("identifying");
      expect(bridge.policyFor({ address: "10.0.0.21" })).to.equal(null);
      const t0 = realNow();
      Date.now = () => t0 + 6000;
      performance.now = () => realPerf() + 6000;
      const route = bridge.decideRoute({ address: "10.0.0.21" });
      expect(route.kind).to.equal("refused");
      expect(route).to.have.property("reason").that.matches(/MAC address unknown/);
      expect(bridge.policyFor({ address: "10.0.0.21" }, "A")).to.equal(null);
      await bridge.close();
    });

    it("keeps a known MAC when a refresh finds nothing: the tablet stays on B", async () => {
      let answer = "? (10.0.0.21) at aa:bb:cc:00:00:01 [ether] on eth0";
      const bridge = bridgeWith(() => answer);
      await bridge.configure(settings(macOnB));
      bridge.decideRoute({ address: "10.0.0.21" });
      await sleep(5);
      expect(bridge.decideRoute({ address: "10.0.0.21" })).to.deep.equal(routedTo("B", { kind: "profile", id: "mon" }));
      const t0 = realNow();
      Date.now = () => t0 + 61_000;
      performance.now = () => realPerf() + 61_000;
      answer = "? (10.0.0.21) at <incomplete> on eth0";
      bridge.decideRoute({ address: "10.0.0.21" });
      await sleep(5);
      expect(bridge.decideRoute({ address: "10.0.0.21" })).to.deep.equal(routedTo("B", { kind: "profile", id: "mon" }));
      expect(bridge.policyFor({ address: "10.0.0.21" }, "B")).to.not.equal(null);
      await bridge.close();
    });

    it("holds a device whose MAC aged from when it aged, then refuses it once ARP answers none 5 s on", async () => {
      let answer = "? (10.0.0.21) at aa:bb:cc:00:00:01 [ether] on eth0";
      const bridge = bridgeWith(() => answer);
      await bridge.configure(settings(macOnB));
      bridge.decideRoute({ address: "10.0.0.21" });
      await sleep(5);
      expect(bridge.decideRoute({ address: "10.0.0.21" })).to.deep.equal(routedTo("B", { kind: "profile", id: "mon" }));
      // The tablet leaves; its MAC ages 5 minutes after ARP last found it.
      answer = "? (10.0.0.21) at <incomplete> on eth0";
      const t0 = realNow();
      Date.now = () => t0 + 6 * 60_000;
      performance.now = () => realPerf() + 6 * 60_000;
      expect(bridge.decideRoute({ address: "10.0.0.21" }).kind).to.equal("identifying");
      await sleep(5);
      expect(bridge.decideRoute({ address: "10.0.0.21" }).kind, "held 5 s from when it aged").to.equal("identifying");
      Date.now = () => t0 + 6 * 60_000 + 6000;
      performance.now = () => realPerf() + 6 * 60_000 + 6000;
      const route = bridge.decideRoute({ address: "10.0.0.21" });
      expect(route.kind).to.equal("refused");
      await bridge.close();
    });

    it("ages a found MAC as far as the wall clock ran ahead of the monotonic one (a suspend): ARP asked again", async () => {
      let asked = 0;
      const bridge = bridgeWith(() => {
        asked++;
        return "? (10.0.0.21) at aa:bb:cc:00:00:01 [ether] on eth0";
      });
      await bridge.configure(settings(macOnB));
      bridge.decideRoute({ address: "10.0.0.21" });
      await sleep(5);
      expect(asked).to.equal(1);
      const t0 = realNow();
      Date.now = () => t0 + 61_000;
      bridge.decideRoute({ address: "10.0.0.21" });
      await sleep(5);
      expect(asked).to.equal(2);
      expect(bridge.decideRoute({ address: "10.0.0.21" })).to.deep.equal(routedTo("B", { kind: "profile", id: "mon" }));
      await bridge.close();
    });

    it("a wall clock set back an hour does not delay the minute's refresh: 2 minutes on (monotonic), another device's MAC at the IP is found", async () => {
      let answer = "? (10.0.0.21) at aa:bb:cc:00:00:01 [ether] on eth0";
      let asked = 0;
      const bridge = bridgeWith(() => {
        asked++;
        return answer;
      });
      await bridge.configure(settings(macOnB));
      bridge.decideRoute({ address: "10.0.0.21" });
      await sleep(5);
      expect(bridge.decideRoute({ address: "10.0.0.21" })).to.deep.equal(routedTo("B", { kind: "profile", id: "mon" }));
      answer = "? (10.0.0.21) at de:ad:be:ef:00:21 [ether] on eth0";
      const t0 = realNow();
      Date.now = () => t0 - 3_600_000;
      bridge.decideRoute({ address: "10.0.0.21" });
      await sleep(5);
      expect(asked, "within the minute (monotonic): not looked up again").to.equal(1);
      performance.now = () => realPerf() + 2 * 60_000;
      bridge.decideRoute({ address: "10.0.0.21" });
      await sleep(5);
      expect(asked).to.equal(2);
      expect(bridge.decideRoute({ address: "10.0.0.21" })).to.not.deep.equal(routedTo("B", { kind: "profile", id: "mon" }));
      expect(bridge.policyFor({ address: "10.0.0.21" }, "B")).to.equal(null);
      await bridge.close();
    });

    it("a wall clock set back an hour keeps no profile's MAC on an IP another device took: 10 minutes on (monotonic), looked up again and not that profile's", async () => {
      let answer = "? (10.0.0.21) at aa:bb:cc:00:00:01 [ether] on eth0";
      let asked = 0;
      const bridge = bridgeWith(() => {
        asked++;
        return answer;
      });
      await bridge.configure(settings(macOnB));
      bridge.decideRoute({ address: "10.0.0.21" });
      await sleep(5);
      expect(bridge.decideRoute({ address: "10.0.0.21" })).to.deep.equal(routedTo("B", { kind: "profile", id: "mon" }));
      expect(asked).to.equal(1);
      // DHCP gives the address to another device; the wall clock is set back an hour meanwhile.
      answer = "? (10.0.0.21) at de:ad:be:ef:00:21 [ether] on eth0";
      const t0 = realNow();
      Date.now = () => t0 - 3_600_000;
      bridge.decideRoute({ address: "10.0.0.21" });
      await sleep(5);
      expect(asked, "a minute has not passed on the monotonic clock").to.equal(1);
      performance.now = () => realPerf() + 10 * 60_000;
      bridge.decideRoute({ address: "10.0.0.21" });
      await sleep(5);
      expect(asked).to.equal(2);
      const route = bridge.decideRoute({ address: "10.0.0.21" });
      expect(route).to.not.deep.equal(routedTo("B", { kind: "profile", id: "mon" }));
      expect(bridge.policyFor({ address: "10.0.0.21" }, "B")).to.equal(null);
      expect(bridge.isKnownDevice({ address: "10.0.0.21" })).to.equal(false);
      await bridge.close();
    });

    it("with one console, routes at once while identifying (only writes wait) and uses the global safes when the MAC is unknown", async () => {
      const bridge = bridgeWith(() => "");
      await bridge.configure(settings([profile({ id: "mine", match: { mac: "aa:bb:cc:00:00:01" } })]));
      expect(bridge.decideRoute({ address: "10.0.0.21" })).to.deep.equal(routedTo("A", POLICY_PENDING));
      expect(bridge.policyFor({ address: "10.0.0.21" })).to.equal(null);
      await sleep(5);
      expect(bridge.decideRoute({ address: "10.0.0.21" })).to.deep.equal(routedTo("A", POLICY_GLOBAL));
      await bridge.close();
    });

    it("re-checks every connected client's route when an identity changes", async () => {
      const bridge = bridgeWith(() => "? (10.0.0.21) at aa:bb:cc:00:00:01 [ether] on eth0");
      await bridge.configure(settings(macOnB));
      let rechecks = 0;
      const fake = { recheckRoutes: () => (rechecks += 1), close: async () => undefined, stop: async () => undefined, getStatus: () => ({ sessions: [] }) };
      Object.assign(bridgeInternals(bridge) as unknown as Record<string, unknown>, { osc: fake, native: fake });
      bridge.decideRoute({ address: "10.0.0.21" });
      await sleep(5);
      expect(rechecks).to.equal(2);
      Object.assign(bridgeInternals(bridge) as unknown as Record<string, unknown>, { osc: null, native: null });
      await bridge.close();
    });
  });

  describe("OSC re-routing", () => {
    async function udp(): Promise<{ sock: dgram.Socket; port: number; got: string[] }> {
      const sock = dgram.createSocket("udp4");
      await new Promise<void>((resolve) => sock.bind(0, "127.0.0.1", () => resolve()));
      const got: string[] = [];
      sock.on("message", (b) => {
        try {
          got.push(osc.readMessage(b, { metadata: true }).address);
        } catch {
          got.push("?");
        }
      });
      return { sock, port: (sock.address() as { port: number }).port, got };
    }
    const msg = (address: string, args: OscArgument[] = []) => Buffer.from(osc.writeMessage({ address, args }, { metadata: true }));

    it("stops pushing console A's values to an app the moment its route moves to B", async () => {
      const A = await udp();
      const B = await udp();
      const app = await udp();
      let route: TransportRoute = routedTo("A");
      const bridge = new WingBridgeOsc({
        port: 0,
        bindAddress: "127.0.0.1",
        consoleHost: "127.0.0.1",
        consolePort: A.port,
        peer: { host: "127.0.0.1", port: B.port },
        routeFor: () => route,
        getPolicy: () => emptyPolicy,
      });
      await bridge.start();
      try {
        app.sock.send(msg("/*s"), bridge.port, "127.0.0.1");
        await waitFor(() => bridge.getClients().length === 1, 1000, "subscribed");
        route = routedTo("B");
        bridge.recheckRoutes();
        expect(bridge.getClients()[0].console).to.equal("B");
        bridge.handleConsolePush("/ch/1/$fdr", [{ type: "f", value: -3 }], "A");
        bridge.handleConsolePush("/ch/1/$fdr", [{ type: "f", value: -5 }], "B");
        await sleep(50);
        expect(app.got).to.deep.equal(["/ch/1/$fdr"]);
      } finally {
        await bridge.close();
        for (const s of [A, B, app]) {
          s.sock.close();
        }
      }
    });

    it("while an app is identified again, it hears no console and its refused write reads nothing back upstream", async () => {
      const A = await udp();
      const B = await udp();
      const app = await udp();
      let route: TransportRoute = routedTo("A");
      const bridge = new WingBridgeOsc({
        port: 0,
        bindAddress: "127.0.0.1",
        consoleHost: "127.0.0.1",
        consolePort: A.port,
        peer: { host: "127.0.0.1", port: B.port },
        snapBackDelayMs: 10,
        routeFor: () => route,
        getPolicy: () => null,
      });
      await bridge.start();
      try {
        app.sock.send(msg("/*s"), bridge.port, "127.0.0.1");
        await waitFor(() => bridge.getClients().length === 1, 1000, "subscribed");
        route = ROUTE_IDENTIFYING;
        app.sock.send(msg("/ch/1/fdr", [{ type: "f", value: 0 }]), bridge.port, "127.0.0.1");
        await sleep(80);
        bridge.handleConsolePush("/ch/2/$fdr", [{ type: "f", value: -3 }], "A");
        await sleep(50);
        expect(A.got).to.deep.equal([]);
        expect(app.got).to.not.include("/ch/2/$fdr");
        expect(bridge.getClients()[0].console).to.equal(null);
      } finally {
        await bridge.close();
        for (const s of [A, B, app]) {
          s.sock.close();
        }
      }
    });
  });

  describe("native lanes", () => {
    const hasPython = spawnSync("python3", ["-c", "pass"]).status === 0;
    // A listener whose accept queue is full: SYNs to it are dropped, as with a console unplugged or
    // powered off, until `hold` seconds pass; then it reports what it receives.
    const BLACKHOLE = `
import socket, sys, time
s = socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
s.bind(("127.0.0.1", 0)); s.listen(0)
port = s.getsockname()[1]
fill = []
for i in range(3):
    c = socket.socket(); c.setblocking(False)
    try: c.connect(("127.0.0.1", port))
    except BlockingIOError: pass
    fill.append(c)
print(port, flush=True)
time.sleep(float(sys.argv[1]))
for c in fill: c.close()
s.settimeout(0.2)
while True:
    try: conn, addr = s.accept()
    except socket.timeout: continue
    conn.settimeout(1.0)
    data = b""
    try:
        while True:
            d = conn.recv(65536)
            if not d: break
            data += d
    except Exception: pass
    if data: print("GOT %d bytes" % len(data), flush=True)
`;

    it("refuses a tablet whose console B does not answer within 2.5 s, and never sends its writes late", async function () {
      if (!hasPython) {
        this.skip();
      }
      this.timeout(20_000);
      const py = spawn("python3", ["-I", "-c", BLACKHOLE, "4"]);
      let out = "";
      py.stdout.on("data", (d: Buffer) => (out += d.toString()));
      let portA = 0;
      let portB = 0;
      const mockA = new WingNativeMock();
      const proxy = new WingNativeProxy({
        consoleHost: () => "127.0.0.1",
        consolePort: () => portA,
        peerEndpoint: () => ({ host: "127.0.0.1", port: portB }),
        listenPort: 0,
        bindAddress: "127.0.0.1",
        safety: { hasSafes: () => false, policyFor: () => emptyPolicy, walkTargets: () => [], routeFor: () => routedTo("B") },
      });
      let tablet: NativeTestClient | null = null;
      try {
        await waitFor(() => out.includes("\n"), 5000, "black hole listening");
        portB = Number(out.trim().split("\n")[0]);
        ({ port: portA } = await mockA.start());
        await proxy.start();
        tablet = await new NativeTestClient().connect(proxy.port, "127.0.0.1");
        const fdr = mockA.idOf("ch/2/fdr");
        const started = Date.now();
        for (let i = 0; i < 4 && !tablet.closed; i += 1) {
          tablet.send(encodeNodeId(fdr), encodeFloat(-10 - i));
          await sleep(500);
        }
        await waitFor(() => tablet?.closed === true, 3500, "tablet refused");
        expect(Date.now() - started).to.be.below(3600);
        expect(proxy.blocked.some((b) => b.session && /cannot reach console B/.test(b.reason))).to.equal(true);
        expect(proxy.getStatus().consoles.B.upstream).to.equal("disconnected");
        expect(proxy.getStatus().sessions).to.deep.equal([]);
        // B comes back: nothing of what the tablet wrote reaches it.
        await sleep(4000 - (Date.now() - started) + 1500);
        expect(out).to.not.match(/GOT/);
      } finally {
        tablet?.close();
        await proxy.stop();
        await mockA.stop();
        py.kill();
      }
    });

    it("forgets console B's node map when B moved while its lane was idle", async () => {
      const A = new WingNativeMock();
      const B1 = new WingNativeMock();
      const B2 = new WingNativeMock();
      const { port: pa } = await A.start();
      const { port: p1 } = await B1.start();
      const { port: p2 } = await B2.start();
      // The other desk numbers channel 1's nodes differently (another model or firmware, A15).
      B2.renumberSubtree("ch/1");
      let peer = { host: "127.0.0.1", port: p1 };
      const pol = { profile: null, empty: false, refusalFor: (p: string) => (/^\/ch\/1\//.test(p) ? "protected" : null), allowsUnmapped: true, walkPatterns: () => ["/ch/1/**"] } as unknown as ClientPolicy;
      const proxy = new WingNativeProxy({
        consoleHost: () => "127.0.0.1",
        consolePort: () => pa,
        peerEndpoint: () => peer,
        listenPort: 0,
        bindAddress: "127.0.0.1",
        safety: { hasSafes: () => true, policyFor: () => pol, walkTargets: () => ["/ch/1/**"], routeFor: () => routedTo("B") },
        timing: { readbackDelayMs: 20, snapbackDelayMs: 20, upstreamLingerMs: 50 },
      });
      await proxy.start();
      try {
        let t = await new NativeTestClient().connect(proxy.port, "127.0.0.1");
        await waitFor(() => proxy.getStatus().consoles.B.map.state === "ready", 3000, "mapped");
        t.close();
        await waitFor(() => proxy.getStatus().consoles.B.upstream === "disconnected", 2000, "lingered out");
        peer = { host: "127.0.0.1", port: p2 };
        proxy.recheckRoutes();
        expect(proxy.getStatus().consoles.B.map.nodes).to.equal(0);
        t = await new NativeTestClient().connect(proxy.port, "127.0.0.1");
        await waitFor(() => proxy.getStatus().consoles.B.map.state === "ready" && proxy.getStatus().consoles.B.upstream === "connected", 3000, "mapped again");
        await sleep(100);
        t.send(encodeNodeId(B2.idOf("ch/1/fdr")), encodeFloat(-3));
        await waitFor(() => proxy.blocked.length > 0, 2000, "refused");
        expect(B2.get("ch/1/fdr")).to.equal(-144);
        t.close();
      } finally {
        await proxy.stop();
        for (const m of [A, B1, B2]) {
          await m.stop();
        }
      }
    });

    it("caps the connections one address may hold, so it cannot lock the other tablets out", async () => {
      const mockA = new WingNativeMock();
      const { port: pa } = await mockA.start();
      const proxy = new WingNativeProxy({
        consoleHost: () => "127.0.0.1",
        consolePort: () => pa,
        listenPort: 0,
        bindAddress: "127.0.0.1",
        safety: { hasSafes: () => false, policyFor: () => emptyPolicy, walkTargets: () => [] },
      });
      await proxy.start();
      const clients: NativeTestClient[] = [];
      try {
        for (let i = 0; i < MAX_SESSIONS_PER_ADDRESS + 1; i += 1) {
          clients.push(await new NativeTestClient().connect(proxy.port, "127.0.0.1", "127.0.0.3"));
        }
        await waitFor(() => clients.filter((c) => c.closed).length === 1, 2000, "one over the cap let go");
        // The one let go may be closed while still being sniffed (the handshake cap is per address too).
        await waitFor(() => proxy.getStatus().sessions.length === MAX_SESSIONS_PER_ADDRESS, 2000, "the others served");
        const other = await new NativeTestClient().connect(proxy.port, "127.0.0.1", "127.0.0.4");
        clients.push(other);
        await waitFor(() => proxy.getStatus().sessions.length === MAX_SESSIONS_PER_ADDRESS + 1, 2000, "another address served");
        expect(other.closed).to.equal(false);
      } finally {
        for (const c of clients) {
          c.close();
        }
        await proxy.stop();
        await mockA.stop();
      }
    });
  });

  describe("console B's input patches", () => {
    const settings = (): BridgeSettings =>
      ({
        // On (with no listener): B's patches are read again only while the bridge is on.
        enabled: true,
        osc: false,
        native: false,
        oscPort: 0,
        nativePort: 0,
        discovery: false,
        bindAddress: "",
        name: "",
        advertiseHost: "",
        serialMode: "derived",
        protectGlobal: false,
        safes: { ...emptyBridgeSafes(), ch: [1] },
        safesMode: "blacklist",
        safesScope: "mix",
        consoleHost: "10.0.0.1",
        consoleOscPort: 2223,
        consoleNativePort: 2222,
        consoleDiscoveryPort: 2222,
        defaultConsole: "A",
        peerHost: "10.0.0.2",
        profiles: [profile({ id: "mon", match: { ip: "10.0.0.21" }, console: "B" })],
      }) as BridgeSettings;

    const fakeClient = (get: (path: string) => Promise<unknown>) =>
      Object.assign(new EventEmitter(), { get, getLastActivityAt: () => null, subscribe: () => Object.assign(new EventEmitter(), { close() {} }) }) as never;

    const leaf = (path: string) => ({ kind: "leaf", value: path.endsWith("/grp") ? "A" : path.endsWith("altgrp") ? "OFF" : 7 });

    it("reads them again, backing off, until B answers (B booted after the server)", async function () {
      this.timeout(5000);
      let up = false;
      let gets = 0;
      const bridge = new WingBridge(new WingStateCache());
      await bridge.configure(settings());
      bridge.attachPeerClient(
        fakeClient(async (path) => {
          gets += 1;
          if (!up) {
            throw new Error("timeout");
          }
          return leaf(path);
        }),
      );
      try {
        await sleep(50);
        expect(bridge.getStatus().consoles.B.safesState).to.equal("resolving");
        up = true;
        const before = gets;
        await waitFor(() => bridge.getStatus().consoles.B.safesState === "ready", 1500, "B's patches read again");
        expect(gets).to.be.above(before);
        expect(bridge.policyFor({ address: "10.0.0.21" }, "B")?.refusalFor("/io/in/B/5/g")).to.equal(null);
      } finally {
        await bridge.close();
      }
    });

    it("drops a read still running when console B's client goes away", async () => {
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const bridge = new WingBridge(new WingStateCache());
      await bridge.configure(settings());
      bridge.attachPeerClient(
        fakeClient(async (path) => {
          // The last leaf of the patch is still being read when the client goes.
          if (path.endsWith("/altin")) {
            await gate;
          }
          return leaf(path);
        }),
      );
      try {
        await sleep(10);
        bridge.attachPeerClient(null);
        release();
        await sleep(20);
        expect(bridge.getStatus().consoles.B.safesState).to.equal("resolving");
      } finally {
        await bridge.close();
      }
    });
  });
});
