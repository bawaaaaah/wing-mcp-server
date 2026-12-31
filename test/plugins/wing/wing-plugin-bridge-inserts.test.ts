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
import { WingQueueOverflowError, WingQueueWaitTimeoutError } from "../../../src/plugins/wing/wing-errors.js";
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
  let config: Record<string, unknown>;

  beforeEach(async () => {
    // Every read answered, as a console does: the names, read again after an outage, hold nothing back.
    mock = new WingMockServer({ applyPlainSets: true, answerUnknownAddresses: true });
    mock.defineLeaf("/mtx/1/preins/ins", "s", "FX7");
    mock.defineLeaf("/mtx/1/postins/ins", "s", "NONE");
    mock.defineLeaf("/ch/9/preins/ins", "s", "NONE");
    mock.defineLeaf("/fx/7/dcy", "f", 1);
    mock.defineLeaf("/fx/7/mdl", "s", "HALL");
    const { oscPort } = await mock.start();
    meters = new WingMeterSimulator();
    const { tcpPort } = await meters.start();
    bridgePort = await freeUdpPort();
    config = {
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

  interface Internals {
    onSubscriptionGap(gap: { gapMs: number; inactivityTimeoutMs: number }): void;
    onHeartbeat(ok: boolean): void;
    warmCache(): Promise<void>;
  }
  const internals = (): Internals => plugin as unknown as Internals;
  /** The engineer moves FX7 to channel 9, and no push of it reaches the server. */
  const moveUnheard = (): void => {
    mock.defineLeaf("/mtx/1/preins/ins", "s", "NONE");
    mock.defineLeaf("/ch/9/preins/ins", "s", "FX7");
  };

  it("moved unheard while the subscription was dead: refused as soon as the gap is seen, and once read again", async () => {
    await waitUntil(() => refusal("/fx/7/dcy") === null, "FX7 writable");
    moveUnheard();
    internals().onSubscriptionGap({ gapMs: 12_000, inactivityTimeoutMs: 10_000 });
    expect(refusal("/fx/7/dcy"), "until read again").to.be.a("string");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(refusal("/fx/7/dcy"), "read again").to.be.a("string");
  });

  it("moved unheard while the console was silent: refused from the first heartbeat missed, still once it is back", async () => {
    await waitUntil(() => refusal("/fx/7/dcy") === null, "FX7 writable");
    moveUnheard();
    internals().onHeartbeat(false);
    expect(refusal("/fx/7/dcy"), "at the first miss").to.be.a("string");
    internals().onHeartbeat(true);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(refusal("/fx/7/dcy"), "back").to.be.a("string");
    // Nothing moved this time: given back within moments.
    mock.defineLeaf("/mtx/1/preins/ins", "s", "FX7");
    internals().onHeartbeat(false);
    internals().onHeartbeat(true);
    await waitUntil(() => refusal("/fx/7/dcy") === null, "FX7 writable again");
  });

  it("moved unheard as a scene was loaded: refused once the scene is announced", async () => {
    await waitUntil(() => refusal("/fx/7/dcy") === null, "FX7 writable");
    await waitUntil(() => mock.subscriberCount() > 0, "subscribed");
    moveUnheard();
    mock.setParam("/$ctl/lib/$actidx", 3);
    await waitUntil(() => typeof refusal("/fx/7/dcy") === "string", "FX7 refused");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(refusal("/fx/7/dcy"), "read again").to.be.a("string");
  });

  it("moved with a push while the console answers no read, eight strips listed: refused at once, not once the reads give up", async () => {
    await plugin.stop();
    const strips = [1, 2, 3, 4, 5, 6, 7, 8];
    for (const n of strips) {
      mock.defineLeaf(`/mtx/${n}/preins/ins`, "s", `FX${n}`);
      mock.defineLeaf(`/mtx/${n}/postins/ins`, "s", "NONE");
    }
    config.bridgeProfiles = [{ id: "sub", name: "Sub", match: { ip: "127.0.0.1" }, mode: "allow", scope: "full", allow: { mtx: strips } }];
    plugin = new WingPlugin({ get: () => config, set: async () => undefined }, new EventBus());
    await plugin.start();
    await waitUntil(() => strips.every((n) => refusal(`/fx/${n}/dcy`) === null) && mock.subscriberCount() > 0, "all writable");
    (mock as unknown as { handleGet(): void }).handleGet = () => undefined;
    mock.setParam("/ch/9/preins/ins", "FX7");
    await waitUntil(() => typeof refusal("/fx/7/dcy") === "string", "FX7 refused", 300);
    expect(refusal("/fx/8/dcy"), "the others stay").to.equal(null);
  });

  /** The timer's own heartbeat, now rather than within 7 s. */
  const heartbeat = (): void => (plugin as unknown as { heartbeatTimer: { _onTimeout(): void } }).heartbeatTimer._onTimeout();
  const settled = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 300));
  /** The inserts read from the console, as it is asked for them. */
  const insertReads = (): string[] => {
    const reads: string[] = [];
    const server = mock as unknown as { handleGet(address: string, info: unknown): void };
    const answer = server.handleGet.bind(mock);
    server.handleGet = (address, info) => {
      if (address.endsWith("/ins")) {
        reads.push(address);
      }
      answer(address, info);
    };
    return reads;
  };

  for (const [how, lose] of [
    ["one push lost", () => undefined],
    ["the subscription forgotten by the console", () => (mock as unknown as { subscribers: Map<string, unknown> }).subscribers.clear()],
  ] as const) {
    it(`moved unheard, ${how}: refused at the next heartbeat answered, the right standing until then and given back with the FX`, async () => {
      await waitUntil(() => refusal("/fx/7/dcy") === null && mock.subscriberCount() > 0, "FX7 writable");
      await settled();
      heartbeat();
      await settled();
      expect(refusal("/fx/7/dcy"), "nothing moved").to.equal(null);
      lose();
      moveUnheard();
      heartbeat();
      await waitUntil(() => typeof refusal("/fx/7/dcy") === "string", "FX7 refused", 500);
      mock.defineLeaf("/mtx/1/preins/ins", "s", "FX7");
      heartbeat();
      await waitUntil(() => refusal("/fx/7/dcy") === null, "FX7 writable again", 500);
    });
  }

  it("a scene announced before the console applies it: read once more when it has settled", async () => {
    await waitUntil(() => refusal("/fx/7/dcy") === null && mock.subscriberCount() > 0, "FX7 writable");
    await settled();
    mock.setParam("/$ctl/lib/$actidx", 3);
    await settled();
    expect(refusal("/fx/7/dcy"), "read again, the scene before is what the console still answers").to.equal(null);
    moveUnheard();
    await waitUntil(() => typeof refusal("/fx/7/dcy") === "string", "FX7 refused", 2500);
  });

  it("the same FX read in two listed strips (a move missed): refused in both, until the console names one", async () => {
    await plugin.stop();
    mock.defineLeaf("/mtx/2/preins/ins", "s", "NONE");
    mock.defineLeaf("/mtx/2/postins/ins", "s", "FX3");
    config.bridgeProfiles = [{ id: "sub", name: "Sub", match: { ip: "127.0.0.1" }, mode: "allow", scope: "full", allow: { mtx: [1, 2] } }];
    plugin = new WingPlugin({ get: () => config, set: async () => undefined }, new EventBus());
    await plugin.start();
    await waitUntil(() => refusal("/fx/7/dcy") === null && refusal("/fx/3/dcy") === null, "both writable");
    await settled();
    mock.defineLeaf("/mtx/2/preins/ins", "s", "FX7");
    heartbeat();
    await waitUntil(() => typeof refusal("/fx/7/dcy") === "string", "FX7 refused", 500);
    expect(refusal("/fx/3/dcy"), "the other stays").to.equal(null);
    mock.defineLeaf("/mtx/1/preins/ins", "s", "NONE");
    heartbeat();
    await waitUntil(() => refusal("/fx/7/dcy") === null, "FX7 writable, in one", 500);
  });

  it("many strips listed: a heartbeat reads those holding an FX and a few of the others in turn, one request at a time, the rules left alone", async () => {
    await plugin.stop();
    const channels = Array.from({ length: 40 }, (_, i) => i + 1);
    for (const n of channels) {
      mock.defineLeaf(`/ch/${n}/preins/ins`, "s", n <= 3 ? `FX${n}` : "NONE");
      mock.defineLeaf(`/ch/${n}/postins/ins`, "s", "NONE");
    }
    config.bridgeProfiles = [{ id: "sub", name: "Sub", match: { ip: "127.0.0.1" }, mode: "allow", scope: "full", allow: { ch: channels } }];
    plugin = new WingPlugin({ get: () => config, set: async () => undefined }, new EventBus());
    await plugin.start();
    await waitUntil(() => refusal("/fx/3/dcy") === null, "writable");
    await new Promise((resolve) => setTimeout(resolve, 600));
    const { bridge, client } = plugin as unknown as { bridge: WingBridge; client: { getQueueDepth(): number } };
    const policy = bridge.policyFor({ address: "127.0.0.1" });
    const reads = insertReads();
    // Several while a read is under way: one more follows it, not one each.
    for (let i = 0; i < 5; i += 1) {
      internals().onHeartbeat(true);
      expect(client.getQueueDepth()).to.be.at.most(1);
    }
    await settled();
    expect(reads.length, "two rounds of 3 + 8 strips").to.equal(2 * 2 * 11);
    expect(reads.filter((path) => path === "/ch/1/preins/ins").length).to.equal(2);
    expect(new Set(reads).size, "others the second time").to.equal(2 * (3 + 16));
    for (let i = 0; i < 3; i += 1) {
      internals().onHeartbeat(true);
      await settled();
    }
    expect(new Set(reads).size, "all of them in five").to.equal(80);
    expect(bridge.policyFor({ address: "127.0.0.1" }), "nothing built again").to.equal(policy);
  });

  it("this server's own queue full at a check: the right stands, and is checked again once it is not", async () => {
    await waitUntil(() => refusal("/fx/7/dcy") === null, "FX7 writable");
    await settled();
    const { client } = plugin as unknown as { client: { get(path: string): Promise<unknown> } };
    const get = client.get.bind(client);
    client.get = () => Promise.reject(new WingQueueOverflowError("full"));
    moveUnheard();
    internals().onHeartbeat(true);
    await settled();
    expect(refusal("/fx/7/dcy")).to.equal(null);
    client.get = get;
    await waitUntil(() => typeof refusal("/fx/7/dcy") === "string", "FX7 refused, read again", 1500);
  });

  it("a heartbeat never sent, this server's own queue full or not moving on, is not the console silent: the right stands", async () => {
    await waitUntil(() => refusal("/fx/7/dcy") === null, "FX7 writable");
    await settled();
    const { bridge, client } = plugin as unknown as { bridge: WingBridge; client: { get(path: string): Promise<unknown> } };
    const policy = bridge.policyFor({ address: "127.0.0.1" });
    const get = client.get.bind(client);
    for (const err of [new WingQueueOverflowError("full"), new WingQueueWaitTimeoutError("waited 10 s")]) {
      client.get = () => Promise.reject(err);
      heartbeat();
      await new Promise((resolve) => setTimeout(resolve, 50));
      client.get = get;
      expect(refusal("/fx/7/dcy"), err.message).to.equal(null);
      heartbeat();
      await settled();
      expect(bridge.policyFor({ address: "127.0.0.1" }), "nothing forgotten").to.equal(policy);
    }
  });

  it("one check unanswered takes nothing away; two in a row, a heartbeat apart, do", async () => {
    await waitUntil(() => refusal("/fx/7/dcy") === null, "FX7 writable");
    await settled();
    const { client } = plugin as unknown as { client: { get(path: string): Promise<unknown> } };
    const get = client.get.bind(client);
    let losses = 1;
    client.get = (path) => (path.endsWith("/ins") && losses-- > 0 ? Promise.reject(new Error("timeout")) : get(path));
    const { bridge } = plugin as unknown as { bridge: WingBridge };
    const policy = bridge.policyFor({ address: "127.0.0.1" });
    internals().onHeartbeat(true);
    await settled();
    expect(bridge.policyFor({ address: "127.0.0.1" })).to.equal(policy);
    // Answered since: it counts from none again.
    internals().onHeartbeat(true);
    await settled();
    const now = performance.now.bind(performance);
    try {
      for (const [stands, later] of [[true, 0], [true, 1000], [false, 7000]] as const) {
        performance.now = () => now() + later;
        losses = 1;
        internals().onHeartbeat(true);
        await settled();
        expect(refusal("/fx/7/dcy") === null, `${later} ms later`).to.equal(stands);
      }
    } finally {
      Reflect.deleteProperty(performance, "now");
    }
    await waitUntil(() => refusal("/fx/7/dcy") === null, "FX7 writable once it answers", 1500);
  });

  it("moved during the warm-up, before the subscription: read again once subscribed", async () => {
    await plugin.stop();
    config.warmCacheOnConnect = true;
    plugin = new WingPlugin({ get: () => config, set: async () => undefined }, new EventBus());
    let writableBefore: boolean | null = null;
    internals().warmCache = async () => {
      await waitUntil(() => refusal("/fx/7/dcy") === null, "read as the client connected");
      writableBefore = true;
      moveUnheard();
    };
    await plugin.start();
    expect(writableBefore).to.equal(true);
    expect(refusal("/fx/7/dcy"), "at once").to.be.a("string");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(refusal("/fx/7/dcy"), "read again").to.be.a("string");
  });
});

