import { expect } from "chai";
import dgram from "node:dgram";
import type { AddressInfo } from "node:net";
import { EventBus } from "../../../src/core/event-bus.js";
import type { ScopedConfigStore } from "../../../src/core/config-store.js";
import { WingPlugin } from "../../../src/plugins/wing/wing-plugin.js";
import { bridgeSettingsFromConfig, configureBridge, WingBridge, WingBridgeConfirmRequiredError } from "../../../src/plugins/wing/wing-bridge.js";
import { lastActiveRoutingFor, parseRoutingView, routingViewOfConfig, WingConfigChangedMeanwhileError } from "../../../src/plugins/wing/wing-show-mode.js";
import { bridgeRoutingChangesNeedingConfirm } from "./gate-reasons.js";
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
    if (await check()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("condition not met in time");
}

/** The config store, kept across plugin restarts like the file on disk. */
function memoryStore(initial: unknown): ScopedConfigStore & { stored: () => Record<string, unknown>; slow: (ms: number) => void } {
  let stored = initial;
  let delay = 0;
  return {
    get: () => stored,
    set: async (config: unknown) => {
      if (delay > 0) {
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
      stored = JSON.parse(JSON.stringify(config)) as unknown;
    },
    stored: () => stored as Record<string, unknown>,
    slow: (ms: number) => {
      delay = ms;
    },
  };
}

/** What `promise` rejects with, or null. */
const thrown = async (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => null,
    (err: unknown) => err,
  );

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

  it("a confirmed turn-on cleared before saves changed the routing the bridge last ran with: refused as changed meanwhile (M8)", async () => {
    await configureBridge(ctx(), { enabled: false });
    store.slow(100);
    // All three cleared over the same config (off, last ran on A); they land in turn.
    const onB = thrown(configureBridge(ctx(), { enabled: true, defaultConsole: "B", confirm: true }));
    const offA = thrown(configureBridge(ctx(), { enabled: false, defaultConsole: "A" }));
    const blind = thrown(configureBridge(ctx(), { enabled: true, confirm: true }));
    expect(await onB).to.equal(null);
    expect(await offA).to.equal(null);
    // Confirmed over "last ran on A"; when it lands, it last ran on B: devices would move back to A.
    const err = await blind;
    expect(err).to.be.instanceOf(WingConfigChangedMeanwhileError);
    expect(String((err as Error).message)).to.match(/default console B -> A/);
    expect((plugin.getConfig() as WingConfig).bridgeEnabled).to.equal(false);
    store.slow(0);
  });

  it("the generic route refusing a turn-on with console A moved while off points to the Bridge tab and confirm, not to turning the bridge off", async () => {
    await configureBridge(ctx(), { enabled: false });
    await plugin.setConfig({ ...(plugin.getConfig() as object), host: "localhost" });
    const err = await thrown(plugin.setConfig({ ...(plugin.getConfig() as object), bridgeEnabled: true }));
    expect(String((err as Error | null)?.message)).to.match(/console A moved/);
    expect(String((err as Error).message)).to.match(/Bridge tab or the wing_bridge_\* tools with confirm: true/);
    expect(String((err as Error).message)).to.not.match(/bridge off to move console A/);
    await configureBridge(ctx(), { enabled: true, confirm: true });
    expect((plugin.getConfig() as WingConfig).bridgeEnabled).to.equal(true);
  });

  it("a body carrying a record that is not one (null, [], text, a number) is saved all the same, the record left as the server keeps it", async () => {
    await configureBridge(ctx(), { enabled: false });
    const record = store.stored().bridgeLastActiveRouting;
    expect(record).to.not.equal(undefined);
    for (const [i, odd] of [null, [], "x", 5, { host: 1 }].entries()) {
      expect(await thrown(plugin.setConfig({ ...(plugin.getConfig() as object), bridgeName: `n${i}`, bridgeLastActiveRouting: odd })), JSON.stringify(odd)).to.equal(null);
      expect((plugin.getConfig() as WingConfig).bridgeName).to.equal(`n${i}`);
      expect(store.stored().bridgeLastActiveRouting).to.deep.equal(record);
    }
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

  it("reads console A and B's addresses as the bridge does: trimmed, lower case", async () => {
    const spelt = config({ host: " Desk-A.local ", sync: { peerHost: "Desk-B.local " } });
    const view = routingViewOfConfig({ ...spelt, sync: spelt.sync ? { ...spelt.sync, peerHost: " Desk-B.local " } : undefined });
    expect([view.host, view.peerHost]).to.deep.equal(["desk-a.local", "desk-b.local"]);
    const bridge = new WingBridge(new WingStateCache());
    try {
      await bridge.configure({ ...bridgeSettingsFromConfig(spelt), enabled: true, osc: false, native: false, oscPort: 0, bindAddress: "127.0.0.1", peerHost: " Desk-B.local " });
      await bridge.configure({ ...bridgeSettingsFromConfig(spelt), enabled: false });
      expect(bridge.routingGate().lastActive).to.deep.include({ host: view.host, peerHost: view.peerHost });
    } finally {
      await bridge.close();
    }
  });
});

describe("bridge routing gate: console A's OSC port", () => {
  const config = (patch: Record<string, unknown>): WingConfig => WingConfigSchema.parse({ host: "10.0.0.1", showMode: true, bridgeEnabled: true, ...patch });

  it("console A moving to another OSC port on the same host while devices are routed to it is a reason", () => {
    expect(bridgeRoutingChangesNeedingConfirm(config({}), config({ oscPort: 2224 }))).to.deep.equal([
      "console A moved (10.0.0.1:2223 -> 10.0.0.1:2224) while devices are routed to it",
    ]);
    expect(bridgeRoutingChangesNeedingConfirm(config({}), config({}))).to.deep.equal([]);
    // Nobody on A before or after: the OSC listener restarts all the same, its key holding A's address.
    const allOnB = { bridgeDefaultConsole: "B", sync: { peerHost: "10.0.0.2" } };
    expect(bridgeRoutingChangesNeedingConfirm(config(allOnB), config({ ...allOnB, oscPort: 2224 }))).to.deep.equal([
      "console A moved (10.0.0.1:2223 -> 10.0.0.1:2224) while the bridge runs with its address (OSC bridge): connected devices are cut off",
    ]);
    // Nothing of the bridge runs: nothing restarts.
    expect(bridgeRoutingChangesNeedingConfirm(config({ ...allOnB, bridgeOsc: false }), config({ ...allOnB, bridgeOsc: false, oscPort: 2224 }))).to.deep.equal([]);
  });

  it("the routing record carries console A's OSC port, as the bridge's own does", async () => {
    const on = config({ oscPort: 2300 });
    expect(routingViewOfConfig(on).oscPort).to.equal(2300);
    expect(lastActiveRoutingFor(null, on)).to.deep.include({ oscPort: 2300 });
    expect(parseRoutingView(lastActiveRoutingFor(null, on))?.oscPort).to.equal(2300);
    const bridge = new WingBridge(new WingStateCache());
    try {
      await bridge.configure({ ...bridgeSettingsFromConfig(on), enabled: true, osc: false, native: false, oscPort: 0, bindAddress: "127.0.0.1" });
      await bridge.configure({ ...bridgeSettingsFromConfig(on), enabled: false });
      expect(bridge.routingGate().lastActive).to.deep.equal(routingViewOfConfig(on));
    } finally {
      await bridge.close();
    }
  });

  it("turning the bridge on with console A's OSC port changed while it was off is a reason", () => {
    const ran = config({});
    const off = { ...config({ bridgeEnabled: false, oscPort: 2224 }), bridgeLastActiveRouting: lastActiveRoutingFor(null, ran) };
    expect(bridgeRoutingChangesNeedingConfirm(off, config({ oscPort: 2224 }), { lastActive: parseRoutingView(off.bridgeLastActiveRouting) })).to.deep.equal([
      "bridge turned on with a routing other than the one it last ran with",
      "console A moved (10.0.0.1:2223 -> 10.0.0.1:2224) while devices are routed to it",
    ]);
  });

  it("a record saved before the port was kept (no oscPort) still parses, and its port is not compared", () => {
    const old = { host: "10.0.0.1", defaultConsole: "A", profiles: [], peerHost: "", peerOscPort: 2223 };
    const view = parseRoutingView(old);
    expect(view).to.not.equal(null);
    expect(view?.oscPort).to.equal(undefined);
    const off = { ...config({ bridgeEnabled: false, oscPort: 2224 }), bridgeLastActiveRouting: old };
    expect(bridgeRoutingChangesNeedingConfirm(off, config({ oscPort: 2224 }), { lastActive: view })).to.deep.equal([]);
    // Its host still is.
    expect(bridgeRoutingChangesNeedingConfirm(off, config({ host: "10.0.0.9" }), { lastActive: view })).to.deep.equal([
      "bridge turned on with a routing other than the one it last ran with",
      "console A moved (10.0.0.1 -> 10.0.0.9) while devices are routed to it",
    ]);
    // A port that is not a number is not a record.
    expect(parseRoutingView({ ...old, oscPort: "2223" })).to.equal(null);
  });
});
