// The whole bridge with two consoles: device profiles route each tablet or OSC app to console A or
// B, both protocols stay on that console, safes are resolved from each console's own patch, and a
// device routed to a console that is missing is refused (never served by the other one).

import { expect } from "chai";
import osc from "osc";
import type { OscArgument, OscMessage, UDPPort } from "osc";
import { WingBridge, type BridgeSettings } from "../../../src/plugins/wing/wing-bridge.js";
import { BridgeProfileSchema, emptyBridgeSafes, type BridgeProfile } from "../../../src/plugins/wing/wing-config.js";
import { encodeFloat, encodeNodeId, TOKEN_DATA_REQUEST } from "../../../src/plugins/wing/wing-native-codec.js";
import { WingOscClient } from "../../../src/plugins/wing/wing-osc-client.js";
import { WingStateCache } from "../../../src/plugins/wing/wing-state-cache.js";
import { WingMockServer } from "./wing-mock-server.js";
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

/** An OSC app on a given loopback address (127.0.0.2 stands for the monitor engineer's tablet). */
class App {
  readonly received: { address: string; args: OscArgument[] }[] = [];
  private port: UDPPort | null = null;

  async open(localAddress: string): Promise<this> {
    const port = new osc.UDPPort({ localAddress, localPort: 0, metadata: true });
    await new Promise<void>((resolve, reject) => {
      port.once("ready", () => resolve());
      port.once("error", reject);
      port.open();
    });
    port.on("message", (m: OscMessage) => this.received.push({ address: m.address, args: Array.isArray(m.args) ? (m.args as OscArgument[]) : [] }));
    this.port = port;
    return this;
  }

  send(bridgePort: number, address: string, args: OscArgument[] = []): void {
    this.port?.send({ address, args }, "127.0.0.1", bridgePort);
  }

  async reply(address: string): Promise<OscArgument[]> {
    await waitFor(() => this.received.some((m) => m.address === address), 1500, `reply on ${address}`);
    return this.received.find((m) => m.address === address)?.args ?? [];
  }

  close(): void {
    this.port?.close();
  }
}

const monitorProfile = (console: "A" | "B" = "B"): BridgeProfile =>
  BridgeProfileSchema.parse({ id: "mon", name: "Monitors", match: { ip: "127.0.0.2" }, mode: "safes", console });

