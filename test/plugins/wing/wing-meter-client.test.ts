import { expect } from "chai";
import { WingMeterClient, type MeterFrameEvent } from "../../../src/plugins/wing/wing-meter-client.js";
import { encodeMeterCollection } from "../../../src/plugins/wing/wing-meter-protocol.js";
import { WingMeterSimulator } from "./wing-meter-simulator.js";
import type { MeterSnapshot } from "../../../src/plugins/wing/wing-meter-types.js";

/** Polls `condition` until it's true or `timeoutMs` elapses (then throws) — no raw sleeps in assertions. */
async function waitFor(condition: () => boolean, timeoutMs = 3000, intervalMs = 20): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`waitFor: condition not met within ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Spread test UDP listen ports out to avoid collisions between the tests in this file (each test
// picks its own fixed-but-unique port rather than relying on the ephemeral port 0, since the real
// production client uses a fixed, published port; port 0 is covered by its own test below).
let nextUdpListenPort = 25170 + Math.floor(Math.random() * 3000);
function allocateUdpListenPort(): number {
  return nextUdpListenPort++;
}

describe("WingMeterClient (real WingMeterClient vs real WingMeterSimulator, loopback)", () => {
  let simulator: WingMeterSimulator;
  let client: WingMeterClient | null = null;
  let tcpPort: number;

  afterEach(async () => {
    if (client) {
      await client.disconnect();
      client = null;
    }
    await simulator.stop();
  });

  function makeClient(opts?: { keepaliveIntervalMs?: number }): WingMeterClient {
    const c = new WingMeterClient({
      host: "127.0.0.1",
      tcpPort,
      udpListenPort: allocateUdpListenPort(),
      keepaliveIntervalMs: opts?.keepaliveIntervalMs ?? 100,
    });
    // Errors are expected transiently around teardown (destroyed sockets) — never let them crash
    // the test process via Node's default "unhandled 'error' event" behavior.
    c.on("error", () => {
      /* swallowed in tests */
    });
    client = c;
    return c;
  }

  it("with UDP port 0, announces the port the OS picked (the bridge's console-B meter connection)", async () => {
    simulator = new WingMeterSimulator({ keepaliveTimeoutMs: 5000 });
    ({ tcpPort } = await simulator.start());
    const c = new WingMeterClient({ host: "127.0.0.1", tcpPort, udpListenPort: 0, keepaliveIntervalMs: 100 });
    c.on("error", () => undefined);
    client = c;
    const snapshots: MeterSnapshot[] = [];
    c.on("snapshot", (received: MeterSnapshot) => snapshots.push(received));
    await c.connect();
    await c.subscribe([{ type: "channel", indices: [1] }]);
    await waitFor(() => snapshots.length > 0);
    expect(snapshots[0].frames[0].type).to.equal("channel");
  });

  it("connect() + subscribe() eventually emits a snapshot whose frames match the requested groups", async () => {
    simulator = new WingMeterSimulator({ keepaliveTimeoutMs: 5000 });
    ({ tcpPort } = await simulator.start());

    const c = makeClient();
    const snapshots: MeterSnapshot[] = [];
    c.on("snapshot", (received: MeterSnapshot) => snapshots.push(received));

    await c.connect();
    await c.subscribe([
      { type: "channel", indices: [1, 2] },
      { type: "dca", indices: [3] },
    ]);

    await waitFor(() => snapshots.length > 0);

    const snapshot = snapshots[0];
    expect(snapshot.frames).to.have.length(3);

    expect(snapshot.frames[0].type).to.equal("channel");
    expect(snapshot.frames[1].type).to.equal("channel");
    expect(snapshot.frames[2].type).to.equal("dca");

    const [channelFrame1, channelFrame2, dcaFrame] = snapshot.frames;
    if (channelFrame1.type === "channel" && channelFrame2.type === "channel") {
      expect(channelFrame1.index).to.equal(1);
      expect(channelFrame2.index).to.equal(2);
      expect(channelFrame1.inputL_dB).to.be.a("number");
      expect(channelFrame1.gateGain_dB).to.be.a("number");
    } else {
      throw new Error("expected the first two frames to be channel frames");
    }
    if (dcaFrame.type === "dca") {
      expect(dcaFrame.index).to.equal(3);
      expect(dcaFrame.preFaderL_dB).to.be.a("number");
      expect(dcaFrame.postFaderR_dB).to.be.a("number");
    } else {
      throw new Error("expected the third frame to be a dca frame");
    }
  });

  it("emits a raw event with the exact UDP bytes received, for wing-osc-mirror.ts to tap", async () => {
    simulator = new WingMeterSimulator({ keepaliveTimeoutMs: 5000 });
    ({ tcpPort } = await simulator.start());

    const c = makeClient();
    const rawPackets: Buffer[] = [];
    c.on("raw", (buf: Buffer) => rawPackets.push(buf));
    const snapshots: MeterSnapshot[] = [];
    c.on("snapshot", (snapshot: MeterSnapshot) => snapshots.push(snapshot));

    await c.connect();
    await c.subscribe([{ type: "channel", indices: [1] }]);

    await waitFor(() => snapshots.length > 0);
    expect(rawPackets.length).to.be.greaterThan(0);
    expect(Buffer.isBuffer(rawPackets[0])).to.equal(true);
  });

  it("keepalive renewal keeps snapshots flowing past the simulator's short keepalive-timeout window", async () => {
    simulator = new WingMeterSimulator({ keepaliveTimeoutMs: 250, meterIntervalMs: 30 });
    ({ tcpPort } = await simulator.start());

    const c = makeClient({ keepaliveIntervalMs: 80 });
    let snapshotCount = 0;
    c.on("snapshot", () => {
      snapshotCount += 1;
    });

    await c.connect();
    await c.subscribe([{ type: "bus", indices: [1] }]);

    await waitFor(() => snapshotCount > 0);
    const countAfterFirstSnapshot = snapshotCount;

    // Wait well past the simulator's 250ms keepalive-timeout window. If the client's periodic
    // keepalive (every 80ms) weren't renewing the subscription, the simulator would stop the UDP
    // stream and this count would stall.
    await sleep(900);

    expect(simulator.receivedKeepalives).to.be.greaterThan(1);
    expect(snapshotCount).to.be.greaterThan(countAfterFirstSnapshot);
  });

  it("automatically reconnects and resubscribes after the console drops the TCP connection", async () => {
    simulator = new WingMeterSimulator({ keepaliveTimeoutMs: 5000, meterIntervalMs: 30 });
    ({ tcpPort } = await simulator.start());

    const c = makeClient();
    const statuses: string[] = [];
    c.on("status", (status: string) => statuses.push(status));
    let snapshotCount = 0;
    c.on("snapshot", () => {
      snapshotCount += 1;
    });

    await c.connect();
    await c.subscribe([{ type: "bus", indices: [1] }]);
    await waitFor(() => snapshotCount > 0);

    // Simulate the console dropping the connection (reboot, network blip, cable pull, ...) —
    // nothing in this test tells the client to reconnect; that has to happen entirely on its own.
    simulator.forceDisconnect();
    await waitFor(() => statuses.includes("disconnected"));

    const countAtDrop = snapshotCount;
    await sleep(200);
    expect(snapshotCount).to.equal(countAtDrop); // proves the stream genuinely stopped, not a fluke

    await waitFor(() => statuses.includes("reconnecting"), 5000);
    await waitFor(() => snapshotCount > countAtDrop, 8000); // reconnect + full re-handshake + resubscribe

    expect(statuses[0]).to.equal("connected");
    expect(statuses[statuses.length - 1]).to.equal("connected");
    expect(statuses).to.include("disconnected");
    expect(statuses).to.include("reconnecting");
  });

  it("disconnect() resolves promptly even when called during the disconnected/reconnecting window after an unexpected drop", async () => {
    simulator = new WingMeterSimulator({ keepaliveTimeoutMs: 5000, meterIntervalMs: 30 });
    ({ tcpPort } = await simulator.start());

    const c = makeClient();
    const statuses: string[] = [];
    c.on("status", (status: string) => statuses.push(status));
    let snapshotCount = 0;
    c.on("snapshot", () => {
      snapshotCount += 1;
    });

    await c.connect();
    await c.subscribe([{ type: "bus", indices: [1] }]);
    await waitFor(() => snapshotCount > 0);

    // Regression test: an unexpected disconnect used to leave `tcpSocket` pointing at the
    // already-closed socket (handleTcpClosed never cleared it), so calling disconnect() during the
    // "disconnected"/reconnecting window would await a "close" event that Node never re-emits for an
    // already-destroyed socket — hanging forever.
    simulator.forceDisconnect();
    await waitFor(() => statuses.includes("disconnected"));

    const timedOut = await Promise.race([c.disconnect().then(() => false), sleep(2000).then(() => true)]);
    expect(timedOut, "disconnect() hung instead of resolving").to.equal(false);
    client = null; // already disconnected — afterEach shouldn't disconnect it again
  });

  it("disconnect() stops further snapshot events cleanly", async () => {
    simulator = new WingMeterSimulator({ keepaliveTimeoutMs: 5000, meterIntervalMs: 30 });
    ({ tcpPort } = await simulator.start());

    const c = makeClient();
    let snapshotCount = 0;
    c.on("snapshot", () => {
      snapshotCount += 1;
    });

    await c.connect();
    await c.subscribe([{ type: "main", indices: [1] }]);
    await waitFor(() => snapshotCount > 0);

    await c.disconnect();
    client = null; // already disconnected — afterEach shouldn't disconnect it again
    const countAtDisconnect = snapshotCount;

    await sleep(400);
    expect(snapshotCount).to.equal(countAtDisconnect);
  });
  describe("extra requests (for the tablet bridge)", () => {
    it("adds extra groups after the base ones, without repeating base groups, under a new report id", async () => {
      simulator = new WingMeterSimulator({ keepaliveTimeoutMs: 5000, meterIntervalMs: 30 });
      ({ tcpPort } = await simulator.start());
      const c = makeClient();
      await c.connect();
      await c.subscribe([{ type: "channel", indices: [1, 2] }]);
      await waitFor(() => simulator.currentReportId !== null);
      const firstId = simulator.currentReportId;

      c.setIoSizes({ source: [8, 8, 48], output: [] });
      c.setExtraRequests([{ type: "channel", indices: [2, 5] }, { type: "source", indices: [1] }, { type: "busV2", indices: [3] }]);
      await waitFor(() => simulator.currentReportId !== firstId);

      expect(c.getSubscribedGroups()).to.deep.equal([
        { type: "channel", index: 1 },
        { type: "channel", index: 2 },
        { type: "channel", index: 5 },
        { type: "busV2", index: 3 },
        { type: "source", index: 1 },
      ]);
      expect(simulator.lastCollectionBytes).to.deep.equal(
        encodeMeterCollection([{ type: "channel", indices: [1, 2, 5] }, { type: "busV2", indices: [3] }, { type: "source", indices: [1] }]),
      );
    });

    it("keeps snapshots to the base groups and reports every group's offset in frame events", async () => {
      simulator = new WingMeterSimulator({ keepaliveTimeoutMs: 5000, meterIntervalMs: 30 });
      ({ tcpPort } = await simulator.start());
      const c = makeClient();
      const snapshots: MeterSnapshot[] = [];
      const frames: MeterFrameEvent[] = [];
      c.on("snapshot", (snapshot: MeterSnapshot) => snapshots.push(snapshot));
      c.on("frame", (received: MeterFrameEvent) => frames.push(received));
      await c.connect();
      await c.subscribe([{ type: "dca", indices: [1] }]);
      c.setExtraRequests([{ type: "rta" }]);
      await waitFor(() => frames.length > 0 && frames[frames.length - 1].layout.has("rta"));

      const frame = frames[frames.length - 1];
      expect(Object.fromEntries(frame.layout)).to.deep.equal({ "dca:1": { offset: 0, wordCount: 4 }, rta: { offset: 4, wordCount: 120 } });
      expect(frame.packet.length).to.equal(4 + (4 + 120) * 2);
      expect(frame.packet.readUInt32BE(0)).to.equal(frame.reportId);
      expect(snapshots[snapshots.length - 1].frames.map((f) => f.type)).to.deep.equal(["dca"]);
    });

    it("holds source meters back until the I/O group sizes are known, then lays them out at full size", async () => {
      simulator = new WingMeterSimulator({ keepaliveTimeoutMs: 5000, meterIntervalMs: 30, ioSizes: { source: [24, 8, 48], output: [] } });
      ({ tcpPort } = await simulator.start());
      const c = makeClient();
      const frames: MeterFrameEvent[] = [];
      c.on("frame", (received: MeterFrameEvent) => frames.push(received));
      await c.connect();
      await c.subscribe([{ type: "channel", indices: [1] }]);
      c.setExtraRequests([{ type: "source", indices: [1] }, { type: "rta" }]);
      expect(c.getSubscribedGroups().map((g) => g.type), "source waits for its size").to.deep.equal(["channel", "rta"]);

      c.setIoSizes({ source: [24, 8, 48], output: [] });
      await waitFor(() => frames.length > 0 && frames[frames.length - 1].layout.has("source:1"));
      const frame = frames[frames.length - 1];
      expect(Object.fromEntries(frame.layout)).to.deep.equal({
        "channel:1": { offset: 0, wordCount: 8 },
        rta: { offset: 8, wordCount: 120 },
        "source:1": { offset: 128, wordCount: 24 },
      });
      expect(frame.packet.length).to.equal(4 + (8 + 120 + 24) * 2);
    });

    it("does not resubscribe when the extra set is unchanged", async () => {
      simulator = new WingMeterSimulator({ keepaliveTimeoutMs: 5000 });
      ({ tcpPort } = await simulator.start());
      const c = makeClient();
      await c.connect();
      await c.subscribe([{ type: "bus", indices: [1] }]);
      c.setExtraRequests([{ type: "bus", indices: [2] }]);
      await waitFor(() => c.getSubscribedGroups().length === 2 && simulator.lastCollectionBytes !== null);
      await sleep(50);
      const id = simulator.currentReportId;
      c.setExtraRequests([{ type: "bus", indices: [2] }]);
      await sleep(100);
      expect(simulator.currentReportId).to.equal(id);
    });

    it("keeps the extras across a reconnect", async () => {
      simulator = new WingMeterSimulator({ keepaliveTimeoutMs: 5000, meterIntervalMs: 30 });
      ({ tcpPort } = await simulator.start());
      const c = makeClient();
      await c.connect();
      await c.subscribe([{ type: "main", indices: [1] }]);
      c.setExtraRequests([{ type: "matrix", indices: [2] }]);
      await waitFor(() => simulator.lastCollectionBytes?.equals(encodeMeterCollection([{ type: "main", indices: [1] }, { type: "matrix", indices: [2] }])) === true);

      const before = simulator.currentReportId;
      simulator.forceDisconnect();
      await waitFor(() => simulator.currentReportId !== before, 8000);
      expect(simulator.lastCollectionBytes).to.deep.equal(encodeMeterCollection([{ type: "main", indices: [1] }, { type: "matrix", indices: [2] }]));
    });
  });
});
