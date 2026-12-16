// A console's address is compared case-insensitively everywhere it decides something: "WING.local"
// and "wing.local" are one console (consoleAddress). Retyping a host in another case must not reopen
// a client, re-key the bridge, reset a native lane or ask show mode for a confirmation.

import { expect } from "chai";
import dgram from "node:dgram";
import type { AddressInfo } from "node:net";
import type { ScopedConfigStore } from "../../../src/core/config-store.js";
import { EventBus } from "../../../src/core/event-bus.js";
import { WingBridge, type BridgeSettings } from "../../../src/plugins/wing/wing-bridge.js";
import { WingBridgeOsc } from "../../../src/plugins/wing/wing-bridge-osc.js";
import { WingNativeProxy } from "../../../src/plugins/wing/wing-bridge-native.js";
import type { ClientPolicy } from "../../../src/plugins/wing/wing-bridge-safes.js";
import { routedTo } from "../../../src/plugins/wing/wing-bridge-route.js";
import { consoleAddress, consoleHost, consoleLabel, resolverSpelling } from "../../../src/plugins/wing/wing-console-address.js";
import { BridgeProfileSchema, bridgeConfigDefaults, emptyBridgeSafes, hostFormatProblem, syncPeerHostClash, WingConfigSchema, type WingConfig } from "../../../src/plugins/wing/wing-config.js";
import { WingValueError } from "../../../src/plugins/wing/wing-errors.js";
import { WingStateCache } from "../../../src/plugins/wing/wing-state-cache.js";
import { WingOscClient } from "../../../src/plugins/wing/wing-osc-client.js";
import { WingPlugin } from "../../../src/plugins/wing/wing-plugin.js";
import { bridgeRoutingChangesNeedingConfirm, syncChangesNeedingConfirm } from "../../../src/plugins/wing/wing-show-mode.js";
import { encodeNodeId, TOKEN_DATA_REQUEST, TOKEN_DEF_REQUEST, TOKEN_ROOT } from "../../../src/plugins/wing/wing-native-codec.js";
import { NativeTestClient, WingNativeMock } from "./wing-native-mock.js";
import { WingMockServer } from "./wing-mock-server.js";
import { WingMeterSimulator } from "./wing-meter-simulator.js";

async function waitFor(condition: () => boolean, timeoutMs = 3000, what = "condition"): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function freeUdpPort(): Promise<number> {
  const socket = dgram.createSocket("udp4");
  await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", () => resolve()));
  const { port } = socket.address() as AddressInfo;
  await new Promise<void>((resolve) => socket.close(() => resolve()));
  return port;
}

const emptyPolicy = { profile: null, empty: true, refusalFor: () => null, allowsUnmapped: true, walkPatterns: () => [] } as unknown as ClientPolicy;

describe("consoleAddress: one console whatever the case of its host", () => {
  it("trims and lower-cases the host, keeps the port", () => {
    expect(consoleAddress("  WING.Local ", 2223)).to.equal("wing.local:2223");
    expect(consoleAddress("wing.local", 2223)).to.equal(consoleAddress("WING.local", 2223));
    expect(consoleAddress("wing.local", 2223)).to.not.equal(consoleAddress("wing.local", 2224));
    expect(consoleHost("")).to.equal("");
  });

  it("keys a host trimmed and lower-cased only: a spelling that may resolve or be refused differently is another key", () => {
    expect(consoleHost("wing.local.")).to.not.equal(consoleHost("wing.local"));
    expect(consoleHost("::ffff:127.0.0.1")).to.not.equal(consoleHost("127.0.0.1"));
    expect(consoleHost("127.1")).to.not.equal(consoleHost("127.0.0.1"));
    expect(consoleHost("0x7f.1")).to.not.equal(consoleHost("127.0.0.1"));
    for (const host of ["WING.local.", "[FE80::0001]", "::FFFF:7F00:1", "0x7f.1", " Wing-B.Local "]) {
      expect(consoleHost(consoleHost(host)), host).to.equal(consoleHost(host));
    }
  });

  it("resolverSpelling (the clash rules' layer) still reads trailing dot, IPv6 and legacy IPv4 spellings as one host", () => {
    expect(resolverSpelling("wing.local.")).to.equal("wing.local");
    expect(resolverSpelling("[FE80::0001]")).to.equal("fe80::1");
    expect(resolverSpelling("::ffff:10.0.0.2")).to.equal("10.0.0.2");
    expect(resolverSpelling("10.1")).to.equal("10.0.0.1");
    expect(syncPeerHostClash("10.0.0.2", { enabled: true, peerHost: "::ffff:10.0.0.2", peerOscPort: 2223 }, 2223)).to.not.equal(null);
  });

  it("keeps this machine's spellings apart (another socket), where the sync clash check reads them as one", () => {
    expect(consoleHost("localhost")).to.not.equal(consoleHost("127.0.0.1"));
    expect(consoleHost("::1")).to.not.equal(consoleHost("127.0.0.1"));
    expect(syncPeerHostClash("127.0.0.1", { enabled: true, peerHost: "localhost", peerOscPort: 2223 }, 2223)).to.not.equal(null);
    expect(syncPeerHostClash("WING.local", { enabled: true, peerHost: "wing.local.", peerOscPort: 2223 }, 2223)).to.not.equal(null);
  });

  it("shows the host as typed (consoleLabel), keys it as compared (consoleAddress)", () => {
    expect(consoleLabel(" WING.local ", 2223)).to.equal("WING.local:2223");
  });

  it("the stored config keeps the host as the operator typed it", () => {
    const parsed = WingConfigSchema.parse({ host: "WING.local", sync: { peerHost: "Wing-B.Local" } });
    expect(parsed.host).to.equal("WING.local");
    expect(parsed.sync?.peerHost).to.equal("Wing-B.Local");
  });
});

