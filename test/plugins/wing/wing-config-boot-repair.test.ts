// A stored config repaired at boot must itself be a valid config: otherwise every later save, even
// an unrelated one, is refused by the strict schema. And a stored host that is refused must not be
// replaced by WING_HOST (an unchosen console) with sync still on.

import { expect } from "chai";
import type { ScopedConfigStore } from "../../../src/core/config-store.js";
import { EventBus } from "../../../src/core/event-bus.js";
import { parseStoredWingConfig, WingConfigSchema, type WingConfig } from "../../../src/plugins/wing/wing-config.js";
import { WingPlugin } from "../../../src/plugins/wing/wing-plugin.js";

function memoryStore(initial: unknown): ScopedConfigStore & { stored: () => WingConfig } {
  let stored = initial;
  return {
    get: () => stored,
    set: async (config: unknown) => {
      stored = config;
    },
    stored: () => stored as WingConfig,
  };
}

// Console B = console A (same host, same port) with sync off, while the bridge routes to B.
const bEqualsA = {
  host: "127.0.0.1",
  oscPort: 47001,
  warmCacheOnConnect: false,
  bridgeEnabled: true,
  bridgeOsc: false,
  bridgeDefaultConsole: "B",
  sync: { enabled: false, peerHost: "localhost", peerOscPort: 47001 },
};

describe("parseStoredWingConfig: the repaired config is valid", () => {
  it("clears console B's host when it is console A while the bridge routes to B", () => {
    const loaded = parseStoredWingConfig(bEqualsA)!;
    expect(WingConfigSchema.safeParse(loaded.config).success).to.equal(true);
    expect(loaded.config.sync).to.include({ enabled: false, peerHost: "" });
    expect(loaded.syncIssue).to.match(/stays off/).and.not.match(/was turned off/);
    expect(loaded.syncIssue).to.match(/bridge routes devices to console B/);
    expect(loaded.syncInvalid?.raw).to.deep.equal(bEqualsA.sync);
  });

  it("says sync was turned off only when it was on", () => {
    const loaded = parseStoredWingConfig({ host: "10.0.0.1", sync: { enabled: true, peerHost: "10.0.0.1", peerOscPort: 2223 } })!;
    expect(loaded.syncIssue).to.match(/was turned off/);
    expect(WingConfigSchema.safeParse(loaded.config).success).to.equal(true);
  });

  it("resets a refused stored host to \"\" (not WING_HOST) and turns sync off in memory", () => {
    const fallback = () => WingConfigSchema.parse({ host: "10.0.0.9" });
    const loaded = parseStoredWingConfig({ host: "http://10.0.0.1/", sync: { enabled: true, peerHost: "10.0.0.2" } }, fallback)!;
    expect(loaded.config.host).to.equal("");
    expect(loaded.config.sync).to.include({ enabled: false, peerHost: "10.0.0.2" });
    expect(loaded.syncIssue).to.match(/host was refused/);
    expect(loaded.otherIssue).to.match(/not to WING_HOST/);
    // Kept as stored but off, so a later save cannot turn sync back on toward a console nobody chose.
    expect(loaded.syncInvalid?.raw).to.deep.equal({ enabled: false, peerHost: "10.0.0.2" });
    expect(loaded.syncIssue).to.match(/turn it back on from the Sync tab once the host is set/);
    expect(WingConfigSchema.safeParse(loaded.config).success).to.equal(true);
  });
});

describe("WingPlugin: saves after a boot repair", () => {
  let plugin: WingPlugin | null = null;
  afterEach(async () => {
    await plugin?.stop();
    plugin = null;
  });

  it("accepts an unrelated save when console B was console A at boot", async () => {
    const store = memoryStore(bEqualsA);
    plugin = new WingPlugin(store, new EventBus());
    await plugin.start();
    await plugin.setConfig({ ...(plugin.getConfig() as WingConfig), showMode: true });
    expect(store.stored().showMode).to.equal(true);
  });

  it("keeps sync off across a restart after a refused host was reset and a valid one saved", async () => {
    const store = memoryStore({ host: "http://10.0.0.1/", oscPort: 47001, warmCacheOnConnect: false, sync: { enabled: true, peerHost: "10.0.0.2" } });
    plugin = new WingPlugin(store, new EventBus());
    await plugin.start();
    expect((plugin.getConfig() as WingConfig).sync?.enabled).to.equal(false);
    await plugin.setConfig({ ...(plugin.getConfig() as WingConfig), host: "127.0.0.1" });
    expect(store.stored().sync?.enabled).to.equal(false);
    await plugin.stop();
    plugin = new WingPlugin(store, new EventBus());
    await plugin.start();
    expect((plugin.getConfig() as WingConfig).sync).to.include({ enabled: false, peerHost: "10.0.0.2" });
  });

  it("keeps sync off across a restart after console B = A was repaired and console A's host changed", async () => {
    const store = memoryStore({ ...bEqualsA, sync: { ...bEqualsA.sync, enabled: true } });
    plugin = new WingPlugin(store, new EventBus());
    await plugin.start();
    expect((plugin.getConfig() as WingConfig).sync).to.include({ enabled: false, peerHost: "" });
    await plugin.setConfig({ ...(plugin.getConfig() as WingConfig), host: "10.0.0.7" });
    expect(store.stored().sync?.enabled).to.equal(false);
    await plugin.stop();
    plugin = new WingPlugin(store, new EventBus());
    await plugin.start();
    expect((plugin.getConfig() as WingConfig).sync?.enabled).to.equal(false);
  });
});