describe("WingBridge with two consoles (devices routed per profile)", () => {
  let nativeA: WingNativeMock;
  let nativeB: WingNativeMock;
  let oscA: WingMockServer;
  let oscB: WingMockServer;
  let clientA: WingOscClient;
  let clientB: WingOscClient;
  let bridge: WingBridge;
  let settings: BridgeSettings;
  const tablets: NativeTestClient[] = [];
  const apps: App[] = [];

  beforeEach(async () => {
    nativeA = new WingNativeMock();
    nativeB = new WingNativeMock();
    const { port: nativePortA } = await nativeA.start();
    const { port: nativePortB } = await nativeB.start();
    nativeB.node("ch/2/fdr").value = -5;
    oscA = new WingMockServer({ applyPlainSets: true });
    oscB = new WingMockServer({ applyPlainSets: true });
    // Channel 1 is patched from A3 on console A, from A7 on console B.
    for (const [mock, input] of [
      [oscA, 3],
      [oscB, 7],
    ] as const) {
      mock.defineLeaf("/ch/1/in/conn/grp", "s", "A");
      mock.defineLeaf("/ch/1/in/conn/in", "i", input);
      mock.defineLeaf("/ch/1/in/conn/altgrp", "s", "OFF");
      mock.defineLeaf("/ch/1/in/conn/altin", "i", 1);
      for (const n of [3, 7]) {
        mock.defineLeaf(`/io/in/A/${n}/g`, "f", 10);
      }
    }
    oscB.setParam("/ch/2/name", "B-Snare");
    const { oscPort: oscPortA } = await oscA.start();
    const { oscPort: oscPortB } = await oscB.start();
    clientA = new WingOscClient({ host: "127.0.0.1", port: oscPortA, subscriptionMode: "/*s" });
    clientB = new WingOscClient({ host: "127.0.0.1", port: oscPortB, subscriptionMode: "/*s" });
    await clientA.connect();
    await clientB.connect();
    bridge = new WingBridge(new WingStateCache());
    settings = {
      enabled: true,
      osc: true,
      native: true,
      oscPort: 0,
      nativePort: 0,
      discovery: false,
      bindAddress: "127.0.0.1",
      name: "",
      advertiseHost: "",
      serialMode: "derived",
      protectGlobal: false,
      safes: emptyBridgeSafes(),
      safesMode: "blacklist",
      safesScope: "mix",
      profiles: [monitorProfile()],
      consoleHost: "127.0.0.1",
      consoleOscPort: oscPortA,
      consoleNativePort: nativePortA,
      consoleDiscoveryPort: 0,
      defaultConsole: "A",
      peerHost: "127.0.0.1",
      peerOscPort: oscPortB,
      peerNativePort: nativePortB,
    };
    bridge.attachClient(clientA);
    bridge.attachPeerClient(clientB);
    await bridge.configure(settings);
  });

  afterEach(async () => {
    for (const t of tablets.splice(0)) {
      t.close();
    }
    for (const a of apps.splice(0)) {
      a.close();
    }
    await bridge.close();
    await clientA.close();
    await clientB.close();
    await nativeA.stop();
    await nativeB.stop();
    await oscA.stop();
    await oscB.stop();
  });

  async function tablet(from: string): Promise<NativeTestClient> {
    const port = bridge.getStatus().native.proxy?.listenPort;
    if (!port) {
      throw new Error("native proxy not listening");
    }
    const t = await new NativeTestClient().connect(port, "127.0.0.1", from);
    tablets.push(t);
    return t;
  }

  async function app(from: string): Promise<App> {
    const a = await new App().open(from);
    apps.push(a);
    return a;
  }

  const oscPort = () => bridge.getStatus().osc?.port ?? 0;

  it("serves the monitor tablet from console B and the others from A, over both protocols", async () => {
    const foh = await tablet("127.0.0.1");
    const mon = await tablet("127.0.0.2");
    const fdr = nativeA.idOf("ch/2/fdr");
    foh.send(encodeNodeId(fdr), [TOKEN_DATA_REQUEST]);
    mon.send(encodeNodeId(fdr), [TOKEN_DATA_REQUEST]);
    await waitFor(() => foh.count("end") >= 1 && mon.count("end") >= 1, 2000, "answered");
    expect(foh.valuesFor(fdr)).to.deep.equal([-144]);
    expect(mon.valuesFor(fdr)).to.deep.equal([-5]);

    const fohApp = await app("127.0.0.1");
    const monApp = await app("127.0.0.2");
    fohApp.send(oscPort(), "/ch/2/name");
    monApp.send(oscPort(), "/ch/2/name");
    expect((await fohApp.reply("/ch/2/name"))[0]?.value).to.equal("Snare");
    expect((await monApp.reply("/ch/2/name"))[0]?.value).to.equal("B-Snare");

    const status = bridge.getStatus();
    const byKey = new Map(status.clients.map((c) => [`${c.transport}:${c.address}`, c]));
    expect(byKey.get("native:127.0.0.2")).to.deep.include({ console: "B" });
    expect(byKey.get("native:127.0.0.2")?.identity).to.deep.include({ profile: "mon" });
    expect(byKey.get("native:127.0.0.1")).to.deep.include({ console: "A" });
    expect(byKey.get("osc:127.0.0.2")).to.deep.include({ console: "B" });
    expect(byKey.get("osc:127.0.0.1")).to.deep.include({ console: "A" });
    expect(status.defaultConsole).to.equal("A");
    expect(status.consoles.B).to.deep.include({ configured: true, host: "127.0.0.1", isDefault: false, profiles: ["mon"], clients: 2, oscClient: "attached" });
    expect(status.consoles.B.native?.upstream).to.equal("connected");
    expect(status.consoles.A).to.deep.include({ isDefault: true, clients: 2 });
    expect(nativeA.connectionsAccepted).to.equal(1);
    expect(nativeB.connectionsAccepted).to.equal(1);
  });

  it("protects a safe channel's input as patched on each console", async () => {
    await bridge.configure({ ...settings, safes: { ...emptyBridgeSafes(), ch: [1] } });
    await waitFor(() => bridge.getStatus().consoles.A.safesState === "ready" && bridge.getStatus().consoles.B.safesState === "ready", 3000, "patches read on both consoles");
    expect(bridge.getRules("A").walkTargets()).to.include("/io/in/A/3");
    expect(bridge.getRules("B").walkTargets()).to.include("/io/in/A/7");
    const fohApp = await app("127.0.0.1");
    const monApp = await app("127.0.0.2");
    // Input A7 feeds nothing safe on A, but channel 1 on B; A3 the reverse.
    fohApp.send(oscPort(), "/io/in/A/7/g", [{ type: "f", value: 20 }]);
    monApp.send(oscPort(), "/io/in/A/3/g", [{ type: "f", value: 30 }]);
    fohApp.send(oscPort(), "/io/in/A/3/g", [{ type: "f", value: 40 }]);
    monApp.send(oscPort(), "/io/in/A/7/g", [{ type: "f", value: 50 }]);
    await waitFor(() => bridge.getStatus().recentBlocks.length === 2, 2000, "two refusals");
    await sleep(50);
    expect(oscA.getParam("/io/in/A/7/g")).to.equal(20);
    expect(oscB.getParam("/io/in/A/3/g")).to.equal(30);
    expect(oscA.getParam("/io/in/A/3/g")).to.equal(10);
    expect(oscB.getParam("/io/in/A/7/g")).to.equal(10);
    expect(bridge.getStatus().recentBlocks.map((b) => `${b.console}:${b.path}`).sort()).to.deep.equal(["A:/io/in/A/3/g", "B:/io/in/A/7/g"]);
  });

  it("refuses every device routed to B while B has no host, and never reaches console A for them", async () => {
    await bridge.configure({ ...settings, peerHost: "", defaultConsole: "B", profiles: [] });
    const t = await tablet("127.0.0.1");
    t.send(encodeNodeId(nativeA.idOf("ch/2/fdr")), encodeFloat(-1));
    await waitFor(() => t.closed, 2000, "tablet let go");
    const a = await app("127.0.0.1");
    a.send(oscPort(), "/ch/2/name");
    a.send(oscPort(), "/ch/3/fdr", [{ type: "f", value: -9 }]);
    await sleep(150);
    expect(a.received).to.deep.equal([]);
    expect(nativeA.connectionsAccepted).to.equal(0);
    expect(nativeA.get("ch/2/fdr")).to.equal(-144);
    expect(oscA.getParam("/ch/3/fdr")).to.not.equal(-9);
    const status = bridge.getStatus();
    expect(status.consoles.B).to.deep.include({ configured: false, isDefault: true });
    expect(status.recentBlocks.map((b) => b.reason).join(" ")).to.match(/console B, which is not configured/);
    expect(status.recentBlocks.map((b) => b.path), "the tablet let go, not a write of its own").to.include("(connected app)");
    expect(status.clients.find((c) => c.transport === "osc")?.routeError).to.match(/not configured/);
  });

  it("lets a native tablet go when its profile moves to the other console, and re-points the OSC app", async () => {
    const mon = await tablet("127.0.0.2");
    const monApp = await app("127.0.0.2");
    monApp.send(oscPort(), "/ch/2/name");
    expect((await monApp.reply("/ch/2/name"))[0]?.value).to.equal("B-Snare");
    await waitFor(() => bridge.getStatus().clients.some((c) => c.transport === "native" && c.console === "B"), 2000, "tablet on B");
    await bridge.configure({ ...settings, profiles: [monitorProfile("A")] });
    await waitFor(() => mon.closed, 2000, "tablet let go");
    monApp.received.length = 0;
    monApp.send(oscPort(), "/ch/2/name");
    expect((await monApp.reply("/ch/2/name"))[0]?.value).to.equal("Snare");
    const again = await tablet("127.0.0.2");
    const fdr = nativeA.idOf("ch/2/fdr");
    again.send(encodeNodeId(fdr), [TOKEN_DATA_REQUEST]);
    await waitFor(() => again.count("end") >= 1, 2000, "answered");
    expect(again.valuesFor(fdr)).to.deep.equal([-144]);
  });

  it("behaves as a single-console bridge when nothing is routed to B", async () => {
    await bridge.configure({ ...settings, profiles: [], peerHost: "" });
    bridge.attachPeerClient(null);
    const t = await tablet("127.0.0.2");
    const fdr = nativeA.idOf("ch/2/fdr");
    t.send(encodeNodeId(fdr), [TOKEN_DATA_REQUEST]);
    await waitFor(() => t.count("end") >= 1, 2000, "answered");
    expect(t.valuesFor(fdr)).to.deep.equal([-144]);
    expect(nativeB.connectionsAccepted).to.equal(0);
    expect(bridge.getStatus().consoles.B).to.deep.include({ configured: false, clients: 0, oscClient: "none" });
  });
});