describe("WingPlugin: a host retyped in another case is the same console", () => {
  const base = (overrides: Partial<WingConfig> = {}): WingConfig => ({
    host: "wing.local",
    oscPort: 2223,
    discoveryPort: 2222,
    meterTcpPort: 2222,
    meterUdpPort: 14135,
    warmCacheOnConnect: true,
    oscMirrorEnabled: false,
    oscMirrorHost: "",
    oscMirrorPort: 0,
    showMode: false,
    boxMap: {},
    ...bridgeConfigDefaults(),
    ...overrides,
  });
  const store: ScopedConfigStore = { get: () => undefined, set: async () => {} };

  it("does not reconnect console A", () => {
    const plugin = new WingPlugin(store, new EventBus());
    const decide = (plugin as unknown as { connectionSettingsChanged: (p: WingConfig | null, n: WingConfig) => boolean }).connectionSettingsChanged.bind(plugin);
    expect(decide(base(), base({ host: "WING.local" }))).to.equal(false);
    expect(decide(base(), base({ host: "wing-b.local" }))).to.equal(true);
  });

  describe("console B's client (the peer key)", () => {
    let mock: WingMockServer;
    let consoleB: WingMockServer;
    let meters: WingMeterSimulator;
    let plugin: WingPlugin | null = null;

    beforeEach(() => {
      mock = new WingMockServer();
      consoleB = new WingMockServer();
      meters = new WingMeterSimulator();
    });

    afterEach(async () => {
      await plugin?.stop();
      plugin = null;
      await meters.stop();
      await mock.stop();
      await consoleB.stop();
    });

    it("keeps B's client when only the case of its host changes, reopens it for another host", async () => {
      const { oscPort } = await mock.start();
      const { tcpPort } = await meters.start();
      const { oscPort: peerOscPort } = await consoleB.start();
      let stored: unknown = {
        host: "127.0.0.1",
        oscPort,
        meterTcpPort: tcpPort,
        warmCacheOnConnect: false,
        sync: { enabled: true, peerHost: "localhost", peerOscPort },
      };
      plugin = new WingPlugin({ get: () => stored, set: async (c: unknown) => {
        stored = c;
      } }, new EventBus());
      await plugin.start();
      const peerOf = () => (plugin as unknown as { peer: { client: WingOscClient | null } }).peer.client;
      const first = peerOf();
      expect(first).to.not.equal(null);
      const current = stored as WingConfig;
      await plugin.setConfig({ ...current, sync: { ...current.sync!, peerHost: "LOCALHOST" } });
      expect(peerOf(), "same console, other case").to.equal(first);
      await plugin.setConfig({ ...current, sync: { ...current.sync!, peerHost: "127.0.0.1" } });
      expect(peerOf(), "another host").to.not.equal(first);
    });
  });
});

