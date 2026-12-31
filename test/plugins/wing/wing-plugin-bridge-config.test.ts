// The real WingPlugin against the loopback mock console and meter simulator: a bridge change made
// through the MCP tools must be saved (so the next config save keeps it, and a restart restores it)
// and must never reconnect the console clients. `client` is private in the type system only; it is
// read here to prove the OSC client instance survives, as wing-plugin.test.ts does for its internals.

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { expect } from "chai";
import dgram from "node:dgram";
import type { AddressInfo } from "node:net";
import osc from "osc";
import type { OscArgument, OscMessage, UDPPort } from "osc";
import type { ScopedConfigStore } from "../../../src/core/config-store.js";
import { ConfigConflictError } from "../../../src/core/plugin.js";
import { EventBus } from "../../../src/core/event-bus.js";
import type { BridgeStatus } from "../../../src/plugins/wing/wing-bridge.js";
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

async function connectMcp(plugin: WingPlugin): Promise<Client> {
  const server = new McpServer({ name: "bridge-config-test", version: "0.0.0" });
  plugin.registerTools(server);
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "bridge-config-test-client", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

async function waitUntil(check: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("condition not met in time");
}

/** Asks the bridge for one parameter, the way an OSC app would, and returns the reply's arguments. */
async function readThroughBridge(bridgePort: number, address: string): Promise<OscArgument[]> {
  const port: UDPPort = new osc.UDPPort({ localAddress: "127.0.0.1", localPort: 0, metadata: true });
  await new Promise<void>((resolve) => {
    port.once("ready", () => resolve());
    port.open();
  });
  try {
    return await new Promise<OscArgument[]>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no reply through the bridge")), 1500);
      port.on("message", (message: OscMessage) => {
        if (message.address !== address) {
          return;
        }
        clearTimeout(timer);
        resolve(Array.isArray(message.args) ? (message.args as OscArgument[]) : []);
      });
      port.send({ address, args: [] }, "127.0.0.1", bridgePort);
    });
  } finally {
    port.close();
  }
}

