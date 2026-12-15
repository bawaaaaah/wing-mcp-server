// Console B on this machine against the ports the bridge itself listens on (syncPeerBridgeClash).
// What the bridge really binds: UDP bridgeOscPort (bridgeOsc), TCP bridgeNativePort (bridgeNative),
// and UDP bridgeNativePort only for the WING? responder (bridgeNative and bridgeDiscovery). What
// reaches console B: sync's OSC (UDP peerOscPort, while sync is on), and the bridge's lanes to B
// while it routes devices there (OSC on peerOscPort; native on B's native port, meterTcpPort as A's).
//
// Before, B's native port was compared with the bridge's native port whenever the native bridge was
// on, B routed to or not: the common setup (console A on the LAN, a simulator as B on 127.0.0.1:2224,
// the native bridge on its default 2222 = meterTcpPort's default) was refused, and at boot sync was
// cut. And the refusal was reported as `peerOscPort: … meterTcpPort …` by the sync routes.

import { expect } from "chai";
import dgram from "node:dgram";
import net from "node:net";
import type { AddressInfo } from "node:net";
import type { ScopedConfigStore } from "../../../src/core/config-store.js";
import { EventBus } from "../../../src/core/event-bus.js";
import { parseStoredWingConfig, syncPeerBridgeClash, WingConfigSchema, type WingConfig } from "../../../src/plugins/wing/wing-config.js";
import { WingPlugin, type WingPluginContext } from "../../../src/plugins/wing/wing-plugin.js";
import { validateSyncConfig } from "../../../src/plugins/wing/wing-sync-ops.js";

/** Console A a real one on the LAN, B a simulator on this machine, the native bridge at its default. */
const LEGIT = {
  host: "192.168.1.50",
  bridgeEnabled: true,
  bridgeNative: true,
  sync: { enabled: true, peerHost: "127.0.0.1", peerOscPort: 2224 },
};

const issues = (config: unknown) => {
  const result = WingConfigSchema.safeParse(config);
  return result.success ? [] : result.error.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
};

async function freePort(kind: "udp" | "tcp"): Promise<number> {
  if (kind === "udp") {
    const socket = dgram.createSocket("udp4");
    await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", () => resolve()));
    const bound = socket.address().port;
    await new Promise<void>((resolve) => socket.close(() => resolve()));
    return bound;
  }
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

describe("console B on this machine against the bridge's own ports", () => {
  it("accepts the default-ports setup: A on the LAN, B a simulator on 127.0.0.1:2224, the native bridge at its default", () => {
    expect(issues(LEGIT)).to.deep.equal([]);
    expect(WingConfigSchema.parse(LEGIT)).to.include({ meterTcpPort: 2222, bridgeNativePort: 2222 });
  });

  it("does not cut sync at boot for that setup", () => {
    const loaded = parseStoredWingConfig(LEGIT)!;
    expect(loaded.syncIssue).to.equal(null);
    expect(loaded.config.sync?.enabled).to.equal(true);
  });

  it("compares B's native port with the bridge's only while the native bridge routes devices to B, and names meterTcpPort", () => {
    const routed = { ...LEGIT, bridgeDefaultConsole: "B" };
    expect(issues(routed)).to.deep.equal([
      {
        path: "meterTcpPort",
        message: "The second console runs on this machine (peerHost) on native port 2222 (meterTcpPort), which the bridge listens on (bridgeNativePort): pick another port for one of them.",
      },
    ]);
    expect(issues({ ...routed, bridgeNative: false }), "no native lane to B").to.deep.equal([]);
    expect(issues({ ...routed, bridgeNativePort: 3222 })).to.deep.equal([]);
  });

  it("compares B's OSC port (UDP) with the native port only where the bridge listens on UDP there (discovery)", () => {
    const onNative = { ...LEGIT, sync: { ...LEGIT.sync, peerOscPort: 2222 }, meterTcpPort: 2224 };
    // The native bridge alone listens on TCP 2222: nothing answers UDP there but console B.
    expect(issues(onNative)).to.deep.equal([]);
    const withDiscovery = issues({ ...onNative, bridgeDiscovery: true });
    expect(withDiscovery.map((i) => i.path)).to.deep.equal(["sync.peerOscPort"]);
    expect(withDiscovery[0]?.message).to.match(/port 2222 \(peerOscPort\), which the bridge listens on \(bridgeNativePort\)/);
    // Discovery without the native bridge binds nothing.
    expect(issues({ ...onNative, bridgeNative: false, bridgeDiscovery: true })).to.deep.equal([]);
  });

  it("reports the field it is about from the sync routes too", () => {
    // Devices routed to a console B elsewhere; the Sync tab then moves B onto this machine.
    const config = WingConfigSchema.parse({ ...LEGIT, bridgeDefaultConsole: "B", bridgeNativePort: 3222, meterTcpPort: 3222, sync: { ...LEGIT.sync, peerHost: "10.0.0.2" } });
    const ctx = { getConfig: () => config } as unknown as WingPluginContext;
    expect(() => validateSyncConfig(ctx, { ...config.sync, peerHost: "127.0.0.1" })).to.throw(/^meterTcpPort: The second console/);
    const osc = WingConfigSchema.parse({ ...LEGIT, bridgeOscPort: 3223, sync: { ...LEGIT.sync, enabled: false } });
    const oscCtx = { getConfig: () => osc } as unknown as WingPluginContext;
    expect(() => validateSyncConfig(oscCtx, { ...osc.sync, enabled: true, peerOscPort: 3223 })).to.throw(/^peerOscPort: The second console/);
    expect(syncPeerBridgeClash({ ...osc, sync: { ...osc.sync!, enabled: true, peerOscPort: 3223 } }, false)).to.include({ field: "peerOscPort" });
  });

  it("starts with sync on for that setup (bridge on loopback, its native port = meterTcpPort)", async () => {
    const native = await freePort("tcp");
    let stored: unknown = {
      ...LEGIT,
      warmCacheOnConnect: false,
      bridgeBindAddress: "127.0.0.1",
      bridgeOscPort: await freePort("udp"),
      bridgeNativePort: native,
      meterTcpPort: native,
    };
    const store: ScopedConfigStore = {
      get: () => stored,
      set: async (config: unknown) => {
        stored = config;
      },
    };
    const plugin = new WingPlugin(store, new EventBus());
    await plugin.start();
    try {
      expect((plugin.getConfig() as WingConfig).sync?.enabled).to.equal(true);
    } finally {
      await plugin.stop();
    }
  });
});
