// A native bridge port that cannot be listened on: this server's own HTTP port is refused at save
// time (422, said plainly), and any other failure to listen is reported per listener, in words, and
// cleared once the listener starts, is turned off or its settings change (it used to stay forever in
// the one `lastError`, shown under the OSC port).

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { expect } from "chai";
import dgram from "node:dgram";
import net from "node:net";
import { EventBus } from "../../../src/core/event-bus.js";
import { configureBridge, WingBridge, type BridgeSettings } from "../../../src/plugins/wing/wing-bridge.js";
import { emptyBridgeSafes, WingConfigSchema, type HttpListen, type WingConfig } from "../../../src/plugins/wing/wing-config.js";
import { WingValueError } from "../../../src/plugins/wing/wing-errors.js";
import { validateConfigChange, WingPlugin, type WingPluginContext } from "../../../src/plugins/wing/wing-plugin.js";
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
    await plugin?.stop();
    plugin = null;
  });
  const http = (port: number, host = ""): { httpListen: HttpListen } => ({ httpListen: { port, host } });

  it("is refused at save time (a value refused, naming the setting), not accepted to fail listening", async () => {
    let stored: unknown = { host: "", warmCacheOnConnect: false, bridgeEnabled: false, bridgeNative: true };
    plugin = new WingPlugin({ get: () => stored, set: async (c: unknown) => void (stored = c) }, new EventBus(), http(8970));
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
      http(8970),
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

  it("is fine on another interface than the HTTP server's (both bound to one address each)", async () => {
    let stored: unknown = { host: "", warmCacheOnConnect: false, bridgeEnabled: false, bridgeNative: true, bridgeBindAddress: "127.0.0.2" };
    plugin = new WingPlugin({ get: () => stored, set: async (c: unknown) => void (stored = c) }, new EventBus(), http(8970, "127.0.0.1"));
    await plugin.start();
    await plugin.setConfig({ ...(stored as WingConfig), bridgeEnabled: true, bridgeNativePort: 8970 });
    expect((stored as WingConfig).bridgeNativePort).to.equal(8970);
    // Every interface on either side meets the other.
    const config = (bind: string) => WingConfigSchema.parse({ host: "", bridgeEnabled: true, bridgeNative: true, bridgeNativePort: 8970, bridgeBindAddress: bind });
    expect(() => validateConfigChange(null, config(""), { port: 8970, host: "127.0.0.1" })).to.throw(WingValueError);
    expect(() => validateConfigChange(null, config("127.0.0.1"), { port: 8970, host: "" })).to.throw(WingValueError);
    expect(() => validateConfigChange(null, config("localhost"), { port: 8970, host: "127.0.0.1" })).to.throw(WingValueError);
    expect(() => validateConfigChange(null, config("10.0.0.5"), { port: 8970, host: "127.0.0.1" })).to.not.throw();
  });

  it("stored on it, is not bound at startup (the dashboard's port is left free) and says why in its listen error", async () => {
    const taken = await takenTcpPort();
    const port = taken.port;
    await taken.release();
    const original = console.error;
    console.error = () => {};
    try {
      const stored: unknown = { host: "127.0.0.1", oscPort: 1, warmCacheOnConnect: false, bridgeEnabled: true, bridgeOsc: false, bridgeNative: true, bridgeNativePort: port, bridgeBindAddress: "127.0.0.1" };
      plugin = new WingPlugin({ get: () => stored, set: async () => {} }, new EventBus(), http(port));
      await plugin.start();
      const ctx = (plugin as unknown as { buildContext(): WingPluginContext }).buildContext();
      const status = ctx.bridge.getStatus();
      expect(status.native.proxy).to.equal(null);
      expect(status.listenErrors.native).to.match(new RegExp(`^The native bridge was not started: port ${port} is this server's own web and MCP port`));
      // The HTTP server can still have it.
      const again = net.createServer();
      await new Promise<void>((resolve, reject) => {
        again.once("error", reject);
        again.listen(port, "127.0.0.1", () => resolve());
      });
      await new Promise<void>((resolve) => again.close(() => resolve()));
    } finally {
      console.error = original;
    }
  });
});