describe("WingPlugin: another spelling of the stored host is a new host", () => {
  let mock: WingMockServer;
  let meters: WingMeterSimulator;
  let plugin: WingPlugin | null = null;
  const original = console.error;

  beforeEach(() => {
    console.error = () => {};
    mock = new WingMockServer();
    meters = new WingMeterSimulator();
  });

  afterEach(async () => {
    console.error = original;
    await plugin?.stop();
    plugin = null;
    await meters.stop();
    await mock.stop();
  });

  it("refuses ::ffff:127.0.0.1 and 127.1 for a stored 127.0.0.1 with the format message, as for any new host", async () => {
    const { oscPort } = await mock.start();
    const { tcpPort } = await meters.start();
    let stored: unknown = { host: "127.0.0.1", oscPort, meterTcpPort: tcpPort, warmCacheOnConnect: false };
    plugin = new WingPlugin({ get: () => stored, set: async (c: unknown) => void (stored = c) }, new EventBus());
    await plugin.start();
    for (const host of ["::ffff:127.0.0.1", "127.1"]) {
      const refused = await plugin.setConfig({ ...(stored as WingConfig), host }).then(
        () => null,
        (err: unknown) => err,
      );
      expect(refused, host).to.be.instanceOf(WingValueError);
      // Named by its field, as every setting refused is (one 422 lists them all, "field: why").
      expect((refused as Error).message, host).to.equal(`host: ${hostFormatProblem(host, "host")}`);
      expect((stored as WingConfig).host).to.equal("127.0.0.1");
    }
    // Another case is still the same host (the stored one kept, nothing refused).
    await plugin.setConfig({ ...(stored as WingConfig), host: " 127.0.0.1 " });
  });

  it("correcting a stored ::ffff:127.0.0.1 to 127.0.0.1 reconnects the client and restarts the bridge's OSC listener on the new host", async () => {
    const { oscPort } = await mock.start();
    const { tcpPort } = await meters.start();
    let stored: unknown = { host: "::ffff:127.0.0.1", oscPort, meterTcpPort: tcpPort, warmCacheOnConnect: false, bridgeEnabled: true, bridgeOscPort: await freeUdpPort(), bridgeBindAddress: "127.0.0.1" };
    plugin = new WingPlugin({ get: () => stored, set: async (c: unknown) => void (stored = c) }, new EventBus());
    await plugin.start();
    const internals = plugin as unknown as { client: WingOscClient | null; bridge: { osc: { endpoints: { A: { host: string } | null } } | null } };
    const clientBefore = internals.client;
    const oscBefore = internals.bridge.osc;
    await plugin.setConfig({ ...(stored as WingConfig), host: "127.0.0.1" });
    await waitFor(() => internals.bridge.osc !== oscBefore && internals.bridge.osc !== null, 3000, "bridge OSC restarted");
    expect(internals.client, "client reopened").to.not.equal(clientBefore);
    expect(internals.client).to.not.equal(null);
    expect(internals.bridge.osc?.endpoints.A?.host).to.equal("127.0.0.1");
    expect(internals.client === null ? null : "client").to.equal("client");
  });
});

describe("The bridge: a host retyped in another case is the same console", () => {
  it("keeps the OSC bridge's console B (and its apps' sockets) when only the case changes", async () => {
    const bridge = new WingBridgeOsc({
      port: 0,
      bindAddress: "127.0.0.1",
      consoleHost: "127.0.0.1",
      consolePort: 1,
      peer: { host: "wing-b.local", port: 2223 },
      routeFor: () => routedTo("A"),
      getPolicy: () => emptyPolicy,
    });
    const peerOf = () => (bridge as unknown as { endpoints: { B: unknown } }).endpoints.B;
    const first = peerOf();
    await bridge.setPeer({ host: "WING-B.local", port: 2223 });
    expect(peerOf()).to.equal(first);
    await bridge.setPeer({ host: "127.0.0.1", port: 2223 });
    expect(peerOf()).to.not.equal(first);
  });

  it("does not reset a native lane (nor let its tablets go) when only the case changes", async () => {
    const B = new WingNativeMock();
    const { port } = await B.start();
    let peer = { host: "localhost", port };
    const proxy = new WingNativeProxy({
      consoleHost: () => "127.0.0.1",
      consolePort: () => 1,
      peerEndpoint: () => peer,
      listenPort: 0,
      bindAddress: "127.0.0.1",
      safety: { hasSafes: () => false, policyFor: () => emptyPolicy, walkTargets: () => [], routeFor: () => routedTo("B") },
    });
    await proxy.start();
    try {
      const tablet = await new NativeTestClient().connect(proxy.port, "127.0.0.1");
      tablet.send([TOKEN_ROOT], [TOKEN_DEF_REQUEST]);
      await waitFor(() => proxy.getStatus().consoles.B.upstream === "connected", 3000, "connected");
      peer = { host: "LOCALHOST", port };
      proxy.recheckRoutes();
      const status = proxy.getStatus().consoles.B;
      expect(status.notice).to.equal(null);
      expect(status.upstream).to.equal("connected");
      expect(tablet.closed).to.equal(false);
      tablet.close();
    } finally {
      await proxy.stop();
      await B.stop();
    }
  });
});

