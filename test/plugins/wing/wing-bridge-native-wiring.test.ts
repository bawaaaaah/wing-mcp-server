import { expect } from "chai";
import { WebSocket } from "ws";
import { WingBridge, type BridgeSettings } from "../../../src/plugins/wing/wing-bridge.js";
import { BridgeProfileSchema, emptyBridgeSafes } from "../../../src/plugins/wing/wing-config.js";
import { discoverWingConsoles } from "../../../src/plugins/wing/wing-discovery.js";
import { encodeFloat, encodeInt, encodeNodeId, encodeString } from "../../../src/plugins/wing/wing-native-codec.js";
import type { WingParamChange } from "../../../src/plugins/wing/wing-osc-client.js";
import { WingStateCache } from "../../../src/plugins/wing/wing-state-cache.js";
import { WingMockServer } from "./wing-mock-server.js";
import { NativeTestClient, WingNativeMock } from "./wing-native-mock.js";

async function waitFor(condition: () => boolean, timeoutMs = 3000, what = "condition"): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`waitFor: ${what} not met within ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("WingBridge with the native proxy and discovery on", () => {
  let native: WingNativeMock;
  let oscMock: WingMockServer;
  let bridge: WingBridge;
  let cache: WingStateCache;
  let settings: BridgeSettings;
  const tablets: NativeTestClient[] = [];

  beforeEach(async () => {
    native = new WingNativeMock();
    const { port: nativePort } = await native.start();
    oscMock = new WingMockServer();
    const { oscPort, discoveryPort } = await oscMock.start();
    cache = new WingStateCache();
    bridge = new WingBridge(cache);
    settings = {
      enabled: true,
      osc: false,
      native: true,
      oscPort: 0,
      nativePort: 0,
      discovery: true,
      bindAddress: "127.0.0.1",
      name: "",
      advertiseHost: "127.0.0.1",
      serialMode: "derived",
      protectGlobal: false,
      safes: { ...emptyBridgeSafes(), ch: [1] },
      safesMode: "blacklist",
      safesScope: "mix",
      profiles: [],
      consoleHost: "127.0.0.1",
      consoleOscPort: oscPort,
      consoleNativePort: nativePort,
      consoleDiscoveryPort: discoveryPort,
    };
    await bridge.configure(settings);
  });

  afterEach(async () => {
    for (const t of tablets.splice(0)) {
      t.close();
    }
    await bridge.close();
    await native.stop();
    await oscMock.stop();
  });

  async function tablet(): Promise<NativeTestClient> {
    const port = bridge.getStatus().native.proxy?.listenPort;
    if (!port) {
      throw new Error("native proxy not listening");
    }
    const t = await new NativeTestClient().connect(port);
    tablets.push(t);
    return t;
  }

  it("answers discovery as the console under its own name and serial, and knows its own reply", async () => {
    await waitFor(() => bridge.getStatus().discovery.responder?.advertised !== null, 3000, "console identity read");
    const port = bridge.getStatus().discovery.responder?.port;
    const found = await discoverWingConsoles({ broadcastAddress: "127.0.0.1", port, timeoutMs: 500 });
    expect(found).to.deep.equal([{ ip: "127.0.0.1", name: "MockWing-BR", model: "ngc-full", serial: "MOCK-SN-0001-BR", firmware: "3.1.0" }]);
    expect(bridge.isOwnDiscoveryReply(found[0])).to.equal(true);
    expect(bridge.isOwnDiscoveryReply({ ...found[0], name: "MockWing", serial: "MOCK-SN-0001" })).to.equal(false);
  });

  it("refuses a native write to a safe channel and logs it with the OSC blocks", async () => {
    const t = await tablet();
    await waitFor(() => bridge.getStatus().native.proxy?.map.state === "ready", 3000, "safe map ready");
    t.send(encodeNodeId(native.idOf("ch/1/fdr")), encodeFloat(0));
    t.send(encodeNodeId(native.idOf("bus/1/fdr")), encodeFloat(-6));
    await waitFor(() => native.get("bus/1/fdr") === -6, 2000, "unprotected write applied");
    await waitFor(() => bridge.getStatus().recentBlocks.length === 1, 2000, "block logged");

    const status = bridge.getStatus();
    expect(native.get("ch/1/fdr")).to.equal(-144);
    expect(status.recentBlocks[0]).to.include({ transport: "native", path: "/ch/1/fdr" });
    expect(status.clients.map((c) => c.transport)).to.deep.equal(["native"]);
  });

  it("re-maps when the safes change, then protects the new strip", async () => {
    const t = await tablet();
    await waitFor(() => bridge.getStatus().native.proxy?.map.state === "ready");
    await bridge.configure({ ...settings, safes: { ...emptyBridgeSafes(), bus: [2] } });
    await waitFor(() => bridge.getStatus().native.proxy?.map.state === "ready" && !bridge.getStatus().native.proxy?.map.stale, 3000, "re-mapped");
    t.send(encodeNodeId(native.idOf("bus/2/fdr")), encodeFloat(-6));
    t.send(encodeNodeId(native.idOf("ch/3/send/2/lvl")), encodeFloat(-6));
    t.send(encodeNodeId(native.idOf("ch/1/fdr")), encodeFloat(-6));
    await waitFor(() => native.get("ch/1/fdr") === -6, 2000, "channel 1 no longer safe");
    await waitFor(() => bridge.getStatus().recentBlocks.length === 2, 2000, "bus and its incoming send blocked");
    expect(native.get("bus/2/fdr")).to.equal(0);
    expect(native.get("ch/3/send/2/lvl")).to.equal(-144);
  });

  it("gives a tablet matched by a profile only the mix of its bus", async () => {
    await bridge.configure({
      ...settings,
      safes: emptyBridgeSafes(),
      profiles: [BridgeProfileSchema.parse({ id: "drums", name: "Drums", match: { ip: "127.0.0.1" }, mode: "allow", scope: "mix", allow: { ...emptyBridgeSafes(), bus: [2] } })],
    });
    const t = await tablet();
    await waitFor(() => bridge.getStatus().native.proxy?.map.state === "ready", 3000, "map ready");
    t.send(encodeNodeId(native.idOf("ch/3/send/2/lvl")), encodeFloat(-10));
    t.send(encodeNodeId(native.idOf("bus/2/fdr")), encodeFloat(-3));
    t.send(encodeNodeId(native.idOf("ch/3/fdr")), encodeFloat(-6));
    t.send(encodeNodeId(native.idOf("ch/3/send/1/lvl")), encodeFloat(-6));
    await waitFor(() => native.get("bus/2/fdr") === -3 && native.get("ch/3/send/2/lvl") === -10, 2000, "the bus mix applied");
    await waitFor(() => bridge.getStatus().recentBlocks.length === 2, 2000, "the rest refused");
    expect(native.get("ch/3/fdr")).to.equal(-144);
    expect(native.get("ch/3/send/1/lvl")).to.equal(-144);
    // Refused either as outside the allow-list, or as a node the map has no reason to know.
    expect(bridge.getStatus().recentBlocks.map((b) => b.reason)).to.satisfy((reasons: string[]) => reasons.every((r) => r.includes('"Drums"')));
    expect(bridge.getStatus().clients[0].identity).to.deep.include({ profile: "drums" });
  });

  it("lets a mix profile switch its bus insert and set the inserted FX, but not swap either", async () => {
    // The engineer has FX2 in bus 2's pre-insert.
    cache.applyChange({ path: "/bus/2/preins/ins", value: "FX2" });
    cache.applyChange({ path: "/bus/2/postins/ins", value: "NONE" });
    await bridge.configure({
      ...settings,
      safes: emptyBridgeSafes(),
      profiles: [BridgeProfileSchema.parse({ id: "drums", name: "Drums", match: { ip: "127.0.0.1" }, mode: "allow", scope: "mix", allow: { ...emptyBridgeSafes(), bus: [2] } })],
    });
    const t = await tablet();
    await waitFor(() => bridge.getStatus().native.proxy?.map.state === "ready" && !bridge.getStatus().native.proxy?.map.stale, 3000, "map ready");
    t.send(encodeNodeId(native.idOf("bus/2/preins/on")), encodeInt(1));
    t.send(encodeNodeId(native.idOf("fx/2/dcy")), encodeFloat(3.5));
    t.send(encodeNodeId(native.idOf("bus/2/preins/ins")), encodeString("FX1"));
    t.send(encodeNodeId(native.idOf("fx/2/mdl")), encodeString("ROOM"));
    t.send(encodeNodeId(native.idOf("fx/1/dcy")), encodeFloat(9));
    await waitFor(() => native.get("bus/2/preins/on") === 1 && native.get("fx/2/dcy") === 3.5, 2000, "insert on and FX parameter applied");
    await waitFor(() => bridge.getStatus().recentBlocks.length === 3, 2000, "insert choice, FX model and other FX refused");
    expect(native.get("bus/2/preins/ins")).to.equal("NONE");
    expect(native.get("fx/2/mdl")).to.equal("HALL");
    expect(native.get("fx/1/dcy")).to.equal(2);
  });

  // Review: "Everything" refused it. On a channel too, whose FX "mix" does not give.
  it("a full profile sets the FX inserted in its channel, and in another one once the engineer moves it there", async () => {
    cache.applyChange({ path: "/ch/3/preins/ins", value: "FX2" });
    cache.applyChange({ path: "/ch/3/postins/ins", value: "NONE" });
    await bridge.configure({
      ...settings,
      safes: emptyBridgeSafes(),
      profiles: [BridgeProfileSchema.parse({ id: "keys", name: "Keys", match: { ip: "127.0.0.1" }, mode: "allow", scope: "full", allow: { ...emptyBridgeSafes(), ch: [3] } })],
    });
    const ready = (): boolean => bridge.getStatus().native.proxy?.map.state === "ready" && !bridge.getStatus().native.proxy?.map.stale;
    const t = await tablet();
    await waitFor(ready, 3000, "map ready");
    t.send(encodeNodeId(native.idOf("fx/2/dcy")), encodeFloat(3.5));
    t.send(encodeNodeId(native.idOf("fx/1/dcy")), encodeFloat(9));
    await waitFor(() => native.get("fx/2/dcy") === 3.5, 2000, "its FX applied");
    await waitFor(() => bridge.getStatus().recentBlocks.length === 1, 2000, "another FX refused");
    const moved: WingParamChange = { path: "/ch/3/preins/ins", shadow: false, value: "FX1", valueKind: "string", receivedAt: Date.now() };
    cache.applyChange(moved);
    bridge.onParamChange(moved);
    // FX2 leaves with the push; FX1 is given once read there, and the nodes mapped again.
    expect(bridge.policyFor({ address: "127.0.0.1" })?.refusalFor("/fx/2/dcy")).to.be.a("string");
    await waitFor(() => bridge.policyFor({ address: "127.0.0.1" })?.refusalFor("/fx/1/dcy") === null && ready(), 3000, "given and mapped again");
    t.send(encodeNodeId(native.idOf("fx/1/dcy")), encodeFloat(4));
    await waitFor(() => native.get("fx/1/dcy") === 4, 2000, "the FX now there");
  });

  it("stops listening when turned off", async () => {
    await bridge.configure({ ...settings, enabled: false });
    expect(bridge.getStatus().native.proxy).to.equal(null);
    expect(bridge.getStatus().discovery.responder).to.equal(null);
  });

  it("refuses a web page's WebSocket unless its Origin is in allowedOrigins, read without a restart", async () => {
    const port = bridge.getStatus().native.proxy?.listenPort ?? 0;
    const open = (origin: string) =>
      new Promise<number | null>((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/`, { origin });
        ws.on("error", () => undefined);
        ws.once("open", () => {
          ws.terminate();
          resolve(101);
        });
        ws.once("unexpected-response", (_req, res) => {
          ws.terminate();
          resolve(res.statusCode ?? null);
        });
      });
    expect(await open("https://ipad.example")).to.equal(403);
    expect(bridge.getStatus().recentBlocks.at(-1)?.reason).to.match(/Origin "https:\/\/ipad\.example"/);
    await bridge.configure({ ...settings, allowedOrigins: ["https://ipad.example"] });
    expect(bridge.getStatus().native.proxy?.listenPort).to.equal(port);
    expect(await open("https://ipad.example")).to.equal(101);
  });
});
