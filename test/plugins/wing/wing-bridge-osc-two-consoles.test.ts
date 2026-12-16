// The OSC side of the bridge serving two consoles: each app routed to A or B, its reads, writes,
// snap-backs and subscription pushes kept on that console, its writes judged on that console's
// policy, and an app routed to a console that is not configured refused rather than served by
// the other one.

import { expect } from "chai";
import osc from "osc";
import type { OscArgument, OscMessage, UDPPort } from "osc";
import { WingBridgeOsc, type BridgeBlockedWrite, type OscConsoleId } from "../../../src/plugins/wing/wing-bridge-osc.js";
import { ROUTE_IDENTIFYING, routedTo, type TransportRoute } from "../../../src/plugins/wing/wing-bridge-route.js";
import { buildSafeRules, policyFromRules } from "../../../src/plugins/wing/wing-bridge-safes.js";
import { emptyBridgeSafes } from "../../../src/plugins/wing/wing-config.js";
import { WingOscClient, type WingSubscriptionHandle } from "../../../src/plugins/wing/wing-osc-client.js";
import { WingMockServer } from "./wing-mock-server.js";

interface Received {
  address: string;
  args: OscArgument[];
}

class TestApp {
  readonly received: Received[] = [];
  private port: UDPPort | null = null;

  async open(): Promise<number> {
    const port = new osc.UDPPort({ localAddress: "127.0.0.1", localPort: 0, metadata: true });
    await new Promise<void>((resolve, reject) => {
      port.once("ready", () => resolve());
      port.once("error", reject);
      port.open();
    });
    port.on("message", (message: OscMessage) => {
      this.received.push({ address: message.address, args: Array.isArray(message.args) ? (message.args as OscArgument[]) : [] });
    });
    this.port = port;
    return this.localPort;
  }

  get localPort(): number {
    return this.port?.socket?.address().port ?? 0;
  }

  send(bridgePort: number, address: string, args: OscArgument[] = []): void {
    this.port?.send({ address, args }, "127.0.0.1", bridgePort);
  }