describe("WingPlugin: the FX inserted on console B, moved unheard", () => {
  it("is refused from the first heartbeat missed, and once B is back; at the next heartbeat when its push was lost; not when the queue is full", async () => {
    const consoleA = new WingMockServer();
    const consoleB = new WingMockServer();
    consoleB.defineLeaf("/$syscfg/$cnsmdl", "s", "wing");
    consoleB.defineLeaf("/mtx/1/preins/ins", "s", "FX7");
    consoleB.defineLeaf("/mtx/1/postins/ins", "s", "NONE");
    const meters = new WingMeterSimulator();
    const { oscPort } = await consoleA.start();
    const { oscPort: peerOscPort } = await consoleB.start();
    const { tcpPort } = await meters.start();
    const config = {
      host: "127.0.0.1",
      oscPort,
      meterTcpPort: tcpPort,
      meterUdpPort: await freeUdpPort(),
      warmCacheOnConnect: false,
      bridgeEnabled: true,
      bridgeOscPort: await freeUdpPort(),
      bridgeProfiles: [{ id: "sub", name: "Sub", match: { ip: "127.0.0.1" }, mode: "allow", scope: "full", console: "B", allow: { mtx: [1] } }],
      sync: { enabled: false, peerHost: "127.0.0.1", peerOscPort },
    };
    const plugin = new WingPlugin({ get: () => config, set: async () => undefined }, new EventBus());
    const refusal = (): string | null | undefined => (plugin as unknown as { bridge: WingBridge }).bridge.policyFor({ address: "127.0.0.1" }, "B")?.refusalFor("/fx/7/dcy");
    interface Peer { peer: { client: { get(path: string): Promise<unknown> } | null; heartbeatTimer: { _onTimeout(): void } | null } }
    try {
      await plugin.start();
      await waitUntil(() => refusal() === null, "FX7 writable");
      const { peer } = plugin as unknown as Peer;
      const client = peer.client;
      expect(client).to.not.equal(null);
      if (!client) {
        return;
      }
      const get = client.get.bind(client);
      // This server's own queue full is not B silent: nothing is forgotten.
      client.get = () => Promise.reject(new WingQueueOverflowError("full"));
      peer.heartbeatTimer?._onTimeout();
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(refusal(), "queue full").to.equal(null);
      client.get = get;
      // One push of B lost: gone at the next heartbeat it answers.
      consoleB.defineLeaf("/mtx/1/preins/ins", "s", "NONE");
      peer.heartbeatTimer?._onTimeout();
      await waitUntil(() => typeof refusal() === "string", "refused at the next heartbeat", 500);
      consoleB.defineLeaf("/mtx/1/preins/ins", "s", "FX7");
      peer.heartbeatTimer?._onTimeout();
      await waitUntil(() => refusal() === null, "writable again", 500);
      client.get = () => Promise.reject(new Error("timeout"));
      peer.heartbeatTimer?._onTimeout();
      await waitUntil(() => typeof refusal() === "string", "refused at the first miss");
      consoleB.defineLeaf("/mtx/1/preins/ins", "s", "NONE");
      client.get = get;
      peer.heartbeatTimer?._onTimeout();
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(refusal()).to.be.a("string");
      consoleB.setParam("/mtx/1/preins/ins", "FX7");
      await waitUntil(() => refusal() === null, "writable again, inserted there again");
    } finally {
      await plugin.stop();
      await meters.stop();
      await consoleA.stop();
      await consoleB.stop();
    }
  });
});