describe("The bridge's dry run", () => {
  let plugin: WingPlugin | null = null;
  afterEach(async () => {
    await plugin?.stop();
    plugin = null;
  });

  it("tries the port for real: one taken by another program is refused, naming its setting; the bridge's own is free", async () => {
    const taken = await takenTcpPort();
    const udp = dgram.createSocket("udp4");
    await new Promise<void>((resolve) => udp.bind(0, "127.0.0.1", () => resolve()));
    const udpPort = udp.address().port;
    try {
      const stored: unknown = { host: "127.0.0.1", oscPort: 1, warmCacheOnConnect: false, bridgeEnabled: true, bridgeOsc: true, bridgeOscPort: 3999, bridgeNative: true, bridgeNativePort: 3998, bridgeBindAddress: "127.0.0.1" };
      plugin = new WingPlugin({ get: () => stored, set: async () => {} }, new EventBus());
      await plugin.start();
      const ctx = (plugin as unknown as { buildContext(): WingPluginContext }).buildContext();
      const refusal = (input: Parameters<typeof configureBridge>[1]) =>
        configureBridge(ctx, input).then(
          () => null,
          (err: unknown) => err,
        );
      const native = await refusal({ nativePort: taken.port, dryRun: true });
      expect(native).to.be.instanceOf(WingValueError);
      expect((native as Error).message).to.equal(`bridgeNativePort: the native bridge would not listen: port ${taken.port} is already in use (by another program, or by this server itself): pick another port.`);
      const osc = await refusal({ oscPort: udpPort, dryRun: true });
      expect((osc as Error).message).to.match(new RegExp(`^bridgeOscPort: the OSC bridge would not listen: port ${udpPort} is already in use`));
      // Its own live ports: free (the save restarts them).
      expect(await refusal({ name: "FOH", dryRun: true })).to.equal(null);
      expect(await refusal({ nativePort: 3997, dryRun: true })).to.equal(null);
    } finally {
      await taken.release();
      await new Promise<void>((resolve) => udp.close(() => resolve()));
    }
  });

  it("'Nothing to change' does not offer dryRun (or confirm) as a field to pass", async () => {
    plugin = new WingPlugin({ get: () => ({ host: "", warmCacheOnConnect: false }), set: async () => {} }, new EventBus());
    await plugin.start();
    const ctx = (plugin as unknown as { buildContext(): WingPluginContext }).buildContext();
    const err = await Promise.resolve()
      .then(() => configureBridge(ctx, { dryRun: true }))
      .then(
      () => null,
      (e: unknown) => e,
    );
    expect((err as Error).message).to.match(/^Nothing to change/);
    expect((err as Error).message).to.not.match(/dryRun|confirm/);
  });

  it("refuses what the save refuses beyond the schema (validateConfigChange): a new malformed host or peer host", () => {
    const stored = WingConfigSchema.parse({ host: "127.0.0.1", sync: { peerHost: "10.0.0.2" } });
    expect(() => validateConfigChange(stored, { ...stored, host: "::ffff:127.0.0.1" }, null)).to.throw(WingValueError, /IPv4 only/);
    expect(() => validateConfigChange(stored, { ...stored, sync: { ...stored.sync!, peerHost: "a..b" } }, null)).to.throw(WingValueError);
    expect(() => validateConfigChange(stored, { ...stored, host: "127.0.0.1" }, null)).to.not.throw();
  });
});

describe("The bridge's listeners after a failure", () => {
  let bridge: WingBridge;
  const original = console.error;
  beforeEach(() => {
    console.error = () => {};
    bridge = new WingBridge(new WingStateCache());
  });
  afterEach(async () => {
    console.error = original;
    await bridge.close();
  });

  it("are tried again when the same settings are saved again (the port freed meanwhile)", async () => {
    const taken = await takenTcpPort();
    await bridge.configure(settings({ nativePort: taken.port }));
    expect(bridge.getStatus().listenErrors.native).to.not.equal(null);
    await taken.release();
    await bridge.configure(settings({ nativePort: taken.port }));
    expect(bridge.getStatus().listenErrors.native).to.equal(null);
    expect(bridge.getStatus().native.proxy?.listening).to.equal(true);
  });

  it("keep console B's meters error (lastError) through an unrelated change; a console moved clears it", async () => {
    await bridge.configure(settings({ native: false }));
    (bridge as unknown as { lastError: string | null }).lastError = "console B meters: refused";
    await bridge.configure(settings({ native: false, protectGlobal: true, profiles: [] }));
    expect(bridge.getStatus().lastError).to.equal("console B meters: refused");
    await bridge.configure(settings({ native: false, peerHost: "127.0.0.9", protectGlobal: true }));
    expect(bridge.getStatus().lastError).to.equal(null);
  });

  it("a case-only retype saved while the OSC listener restarts is shown by the listener that restart starts", async () => {
    const first = bridge.configure(settings({ native: false, osc: true, oscPort: 0, consoleHost: "localhost", consoleOscPort: 2223 }));
    const second = bridge.configure(settings({ native: false, osc: true, oscPort: 0, consoleHost: "LocalHost", consoleOscPort: 2223 }));
    await Promise.all([first, second]);
    expect(bridge.getStatus().osc?.consoles?.A.endpoint).to.equal("LocalHost:2223");
  });
});


describe("A listener's failure, wherever the bridge is summed up", () => {
  let plugin: WingPlugin | null = null;
  const original = console.error;
  afterEach(async () => {
    console.error = original;
    await plugin?.stop();
    plugin = null;
  });

  it("the status tool, the health check and the status say why the OSC bridge does not listen", async () => {
    console.error = () => {};
    const udp = dgram.createSocket("udp4");
    await new Promise<void>((resolve) => udp.bind(0, "127.0.0.1", () => resolve()));
    const port = udp.address().port;
    try {
      const stored: unknown = { host: "127.0.0.1", oscPort: 1, warmCacheOnConnect: false, bridgeEnabled: true, bridgeOsc: true, bridgeOscPort: port, bridgeBindAddress: "127.0.0.1" };
      plugin = new WingPlugin({ get: () => stored, set: async () => {} }, new EventBus());
      await plugin.start();
      const server = new McpServer({ name: "listen-errors-test", version: "0.0.0" });
      plugin.registerTools(server);
      const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "listen-errors-test-client", version: "0.0.0" });
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      const answer = await client.callTool({ name: "wing_bridge_status", arguments: {} });
      const text = (answer.content as { type: string; text: string }[])[0]?.text ?? "";
      expect(text).to.include(`OSC not listening (The OSC bridge could not listen: port ${port} is already in use`);
      const health = (plugin as unknown as { bridgeHealth(): { lastError: string | null; listenError: string | null } }).bridgeHealth();
      expect(health.lastError).to.match(/^The OSC bridge could not listen/);
      expect(health.listenError).to.match(/^The OSC bridge could not listen/);
      const ctx = (plugin as unknown as { buildContext(): WingPluginContext }).buildContext();
      expect(ctx.bridge.getStatus().listenError).to.match(/^The OSC bridge could not listen/);
      await client.close();
    } finally {
      await new Promise<void>((resolve) => udp.close(() => resolve()));
    }
  });
});
