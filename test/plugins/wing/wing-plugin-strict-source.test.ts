// The `oscStrictSourcePort` setting must reach every OSC client the plugin opens: console A's, the
// fallback pair used before a host is set, and console B's (sync / bridge peer). Changing it reopens
// them, as a port change does. `client`, `peer` (console B's link) and `strictSourcePort` are private in the type
// system only; they are read here as wing-plugin-bridge-config.test.ts reads `client`.

import { expect } from "chai";
import dgram from "node:dgram";
import type { AddressInfo } from "node:net";
import type { ScopedConfigStore } from "../../../src/core/config-store.js";
import { EventBus } from "../../../src/core/event-bus.js";
import { wingConfigJsonSchema, type WingConfig } from "../../../src/plugins/wing/wing-config.js";
import type { WingOscClient } from "../../../src/plugins/wing/wing-osc-client.js";
import { WingPlugin } from "../../../src/plugins/wing/wing-plugin.js";
import { WingMeterSimulator } from "./wing-meter-simulator.js";
import { WingMockServer } from "./wing-mock-server.js";

async function freeUdpPort(): Promise<number> {
  const socket = dgram.createSocket("udp4");
  await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", () => resolve()));
  const { port } = socket.address() as AddressInfo;
  await new Promise<void>((resolve) => socket.close(() => resolve()));
  return port;
}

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

type Internals = { client: WingOscClient | null; peer: { client: WingOscClient | null }; ensureClients(): { client: WingOscClient } };
const strictOf = (client: WingOscClient | null | undefined): boolean | undefined =>
  client ? (client as unknown as { strictSourcePort: boolean }).strictSourcePort : undefined;

describe("WingPlugin oscStrictSourcePort wiring", () => {
  const KEY = "WING_OSC_STRICT_SOURCE_PORT";
  let saved: string | undefined;
  let mock: WingMockServer;
  let consoleB: WingMockServer;
  let meters: WingMeterSimulator;
  let plugin: WingPlugin | null = null;

  beforeEach(async () => {
    saved = process.env[KEY];
    delete process.env[KEY];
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
    if (saved === undefined) {
      delete process.env[KEY];
    } else {
      process.env[KEY] = saved;
    }
  });

  async function startPlugin(extra: Record<string, unknown>): Promise<{ store: ReturnType<typeof memoryStore>; internals: Internals }> {
    const { oscPort } = await mock.start();
    const { tcpPort } = await meters.start();
    const store = memoryStore({
      host: "127.0.0.1",
      oscPort,
      meterTcpPort: tcpPort,
      meterUdpPort: await freeUdpPort(),
      warmCacheOnConnect: false,
      ...extra,
    });
    plugin = new WingPlugin(store, new EventBus());
    await plugin.start();
    return { store, internals: plugin as unknown as Internals };
  }

  it("passes the setting to console A's client, and reopens it when the setting changes", async () => {
    const { store, internals } = await startPlugin({ oscStrictSourcePort: true });
    const first = internals.client;
    expect(strictOf(first)).to.equal(true);

    await plugin!.setConfig({ ...store.stored(), oscStrictSourcePort: false });
    expect(internals.client).to.not.equal(first);
    expect(strictOf(internals.client)).to.equal(false);
  });

  it("console B's client is read through the plugin's link (`peer`): no production getter kept for the tests", () => {
    const own = Object.getOwnPropertyNames(WingPlugin.prototype);
    expect(own).to.not.include("peerClient");
    expect(own).to.not.include("peerHeartbeatTimer");
  });

  it("passes it to console B's client, and reopens B when it changes", async () => {
    const { oscPort: peerOscPort } = await consoleB.start();
    const { store, internals } = await startPlugin({
      oscStrictSourcePort: true,
      sync: { enabled: true, peerHost: "127.0.0.1", peerOscPort },
    });
    const firstPeer = internals.peer.client;
    expect(strictOf(firstPeer)).to.equal(true);

    await plugin!.setConfig({ ...store.stored(), oscStrictSourcePort: false });
    expect(internals.peer.client).to.not.equal(firstPeer);
    expect(strictOf(internals.peer.client)).to.equal(false);
  });

  it("does not reopen A or B when the setting is saved at the value already in force (absent = the environment's)", async () => {
    for (const env of [undefined, "true"]) {
      if (env === undefined) {
        delete process.env[KEY];
      } else {
        process.env[KEY] = env;
      }
      const { oscPort: peerOscPort } = await consoleB.start();
      const { store, internals } = await startPlugin({ sync: { enabled: true, peerHost: "127.0.0.1", peerOscPort } });
      expect(store.stored().oscStrictSourcePort, "absent from the stored config").to.equal(undefined);
      const first = internals.client;
      const firstPeer = internals.peer.client;
      await plugin!.setConfig({ ...store.stored(), oscStrictSourcePort: env === "true" });
      expect(internals.client, `A, env ${env}`).to.equal(first);
      expect(internals.peer.client, `B, env ${env}`).to.equal(firstPeer);
      await plugin!.stop();
      plugin = null;
      await mock.stop();
      await consoleB.stop();
      await meters.stop();
      mock = new WingMockServer();
      consoleB = new WingMockServer();
      meters = new WingMeterSimulator();
    }
  });

  it("gives the form the environment's value as the default of an absent setting", () => {
    const strictDefault = () =>
      (wingConfigJsonSchema() as { properties: Record<string, { default?: unknown }> }).properties.oscStrictSourcePort?.default;
    delete process.env[KEY];
    expect(strictDefault()).to.equal(false);
    process.env[KEY] = "true";
    expect(strictDefault()).to.equal(true);
  });

  it("passes it to the fallback client used while no host is set", async () => {
    const store = memoryStore({ host: "", oscStrictSourcePort: true });
    plugin = new WingPlugin(store, new EventBus());
    await plugin.start();
    expect(strictOf((plugin as unknown as Internals).ensureClients().client)).to.equal(true);
  });
});
