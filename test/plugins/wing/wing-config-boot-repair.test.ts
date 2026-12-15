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
    // Durably too: the stored peerHost (console A) would route B to A again once A's host changes.
    expect(loaded.syncInvalid?.raw).to.deep.equal({ ...bEqualsA.sync, peerHost: "" });
  });

  it("clears console B's host when it is the bridge's own port on this machine while the bridge routes to B", () => {
    const stored = { host: "10.0.0.1", bridgeEnabled: true, bridgeOscPort: 3223, bridgeDefaultConsole: "B", sync: { enabled: true, peerHost: "127.0.0.2", peerOscPort: 3223 } };
    const loaded = parseStoredWingConfig(stored)!;
    expect(WingConfigSchema.safeParse(loaded.config).success).to.equal(true);
    expect(loaded.config.sync).to.include({ enabled: false, peerHost: "" });
    expect(loaded.syncInvalid?.raw).to.deep.equal({ ...stored.sync, enabled: false, peerHost: "" });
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

describe("parseStoredWingConfig: field-by-field repair", () => {
  it("keeps a valid stored host that clashed only with a fallback field the stored settings replace", () => {
    // The env's bridge OSC port (2223) is console A's own port on this machine; the stored one (3223) is not.
    const fallback = () => WingConfigSchema.parse({ host: "", bridgeEnabled: true, bridgeOscPort: 2223 });
    const stored = {
      host: "127.0.0.1",
      oscPort: 2223,
      showMode: "x",
      bridgeEnabled: true,
      bridgeOscPort: 3223,
      sync: { enabled: true, peerHost: "10.0.0.2" },
    };
    const loaded = parseStoredWingConfig(stored, fallback)!;
    expect(loaded.config).to.include({ host: "127.0.0.1", oscPort: 2223, bridgeOscPort: 3223, showMode: false });
    expect(loaded.otherIssue).to.match(/reset to their default: showMode \(/).and.not.match(/WING_HOST/);
    expect(loaded.config.sync?.enabled, "console A kept: sync as stored").to.equal(true);
    expect(loaded.syncIssue).to.equal(null);
  });

  it("keeps the WING_HOST fallback for stored settings with no host at all", () => {
    const fallback = () => WingConfigSchema.parse({ host: "10.0.0.9" });
    const loaded = parseStoredWingConfig({ showMode: "x", sync: { enabled: false, peerHost: "10.0.0.2" } }, fallback)!;
    expect(loaded.config.host).to.equal("10.0.0.9");
    expect(loaded.otherIssue).to.match(/showMode/).and.not.match(/WING_HOST/);
    expect(loaded.syncIssue).to.equal(null);
  });

  it("turns sync off, durably, when stored settings without a host take WING_HOST's", () => {
    // Hand-edited or truncated: console B was confirmed against a console A that is not WING_HOST's.
    const fallback = () => WingConfigSchema.parse({ host: "10.0.0.9" });
    const loaded = parseStoredWingConfig({ oscPort: 2223, sync: { enabled: true, peerHost: "10.0.0.2" } }, fallback)!;
    expect(loaded.config.host).to.equal("10.0.0.9");
    expect(loaded.config.sync).to.include({ enabled: false, peerHost: "10.0.0.2" });
    expect(loaded.syncIssue).to.match(/no console host/).and.match(/WING_HOST/).and.match(/sync was turned off/);
    expect(loaded.syncInvalid?.raw).to.deep.equal({ enabled: false, peerHost: "10.0.0.2" });
    expect(WingConfigSchema.safeParse(loaded.config).success).to.equal(true);
  });

  it("turns sync off, durably, when a refused stored OSC port falls back to the environment's", () => {
    const fallback = () => WingConfigSchema.parse({ host: "", oscPort: 2224 });
    const loaded = parseStoredWingConfig({ host: "10.0.0.1", oscPort: "x", sync: { enabled: true, peerHost: "10.0.0.2" } }, fallback)!;
    expect(loaded.config).to.include({ host: "10.0.0.1", oscPort: 2224 });
    expect(loaded.config.sync?.enabled).to.equal(false);
    expect(loaded.syncIssue).to.match(/OSC port was refused/).and.match(/sync was turned off/);
    expect(loaded.syncInvalid?.raw).to.deep.equal({ enabled: false, peerHost: "10.0.0.2" });
  });

  it("turns sync off, durably, when stored settings without an OSC port take the environment's other one", () => {
    // Another field refused, so the missing ones come from the environment: WING_OSC_PORT 2224, while
    // console B was confirmed against the port these settings meant (the default, 2223).
    const fallback = () => WingConfigSchema.parse({ host: "", oscPort: 2224 });
    const loaded = parseStoredWingConfig({ host: "10.0.0.1", showMode: "x", sync: { enabled: true, peerHost: "10.0.0.2" } }, fallback)!;
    expect(loaded.config).to.include({ host: "10.0.0.1", oscPort: 2224 });
    expect(loaded.config.sync?.enabled).to.equal(false);
    expect(loaded.syncIssue).to.match(/no console OSC port/).and.match(/WING_OSC_PORT/).and.match(/sync was turned off/);
    expect(loaded.syncInvalid?.raw).to.deep.equal({ enabled: false, peerHost: "10.0.0.2" });
    // The environment's port the default one: console A is the one B was confirmed with.
    const same = parseStoredWingConfig({ host: "10.0.0.1", showMode: "x", sync: { enabled: true, peerHost: "10.0.0.2" } }, () => WingConfigSchema.parse({ host: "" }))!;
    expect(same.config.sync?.enabled).to.equal(true);
    expect(same.syncIssue).to.equal(null);
  });

  it("does not say WING_HOST's host was taken when WING_HOST is not set", () => {
    const fallback = () => WingConfigSchema.parse({ host: "" });
    const loaded = parseStoredWingConfig({ oscPort: 2223, sync: { enabled: true, peerHost: "10.0.0.2" } }, fallback)!;
    expect(loaded.config.host).to.equal("");
    expect(loaded.config.sync?.enabled).to.equal(false);
    expect(loaded.syncIssue).to.match(/no console host/).and.match(/not configured/).and.not.match(/WING_HOST's was taken/);
  });

  it("does not claim the cleared console B was saved: nothing is written before the next save", () => {
    const loaded = parseStoredWingConfig(bEqualsA)!;
    expect(loaded.syncIssue).to.not.match(/in the saved settings too/);
    expect(loaded.syncIssue).to.match(/next save/);
    expect(loaded.syncIssue).to.match(/console A itself/);
  });

  it("says why console B is cleared when it is only the bridge's own port on this machine (not console A)", () => {
    const stored = { host: "10.0.0.1", bridgeEnabled: true, bridgeOscPort: 3223, bridgeDefaultConsole: "B", sync: { enabled: true, peerHost: "127.0.0.2", peerOscPort: 3223 } };
    const loaded = parseStoredWingConfig(stored)!;
    expect(loaded.config.sync?.peerHost).to.equal("");
    expect(loaded.syncIssue).to.match(/bridge itself listens on/).and.match(/would reach the bridge/).and.not.match(/console A itself/);
  });

  it("leaves sync alone when the stored settings had no host but sync was off", () => {
    const fallback = () => WingConfigSchema.parse({ host: "10.0.0.9" });
    const loaded = parseStoredWingConfig({ oscPort: 2223, sync: { enabled: false, peerHost: "10.0.0.2" } }, fallback)!;
    expect(loaded.syncIssue).to.equal(null);
    expect(loaded.config.sync).to.include({ enabled: false, peerHost: "10.0.0.2" });
  });

  it("does not say \"(none)\" when every stored field was kept", () => {
    // Refused with the schema's defaults (bridge OSC port 2223 = console A's port, local) but valid
    // over the env's (bridge OSC port 3223): nothing stored was reset.
    const fallback = () => WingConfigSchema.parse({ host: "", bridgeOscPort: 3223 });
    const loaded = parseStoredWingConfig({ host: "127.0.0.1", oscPort: 2223, bridgeEnabled: true }, fallback)!;
    expect(loaded.config).to.include({ host: "127.0.0.1", bridgeOscPort: 3223 });
    expect(loaded.otherIssue).to.not.match(/\(none\)/);
    expect(loaded.otherIssue).to.match(/every saved field was kept/);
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
    // Not the old console A: the bridge's default B would route to it.
    expect((plugin.getConfig() as WingConfig).sync?.peerHost).to.equal("");
    expect(store.stored().sync?.peerHost).to.equal("");
  });
});
