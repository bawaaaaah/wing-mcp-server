import { expect } from "chai";
import dgram from "node:dgram";
import type { AddressInfo } from "node:net";
import { EventBus } from "../../../src/core/event-bus.js";
import type { ScopedConfigStore } from "../../../src/core/config-store.js";
import { WingPlugin } from "../../../src/plugins/wing/wing-plugin.js";
import { bridgeSettingsFromConfig, configureBridge, WingBridge, WingBridgeConfirmRequiredError } from "../../../src/plugins/wing/wing-bridge.js";
import { lastActiveRoutingFor, routingViewOfConfig } from "../../../src/plugins/wing/wing-show-mode.js";
import { WingStateCache } from "../../../src/plugins/wing/wing-state-cache.js";
import { WingConfigSchema, type WingConfig } from "../../../src/plugins/wing/wing-config.js";
import { WingMeterSimulator } from "./wing-meter-simulator.js";
import { WingMockServer } from "./wing-mock-server.js";

async function freeUdpPort(): Promise<number> {
  const s = dgram.createSocket("udp4");
  await new Promise<void>((resolve) => s.bind(0, "127.0.0.1", () => resolve()));
  const { port } = s.address() as AddressInfo;
  await new Promise<void>((resolve) => s.close(() => resolve()));
  return port;
}

async function waitUntil(check: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("condition not met in time");
}

/** The config store, kept across plugin restarts like the file on disk. */
function memoryStore(initial: unknown): ScopedConfigStore & { stored: () => Record<string, unknown> } {
  let stored = initial;
  return {
    get: () => stored,
    set: async (config: unknown) => {
      stored = JSON.parse(JSON.stringify(config)) as unknown;
    },
    stored: () => stored as Record<string, unknown>,
  };
}

describe("bridge show-mode gate: the routing the bridge last ran with survives a restart", () => {
  let mockA: WingMockServer;
  let mockB: WingMockServer;
  let meters: WingMeterSimulator;
  let plugin: WingPlugin;
  let store: ReturnType<typeof memoryStore>;
  let base: Record<string, unknown>;

  beforeEach(async () => {
    mockA = new WingMockServer();
    mockB = new WingMockServer();
    const { oscPort: portA } = await mockA.start();
    const { oscPort: portB } = await mockB.start();
    meters = new WingMeterSimulator();
    const { tcpPort } = await meters.start();
    base = {
      host: "127.0.0.1",
      oscPort: portA,
      meterTcpPort: tcpPort,
      meterUdpPort: await freeUdpPort(),
      warmCacheOnConnect: false,
      showMode: true,
      bridgeEnabled: true,
      bridgeNative: false,
      bridgeOscPort: await freeUdpPort(),
      bridgeBindAddress: "127.0.0.1",
      sync: { enabled: false, peerHost: "127.0.0.2", peerOscPort: portB, master: "A", direction: "both", scopes: ["fader"], syncAll: false, strips: [{ kind: "ch", a: 1 }] },
    };
    store = memoryStore(base);
    plugin = new WingPlugin(store, new EventBus());
    await plugin.start();
  });

  /** Stopping while the meter client is mid-connect holds the simulator open (wing-plugin-bridge-config.test.ts). */
  async function stopPlugin(): Promise<void> {
    await waitUntil(async () => (await plugin.getHealth()).detail?.meterStatus === "connected");
    await plugin.stop();
  }

  afterEach(async () => {
    await stopPlugin();
    await meters.stop();
    await mockA.stop();
    await mockB.stop();
  });

  const ctx = () => (plugin as unknown as { buildContext(): Parameters<typeof configureBridge>[0] }).buildContext();

  async function restart(): Promise<void> {
    await stopPlugin();
    plugin = new WingPlugin(store, new EventBus());
    await plugin.start();
  }

  it("turning the bridge on after a restart, with devices now routed to B, needs confirm", async () => {
    await configureBridge(ctx(), { enabled: false });
    await configureBridge(ctx(), { defaultConsole: "B" });
    await restart();
    let refused: unknown = null;
    try {
      await configureBridge(ctx(), { enabled: true });
    } catch (err) {
      refused = err;
    }
    expect(refused).to.be.instanceOf(WingBridgeConfirmRequiredError);
    expect(String((refused as Error).message)).to.match(/default console A -> B/);
    expect((plugin.getConfig() as WingConfig).bridgeEnabled).to.equal(false);
    await configureBridge(ctx(), { enabled: true, confirm: true });
    expect((plugin.getConfig() as WingConfig).bridgeEnabled).to.equal(true);
  });

  it("turning it back on after a restart with the routing it ran with needs no confirm", async () => {
    await configureBridge(ctx(), { enabled: false });
    await restart();
    await configureBridge(ctx(), { enabled: true });
    expect((plugin.getConfig() as WingConfig).bridgeEnabled).to.equal(true);
  });

  it("a saved body never plants a record of its own", async () => {
    // Off with nothing recorded (a config written before the record existed).
    await stopPlugin();
    store = memoryStore({ ...base, bridgeEnabled: false });
    plugin = new WingPlugin(store, new EventBus());
    await plugin.start();
    const forged = { host: "127.0.0.1", defaultConsole: "B", profiles: [], peerHost: "127.0.0.2", peerOscPort: 2223 };
    await plugin.setConfig({ ...(plugin.getConfig() as object), bridgeDefaultConsole: "B", bridgeLastActiveRouting: forged });
    expect(store.stored()).to.not.have.property("bridgeLastActiveRouting");
  });

  it("the generic config route refuses the same after a restart", async () => {
    await configureBridge(ctx(), { enabled: false });
    await configureBridge(ctx(), { defaultConsole: "B" });
    await restart();
    let refused: unknown = null;
    try {
      await plugin.setConfig({ ...(plugin.getConfig() as object), bridgeEnabled: true });
    } catch (err) {
      refused = err;
    }
    expect(String((refused as Error | null)?.message)).to.match(/moves bridged devices/);
  });
});