  async waitFor(predicate: (msg: Received) => boolean, timeoutMs = 1500): Promise<Received> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = this.received.find(predicate);
      if (found) {
        return found;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`timed out; received: ${JSON.stringify(this.received.map((r) => r.address))}`);
  }

  close(): void {
    this.port?.close();
    this.port = null;
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("WingBridgeOsc with two consoles (apps routed to A or B)", () => {
  let mockA: WingMockServer;
  let mockB: WingMockServer;
  let portA: number;
  let portB: number;
  let clientA: WingOscClient;
  let clientB: WingOscClient;
  let subs: WingSubscriptionHandle[];
  let bridge: WingBridgeOsc;
  let blocked: BridgeBlockedWrite[];
  let appA: TestApp;
  let appB: TestApp;
  /** Routes by the app's reply port; apps not listed go to A. */
  let routes: Map<number, TransportRoute>;
  /** Consoles on which channel 1 is safe. */
  let safeOn: Set<OscConsoleId>;

  async function startBridge(peer: { host: string; port: number } | null): Promise<void> {
    bridge = new WingBridgeOsc({
      port: 0,
      bindAddress: "127.0.0.1",
      consoleHost: "127.0.0.1",
      consolePort: portA,
      peer,
      routeFor: (client) => routes.get(client.port) ?? routedTo("A"),
      getPolicy: (_client, console) =>
        policyFromRules(buildSafeRules(safeOn.has(console) ? { ...emptyBridgeSafes(), ch: [1] } : emptyBridgeSafes(), () => ({ main: null, alt: null }))),
      onBlocked: (b) => blocked.push(b),
      snapBackDelayMs: 20,
    });
    await bridge.start();
  }

  beforeEach(async () => {
    mockA = new WingMockServer({ applyPlainSets: true });
    mockB = new WingMockServer({ applyPlainSets: true });
    ({ oscPort: portA } = await mockA.start());
    ({ oscPort: portB } = await mockB.start());
    // Same strips, different data on B.
    mockB.setParam("/ch/2/name", "B-Snare");
    mockB.setParam("/ch/1/fdr", -20);
    clientA = new WingOscClient({ host: "127.0.0.1", port: portA, subscriptionMode: "/*s", subscriptionRenewalIntervalMs: 500 });
    clientB = new WingOscClient({ host: "127.0.0.1", port: portB, subscriptionMode: "/*s", subscriptionRenewalIntervalMs: 500 });
    await clientA.connect();
    await clientB.connect();
    subs = [clientA.subscribe(), clientB.subscribe()];
    blocked = [];
    safeOn = new Set();
    appA = new TestApp();
    appB = new TestApp();
    await appA.open();
    const bPort = await appB.open();
    routes = new Map([[bPort, routedTo("B")]]);
  });

  afterEach(async () => {
    appA.close();
    appB.close();
    await bridge?.close();
    for (const sub of subs) {
      sub.close();
    }
    await clientA.close();
    await clientB.close();
    await mockA.stop();
    await mockB.stop();
  });

  function wirePushes(): void {
    clientA.on("push", (msg: { address: string; args: OscArgument[] }) => bridge.handleConsolePush(msg.address, msg.args, "A"));
    clientB.on("push", (msg: { address: string; args: OscArgument[] }) => bridge.handleConsolePush(msg.address, msg.args, "B"));
  }

  it("answers each app from its own console and lands its writes there only", async () => {
    await startBridge({ host: "127.0.0.1", port: portB });
    appA.send(bridge.port, "/ch/2/name");
    appB.send(bridge.port, "/ch/2/name");
    expect((await appA.waitFor((m) => m.address === "/ch/2/name")).args[0]?.value).to.equal("Snare");
    expect((await appB.waitFor((m) => m.address === "/ch/2/name")).args[0]?.value).to.equal("B-Snare");
    appA.send(bridge.port, "/ch/3/fdr", [{ type: "f", value: -3 }]);
    appB.send(bridge.port, "/ch/4/fdr", [{ type: "f", value: -4 }]);
    await sleep(100);
    expect(mockA.getParam("/ch/3/fdr")).to.equal(-3);
    expect(mockB.getParam("/ch/3/fdr")).to.not.equal(-3);
    expect(mockB.getParam("/ch/4/fdr")).to.equal(-4);
    expect(mockA.getParam("/ch/4/fdr")).to.not.equal(-4);
    const clients = bridge.getClients();
    expect(clients.find((c) => c.port === appB.localPort)).to.deep.include({ console: "B", routeError: null });
    expect(clients.find((c) => c.port === appA.localPort)).to.deep.include({ console: "A" });
    expect(bridge.getStats().consoles).to.deep.include({ B: { configured: true, endpoint: `127.0.0.1:${portB}`, clients: 1, upstreamSockets: 1 } });
  });

  it("fans each console's pushes out to its own subscribers only", async () => {
    await startBridge({ host: "127.0.0.1", port: portB });
    wirePushes();
    appA.send(bridge.port, "/*s");
    appB.send(bridge.port, "/*s");
    await sleep(80);
    mockB.setParam("/ch/5/fdr", -15);
    mockA.setParam("/ch/6/fdr", -16);
    await appB.waitFor((m) => m.address === "/ch/5/$fdr");
    await appA.waitFor((m) => m.address === "/ch/6/$fdr");
    await sleep(80);
    expect(appA.received.some((m) => m.address === "/ch/5/$fdr")).to.equal(false);
    expect(appB.received.some((m) => m.address === "/ch/6/$fdr")).to.equal(false);
  });

  it("judges writes on the safes of the app's console and snaps back from that console", async () => {
    safeOn.add("B");
    await startBridge({ host: "127.0.0.1", port: portB });
    appA.send(bridge.port, "/ch/1/fdr", [{ type: "f", value: -1 }]);
    appB.send(bridge.port, "/ch/1/fdr", [{ type: "f", value: -2 }]);
    const snap = await appB.waitFor((m) => m.address === "/ch/1/fdr");
    expect(snap.args[2]?.value).to.equal(-20);
    expect(mockA.getParam("/ch/1/fdr")).to.equal(-1);
    expect(mockB.getParam("/ch/1/fdr")).to.equal(-20);
    expect(blocked).to.have.length(1);
    expect(blocked[0]).to.deep.include({ console: "B", path: "/ch/1/fdr", reason: "ch 1" });
  });

  it("refuses an app routed to console B while B is not configured, and sends nothing of it to A", async () => {
    await startBridge(null);
    appB.send(bridge.port, "/ch/2/name");
    appB.send(bridge.port, "/ch/3/fdr", [{ type: "f", value: -9 }]);
    await sleep(150);
    expect(appB.received).to.deep.equal([]);
    expect(mockA.getParam("/ch/3/fdr")).to.not.equal(-9);
    expect(blocked).to.have.length(1);
    expect(blocked[0]).to.deep.include({ console: null, path: "/ch/3/fdr" });
    expect(blocked[0].reason).to.match(/console B, which is not configured/);
    expect(bridge.getClients().find((c) => c.port === appB.localPort)).to.deep.include({ console: null });
    expect(bridge.getClients().find((c) => c.port === appB.localPort)?.routeError).to.match(/not configured/);
    expect(bridge.getStats().upstreamSockets).to.equal(0);
  });

  it("holds an app's traffic while it is being identified", async () => {
    routes.set(appB.localPort, ROUTE_IDENTIFYING);
    await startBridge({ host: "127.0.0.1", port: portB });
    appB.send(bridge.port, "/ch/2/name");
    appB.send(bridge.port, "/ch/3/fdr", [{ type: "f", value: -9 }]);
    await sleep(120);
    expect(appB.received).to.deep.equal([]);
    expect(mockA.getParam("/ch/3/fdr")).to.not.equal(-9);
    expect(mockB.getParam("/ch/3/fdr")).to.not.equal(-9);
    expect(blocked[0]?.reason).to.equal("identifying the device");
  });

  it("re-points an app whose route changed: answered by its new console, no longer pushed the old one's", async () => {
    await startBridge({ host: "127.0.0.1", port: portB });
    wirePushes();
    appB.send(bridge.port, "/*s");
    appB.send(bridge.port, "/ch/2/name");
    await appB.waitFor((m) => m.address === "/ch/2/name" && m.args[0]?.value === "B-Snare");
    routes.set(appB.localPort, routedTo("A"));
    appB.received.length = 0;
    appB.send(bridge.port, "/ch/2/name");
    expect((await appB.waitFor((m) => m.address === "/ch/2/name")).args[0]?.value).to.equal("Snare");
    mockB.setParam("/ch/7/fdr", -17);
    mockA.setParam("/ch/8/fdr", -18);
    await appB.waitFor((m) => m.address === "/ch/8/$fdr");
    await sleep(80);
    expect(appB.received.some((m) => m.address === "/ch/7/$fdr")).to.equal(false);
    expect(bridge.getClients().find((c) => c.port === appB.localPort)).to.deep.include({ console: "A" });
  });

  it("refuses an app on B once B is no longer configured", async () => {
    await startBridge({ host: "127.0.0.1", port: portB });
    appB.send(bridge.port, "/ch/2/name");
    await appB.waitFor((m) => m.address === "/ch/2/name");
    await bridge.setPeer(null);
    appB.send(bridge.port, "/ch/3/fdr", [{ type: "f", value: -9 }]);
    await sleep(100);
    expect(mockA.getParam("/ch/3/fdr")).to.not.equal(-9);
    expect(mockB.getParam("/ch/3/fdr")).to.not.equal(-9);
    expect(blocked[0]?.reason).to.match(/not configured/);
  });

  it("keeps the sources of the last peer when an earlier peer's name resolves after it", async () => {
    await startBridge(null);
    const sourcesOfB = () => (bridge as unknown as { consoleSources: Record<OscConsoleId, Set<string> | null> }).consoleSources.B;
    // "localhost" goes through a DNS lookup; an IP literal answers at once, so the first call ends last.
    const slow = bridge.setPeer({ host: "localhost", port: portB });
    const fast = bridge.setPeer({ host: "127.0.0.2", port: portB });
    await Promise.all([slow, fast]);
    expect([...(sourcesOfB() ?? [])]).to.deep.equal(["127.0.0.2"]);
  });
});
