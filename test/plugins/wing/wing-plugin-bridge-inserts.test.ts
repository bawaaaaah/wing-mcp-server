// The real WingPlugin on a loopback mock console, its state cache empty as at a server's start: the FX
// inserted in the strips an "only these strips" profile lists must become writable for its device once
// the console answers (the bridge is given its client before that one is connected), and leave with the FX.

import { expect } from "chai";
import dgram from "node:dgram";
import type { AddressInfo } from "node:net";
import osc from "osc";
import type { UDPPort } from "osc";
import { EventBus } from "../../../src/core/event-bus.js";
import type { WingBridge } from "../../../src/plugins/wing/wing-bridge.js";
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

async function waitUntil(check: () => boolean, what: string, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) {
      throw new Error(`${what}: not in time`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("WingPlugin: the FX inserted in a listed strip, read from the console", () => {
  let mock: WingMockServer;
  let meters: WingMeterSimulator;
  let plugin: WingPlugin;
  let bridgePort: number;
  let app: UDPPort;

  beforeEach(async () => {
    mock = new WingMockServer({ applyPlainSets: true });
    mock.defineLeaf("/mtx/1/preins/ins", "s", "FX7");
    mock.defineLeaf("/mtx/1/postins/ins", "s", "NONE");
    mock.defineLeaf("/ch/9/preins/ins", "s", "NONE");
    mock.defineLeaf("/fx/7/dcy", "f", 1);
    mock.defineLeaf("/fx/7/mdl", "s", "HALL");
    const { oscPort } = await mock.start();
    meters = new WingMeterSimulator();
    const { tcpPort } = await meters.start();
    bridgePort = await freeUdpPort();
    const config = {
      host: "127.0.0.1",
      oscPort,
      meterTcpPort: tcpPort,
      meterUdpPort: await freeUdpPort(),
      warmCacheOnConnect: false,
      bridgeEnabled: true,
      bridgeOscPort: bridgePort,
      bridgeProfiles: [{ id: "sub", name: "Sub", match: { ip: "127.0.0.1" }, mode: "allow", scope: "full", allow: { mtx: [1] } }],
    };
    plugin = new WingPlugin({ get: () => config, set: async () => undefined }, new EventBus());
    app = new osc.UDPPort({ localAddress: "127.0.0.1", localPort: 0, metadata: true });
    await new Promise<void>((resolve) => {
      app.once("ready", () => resolve());
      app.open();
    });
    await plugin.start();
  });

  afterEach(async () => {
    app.close();
    await plugin.stop();
    await meters.stop();
    await mock.stop();
  });

  const refusal = (path: string): string | null | undefined => (plugin as unknown as { bridge: WingBridge }).bridge.policyFor({ address: "127.0.0.1" })?.refusalFor(path);

  it("is writable within a few seconds of the start, its model and the choice of it not", async () => {
    await waitUntil(() => refusal("/fx/7/dcy") === null, "FX7 writable");
    app.send({ address: "/fx/7/dcy", args: [{ type: "f", value: 3.5 }] }, "127.0.0.1", bridgePort);
    await waitUntil(() => mock.getParam("/fx/7/dcy") === 3.5, "written on the console");
    for (const no of ["/fx/7/mdl", "/fx/6/dcy", "/mtx/1/preins/ins", "/mtx/1/postins/ins"]) {
      expect(refusal(no), no).to.be.a("string");
    }
  });

  it("is no longer writable once the engineer moves it to a strip the profile does not list, the console saying nothing of the one it left", async () => {
    await waitUntil(() => refusal("/fx/7/dcy") === null, "FX7 writable");
    await waitUntil(() => mock.subscriberCount() > 0, "subscribed");
    mock.defineLeaf("/mtx/1/preins/ins", "s", "NONE");
    mock.setParam("/ch/9/preins/ins", "FX7");
    await waitUntil(() => typeof refusal("/fx/7/dcy") === "string", "FX7 refused");
  });
});