describe("WingPlugin bridge config", () => {
  let mock: WingMockServer;
  let meters: WingMeterSimulator;
  let plugin: WingPlugin;
  let store: ReturnType<typeof memoryStore>;
  let mcp: Client;
  let bridgePort: number;

  beforeEach(async () => {
    mock = new WingMockServer();
    mock.defineLeaf("/ch/1/in/conn/grp", "s", "A");
    mock.defineLeaf("/ch/1/in/conn/in", "i", 3);
    mock.defineLeaf("/ch/1/in/conn/altgrp", "s", "OFF");
    mock.defineLeaf("/ch/1/in/conn/altin", "i", 1);
    const { oscPort } = await mock.start();
    meters = new WingMeterSimulator();
    const { tcpPort } = await meters.start();
    bridgePort = await freeUdpPort();
    store = memoryStore({
      host: "127.0.0.1",
      oscPort,
      meterTcpPort: tcpPort,
      meterUdpPort: await freeUdpPort(),
      warmCacheOnConnect: false,
      bridgeEnabled: true,
      bridgeOscPort: bridgePort,
      bridgeBindAddress: "127.0.0.1",
    });
    plugin = new WingPlugin(store, new EventBus());
    await plugin.start();
    mcp = await connectMcp(plugin);
  });

  // Stopped without waiting for the meter connection: stop() aborts one still opening, which used to
  // be left behind (resetting later, uncaught, and holding the simulator's stop() open).
  afterEach(async () => {
    await mcp.close();
    await plugin.stop();
    await meters.stop();
    await mock.stop();
  });

  const consoleClient = () => (plugin as unknown as { client: WingOscClient | null }).client;

  async function callTool(name: string, args: Record<string, unknown>): Promise<BridgeStatus> {
    const result = await mcp.callTool({ name, arguments: args });
    expect(result.isError, JSON.stringify(result.content)).to.not.equal(true);
    return result.structuredContent as unknown as BridgeStatus;
  }

  it("listens at start and relays an app's read to the console", async () => {
    const status = await callTool("wing_bridge_status", {});
    expect(status.enabled).to.equal(true);
    expect(status.osc).to.deep.include({ listening: true, port: bridgePort });
    const args = await readThroughBridge(bridgePort, "/ch/2/name");
    expect(args[0]?.value).to.equal("Snare");
  });

  it("saves safes without reconnecting the console, and resolves the safe channel's source", async () => {
    const before = consoleClient();
    expect(before).to.not.equal(null);

    const status = await callTool("wing_bridge_set_safes", { ch: [1], bus: [16] });
    expect(status.safes.ch).to.deep.equal([1]);
    expect(store.stored().bridgeSafes).to.deep.include({ ch: [1], bus: [16] });
    expect(consoleClient()).to.equal(before);

    await waitUntil(async () => (await callTool("wing_bridge_status", {})).safesState === "ready");
    const ready = await callTool("wing_bridge_status", {});
    expect(ready.protectedRoots).to.include.members(["/ch/1", "/io/in/A/3", "/io/in/A/4", "/bus/16"]);

    const added = await callTool("wing_bridge_set_safes", { mode: "add", dca: [2] });
    expect(added.safes).to.deep.include({ ch: [1], bus: [16], dca: [2] });
    const removed = await callTool("wing_bridge_set_safes", { mode: "remove", bus: [16] });
    expect(removed.safes).to.deep.include({ ch: [1], bus: [], dca: [2] });
    expect(consoleClient()).to.equal(before);
  });

  it("renames the bridge in discovery: saved, reported, and empty again for the default", async () => {
    const renamed = await callTool("wing_bridge_configure", { name: " STAGE-LEFT " });
    expect(renamed.discovery.name).to.equal("STAGE-LEFT");
    expect(store.stored().bridgeName).to.equal("STAGE-LEFT");
    const reset = await callTool("wing_bridge_configure", { name: "" });
    expect(reset.discovery.name).to.equal("");
  });

  it("the bridge's interface typed with spaces around it is saved without, by the Config tab as by the whole config", async () => {
    await plugin.patchConfig([{ path: ["bridgeBindAddress"], expect: "127.0.0.1", value: " 127.0.0.2 " }]);
    expect(store.stored().bridgeBindAddress).to.equal("127.0.0.2");
    // Sent again, its answer lost: as asked already, no conflict; another value still is one.
    await plugin.patchConfig([{ path: ["bridgeBindAddress"], expect: "127.0.0.1", value: " 127.0.0.2 " }]);
    expect(store.stored().bridgeBindAddress).to.equal("127.0.0.2");
    const other = await plugin.patchConfig([{ path: ["bridgeBindAddress"], expect: "127.0.0.1", value: " 127.0.0.3 " }]).then(() => null, (err: unknown) => err);
    expect(other).to.be.instanceOf(ConfigConflictError);
    await plugin.setConfig({ ...store.stored(), bridgeBindAddress: "127.0.0.1 " });
    expect(store.stored().bridgeBindAddress).to.equal("127.0.0.1");
  });

  it("saves device profiles: replace, upsert by id, remove — without reconnecting the console", async () => {
    const before = consoleClient();
    const drums = { id: "drums", name: "Drums", match: { mac: "d2:e2:2d:b9:f4:86" }, mode: "allow", allow: { bus: [6] } };
    const set = await callTool("wing_bridge_set_profiles", { profiles: [drums] });
    expect(set.profiles).to.have.lengthOf(1);
    expect(store.stored().bridgeProfiles[0]).to.deep.include({ id: "drums", scope: "mix" });

    const updated = await callTool("wing_bridge_set_profiles", { mode: "upsert", profiles: [{ ...drums, scope: "full" }, { id: "keys", name: "Keys", match: { ip: "10.0.0.9" }, mode: "safes", safes: { bus: [1] } }] });
    expect(updated.profiles.map((p: { id: string; scope: string }) => `${p.id}:${p.scope}`)).to.deep.equal(["drums:full", "keys:mix"]);

    const removed = await callTool("wing_bridge_set_profiles", { mode: "remove", ids: ["drums"] });
    expect(removed.profiles.map((p: { id: string }) => p.id)).to.deep.equal(["keys"]);
    expect(consoleClient()).to.equal(before);
  });

  it("refuses to remove a profile no id names, one of several included: nothing saved, the listeners left running", async () => {
    await callTool("wing_bridge_set_profiles", { profiles: [{ id: "drums", name: "Drums", match: { ip: "10.0.0.8" }, mode: "allow", allow: { bus: [6] } }] });
    const stored = store.stored();
    let bound = 0;
    const createSocket = dgram.createSocket;
    dgram.createSocket = ((...args: Parameters<typeof createSocket>) => {
      bound++;
      return createSocket(...args);
    }) as typeof createSocket;
    try {
      for (const ids of [["mon"], ["drums", "mon"]]) {
        const result = await mcp.callTool({ name: "wing_bridge_set_profiles", arguments: { mode: "remove", ids } });
        expect(result.isError).to.equal(true);
        expect(JSON.stringify(result.content)).to.include('No device profile with the id \\"mon\\" exists.');
      }
    } finally {
      dgram.createSocket = createSocket;
    }
    expect(store.stored(), "not saved again").to.equal(stored);
    expect(bound, "no socket opened").to.equal(0);
    expect((await callTool("wing_bridge_status", {})).osc?.listening).to.equal(true);
  });

  it("moves the listener to a new port without reconnecting, and keeps it across a config save", async () => {
    const before = consoleClient();
    const newPort = await freeUdpPort();
    const status = await callTool("wing_bridge_configure", { oscPort: newPort });
    expect(status.osc).to.deep.include({ listening: true, port: newPort });
    expect(store.stored().bridgeOscPort).to.equal(newPort);
    expect(consoleClient()).to.equal(before);

    // A later save of an unrelated field goes through the same persisted config, so it keeps the port.
    await plugin.setConfig({ ...store.stored(), showMode: true });
    expect((await callTool("wing_bridge_status", {})).osc?.port).to.equal(newPort);
    expect(consoleClient()).to.equal(before);
  });

  it("restores saved safes on the next start, and reports them in health", async () => {
    await callTool("wing_bridge_set_safes", { dca: [3] });
    await mcp.close();
    await plugin.stop();

    // Restarted without a console (host unset), so nothing reconnects underneath the test.
    plugin = new WingPlugin(memoryStore({ ...store.stored(), host: "" }), new EventBus());
    await plugin.start();
    mcp = await connectMcp(plugin);
    expect((await callTool("wing_bridge_status", {})).safes.dca).to.deep.equal([3]);
    const health = await plugin.getHealth();
    expect(health.detail?.bridge).to.deep.include({ enabled: true, oscListening: true, safes: 1 });
  });

  it("reports the configured native port while native apps are off", async () => {
    await plugin.setConfig({ ...store.stored(), bridgeNativePort: 3222 });
    const status = await callTool("wing_bridge_status", {});
    expect(status.native).to.deep.include({ enabled: false, port: 3222, proxy: null });
  });

  it("reads a profile saved before two-console routing as console A, and the default console as A", async () => {
    await plugin.setConfig({ ...store.stored(), bridgeProfiles: [{ id: "old", name: "Old", match: { ip: "10.0.0.9" }, mode: "safes" }] });
    expect(store.stored().bridgeProfiles[0]).to.deep.include({ console: "A" });
    expect(store.stored().bridgeDefaultConsole).to.equal("A");
    expect((await callTool("wing_bridge_status", {})).consoles.B).to.deep.include({ configured: false, clients: 0, profiles: [] });
  });

  it("opens console B for the bridge with sync off, routes a device there, and lets it go when nothing uses B", async () => {
    const consoleB = new WingMockServer();
    consoleB.defineLeaf("/ch/2/name", "s", "B-Snare");
    consoleB.defineLeaf("/$syscfg/$cnsmdl", "s", "WING");
    const { oscPort: peerOscPort } = await consoleB.start();
    try {
      await plugin.setConfig({ ...store.stored(), sync: { enabled: false, peerHost: "127.0.0.1", peerOscPort } });
      const peerLink = (plugin as unknown as { peer: { client: WingOscClient | null; heartbeatTimer: { _onTimeout(): void } | null } }).peer;
      const peerClient = () => peerLink.client;
      expect(peerClient()).to.equal(null);
      const status = await callTool("wing_bridge_set_profiles", {
        profiles: [{ id: "mon", name: "Monitors", match: { ip: "127.0.0.1" }, mode: "safes", console: "B" }],
      });
      expect(status.consoles.B).to.deep.include({ configured: true, host: "127.0.0.1", profiles: ["mon"] });
      await waitUntil(() => peerClient() !== null);
      expect((await readThroughBridge(bridgePort, "/ch/2/name"))[0]?.value).to.equal("B-Snare");
      expect((await callTool("wing_bridge_status", {})).consoles.B.oscClient).to.equal("attached");
      // B's heartbeat runs with sync off too (fired here rather than waited for): B answers it, so
      // the status says B is reachable, and when it last answered.
      expect(peerLink.heartbeatTimer, "console B's heartbeat running").to.not.equal(null);
      peerLink.heartbeatTimer?._onTimeout();
      await waitUntil(async () => (await callTool("wing_bridge_status", {})).consoles.B.oscReachable === "reachable");
      const consoles = (await callTool("wing_bridge_status", {})).consoles;
      expect(consoles.B.oscReachable).to.equal("reachable");
      expect(consoles.B.oscLastAnswerAt).to.be.a("number");
      // A not heard yet (no cache warm-up here, its heartbeat not due): not known, never unreachable.
      expect(consoles.A.oscReachable).to.equal("unknown");
      // Sync stays off: the shared client serves the bridge only.
      const engine = (plugin as unknown as { syncEngine: { status(): Promise<{ peer: { state: string } }> } }).syncEngine;
      expect((await engine.status()).peer.state).to.equal("disabled");

      await callTool("wing_bridge_set_profiles", { mode: "remove", ids: ["mon"] });
      await waitUntil(() => peerClient() === null);
      expect((await readThroughBridge(bridgePort, "/ch/2/name"))[0]?.value).to.equal("Snare");
    } finally {
      await consoleB.stop();
    }
  });

  it("asks for confirm in show mode before moving devices to another console, from the tools and the plugin config", async () => {
    await plugin.setConfig({ ...store.stored(), showMode: true, sync: { enabled: false, peerHost: "10.0.0.2" } });
    const mon = { id: "mon", name: "Monitors", match: { ip: "10.0.0.7" }, mode: "safes", console: "B" };
    const refused = await mcp.callTool({ name: "wing_bridge_set_profiles", arguments: { profiles: [mon] } });
    expect(refused.isError).to.equal(true);
    expect(JSON.stringify(refused.content)).to.match(/new profile \\"Monitors\\" on console B.*confirm: true/);
    expect(store.stored().bridgeProfiles).to.deep.equal([]);
    await callTool("wing_bridge_set_profiles", { profiles: [mon], confirm: true });
    expect(store.stored().bridgeProfiles[0]).to.deep.include({ console: "B" });
    // A profile edit that keeps every device where it is needs no confirm.
    await callTool("wing_bridge_set_profiles", { mode: "upsert", profiles: [{ ...mon, name: "Monitor desk" }] });

    let gate: unknown = null;
    await plugin.setConfig({ ...store.stored(), bridgeDefaultConsole: "B" }).catch((err: unknown) => (gate = err));
    expect(String(gate)).to.match(/default console A -> B/);
    expect(store.stored().bridgeDefaultConsole).to.equal("A");
    // Moving console B while devices are routed to it is gated in the Sync route too.
    const sync = await mcp.callTool({ name: "wing_sync_configure", arguments: { peerHost: "10.0.0.3" } });
    expect(sync.isError).to.equal(true);
    expect(JSON.stringify(sync.content)).to.match(/console B moved/);
  });

  it("in show mode, asks for confirm when a profile's criteria change or the bridge comes back on with another routing", async () => {
    const mon = { id: "mon", name: "Monitors", match: { ip: "10.0.0.7" }, mode: "safes", console: "B" };
    await plugin.setConfig({ ...store.stored(), sync: { enabled: false, peerHost: "10.0.0.2" }, bridgeProfiles: [mon] });
    await plugin.setConfig({ ...store.stored(), showMode: true });
    // Generic config route: a B profile now matching another device is gated.
    let gate: unknown = null;
    await plugin.setConfig({ ...store.stored(), bridgeProfiles: [{ ...mon, match: { ip: "10.0.0.8" } }] }).catch((err: unknown) => (gate = err));
    expect(String(gate)).to.match(/"Monitors" now matches other devices/);
    // Off (never gated), its routing changed while off (not gated), then on: gated against how it last ran.
    await callTool("wing_bridge_configure", { enabled: false });
    await callTool("wing_bridge_set_profiles", { profiles: [{ ...mon, console: "A" }] });
    const on = await mcp.callTool({ name: "wing_bridge_configure", arguments: { enabled: true } });
    expect(on.isError).to.equal(true);
    expect(JSON.stringify(on.content)).to.match(/turned on.*console B -> A/);
    expect(store.stored().bridgeEnabled).to.equal(false);
    await callTool("wing_bridge_configure", { enabled: true, confirm: true });
    expect(store.stored().bridgeEnabled).to.equal(true);
  });

  it("refuses, from the plugin config too, routing a device to console B while B has no host and the bridge is on", async () => {
    const mon = { id: "mon", name: "Monitors", match: { ip: "10.0.0.7" }, mode: "safes", console: "B" };
    let refused: unknown = null;
    await plugin.setConfig({ ...store.stored(), bridgeProfiles: [mon] }).catch((err: unknown) => (refused = err));
    expect(String(refused)).to.match(/Console B is the Sync settings' second console/);
    expect(store.stored().bridgeProfiles ?? []).to.deep.equal([]);
    // Prepared while the bridge is off: allowed; turning it on then is refused.
    await plugin.setConfig({ ...store.stored(), bridgeEnabled: false, bridgeProfiles: [mon] });
    refused = null;
    await plugin.setConfig({ ...store.stored(), bridgeEnabled: true }).catch((err: unknown) => (refused = err));
    expect(String(refused)).to.match(/no host \(sync\.peerHost\)/);
    expect(store.stored().bridgeEnabled).to.equal(false);
  });

  it("lets a profile's safes be edited while B has lost its host: only routing edits are refused", async () => {
    const mon = { id: "mon", name: "Monitors", match: { ip: "10.0.0.7" }, mode: "safes", console: "B" };
    const keys = { id: "keys", name: "Keys", match: { ip: "10.0.0.8" }, mode: "safes", console: "A" };
    await plugin.setConfig({ ...store.stored(), sync: { enabled: false, peerHost: "10.0.0.2" }, bridgeProfiles: [mon, keys] });
    // B's host cleared from the Sync settings: allowed (its devices are turned away).
    await plugin.setConfig({ ...store.stored(), sync: { ...store.stored().sync, peerHost: "" } });
    const edited = { ...keys, name: "Keyboards", safes: { ...store.stored().bridgeProfiles[1].safes, ch: [4] } };
    await plugin.setConfig({ ...store.stored(), bridgeProfiles: [mon, edited] });
    expect(store.stored().bridgeProfiles[1]).to.deep.include({ name: "Keyboards" });
    let refused: unknown = null;
    await plugin.setConfig({ ...store.stored(), bridgeProfiles: [mon, { ...edited, console: "B" }] }).catch((err: unknown) => (refused = err));
    expect(String(refused)).to.match(/Console B is the Sync settings' second console/);
  });

  it("in show mode, tells how to move console A when its host changes with the bridge on", async () => {
    await plugin.setConfig({ ...store.stored(), showMode: true });
    let refused: unknown = null;
    await plugin.setConfig({ ...store.stored(), host: "127.0.0.2" }).catch((err: unknown) => (refused = err));
    expect(String(refused)).to.match(/turn show mode off or the bridge off to move console A/i);
    expect(store.stored().host).to.equal("127.0.0.1");
  });

  it("refuses a config the bridge cannot run with, leaving the saved one alone", async () => {
    const result = await mcp.callTool({ name: "wing_bridge_configure", arguments: { oscPort: store.stored().oscPort } });
    expect(result.isError).to.equal(true);
    expect(store.stored().bridgeOscPort).to.equal(bridgePort);
  });
});