describe("WingBridge's last active routing in memory", () => {
  it("a routing it ran with in this process wins over the saved record when it is turned off", async () => {
    const bridge = new WingBridge(new WingStateCache());
    try {
      const config = (patch: Record<string, unknown>): WingConfig => WingConfigSchema.parse({ host: "127.0.0.1", ...patch });
      const ran = config({ bridgeDefaultConsole: "A" });
      await bridge.configure({ ...bridgeSettingsFromConfig(ran), enabled: true, osc: true, native: false, oscPort: 0, bindAddress: "127.0.0.1" });
      // Turned off with a record saying otherwise (a stale or edited file): what it ran with is kept.
      const stale = routingViewOfConfig(config({ bridgeDefaultConsole: "B", sync: { peerHost: "127.0.0.2" } }));
      await bridge.configure({ ...bridgeSettingsFromConfig(ran), enabled: false, lastActiveRouting: stale });
      expect(bridge.routingGate().lastActive).to.deep.equal(routingViewOfConfig(ran));
    } finally {
      await bridge.close();
    }
  });

  it("after a restart (nothing in memory) it takes the saved record", async () => {
    const bridge = new WingBridge(new WingStateCache());
    try {
      const saved = routingViewOfConfig(WingConfigSchema.parse({ host: "127.0.0.1", bridgeDefaultConsole: "B", sync: { peerHost: "127.0.0.2" } }));
      await bridge.configure({ ...bridgeSettingsFromConfig(WingConfigSchema.parse({ host: "127.0.0.1" })), enabled: false, lastActiveRouting: saved });
      expect(bridge.routingGate().lastActive).to.deep.equal(saved);
    } finally {
      await bridge.close();
    }
  });
});

describe("lastActiveRoutingFor", () => {
  const config = (patch: Record<string, unknown>): WingConfig => WingConfigSchema.parse({ host: "10.0.0.1", ...patch });

  it("records the routing while the bridge is on, keeps it while it is off, and never takes the saved body's", () => {
    const on = config({ bridgeEnabled: true });
    expect(lastActiveRoutingFor(null, on)).to.deep.equal(routingViewOfConfig(on));
    const off = config({ bridgeEnabled: false, bridgeDefaultConsole: "B", sync: { peerHost: "10.0.0.2" } });
    // Turned off: the routing it ran with.
    expect(lastActiveRoutingFor(on, off)).to.deep.equal(routingViewOfConfig(on));
    // Still off: what was recorded, whatever the body says.
    const recorded = { ...off, bridgeLastActiveRouting: lastActiveRoutingFor(on, off) };
    const forged = { ...off, bridgeLastActiveRouting: { ...routingViewOfConfig(off) } };
    expect(lastActiveRoutingFor(recorded, forged)).to.deep.equal(routingViewOfConfig(on));
  });
});
