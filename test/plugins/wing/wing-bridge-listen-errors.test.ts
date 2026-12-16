// A native bridge port that cannot be listened on: this server's own HTTP port is refused at save
// time (422, said plainly), and any other failure to listen is reported per listener, in words, and
// cleared once the listener starts, is turned off or its settings change (it used to stay forever in
// the one `lastError`, shown under the OSC port).

import { expect } from "chai";
import net from "node:net";
import { EventBus } from "../../../src/core/event-bus.js";
import { configureBridge, WingBridge, type BridgeSettings } from "../../../src/plugins/wing/wing-bridge.js";
import { emptyBridgeSafes, setServerHttpPort, type WingConfig } from "../../../src/plugins/wing/wing-config.js";
import { WingValueError } from "../../../src/plugins/wing/wing-errors.js";
import { WingPlugin, type WingPluginContext } from "../../../src/plugins/wing/wing-plugin.js";
import { WingStateCache } from "../../../src/plugins/wing/wing-state-cache.js";

async function takenTcpPort(): Promise<{ port: number; release: () => Promise<void> }> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return { port, release: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

function settings(overrides: Partial<BridgeSettings> = {}): BridgeSettings {
  return {
    enabled: true,
    osc: false,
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
    profiles: [],
    consoleHost: "127.0.0.1",
    consoleOscPort: 1,
    consoleNativePort: 1,
    consoleDiscoveryPort: 0,
    defaultConsole: "A",
    peerHost: "",
    ...overrides,
  };
}

describe("The bridge's listen errors", () => {
  let bridge: WingBridge;
  let taken: { port: number; release: () => Promise<void> };
  const original = console.error;

  beforeEach(async () => {
    console.error = () => {};
    bridge = new WingBridge(new WingStateCache());
    taken = await takenTcpPort();
  });

  afterEach(async () => {
    console.error = original;
    await bridge.close();
    await taken.release();
  });

  it("says why the native listener failed, in words, next to its own listener (not the OSC one's)", async () => {
    await bridge.configure(settings({ nativePort: taken.port }));
    const status = bridge.getStatus();
    expect(status.listenErrors.native).to.equal(`The native bridge could not listen: port ${taken.port} is already in use (by another program, or by this server itself): pick another port.`);
    expect(status.listenErrors.osc).to.equal(null);
    expect(status.lastError).to.equal(null);
  });

  it("clears it once the listener starts on another port", async () => {
    await bridge.configure(settings({ nativePort: taken.port }));
    expect(bridge.getStatus().listenErrors.native).to.not.equal(null);
    await bridge.configure(settings({ nativePort: 0 }));
    expect(bridge.getStatus().listenErrors.native).to.equal(null);
    expect(bridge.getStatus().native.proxy?.listening).to.equal(true);
  });

  it("clears it when the bridge or native apps are turned off", async () => {
    await bridge.configure(settings({ nativePort: taken.port }));
    await bridge.configure(settings({ nativePort: taken.port, enabled: false }));
    expect(bridge.getStatus().listenErrors.native).to.equal(null);
    await bridge.configure(settings({ nativePort: taken.port }));
    expect(bridge.getStatus().listenErrors.native).to.not.equal(null);
    await bridge.configure(settings({ nativePort: taken.port, native: false }));
    expect(bridge.getStatus().listenErrors.native).to.equal(null);
  });
});

describe("The native bridge on this server's own HTTP port", () => {
  let plugin: WingPlugin | null = null;
  afterEach(async () => {
    setServerHttpPort(null);
    await plugin?.stop();
    plugin = null;
  });

  it("is refused at save time (a value refused, naming the setting), not accepted to fail listening", async () => {
    setServerHttpPort(8970);
    let stored: unknown = { host: "", warmCacheOnConnect: false, bridgeEnabled: false, bridgeNative: true };
    plugin = new WingPlugin({ get: () => stored, set: async (c: unknown) => void (stored = c) }, new EventBus());
    await plugin.start();
    const refused = await plugin.setConfig({ ...(stored as WingConfig), bridgeEnabled: true, bridgeNativePort: 8970 }).then(
      () => null,
      (err: unknown) => err,
    );
    expect(refused).to.be.instanceOf(WingValueError);
    expect(String((refused as Error).message)).to.match(/^bridgeNativePort: port 8970 is this server's own web and MCP port/);
    expect(plugin.configRefusal(refused)?.status).to.equal(422);
    expect((stored as WingConfig).bridgeEnabled).to.equal(false);
    // Another port, or the bridge off with that port: saved.
    await plugin.setConfig({ ...(stored as WingConfig), bridgeNativePort: 8970 });
    expect((stored as WingConfig).bridgeNativePort).to.equal(8970);
  });

  it("a dry run says what the save would refuse, before the dashboard asks anything, and saves nothing", async () => {
    setServerHttpPort(8970);
    let stored: unknown = { host: "", warmCacheOnConnect: false, bridgeEnabled: true, bridgeNative: true, bridgeNativePort: 3222 };
    let writes = 0;
    plugin = new WingPlugin(
      {
        get: () => stored,
        set: async (c: unknown) => {
          writes++;
          stored = c;
        },
      },
      new EventBus(),
    );
    await plugin.start();
    const ctx = (plugin as unknown as { buildContext(): WingPluginContext }).buildContext();
    const refused = await configureBridge(ctx, { nativePort: 8970, dryRun: true }).then(
      () => null,
      (err: unknown) => err,
    );
    expect(refused).to.be.instanceOf(WingValueError);
    expect(String((refused as Error).message)).to.match(/^bridgeNativePort: port 8970/);
    const zod = await configureBridge(ctx, { oscPort: 3222, discovery: true, dryRun: true }).then(
      () => null,
      (err: unknown) => err,
    );
    expect(String((zod as Error).message)).to.match(/^bridgeNativePort: With discovery on/);
    const before = writes;
    await configureBridge(ctx, { nativePort: 3333, dryRun: true });
    expect(writes).to.equal(before);
    expect((stored as WingConfig).bridgeNativePort).to.equal(3222);
  });
});
