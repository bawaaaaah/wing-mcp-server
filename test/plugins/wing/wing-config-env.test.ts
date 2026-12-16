// The environment only seeds the config (first boot, or a field the stored config lost): a bad
// variable must never stop the plugin from starting, least of all on a valid stored config.

import { expect } from "chai";
import type { ScopedConfigStore } from "../../../src/core/config-store.js";
import { EventBus } from "../../../src/core/event-bus.js";
import { defaultWingConfigFromEnv, envWingHost, parseStoredWingConfig, type WingConfig } from "../../../src/plugins/wing/wing-config.js";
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

describe("WING_* environment fallback", () => {
  const KEYS = ["WING_HOST", "WING_OSC_PORT"] as const;
  const saved: Partial<Record<(typeof KEYS)[number], string>> = {};
  let errors: string[];
  let originalError: typeof console.error;
  let plugin: WingPlugin | null = null;

  beforeEach(() => {
    for (const key of KEYS) {
      saved[key] = process.env[key];
    }
    errors = [];
    originalError = console.error;
    console.error = (...args: unknown[]) => void errors.push(args.map(String).join(" "));
  });

  afterEach(async () => {
    await plugin?.stop();
    plugin = null;
    console.error = originalError;
    for (const key of KEYS) {
      if (saved[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = saved[key];
      }
    }
  });

  it("ignores a WING_HOST that cannot be a host (logged), instead of throwing", () => {
    process.env.WING_HOST = "http://wing.lan/";
    expect(envWingHost()).to.equal("");
    expect(defaultWingConfigFromEnv().host).to.equal("");
    expect(errors.join("\n")).to.match(/WING_HOST ignored/);
    process.env.WING_HOST = " 10.0.0.9 ";
    expect(defaultWingConfigFromEnv().host).to.equal("10.0.0.9");
  });

  it("leaves another refused variable at its default instead of throwing", () => {
    process.env.WING_OSC_PORT = "99999";
    expect(defaultWingConfigFromEnv().oscPort).to.equal(2223);
    expect(errors.join("\n")).to.match(/oscPort/);
  });

  it("does not read the environment for a valid stored config", () => {
    let calls = 0;
    const loaded = parseStoredWingConfig({ host: "10.0.0.1" }, () => {
      calls++;
      throw new Error("not needed");
    });
    expect(loaded?.config.host).to.equal("10.0.0.1");
    expect(calls).to.equal(0);
  });

  it("starts on a valid stored config with a malformed WING_HOST", async () => {
    process.env.WING_HOST = "10.0.0.9:2223";
    const store = memoryStore({ host: "", warmCacheOnConnect: false });
    plugin = new WingPlugin(store, new EventBus());
    await plugin.start();
    expect((plugin.getConfig() as WingConfig).host).to.equal("");
    // A save before or after start leans on the same fallback.
    await plugin.setConfig({ ...store.stored(), showMode: true });
    expect(store.stored().showMode).to.equal(true);
  });

  it("starts on a stored config that needs the fallback, with a malformed WING_HOST", async () => {
    process.env.WING_HOST = "a b";
    const store = memoryStore({ host: "", oscPort: "x", warmCacheOnConnect: false });
    plugin = new WingPlugin(store, new EventBus());
    await plugin.start();
    expect((plugin.getConfig() as WingConfig).oscPort).to.equal(2223);
  });
});

describe("console A's host format", () => {
  let plugin: WingPlugin | null = null;
  afterEach(async () => {
    await plugin?.stop();
    plugin = null;
  });

  it("refuses a new malformed or IPv6 host as peerHost is refused, keeps a stored one", async () => {
    const store = memoryStore({ host: "", warmCacheOnConnect: false });
    plugin = new WingPlugin(store, new EventBus());
    await plugin.start();
    for (const bad of ["fe80::1", "::1", "127.1", "a..b", "-wing.lan", "0x7f000001"]) {
      let refused: unknown = null;
      await plugin.setConfig({ ...store.stored(), host: bad }).catch((err: unknown) => (refused = err));
      expect(String(refused), bad).to.match(/^.*host ".*" is (an IPv6 address|not a valid hostname)/);
    }
    expect(store.stored().host).to.equal("");
    await plugin.stop();
    // A stored one is kept, and an unrelated save goes through.
    const stored = memoryStore({ host: "-wing.lan", warmCacheOnConnect: false });
    plugin = new WingPlugin(stored, new EventBus());
    await plugin.start();
    await plugin.setConfig({ ...stored.stored(), showMode: true });
    expect(stored.stored()).to.include({ host: "-wing.lan", showMode: true });
    // Retyped in another case it is still the stored console (consoleHost), not a new host: kept too.
    await plugin.setConfig({ ...stored.stored(), host: "-WING.lan", showMode: false });
    expect(stored.stored()).to.include({ host: "-WING.lan", showMode: false });
  });

  it("refuses a new malformed sync.peerHost through the plugin config route too, keeps a stored one", async () => {
    const store = memoryStore({ host: "", warmCacheOnConnect: false, sync: { enabled: false, peerHost: "10.0.0.2" } });
    plugin = new WingPlugin(store, new EventBus());
    await plugin.start();
    for (const bad of ["fe80::1", "a..b", "-wing.lan", "300.1.1.1"]) {
      let refused: unknown = null;
      const current = store.stored();
      await plugin.setConfig({ ...current, sync: { ...current.sync, peerHost: bad } }).catch((err: unknown) => (refused = err));
      expect(String(refused), bad).to.match(/peerHost ".*" is (an IPv6 address|not a valid hostname)/);
    }
    expect(store.stored().sync?.peerHost).to.equal("10.0.0.2");
    await plugin.stop();
    const stored = memoryStore({ host: "", warmCacheOnConnect: false, sync: { enabled: false, peerHost: "-wing-b.lan" } });
    plugin = new WingPlugin(stored, new EventBus());
    await plugin.start();
    await plugin.setConfig({ ...stored.stored(), showMode: true });
    expect(stored.stored().sync?.peerHost).to.equal("-wing-b.lan");
    expect(stored.stored().showMode).to.equal(true);
    const saved = stored.stored();
    await plugin.setConfig({ ...saved, sync: { ...saved.sync, peerHost: "-Wing-B.lan" } });
    expect(stored.stored().sync?.peerHost).to.equal("-Wing-B.lan");
  });

  it("ignores a malformed WING_HOST too", () => {
    const saved = process.env.WING_HOST;
    const error = console.error;
    console.error = () => undefined;
    try {
      process.env.WING_HOST = "fe80::1";
      expect(envWingHost()).to.equal("");
      process.env.WING_HOST = "wing-a.lan";
      expect(envWingHost()).to.equal("wing-a.lan");
    } finally {
      console.error = error;
      if (saved === undefined) {
        delete process.env.WING_HOST;
      } else {
        process.env.WING_HOST = saved;
      }
    }
  });
});
