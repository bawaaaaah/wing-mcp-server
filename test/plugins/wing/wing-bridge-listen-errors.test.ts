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
import { fieldProblemText, WingValueError } from "../../../src/plugins/wing/wing-errors.js";
import { validateConfigChange, WingPlugin, type WingPluginContext } from "../../../src/plugins/wing/wing-plugin.js";
import { WingStateCache } from "../../../src/plugins/wing/wing-state-cache.js";
import { bridgeInternals } from "./bridge-internals.js";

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

  // Review of 4345fe8: 127.0.0.1 and ::1 were both "loopback", refused on one port though two
  // sockets there never meet.
  it("IPv4 and IPv6 loopback do not meet; a wildcard meets its own family (\"::\" dual-stack: both)", () => {
    const config = (bind: string) => WingConfigSchema.parse({ host: "", bridgeEnabled: true, bridgeOsc: false, bridgeNative: true, bridgeNativePort: 8970, bridgeBindAddress: bind });
    const clash = (bind: string, httpHost: string) => () => validateConfigChange(null, config(bind), { port: 8970, host: httpHost });
    expect(clash("127.0.0.1", "::1")).to.not.throw();
    expect(clash("::1", "127.0.0.1")).to.not.throw();
    expect(clash("0.0.0.0", "::1")).to.not.throw();
    expect(clash("ip6-localhost", "127.0.0.1")).to.not.throw();
    expect(clash("::1", "::1")).to.throw(WingValueError);
    expect(clash("0:0:0:0:0:0:0:1", "::1")).to.throw(WingValueError);
    expect(clash("::", "127.0.0.1")).to.throw(WingValueError);
    expect(clash("0.0.0.0", "127.0.0.1")).to.throw(WingValueError);
    expect(clash("localhost", "::1")).to.throw(WingValueError);
    expect(clash("localhost", "127.0.0.1")).to.throw(WingValueError);
    expect(clash("ip6-localhost", "")).to.throw(WingValueError);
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

/** A port free right now (bound on port 0, released): `protocol` "udp" or "tcp". */
async function freePort(protocol: "tcp" | "udp"): Promise<number> {
  if (protocol === "tcp") {
    const t = await takenTcpPort();
    await t.release();
    return t.port;
  }
  const udp = dgram.createSocket("udp4");
  await new Promise<void>((resolve) => udp.bind(0, "127.0.0.1", () => resolve()));
  const port = udp.address().port;
  await new Promise<void>((resolve) => udp.close(() => resolve()));
  return port;
}

/** The dry run's refusal as the 422 says it ("field: why"), null when none. */
async function probed(bridge: WingBridge, next: BridgeSettings): Promise<string | null> {
  const problem = await bridge.probeListeners(next);
  return problem === null ? null : fieldProblemText(problem);
}

// Review of 4345fe8: the dry run tried every listener of the target config, so one already failing
// (another program on the native port) refused any dry run, even a name; a new interface at the same
// port was never tried; it ran beside a restart, binding the port the restart was about to take.
describe("The bridge's dry run, judged on what the save changes", () => {
  let bridge: WingBridge;
  const original = console.error;
  const held: { release: () => Promise<void> }[] = [];
  beforeEach(() => {
    console.error = () => {};
    bridge = new WingBridge(new WingStateCache());
  });
  afterEach(async () => {
    console.error = original;
    await bridge.close();
    for (const h of held.splice(0)) {
      await h.release();
    }
  });

  it("with the native listener failing, another change passes; a changed native port that is taken is refused", async () => {
    const taken = await takenTcpPort();
    const other = await takenTcpPort();
    held.push(taken, other);
    const base = settings({ osc: true, oscPort: await freePort("udp"), nativePort: taken.port });
    await bridge.configure(base);
    expect(bridge.getStatus().listenErrors.native).to.not.equal(null);
    expect(await probed(bridge, { ...base, name: "FOH" })).to.equal(null);
    expect(await probed(bridge, { ...base, oscPort: await freePort("udp") })).to.equal(null);
    expect(await probed(bridge, { ...base, nativePort: other.port })).to.match(new RegExp(`^bridgeNativePort: the native bridge would not listen: port ${other.port} is already in use`));
  });

  it("a new interface at the same ports is tried: one that is not this machine's is refused", async () => {
    const base = settings({ osc: true, oscPort: await freePort("udp"), nativePort: await freePort("tcp") });
    await bridge.configure(base);
    expect(bridge.getStatus().listenError).to.equal(null);
    expect(await probed(bridge, { ...base, bindAddress: "203.0.113.9" })).to.match(/would not listen: the bridge's interface address is not one of this machine's/);
    expect(await probed(bridge, { ...base, bindAddress: "0.0.0.0" })).to.equal(null);
  });

  it("a dry run sent while a restart runs waits for it (never binds the port the restart takes)", async () => {
    const first = settings({ native: false, osc: true, oscPort: await freePort("udp") });
    await bridge.configure(first);
    // Another console: the listener restarts on the same port; the dry run is sent once it is stopped.
    // A slow restart: stopped, then started 50 ms later (the window a real one has while it closes and binds).
    const inner = bridgeInternals(bridge) as unknown as { osc: unknown; restartOsc(s: BridgeSettings): Promise<void>; stopOsc(): Promise<void> };
    const restart = inner.restartOsc.bind(bridge);
    inner.restartOsc = async (next) => {
      await inner.stopOsc();
      await new Promise((resolve) => setTimeout(resolve, 50));
      return restart(next);
    };
    const s = { ...first, consoleHost: "127.0.0.2" };
    let restarted = false;
    const saving = bridge.configure(s).then(() => (restarted = true));
    for (let i = 0; i < 100 && inner.osc !== null; i++) {
      await Promise.resolve();
    }
    expect(inner.osc).to.equal(null);
    expect(await probed(bridge, s)).to.equal(null);
    // Answered once the restart is done, never while the listener is down.
    expect(restarted).to.equal(true);
    await saving;
    expect(bridge.getStatus().listenErrors.osc).to.equal(null);
    expect(bridge.getStatus().osc?.enabled).to.equal(true);
  });

  // Review of 77e3487: the dry run counted a port another listener held as free, but the save started
  // the OSC listener before stopping that one: it passed, then the OSC bridge stayed down.
  it("ports that change hands in one save: the dry run passes and every listener is up after it", async () => {
    const [a, b] = [await freePort("udp"), await freePort("udp")];
    for (const bindAddress of ["", "127.0.0.1"]) {
      const base = settings({ osc: true, oscPort: a, nativePort: b, discovery: true, consoleDiscoveryPort: 8959, bindAddress });
      await bridge.configure(base);
      expect(bridge.getStatus().listenError).to.equal(null);
      // Swapped (discovery answers on UDP at the native port).
      const swapped = { ...base, oscPort: b, nativePort: a };
      expect(await probed(bridge, swapped), `swap, ${bindAddress}`).to.equal(null);
      await bridge.configure(swapped);
      expect(bridge.getStatus().listenError, `swap, ${bindAddress}`).to.equal(null);
      // Discovery off, the OSC listener moved onto its port.
      const taken = { ...swapped, discovery: false, oscPort: a };
      expect(await probed(bridge, taken), `discovery's port, ${bindAddress}`).to.equal(null);
      await bridge.configure(taken);
      expect(bridge.getStatus().listenError, `discovery's port, ${bindAddress}`).to.equal(null);
      expect(bridge.getStatus().osc?.enabled).to.equal(true);
    }
  });

  it("a port another listener keeps is not counted as free", async () => {
    const base = settings({ osc: true, oscPort: await freePort("udp"), nativePort: await freePort("udp"), discovery: true, consoleDiscoveryPort: 8959 });
    await bridge.configure(base);
    expect(bridge.getStatus().listenError).to.equal(null);
    expect(await probed(bridge, { ...base, oscPort: base.nativePort })).to.match(/^bridgeOscPort: the OSC bridge would not listen: port \d+ is already in use/);
  });

  it("two quick saves after a failure restart the listener once (the error is read in the queue)", async () => {
    const udp = dgram.createSocket("udp4");
    await new Promise<void>((resolve) => udp.bind(0, "127.0.0.1", () => resolve()));
    const port = udp.address().port;
    const s = settings({ native: false, osc: true, oscPort: port });
    await bridge.configure(s);
    expect(bridge.getStatus().listenErrors.osc).to.not.equal(null);
    await new Promise<void>((resolve) => udp.close(() => resolve()));
    const inner = bridgeInternals(bridge) as unknown as { restartOsc(s: BridgeSettings): Promise<void> };
    const restart = inner.restartOsc.bind(bridge);
    let restarts = 0;
    inner.restartOsc = (next) => {
      restarts++;
      return restart(next);
    };
    await Promise.all([bridge.configure(s), bridge.configure(s)]);
    expect(restarts).to.equal(1);
    expect(bridge.getStatus().listenErrors.osc).to.equal(null);
  });
});

// Review of 4345fe8: the WING? responder announced the native port while the native listener was
// refused (this server's own HTTP port) or could not listen: tablets were sent to nothing, or to
// whatever holds the port.
describe("The discovery responder and the native listener", () => {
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

  it("does not announce while the native listener is refused", async () => {
    const port = await freePort("tcp");
    await bridge.configure(settings({ discovery: true, consoleDiscoveryPort: await freePort("udp"), nativePort: port, nativeRefusal: `bridgeNativePort: port ${port} is this server's own web and MCP port` }));
    expect(bridge.getStatus().listenErrors.native).to.match(/^The native bridge was not started/);
    // Said, not only left out (review of 77e3487): no error of its own told why no tablet finds it.
    expect(bridge.getStatus().listenErrors.discovery).to.match(/^Discovery is not answered, .* the native bridge, which is not listening/);
    expect(bridge.getStatus().discovery.responder).to.equal(null);
  });

  it("does not announce while the native listener cannot listen, and does once it listens", async () => {
    const taken = await takenTcpPort();
    const s = settings({ discovery: true, nativePort: taken.port, consoleDiscoveryPort: await freePort("udp") });
    await bridge.configure(s);
    expect(bridge.getStatus().listenErrors.native).to.not.equal(null);
    expect(bridge.getStatus().discovery.responder).to.equal(null);
    await taken.release();
    await bridge.configure(s);
    expect(bridge.getStatus().listenErrors.native).to.equal(null);
    expect(bridge.getStatus().listenErrors.discovery).to.equal(null);
    expect(bridge.getStatus().discovery.responder).to.not.equal(null);
  });
});
