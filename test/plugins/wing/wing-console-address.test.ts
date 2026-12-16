// A console's address is compared case-insensitively everywhere it decides something: "WING.local"
// and "wing.local" are one console (consoleAddress). Retyping a host in another case must not reopen
// a client, re-key the bridge, reset a native lane or ask show mode for a confirmation.

import { expect } from "chai";
import type { ScopedConfigStore } from "../../../src/core/config-store.js";
import { EventBus } from "../../../src/core/event-bus.js";
import { WingBridgeOsc } from "../../../src/plugins/wing/wing-bridge-osc.js";
import { WingNativeProxy } from "../../../src/plugins/wing/wing-bridge-native.js";
import type { ClientPolicy } from "../../../src/plugins/wing/wing-bridge-safes.js";
import { routedTo } from "../../../src/plugins/wing/wing-bridge-route.js";
import { consoleAddress, consoleHost } from "../../../src/plugins/wing/wing-console-address.js";
import { bridgeConfigDefaults, WingConfigSchema, type WingConfig } from "../../../src/plugins/wing/wing-config.js";
import type { WingOscClient } from "../../../src/plugins/wing/wing-osc-client.js";
import { WingPlugin } from "../../../src/plugins/wing/wing-plugin.js";
import { bridgeRoutingChangesNeedingConfirm, syncChangesNeedingConfirm } from "../../../src/plugins/wing/wing-show-mode.js";
import { TOKEN_DEF_REQUEST, TOKEN_ROOT } from "../../../src/plugins/wing/wing-native-codec.js";
import { NativeTestClient, WingNativeMock } from "./wing-native-mock.js";
import { WingMockServer } from "./wing-mock-server.js";
import { WingMeterSimulator } from "./wing-meter-simulator.js";

async function waitFor(condition: () => boolean, timeoutMs = 3000, what = "condition"): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const emptyPolicy = { profile: null, empty: true, refusalFor: () => null, allowsUnmapped: true, walkPatterns: () => [] } as unknown as ClientPolicy;

describe("consoleAddress: one console whatever the case of its host", () => {
  it("trims and lower-cases the host, keeps the port", () => {
    expect(consoleAddress("  WING.Local ", 2223)).to.equal("wing.local:2223");
    expect(consoleAddress("wing.local", 2223)).to.equal(consoleAddress("WING.local", 2223));
    expect(consoleAddress("wing.local", 2223)).to.not.equal(consoleAddress("wing.local", 2224));
    expect(consoleHost("")).to.equal("");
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
      plugin = new WingPlugin({ get: () => stored, set: async (c: unknown) => { stored = c; } }, new EventBus());
      await plugin.start();
      const peerOf = () => (plugin as unknown as { peerClient: WingOscClient | null }).peerClient;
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