describe("Show-mode gates: a host retyped in another case moves nothing", () => {
  const config = (host: string, peerHost: string): WingConfig =>
    WingConfigSchema.parse({
      host,
      showMode: true,
      bridgeEnabled: true,
      bridgeDefaultConsole: "B",
      sync: { enabled: true, peerHost, peerOscPort: 2224 },
    });

  it("sync asks for nothing when console A's or B's host only changes case", () => {
    const before = config("wing-a.local", "wing-b.local");
    const after = config("WING-A.local", "WING-B.local");
    const consoleA = { before: { host: before.host, oscPort: before.oscPort }, after: { host: after.host, oscPort: after.oscPort } };
    expect(syncChangesNeedingConfirm(before.sync, after.sync!, consoleA)).to.deep.equal([]);
  });

  it("the bridge's routing asks for nothing either", () => {
    expect(bridgeRoutingChangesNeedingConfirm(config("wing-a.local", "wing-b.local"), config("WING-A.local", "WING-B.local"))).to.deep.equal([]);
  });
});

describe("WingBridge: a console host retyped in another case restarts nothing", () => {
  let nativeA: WingNativeMock;
  let nativeB: WingNativeMock;
  let oscA: WingMockServer;
  let oscB: WingMockServer;
  let clientA: WingOscClient;
  let clientB: WingOscClient;
  let bridge: WingBridge;
  let settings: BridgeSettings;
  const tablets: NativeTestClient[] = [];

  beforeEach(async () => {
    nativeA = new WingNativeMock();
    nativeB = new WingNativeMock();
    const { port: nativePortA } = await nativeA.start();
    const { port: nativePortB } = await nativeB.start();
    oscA = new WingMockServer();
    oscB = new WingMockServer();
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
      profiles: [BridgeProfileSchema.parse({ id: "mon", name: "Monitors", match: { ip: "127.0.0.2" }, mode: "safes", console: "B" })],
      consoleHost: "localhost",
      consoleOscPort: oscPortA,
      consoleNativePort: nativePortA,
      consoleDiscoveryPort: 0,
      defaultConsole: "A",
      peerHost: "localhost",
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
    await bridge.close();
    await clientA.close();
    await clientB.close();
    await nativeA.stop();
    await nativeB.stop();
    await oscA.stop();
    await oscB.stop();
  });

  async function tablet(from: string, mock: WingNativeMock): Promise<NativeTestClient> {
    const port = bridge.getStatus().native.proxy?.listenPort;
    if (!port) {
      throw new Error("native proxy not listening");
    }
    const t = await new NativeTestClient().connect(port, "127.0.0.1", from);
    tablets.push(t);
    const fdr = mock.idOf("ch/2/fdr");
    t.send(encodeNodeId(fdr), [TOKEN_DATA_REQUEST]);
    await waitFor(() => t.count("end") >= 1, 2000, `tablet ${from} answered`);
    return t;
  }

  it("keeps the listeners, the tablets on A and B and B's meters; the status shows the host as typed", async () => {
    const foh = await tablet("127.0.0.1", nativeA);
    const mon = await tablet("127.0.0.2", nativeB);
    const before = bridge.getStatus();
    let peerMetersClosed = 0;
    const internals = bridge as unknown as { closePeerMeters: () => void };
    const closePeerMeters = internals.closePeerMeters.bind(bridge);
    internals.closePeerMeters = () => {
      peerMetersClosed++;
      closePeerMeters();
    };
    await bridge.configure({ ...settings, consoleHost: "LocalHost", peerHost: "LOCALHOST" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const after = bridge.getStatus();
    expect(after.osc?.port, "OSC listener kept").to.equal(before.osc?.port);
    expect(after.native.proxy?.listenPort, "native proxy kept").to.equal(before.native.proxy?.listenPort);
    expect(foh.closed, "tablet on A kept").to.equal(false);
    expect(mon.closed, "tablet on B kept").to.equal(false);
    expect(peerMetersClosed, "B's meters kept").to.equal(0);
    expect(nativeA.connectionsAccepted).to.equal(1);
    expect(nativeB.connectionsAccepted).to.equal(1);
    expect(after.consoles.A.native?.endpoint).to.equal(`LocalHost:${settings.consoleNativePort}`);
    expect(after.consoles.B.native?.endpoint).to.equal(`LOCALHOST:${settings.peerNativePort}`);
    expect(after.osc?.consoles?.A.endpoint).to.equal(`LocalHost:${settings.consoleOscPort}`);
    expect(after.osc?.consoles?.B.endpoint).to.equal(`LOCALHOST:${settings.peerOscPort}`);

    // Another console still moves them.
    await bridge.configure({ ...settings, consoleHost: "127.0.0.1", peerHost: "127.0.0.1" });
    await waitFor(() => foh.closed && mon.closed, 3000, "tablets let go for another host");
    expect(peerMetersClosed).to.equal(1);
  });
});
