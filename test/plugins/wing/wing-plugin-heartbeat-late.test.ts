// A heartbeat read still in flight when its client is let go must not count for the next one:
// console B's after sync detaches or the peer client is replaced, console A's after a reconnect.
// The heartbeat timers' callbacks are fired by hand (`_onTimeout`, Node's own) rather than waiting
// out the 7 s interval; `client`, `peerClient`, `syncEngine` and `onHeartbeat` are private in the
// type system only.

import { expect } from "chai";
import dgram from "node:dgram";
import type { AddressInfo } from "node:net";
import type { ScopedConfigStore } from "../../../src/core/config-store.js";
import { EventBus } from "../../../src/core/event-bus.js";
import type { WingConfig } from "../../../src/plugins/wing/wing-config.js";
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

type Timer = { _onTimeout(): void } | null;
interface Internals {
  client: WingOscClient | null;
  peerClient: WingOscClient | null;
  heartbeatTimer: Timer;
  peerHeartbeatTimer: Timer;
  syncEngine: { noteHeartbeat(side: string, ok: boolean, error?: string): void };
  onHeartbeat(ok: boolean): void;
  detachSyncPeer(): void;
}

interface Deferred {
  resolve(): void;
  reject(err: Error): void;
}

/** Makes the client's next heartbeat read wait until the test settles it. */
function holdNextRead(client: WingOscClient): Deferred {
  const held = {} as Deferred;
  const promise = new Promise<void>((resolve, reject) => {
    held.resolve = resolve;
    held.reject = reject;
  });
  (client as unknown as { get(path: string): Promise<unknown> }).get = () => promise;
  return held;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

describe("WingPlugin heartbeats that outlive their client", () => {
  let mock: WingMockServer;
  let consoleB: WingMockServer;
  let meters: WingMeterSimulator;
  let plugin: WingPlugin | null = null;
  let store: ReturnType<typeof memoryStore>;
  let internals: Internals;
  let noted: [string, boolean][];

  beforeEach(async () => {
    mock = new WingMockServer();
    consoleB = new WingMockServer();
    meters = new WingMeterSimulator();
    const { oscPort } = await mock.start();
    const { oscPort: peerOscPort } = await consoleB.start();
    const { tcpPort } = await meters.start();
    store = memoryStore({
      host: "127.0.0.1",
      oscPort,
      meterTcpPort: tcpPort,
      meterUdpPort: await freeUdpPort(),
      warmCacheOnConnect: false,
      sync: { enabled: true, peerHost: "127.0.0.1", peerOscPort },
    });
    plugin = new WingPlugin(store, new EventBus());
    await plugin.start();
    internals = plugin as unknown as Internals;
    noted = [];
    const engine = internals.syncEngine;
    const original = engine.noteHeartbeat.bind(engine);
    engine.noteHeartbeat = (side, ok, error) => {
      noted.push([side, ok]);
      original(side, ok, error);
    };
  });

  afterEach(async () => {
    await plugin?.stop();
    plugin = null;
    await meters.stop();
    await mock.stop();
    await consoleB.stop();
  });

  it("console B: a read answered after sync detached is not counted", async () => {
    const held = holdNextRead(internals.peerClient!);
    internals.peerHeartbeatTimer!._onTimeout();
    internals.detachSyncPeer();
    held.resolve();
    await settle();
    expect(noted.filter(([side]) => side === "B")).to.deep.equal([]);
  });

  it("console B: a read failing after the peer client was replaced is not counted", async () => {
    const held = holdNextRead(internals.peerClient!);
    internals.peerHeartbeatTimer!._onTimeout();
    await plugin!.setConfig({ ...store.stored(), sync: { ...store.stored().sync!, enabled: false } });
    expect(internals.peerClient).to.equal(null);
    held.reject(new Error("client closed"));
    await settle();
    expect(noted.filter(([side]) => side === "B")).to.deep.equal([]);
  });

  it("console B: a read answered while attached still counts", async () => {
    const held = holdNextRead(internals.peerClient!);
    internals.peerHeartbeatTimer!._onTimeout();
    held.resolve();
    await settle();
    expect(noted).to.deep.include(["B", true]);
  });

  it("console A: a read failing after a reconnect does not count against the new client", async () => {
    const calls: boolean[] = [];
    const original = internals.onHeartbeat.bind(plugin);
    internals.onHeartbeat = (ok) => {
      calls.push(ok);
      original(ok);
    };
    const first = internals.client!;
    const held = holdNextRead(first);
    internals.heartbeatTimer!._onTimeout();
    await plugin!.setConfig({ ...store.stored(), discoveryPort: 2299 });
    expect(internals.client).to.not.equal(first);
    held.reject(new Error("client closed"));
    await settle();
    expect(calls).to.deep.equal([]);
    expect(noted.filter(([side]) => side === "A")).to.deep.equal([]);
  });

  it("console A: a read answered by the current client still counts", async () => {
    const calls: boolean[] = [];
    const original = internals.onHeartbeat.bind(plugin);
    internals.onHeartbeat = (ok) => {
      calls.push(ok);
      original(ok);
    };
    const held = holdNextRead(internals.client!);
    internals.heartbeatTimer!._onTimeout();
    held.resolve();
    await settle();
    expect(calls).to.deep.equal([true]);
  });
});
