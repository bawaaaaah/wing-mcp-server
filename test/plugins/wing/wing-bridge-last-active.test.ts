import { expect } from "chai";
import dgram from "node:dgram";
import type { AddressInfo } from "node:net";
import { EventBus } from "../../../src/core/event-bus.js";
import type { ScopedConfigStore } from "../../../src/core/config-store.js";
import { WingPlugin } from "../../../src/plugins/wing/wing-plugin.js";
import { bridgeSettingsFromConfig, configureBridge, WingBridge, WingBridgeConfirmRequiredError } from "../../../src/plugins/wing/wing-bridge.js";
import { bridgeRightsChangesNeedingConfirm, lastActiveRoutingFor, parseRoutingView, routingViewOfConfig, WingConfigChangedMeanwhileError } from "../../../src/plugins/wing/wing-show-mode.js";
import { bridgeRecord, bridgeRoutingChangesNeedingConfirm } from "./gate-reasons.js";
import { WingStateCache } from "../../../src/plugins/wing/wing-state-cache.js";
import { emptyBridgeSafes, parseStoredWingConfig, WingConfigSchema, type WingConfig } from "../../../src/plugins/wing/wing-config.js";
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

  // Review of dc1689b: replaced by an empty record without a word.
  it("a stored record that is no object is said once in the server's log as it loads, by its key; one that is, or none, is not", async () => {
    const saved = store.stored();
    const warn = console.warn;
    const said: string[] = [];
    const loaded = async (record: unknown): Promise<string[]> => {
      await stopPlugin();
      await store.set({ ...saved, bridgeLastActiveRouting: record });
      said.length = 0;
      plugin = new WingPlugin(store, new EventBus());
      await plugin.start();
      return said.filter((line) => line.includes("bridgeLastActiveRouting"));
    };
    console.warn = (...args: unknown[]) => void said.push(args.join(" "));
    try {
      for (const record of ["garbage", [1], null, 5]) {
        expect(await loaded(record), JSON.stringify(record)).to.have.length(1);
      }
      expect((await loaded("x"))[0]).to.match(/^\[wing-plugin\] persisted config: bridgeLastActiveRouting is not an object/);
      for (const record of [undefined, {}, lastActiveRoutingFor(null, WingConfigSchema.parse(base))]) {
        expect(await loaded(record), JSON.stringify(record)).to.deep.equal([]);
      }
    } finally {
      console.warn = warn;
    }
  });

  // Review of dc1689b, through the plugin's own saves: what is recorded depends on whether show mode asked.
  it("the interface changed under the OSC bridge: recorded for the native bridge, off, once confirmed in show mode only", async () => {
    const nativeRan = { port: 8958, bindAddress: "127.0.0.1" };
    const native = () => (store.stored().bridgeLastActiveRouting as { lastListeners: { native: unknown } }).lastListeners.native;
    for (const showMode of [false, true]) {
      await stopPlugin();
      const on = WingConfigSchema.parse({ ...base, showMode, bridgeNative: true, bridgeNativePort: 8958 });
      const off = { ...on, bridgeNative: false };
      await store.set({ ...off, bridgeLastActiveRouting: lastActiveRoutingFor(on, off) });
      plugin = new WingPlugin(store, new EventBus());
      await plugin.start();
      await configureBridge(ctx(), { bindAddress: "127.0.0.3", confirm: true });
      expect(native(), `show mode ${showMode}`).to.deep.equal(showMode ? { ...nativeRan, bindAddress: "127.0.0.3" } : nativeRan);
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

describe("WingBridge's listeners that are not listening, for the show-mode gate", () => {
  // Review of 32931d1: a port taken for a moment at startup made its listener count for nobody, and its
  // port was changed without a question under the tablets that kept trying it.
  it("one with a listen error (its port taken, or refused) is asked as one that listens: its apps retry the address it had", async () => {
    const taken = dgram.createSocket("udp4");
    await new Promise<void>((resolve) => taken.bind(0, "127.0.0.1", () => resolve()));
    const bridge = new WingBridge(new WingStateCache());
    const error = console.error;
    console.error = () => undefined;
    try {
      const saved = WingConfigSchema.parse({ host: "127.0.0.1", showMode: true, bridgeEnabled: true, bridgeNative: true, bridgeDiscovery: true, bridgeBindAddress: "127.0.0.1", bridgeOscPort: taken.address().port, bridgeNativePort: 8955 });
      const asks = (patch: Partial<WingConfig>): string[] => bridgeRoutingChangesNeedingConfirm(saved, { ...saved, ...patch }, () => bridge.routingGate());
      await bridge.configure({ ...bridgeSettingsFromConfig(saved), nativeRefusal: "bridgeNativePort: this server's own port" });
      const { osc, native, discovery } = bridge.getStatus().listenErrors;
      expect([osc, native, discovery]).to.not.include(null);
      expect(asks({ bridgeOscPort: 8956 })).to.deep.equal([`the OSC bridge's port changed (${saved.bridgeOscPort} -> 8956): apps set to the old one no longer reach it`]);
      expect(asks({ bridgeNativePort: 8957 })).to.deep.equal(["the native bridge's port changed (8955 -> 8957): apps set to the old one no longer reach it"]);
      expect(asks({ bridgeName: "X" })).to.deep.equal(["the bridge's name changed (default -> X): tablets find it under another name"]);
      expect(asks({ bridgeProtectGlobal: false })).to.deep.equal([]);
    } finally {
      console.error = error;
      await bridge.close();
      await new Promise<void>((resolve) => taken.close(() => resolve()));
    }
  });
});

describe("lastActiveRoutingFor", () => {
  const config = (patch: Record<string, unknown>): WingConfig => WingConfigSchema.parse({ host: "10.0.0.1", ...patch });

  it("records the routing while the bridge is on, keeps it while it is off, and never takes the saved body's", () => {
    const on = config({ bridgeEnabled: true });
    // Written out once, for bridgeRecord (the other tests' expectation) to be held to.
    const record = {
      host: "10.0.0.1", oscPort: 2223, defaultConsole: "A", profiles: [], peerHost: "", peerOscPort: 2223,
      lastListeners: { osc: { port: on.bridgeOscPort, bindAddress: "" } },
      lastRights: { safesMode: "blacklist", safesScope: "mix", protectGlobal: true, safes: emptyBridgeSafes(), profiles: [] },
    };
    expect(lastActiveRoutingFor(null, on)).to.deep.equal(record);
    expect(bridgeRecord(on)).to.deep.equal(record);
    const off = config({ bridgeEnabled: false, bridgeSafesMode: "whitelist", bridgeProtectGlobal: false, bridgeDefaultConsole: "B", sync: { peerHost: "10.0.0.2" } });
    // Turned off: the routing it ran with.
    expect(lastActiveRoutingFor(on, off)).to.deep.equal(record);
    // Still off: what was recorded, whatever the body says.
    const recorded = { ...off, bridgeLastActiveRouting: lastActiveRoutingFor(on, off) };
    const forged = { ...off, bridgeLastActiveRouting: { ...routingViewOfConfig(off) } };
    expect(lastActiveRoutingFor(recorded, forged)).to.deep.equal(record);
  });

  it("records each part's settings and console A, those of a part turned off as it last ran", () => {
    const all = config({
      bridgeEnabled: true, bridgeNative: true, bridgeDiscovery: true, bridgeDefaultConsole: "B", sync: { peerHost: "10.0.0.2" },
      bridgeOscPort: 9000, bridgeNativePort: 9001, bridgeBindAddress: "10.0.0.5", bridgeName: "FOH", bridgeAdvertiseHost: "10.0.0.6", bridgeSerialMode: "real",
    });
    const lastRights = { safesMode: "blacklist", safesScope: "mix", protectGlobal: true, safes: emptyBridgeSafes(), profiles: [] };
    const view = { host: "10.0.0.1", oscPort: 2223, defaultConsole: "B", profiles: [], peerHost: "10.0.0.2", peerOscPort: 2223, lastRights };
    const lastListeners = {
      osc: { port: 9000, bindAddress: "10.0.0.5" },
      native: { port: 9001, bindAddress: "10.0.0.5" },
      discovery: { name: "FOH", advertiseHost: "10.0.0.6", serialMode: "real" },
    };
    const first = lastActiveRoutingFor(null, all);
    expect(first).to.deep.equal({ ...view, nativePort: 2222, discoveryPort: 2222, lastListeners });
    // The native bridge (and its discovery) off, everything of it and console A's OSC port changed.
    const off = { ...all, bridgeNative: false, bridgeNativePort: 9999, bridgeName: "X", oscPort: 2224, meterTcpPort: 2300, discoveryPort: 2301 };
    const second = lastActiveRoutingFor({ ...all, bridgeLastActiveRouting: first }, off);
    const consoleA = { host: "10.0.0.1", oscPort: 2223 };
    const expected = { ...view, oscPort: 2224, lastNativePort: 2222, lastDiscoveryPort: 2222, lastConsoleA: { native: consoleA, discovery: consoleA }, lastListeners };
    expect(second).to.deep.equal(expected);
    // Then the whole bridge: the same record, whatever is saved while it is off.
    const third = lastActiveRoutingFor({ ...off, bridgeLastActiveRouting: second }, { ...off, bridgeEnabled: false, bridgeOscPort: 9998 });
    expect(third).to.deep.equal(expected);
    expect(lastActiveRoutingFor({ ...off, bridgeEnabled: false, bridgeLastActiveRouting: third }, { ...off, bridgeEnabled: false, bridgeBindAddress: "" })).to.deep.equal(expected);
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

/** Said of listeners turned on, the record not saying what they last ran with. */
const NOT_KNOWN = (what: string): string =>
  `${what} turned on, and the saved config does not say what settings ${what.endsWith("are") ? "they" : "it"} last ran with: apps set to other ones may no longer reach the bridge`;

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
    expect(bridgeRoutingChangesNeedingConfirm(off, config({ oscPort: 2224 }), { lastActive: view })).to.deep.equal([NOT_KNOWN("the OSC bridge is")]);
    // Its host still is.
    expect(bridgeRoutingChangesNeedingConfirm(off, config({ host: "10.0.0.9" }), { lastActive: view })).to.deep.equal([
      "bridge turned on with a routing other than the one it last ran with",
      "console A moved (10.0.0.1 -> 10.0.0.9) while devices are routed to it",
      NOT_KNOWN("the OSC bridge is"),
    ]);
    // Nor is one that is not a number; what else it says still counts.
    expect(parseRoutingView({ ...old, oscPort: "2223" })).to.deep.equal(old);
  });
});

describe("bridge routing gate: a record of an older server, or one that cannot be read", () => {
  const ON_B = { bridgeDefaultConsole: "B", sync: { peerHost: "10.0.0.2" } };
  const config = (patch: Record<string, unknown>): WingConfig => WingConfigSchema.parse({ host: "10.0.0.1", showMode: true, bridgeEnabled: true, bridgeNative: true, bridgeDiscovery: true, ...ON_B, ...patch });
  const RAN = { host: "10.0.0.1", oscPort: 2223, nativePort: 2222, discoveryPort: 2222, defaultConsole: "B", profiles: [], peerHost: "10.0.0.2", peerOscPort: 2223 };
  const TURNED_ON = "bridge turned on with a routing other than the one it last ran with";
  /** What turning `part` back on with `patch` saved while it was off finds, `record` being what is stored. */
  const backOn = (part: "bridgeEnabled" | "bridgeOsc" | "bridgeNative" | "bridgeDiscovery", patch: Record<string, unknown>, record: unknown): string[] => {
    const off = { ...config({ ...patch, [part]: false }), bridgeLastActiveRouting: record as Record<string, unknown> };
    return bridgeRoutingChangesNeedingConfirm(off, { ...off, [part]: true }, { lastActive: parseRoutingView(record) });
  };

  const ALL = "the OSC bridge, the native bridge and discovery are";

  // Review of 32931d1: a config saved by the version before, a listener off at the upgrade: its port changed,
  // then turned back on, was compared with nothing.
  it("saved before the listeners' settings were kept: a listener turned on is asked, what it last ran with not being known; everything else is compared", () => {
    expect(backOn("bridgeEnabled", { bridgeOscPort: 9000, bridgeName: "X" }, RAN)).to.deep.equal([NOT_KNOWN(ALL)]);
    for (const patch of [{ bridgeOscPort: 9000 }, { bridgeNativePort: 9001 }, { bridgeBindAddress: "10.0.0.5" }, { bridgeName: "X" }, { bridgeAdvertiseHost: "10.9.9.9" }, {}]) {
      const text = JSON.stringify(patch);
      expect(backOn("bridgeEnabled", patch, RAN), text).to.deep.equal([NOT_KNOWN(ALL)]);
      expect(backOn("bridgeOsc", patch, { ...RAN, lastConsoleA: { osc: { host: "10.0.0.1", oscPort: 2223 } } }), text).to.deep.equal([NOT_KNOWN("the OSC bridge is")]);
      expect(backOn("bridgeNative", patch, RAN), text).to.deep.equal([NOT_KNOWN("the native bridge and discovery are")]);
      expect(backOn("bridgeDiscovery", patch, RAN), text).to.deep.equal([NOT_KNOWN("discovery is")]);
    }
    // It does not say that the OSC bridge was off: taken as if it ran.
    expect(backOn("bridgeEnabled", { oscPort: 2224 }, RAN)).to.deep.equal([
      TURNED_ON,
      "console A moved (10.0.0.1:2223 -> 10.0.0.1:2224) since the bridge last ran with its address (OSC bridge, turned back on)",
      NOT_KNOWN(ALL),
    ]);
  });

  it("that a listener's settings are not known stays so through the saves made meanwhile, until it runs again", () => {
    const upgraded = { ...config({ bridgeOsc: false }), bridgeLastActiveRouting: RAN as Record<string, unknown> };
    const saved = (previous: WingConfig, patch: Partial<WingConfig>): WingConfig => {
      const next = { ...previous, ...patch };
      return { ...next, bridgeLastActiveRouting: lastActiveRoutingFor(previous, next) };
    };
    const moved = saved(saved(saved(upgraded, { bridgeOscPort: 9000 }), { bridgeEnabled: false }), { bridgeEnabled: true });
    expect(bridgeRoutingChangesNeedingConfirm(moved, { ...moved, bridgeOsc: true })).to.deep.equal([NOT_KNOWN("the OSC bridge is")]);
    const ran = saved(saved(moved, { bridgeOsc: true }), { bridgeOsc: false });
    expect(bridgeRoutingChangesNeedingConfirm(ran, { ...ran, bridgeOsc: true })).to.deep.equal([]);
  });

  it("what its listeners ran with not being an object is not known either; the same of one of them", () => {
    for (const lastListeners of ["x", null, 5, [1]]) {
      expect(backOn("bridgeOsc", { bridgeOscPort: 9000 }, { ...RAN, lastListeners }), JSON.stringify(lastListeners)).to.deep.equal([NOT_KNOWN("the OSC bridge is")]);
      expect(backOn("bridgeOsc", { bridgeOscPort: 9000 }, { ...RAN, lastListeners: { osc: lastListeners } }), JSON.stringify(lastListeners)).to.deep.equal([NOT_KNOWN("the OSC bridge is")]);
    }
    // One it does not name never ran.
    expect(backOn("bridgeOsc", { bridgeOscPort: 9000 }, { ...RAN, lastListeners: {} })).to.deep.equal([]);
  });

  // A stored record that said nothing of the profiles let a profile that takes everything away through, once.
  it("its rights said without the profiles, or not at all (nor its routing by listener): a default profile restricting them is asked, once; the global safes, not known, are not", () => {
    const EVERYONE = { bridgeProfiles: [{ id: "all", name: "Everyone", match: {}, mode: "allow", allow: { bus: [3] } }] };
    const ASKED = 'profile "Everyone" will apply to every device no other profile recognises: they will only be able to change the strips it lists';
    const rights = (saved: WingConfig): string[] => bridgeRightsChangesNeedingConfirm(saved, { ...saved, bridgeEnabled: true }).map(({ text }) => text);
    const record = JSON.parse(JSON.stringify(lastActiveRoutingFor(null, config({})))) as Record<string, unknown>;
    const without = (from: unknown, ...keys: string[]) => Object.fromEntries(Object.entries(from as object).filter(([key]) => !keys.includes(key)));
    const older = without(record, "lastRouting", "lastRights");
    const global = without(record.lastRights, "profiles", "safes");
    for (const stored of [older, { ...older, lastRights: { ...global, marked: false } }, RAN]) {
      const text = JSON.stringify(stored);
      const off = { ...config({ ...EVERYONE, bridgeEnabled: false }), bridgeLastActiveRouting: stored };
      expect(rights(parseStoredWingConfig(JSON.parse(JSON.stringify(off)))!.config), text).to.deep.equal([ASKED]);
      expect(rights({ ...off, bridgeProfiles: [] }), text).to.deep.equal([]);
      expect(rights({ ...off, bridgeProfiles: [], bridgeSafes: { ...emptyBridgeSafes(), ch: [1] } }), text).to.deep.equal([]);
      // Turned on (confirmed), then off: known from now on.
      const on = { ...off, bridgeEnabled: true, bridgeLastActiveRouting: lastActiveRoutingFor(off, { ...off, bridgeEnabled: true }) };
      const again = { ...on, bridgeEnabled: false };
      expect(rights({ ...again, bridgeLastActiveRouting: lastActiveRoutingFor(on, again) }), text).to.deep.equal([]);
    }
  });

  it("a stored record that is no object: loaded as one that cannot be read, so turning the bridge on is asked; the other settings are kept", () => {
    const stored = config({ bridgeEnabled: false, bridgeOscPort: 9000 });
    for (const record of ["garbage", "", [1], [], null, 5, false]) {
      const what = JSON.stringify(record);
      const loaded = parseStoredWingConfig({ ...stored, bridgeLastActiveRouting: record });
      expect(loaded?.otherIssue, what).to.equal(null);
      const off = loaded!.config;
      expect(off.bridgeOscPort, what).to.equal(9000);
      const unread = ["bridge turned on, and the routing it last ran with cannot be read from the saved config"];
      expect(bridgeRoutingChangesNeedingConfirm(off, { ...off, bridgeEnabled: true }), what).to.deep.equal(unread);
      const resaved = { ...off, bridgeName: "X", bridgeLastActiveRouting: lastActiveRoutingFor(off, { ...off, bridgeName: "X" }) };
      expect(bridgeRoutingChangesNeedingConfirm(resaved, { ...resaved, bridgeEnabled: true }), what).to.deep.equal(unread);
    }
    // None at all (a bridge that never ran): nothing to ask.
    const never = parseStoredWingConfig(stored)!.config;
    expect(bridgeRoutingChangesNeedingConfirm(never, { ...never, bridgeEnabled: true })).to.deep.equal([]);
  });

  it("saved before console A was kept for each part, or without its OSC port: the host the bridge ran with is still compared", () => {
    expect(backOn("bridgeNative", { host: "10.0.0.9" }, RAN), "while the bridge runs, nothing says what the native bridge ran for").to.deep.equal([NOT_KNOWN("the native bridge and discovery are")]);
    expect(backOn("bridgeEnabled", { host: "10.0.0.9", bridgeDiscovery: false }, RAN)).to.deep.equal([
      TURNED_ON,
      "console A moved (10.0.0.1 -> 10.0.0.9) since the bridge last ran with its address (OSC bridge, native bridge, turned back on)",
      NOT_KNOWN("the OSC bridge and the native bridge are"),
    ]);
    const noPort = { ...RAN, oscPort: undefined };
    expect(backOn("bridgeEnabled", { oscPort: 2224 }, noPort)).to.deep.equal([NOT_KNOWN(ALL)]);
    expect(backOn("bridgeEnabled", { host: "10.0.0.9" }, noPort)).to.deep.equal([TURNED_ON, "console A moved (10.0.0.1 -> 10.0.0.9) while tablets find the bridge through it", NOT_KNOWN(ALL)]);
  });

  it("a part of it that is not what it should be is left out alone: the others still ask", () => {
    const consoleA = { host: "10.0.0.1", oscPort: 2223 };
    const moved = "console A moved (10.0.0.1 -> 10.0.0.9) since the bridge last ran with its address (native bridge, turned back on)";
    for (const osc of ["x", null, 5, { host: 1, oscPort: 2223 }, []]) {
      const record = { ...RAN, lastConsoleA: { osc, native: consoleA }, lastListeners: { osc, native: { port: 9001, bindAddress: 7 } } };
      expect(backOn("bridgeNative", { host: "10.0.0.9", bridgeDiscovery: false }, record), JSON.stringify(osc)).to.deep.equal([
        moved,
        "the native bridge's port changed (9001 -> 2222) since it last ran: apps set to the old one no longer reach it",
      ]);
      // The OSC bridge's own part cannot be read: that it ran is still known, for the console A the bridge ran with.
      const off = backOn("bridgeEnabled", { oscPort: 2224, bridgeNative: false }, record);
      expect(off, JSON.stringify(osc)).to.include("console A moved (10.0.0.1:2223 -> 10.0.0.1:2224) since the bridge last ran with its address (OSC bridge, turned back on)");
    }
    for (const lastConsoleA of ["x", null, 5]) {
      expect(backOn("bridgeEnabled", { host: "10.0.0.9", bridgeDiscovery: false }, { ...RAN, lastConsoleA }), JSON.stringify(lastConsoleA)).to.have.length(3);
    }
  });

  it("its routing unreadable: turning the bridge on is asked, not compared with nothing, and a save meanwhile does not lose that", () => {
    const UNREADABLE = "bridge turned on, and the routing it last ran with cannot be read from the saved config";
    for (const record of [{}, { ...RAN, host: 1 }, { ...RAN, profiles: "x" }, { ...RAN, defaultConsole: "C" }]) {
      expect(backOn("bridgeEnabled", {}, record), JSON.stringify(record)).to.deep.equal([UNREADABLE]);
      const off = { ...config({ bridgeEnabled: false }), bridgeLastActiveRouting: record };
      expect(lastActiveRoutingFor(off, { ...off, bridgeName: "X" })).to.deep.equal(record);
      // The routing known from the running bridge (it ran in this process) is what counts then.
      expect(bridgeRoutingChangesNeedingConfirm(off, { ...off, bridgeEnabled: true }, { lastActive: parseRoutingView(RAN) })).to.deep.equal([NOT_KNOWN(ALL)]);
      // Turned on, confirmed: a record that can be read again.
      expect(lastActiveRoutingFor(off, { ...off, bridgeEnabled: true })).to.deep.equal(bridgeRecord({ ...off, bridgeEnabled: true }));
    }
    // What it says of a part is read all the same.
    expect(backOn("bridgeOsc", { bridgeOscPort: 9000 }, { profiles: "x", lastListeners: { osc: { port: 3223 } } })).to.deep.equal([
      "the OSC bridge's port changed (3223 -> 9000) since it last ran: apps set to the old one no longer reach it",
    ]);
  });
});
