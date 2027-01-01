// The FX rights of a bridge's device, over minutes: the real WingPlugin and its OSC client on a loopback
// mock console, on a clock the test moves (VirtualClock), its heartbeats every 7 s among them. The console
// may be slow, and silent for some strips.

import { expect } from "chai";
import dgram from "node:dgram";
import type { AddressInfo } from "node:net";
import { EventBus } from "../../../src/core/event-bus.js";
import type { BridgeConsoleSide } from "../../../src/plugins/wing/wing-bridge-side.js";
import type { WingBridge } from "../../../src/plugins/wing/wing-bridge.js";
import { encodeChannelSelect } from "../../../src/plugins/wing/wing-meter-protocol.js";
import { CONTROL_CHANNEL_ID } from "../../../src/plugins/wing/wing-native-codec.js";
import type { WingOscClient } from "../../../src/plugins/wing/wing-osc-client.js";
import { WingPlugin } from "../../../src/plugins/wing/wing-plugin.js";
import { VirtualClock } from "./virtual-clock.js";
import { WingMeterSimulator } from "./wing-meter-simulator.js";
import { WingMockServer } from "./wing-mock-server.js";
import { NativeTestClient, WingNativeMock } from "./wing-native-mock.js";

async function freeUdpPort(): Promise<number> {
  const socket = dgram.createSocket("udp4");
  await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", () => resolve()));
  const { port } = socket.address() as AddressInfo;
  await new Promise<void>((resolve) => socket.close(() => resolve()));
  return port;
}

/** The console a rig plays: the strips listed, the FX each one's pre-insert holds, how it answers. */
interface ConsoleOptions {
  kind: "ch" | "bus";
  strips: readonly number[];
  slots: Readonly<Record<number, number>>;
  latencyMs?: number;
  silent?: readonly number[];
}

/** A server on that console, started, its clock at the test's hand. */
class Rig implements AsyncDisposable {
  /** The inserts the console was asked for. */
  readonly reads: string[] = [];
  readonly silent: Set<number>;
  /** The console answers nothing at all. */
  off = false;
  private readonly config: Record<string, unknown> = {};
  private readonly meters = new WingMeterSimulator();
  private readonly mock = new WingMockServer({ applyPlainSets: true, answerUnknownAddresses: true });
  private readonly plugin = new WingPlugin({ get: () => this.config, set: (config) => Promise.resolve(void Object.assign(this.config, config)) }, new EventBus());

  private constructor(
    readonly clock: VirtualClock,
    private readonly options: ConsoleOptions,
  ) {
    this.silent = new Set(options.silent);
    for (const strip of options.strips) {
      const slot = options.slots[strip];
      this.hold(strip, slot === undefined ? "NONE" : `FX${slot}`);
      this.mock.defineLeaf(`/${options.kind}/${strip}/postins/ins`, "s", "NONE");
    }
  }

  static async start(options: ConsoleOptions, settings: Record<string, unknown> = {}): Promise<Rig> {
    const rig = new Rig(new VirtualClock(), options);
    try {
      await rig.begin(settings);
    } catch (err) {
      // Real time again, or the run would never end.
      rig.clock[Symbol.dispose]();
      throw err;
    }
    return rig;
  }

  private async begin(settings: Record<string, unknown>): Promise<void> {
    const { oscPort } = await this.mock.start();
    const { tcpPort } = await this.meters.start();
    this.answerAsTold();
    Object.assign(this.config, {
      host: "127.0.0.1",
      oscPort,
      meterTcpPort: tcpPort,
      meterUdpPort: await freeUdpPort(),
      warmCacheOnConnect: false,
      bridgeEnabled: true,
      bridgeOscPort: await freeUdpPort(),
      bridgeProfiles: [{ id: "sub", name: "Sub", match: { ip: "127.0.0.1" }, mode: "allow", scope: "full", allow: { [this.options.kind]: this.options.strips } }],
      ...settings,
    });
    await this.clock.during(this.plugin.start());
  }

  /** The console late by its latency, and silent when it is told to be. */
  private answerAsTold(): void {
    const server = this.mock as unknown as { handleGet(address: string, info: unknown): void };
    const answer = server.handleGet.bind(this.mock);
    server.handleGet = (address, info) => {
      const insert = /^\/(?:ch|bus)\/(\d+)\/(?:pre|post)ins\/ins$/.exec(address);
      if (insert) {
        this.reads.push(address);
      }
      if (this.off || (insert && this.silent.has(Number(insert[1])))) {
        return;
      }
      if (this.options.latencyMs) {
        setTimeout(() => answer(address, info), this.options.latencyMs);
      } else {
        answer(address, info);
      }
    };
  }

  get bridge(): WingBridge {
    return (this.plugin as unknown as { bridge: WingBridge }).bridge;
  }

  get side(): BridgeConsoleSide {
    return (this.bridge as unknown as { sides: { A: BridgeConsoleSide } }).sides.A;
  }

  get client(): WingOscClient {
    return (this.plugin as unknown as { client: WingOscClient }).client;
  }

  configure(change: Record<string, unknown>): Promise<void> {
    return this.clock.during(this.save(change));
  }

  /** The same, the clock left to the test. */
  save(change: Record<string, unknown>): Promise<void> {
    return this.plugin.setConfig({ ...this.config, ...change });
  }

  get settings(): Readonly<Record<string, unknown>> {
    return this.config;
  }

  /** The console's heartbeats answered are the test's alone from now on: what makes one. */
  ownHeartbeats(): () => void {
    const { bridge } = this;
    const answered = bridge.consoleAnswered.bind(bridge);
    bridge.consoleAnswered = () => undefined;
    return () => answered();
  }

  /** What the strip's pre-insert holds, no push of it sent. */
  hold(strip: number, value: string): void {
    this.mock.defineLeaf(`/${this.options.kind}/${strip}/preins/ins`, "s", value);
  }

  /** The same, pushed as the console does. */
  push(strip: number, value: string, node: "preins" | "postins" = "preins"): void {
    this.mock.setParam(`/${this.options.kind}/${strip}/${node}/ins`, value);
  }

  loadScene(): void {
    this.mock.setParam("/$ctl/lib/$actidx", 3);
  }

  /** A first tablet's link to the console, as the native proxy announces it. */
  nativeLinkOpens(): void {
    this.side.linkOpened();
  }

  writable(slot: number): boolean {
    return this.bridge.policyFor({ address: "127.0.0.1" })?.refusalFor(`/fx/${slot}/dcy`) === null;
  }

  /** How many times the pre-insert of `strip` was asked for. */
  asked(strip: number): number {
    return this.reads.filter((path) => path === `/${this.options.kind}/${strip}/preins/ins`).length;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.clock.during(this.plugin.stop());
    await this.meters.stop();
    await this.mock.stop();
    this.clock[Symbol.dispose]();
  }
}

describe("WingPlugin: the FX rights of a bridge's device, over minutes", () => {
  it("a right an answer took away stays so when that read is given up, the strip answering no more", async () => {
    await using rig = await Rig.start({ kind: "bus", strips: [1, 2, 3], slots: { 3: 3 }, latencyMs: 30 });
    const { clock } = rig;
    expect(await clock.until(() => rig.writable(3), 2000), "given").to.be.below(2000);
    await clock.pass(3000);
    // Moved with its push lost; the check reads bus 3 first, the one holding an FX.
    rig.hold(3, "NONE");
    rig.bridge.consoleAnswered();
    expect(await clock.until(() => !rig.writable(3), 1000), "gone with that answer").to.be.below(100);
    // Given up for a read of them all (as a save has it), which none answers.
    rig.silent.add(1).add(2).add(3);
    void rig.side.resolveInserts();
    await clock.pass(3600);
    expect(rig.writable(3)).to.equal(false);
    rig.silent.clear();
    await clock.pass(10_000);
    expect(rig.writable(3), "nor once it is").to.equal(false);
  });

  it("an FX the console says is in another strip does not come back to the silent one it left, once gone from there too", async () => {
    await using rig = await Rig.start({ kind: "bus", strips: [1, 2], slots: { 1: 6 } });
    const { clock } = rig;
    expect(await clock.until(() => rig.writable(6), 2000), "given").to.be.below(2000);
    await clock.pass(3000);
    // Bus 1 silent, FX6 moves to bus 2, its push lost too: a check finds it there; then on to a strip not listed.
    rig.silent.add(1);
    rig.hold(2, "FX6");
    rig.bridge.consoleAnswered();
    await clock.pass(2500);
    expect(rig.writable(6), "found in bus 2").to.equal(true);
    rig.push(2, "NONE");
    expect(await clock.until(() => !rig.writable(6), 100)).to.be.below(100);
    await clock.pass(3000);
    expect(rig.writable(6), "after the reads").to.equal(false);
  });

  it("an FX pushed into a strip that was silent is writable at once, not at that strip's next retry", async () => {
    await using rig = await Rig.start({ kind: "bus", strips: [1, 2], slots: { 1: 1 }, silent: [2] });
    const { clock } = rig;
    expect(await clock.until(() => rig.asked(2) === 3, 20_000), "asked again later and later").to.be.below(20_000);
    // The third time out: the next is seconds away.
    await clock.pass(1100);
    rig.silent.clear();
    rig.push(2, "FX5");
    expect(await clock.until(() => rig.writable(5), 5000)).to.be.at.most(100);
  });

  it("the same while many others stay silent, some of them not asked for yet", async () => {
    const channels = Array.from({ length: 40 }, (_, i) => i + 1);
    await using rig = await Rig.start({ kind: "ch", strips: channels, slots: { 39: 1 }, silent: channels.slice(0, 20).concat(40) });
    const { clock } = rig;
    // The first of them alone were asked for: a second for each, one more before the next two.
    await clock.pass(3000);
    rig.silent.delete(40);
    rig.push(40, "FX5");
    // The read of a silent one under way, at most.
    expect(await clock.until(() => rig.writable(5), 20_000)).to.be.at.most(1200);
  });

  it("a scene loaded: a strip whose last reply was lost is read again at once, as the others", async () => {
    await using rig = await Rig.start({ kind: "bus", strips: [1, 2], slots: { 1: 1, 2: 2 } });
    const { clock } = rig;
    await clock.pass(4000);
    rig.silent.add(2);
    rig.bridge.consoleAnswered();
    await clock.pass(2500);
    expect([rig.writable(1), rig.writable(2)], "one reply lost").to.deep.equal([true, true]);
    rig.silent.clear();
    rig.bridge.pushesMayBeLost();
    expect(rig.writable(2)).to.equal(false);
    expect(await clock.until(() => rig.writable(1) && rig.writable(2), 5000)).to.be.at.most(100);
  });

  it("a strip that missed two checks gives its FX again within seconds, twenty others silent for good and asked for every 30 s", async () => {
    const channels = Array.from({ length: 40 }, (_, i) => i + 1);
    await using rig = await Rig.start({ kind: "ch", strips: channels, slots: { 12: 1 }, silent: channels.slice(20) });
    const { clock } = rig;
    await clock.pass(180_000);
    expect(rig.writable(1), "given").to.equal(true);
    rig.silent.add(12);
    expect(await clock.until(() => !rig.writable(1), 30_000), "lost at the second check, or the third when two come close").to.be.within(5000, 23_000);
    rig.silent.delete(12);
    expect(await clock.until(() => rig.writable(1), 300_000)).to.be.below(3000);
  });

  it("the same when it answers only later, two of them gone: each of the silent has its turn, a round of them all at most", async () => {
    const channels = Array.from({ length: 40 }, (_, i) => i + 1);
    await using rig = await Rig.start({ kind: "ch", strips: channels, slots: { 12: 1, 13: 2 }, silent: channels.slice(20) });
    const { clock } = rig;
    await clock.pass(60_000);
    // Two gone for good, and one never heard yet that comes at last: it has its turn all the same.
    rig.silent.add(12).add(13);
    expect(await clock.until(() => !rig.writable(1) && !rig.writable(2), 40_000)).to.be.below(40_000);
    await clock.pass(60_000);
    rig.silent.delete(30);
    rig.hold(30, "FX3");
    rig.silent.delete(12);
    // Twenty-two of them, one every eight seconds, a check at most in the way of each.
    const round = 22 * 9000;
    expect(await clock.until(() => rig.writable(1), 300_000)).to.be.below(round);
    expect(await clock.until(() => rig.writable(3), 900_000)).to.be.below(round);
  });

  it("two checks a few seconds apart, unanswered, are one: the right stands until a heartbeat later", async () => {
    await using rig = await Rig.start({ kind: "bus", strips: [1], slots: { 1: 1 } });
    const { clock } = rig;
    // Just after a heartbeat's own check, the next one 7 s away.
    const asked = rig.asked(1);
    await clock.until(() => rig.asked(1) > asked + 1 && clock.now > 7000, 20_000);
    await clock.pass(200);
    rig.silent.add(1);
    rig.bridge.consoleAnswered();
    await clock.pass(3000);
    rig.bridge.consoleAnswered();
    await clock.pass(1500);
    expect(rig.writable(1), "one moment of trouble").to.equal(true);
    expect(await clock.until(() => !rig.writable(1), 10_000), "the next heartbeat's").to.be.below(4000);
  });

  it("a heartbeat answered while pushed inserts are read is one check: a silent strip's FX is not lost for it alone", async () => {
    await using rig = await Rig.start({ kind: "bus", strips: [1, 2, 3, 4, 5], slots: { 1: 1 }, latencyMs: 100 });
    const { clock } = rig;
    expect(await clock.until(() => rig.writable(1), 60_000), "given").to.be.below(60_000);
    const heartbeat = rig.ownHeartbeats();
    await clock.pass(20_000);
    rig.push(5, "FX5");
    await clock.pass(500);
    // During the read of that push: the check is made by the read of the next one.
    heartbeat();
    rig.push(5, "NONE");
    await clock.pass(500);
    rig.silent.add(1);
    await clock.pass(5000);
    const asked = rig.asked(1);
    await clock.pass(20_000);
    expect(rig.asked(1), "none after it").to.equal(asked);
    expect(rig.writable(1), "one heartbeat").to.equal(true);
    heartbeat();
    expect(await clock.until(() => !rig.writable(1), 5000), "the second").to.be.below(5000);
  });

  for (const everyMs of [1900, 2900, 4100, 4900]) {
    it(`an insert pushed every ${everyMs} ms, two known strips gone silent on a slow console: an FX moved unheard still loses its right, a silent one's too`, async () => {
      const strips = Array.from({ length: 18 }, (_, i) => i + 1);
      await using rig = await Rig.start({ kind: "bus", strips, slots: { 2: 2, 18: 4 }, latencyMs: 300 });
      const { clock } = rig;
      expect(await clock.until(() => rig.writable(4), 120_000), "given").to.be.below(120_000);
      await clock.pass(30_000);
      let turn = 0;
      const pushes = setInterval(() => rig.push(1, (turn += 1) % 2 === 0 ? "NONE" : "FX9"), everyMs);
      await clock.pass(15_000);
      rig.silent.add(2).add(3);
      // Its push lost.
      rig.hold(18, "NONE");
      expect(await clock.until(() => !rig.writable(4), 60_000), "a heartbeat and a read").to.be.below(10_000);
      expect(await clock.until(() => !rig.writable(2), 60_000), "two checks unanswered").to.be.below(25_000);
      clearInterval(pushes);
      await clock.pass(5000);
    });
  }

  it("a strip that answers no more, its other insert pushed unchanged every four seconds: its FX is lost at the second check all the same", async () => {
    const channels = Array.from({ length: 40 }, (_, i) => i + 1);
    await using rig = await Rig.start({ kind: "ch", strips: channels, slots: { 40: 1 } });
    const { clock } = rig;
    await clock.pass(10_000);
    expect(rig.writable(1), "given").to.equal(true);
    rig.silent.add(40);
    const pushes = setInterval(() => rig.push(40, "NONE", "postins"), 4000);
    expect(await clock.until(() => !rig.writable(1), 60_000)).to.be.below(23_000);
    clearInterval(pushes);
    await clock.pass(5000);
  });

  for (const [everyMs, latencyMs, pushers] of [
    [500, 0, 1],
    [500, 0, 3],
    [500, 100, 3],
    [1000, 0, 1],
  ] as const) {
    it(`${pushers} strip(s) pushed every ${everyMs} ms and never answering, the console ${latencyMs} ms to answer: the others' FX moved unheard leave and arrive all the same`, async () => {
      const channels = Array.from({ length: 40 }, (_, i) => i + 1);
      await using rig = await Rig.start({ kind: "ch", strips: channels, slots: { 40: 1, 21: 2, 22: 3 }, latencyMs });
      const { clock } = rig;
      expect(await clock.until(() => rig.writable(1) && rig.writable(2), 60_000), "given").to.be.below(60_000);
      await clock.pass(8000);
      const silent = channels.slice(-pushers);
      silent.forEach((strip) => rig.silent.add(strip));
      const pushes = setInterval(() => silent.forEach((strip) => rig.push(strip, strip === 40 ? "FX1" : "NONE")), everyMs);
      expect(await clock.until(() => !rig.writable(1), 60_000), "its own FX: two checks").to.be.below(25_000);
      await clock.pass(10_000);
      rig.hold(21, "NONE");
      expect(await clock.until(() => !rig.writable(2), 60_000), "moved out: a heartbeat and a read").to.be.below(7000 + 3000 + 80 * latencyMs);
      rig.hold(12, "FX4");
      expect(await clock.until(() => rig.writable(4), 120_000), "moved in").to.be.below(60_000);
      expect(rig.writable(3)).to.equal(true);
      clearInterval(pushes);
      await clock.pass(5000);
    });
  }

  for (const [everyMs, latencyMs, silentForGood] of [
    [1000, 100, 0],
    [1000, 100, 6],
    [200, 200, 0],
    [200, 300, 0],
  ] as const) {
    it(`an insert pushed every ${everyMs} ms, the console ${latencyMs} ms to answer, ${silentForGood} strips silent for good: one that answers again gives its FX all the same`, async () => {
      const channels = Array.from({ length: 40 }, (_, i) => i + 1);
      await using rig = await Rig.start({ kind: "ch", strips: channels, slots: { 40: 1, 21: 2 }, latencyMs, silent: channels.slice(0, silentForGood) });
      const { clock } = rig;
      expect(await clock.until(() => rig.writable(1) && rig.writable(2), 120_000), "given").to.be.below(120_000);
      let turn = 0;
      const pushes = setInterval(() => rig.push(30, (turn += 1) % 2 === 0 ? "FX7" : "FX8", "postins"), everyMs);
      await clock.pass(8000);
      rig.silent.add(21);
      expect(await clock.until(() => !rig.writable(2), 120_000), "two checks").to.be.below(120_000);
      rig.silent.delete(21);
      // The read under way, one the retry comes due during, then the one that ends with it.
      expect(await clock.until(() => rig.writable(2), 240_000)).to.be.below(3 * (80 * latencyMs + 3000));
      expect(rig.writable(1)).to.equal(true);
      clearInterval(pushes);
      await clock.pass(5000);
    });
  }

  it("the strips never heard are asked for after the others, those a scene moved read first", async () => {
    const channels = Array.from({ length: 20 }, (_, i) => i + 1);
    await using rig = await Rig.start({ kind: "ch", strips: channels, slots: { 20: 1 }, silent: channels.slice(0, 16) });
    const { clock } = rig;
    // Some of the first sixteen still not asked for: two at a time.
    expect(await clock.until(() => rig.writable(1), 60_000), "given").to.be.below(60_000);
    rig.hold(20, "FX2");
    rig.loadScene();
    expect(await clock.until(() => rig.writable(2), 60_000)).to.be.at.most(300);
    expect(rig.writable(1)).to.equal(false);
  });

  it("the native link opens as a scene's inserts are read, ten silent strips among forty: the FX is writable at once all the same", async () => {
    const channels = Array.from({ length: 40 }, (_, i) => i + 1);
    await using rig = await Rig.start({ kind: "ch", strips: channels, slots: { 40: 1 }, silent: channels.slice(0, 10) });
    const { clock } = rig;
    expect(await clock.until(() => rig.writable(1), 60_000), "given").to.be.below(60_000);
    await clock.pass(60_000);
    rig.bridge.pushesMayBeLost();
    expect(rig.writable(1)).to.equal(false);
    rig.nativeLinkOpens();
    expect(await clock.until(() => rig.writable(1), 60_000)).to.be.at.most(300);
  });

  it("the native link opened between the heartbeats: a strip that answers no more loses its FX at the second check all the same", async () => {
    await using rig = await Rig.start({ kind: "bus", strips: [1, 2], slots: { 1: 1, 2: 2 } });
    const { clock } = rig;
    await clock.pass(10_000);
    expect(rig.writable(1), "given").to.equal(true);
    // Between one heartbeat and the next.
    const asked = rig.asked(1);
    await clock.until(() => rig.asked(1) > asked, 10_000);
    await clock.pass(3000);
    rig.silent.add(1);
    const opens = setInterval(() => rig.nativeLinkOpens(), 7000);
    expect(await clock.until(() => !rig.writable(1), 60_000)).to.be.below(23_000);
    expect(rig.writable(2)).to.equal(true);
    clearInterval(opens);
    await clock.pass(5000);
  });

  for (const [everyMs, resumed] of [
    [1500, false],
    [3000, true],
  ] as const) {
    it(`the native link ${resumed ? "resumed" : "opened again"} every ${everyMs} ms, the console 90 ms to answer: an FX moved unheard, then one whose strip answers no more, still lose their right`, async () => {
      const channels = Array.from({ length: 24 }, (_, i) => i + 1);
      await using rig = await Rig.start({ kind: "ch", strips: channels, slots: Object.fromEntries(channels.slice(0, 16).map((n) => [n, n])), latencyMs: 90 });
      const { clock } = rig;
      await clock.pass(30_000);
      expect([rig.writable(5), rig.writable(9)], "given").to.deep.equal([true, true]);
      const opening = setInterval(() => rig.side.linkOpened(resumed), everyMs);
      await clock.pass(4000);
      rig.hold(5, "NONE");
      // Two reads of them all, seven seconds each.
      expect(await clock.until(() => !rig.writable(5), 60_000), "moved").to.be.below(16_000);
      rig.silent.add(9);
      expect(await clock.until(() => !rig.writable(9), 60_000), "two checks").to.be.below(26_000);
      expect(rig.writable(10), "the others").to.equal(true);
      clearInterval(opening);
      await clock.pass(5000);
    });
  }

  it("a tablet joining the native link already open has no silent strip asked for again", async () => {
    const channels = Array.from({ length: 20 }, (_, i) => i + 1);
    const native = new WingNativeMock();
    const { port: meterTcpPort } = await native.start();
    const tablets: NativeTestClient[] = [];
    try {
      await using rig = await Rig.start({ kind: "ch", strips: channels, slots: { 1: 1 }, silent: channels.slice(4) }, { meterTcpPort, bridgeNative: true, bridgeDiscovery: false, bridgeNativePort: await freeUdpPort(), bridgeBindAddress: "127.0.0.1" });
      const { clock } = rig;
      // As a tablet does, or it is let go.
      setInterval(() => tablets.forEach((tablet) => tablet.sendRaw(encodeChannelSelect(CONTROL_CHANNEL_ID))), 10_000);
      const join = async (): Promise<void> => {
        tablets.push(await clock.during(new NativeTestClient().connect(rig.bridge.getStatus().native.proxy?.listenPort ?? 0)));
        await clock.pass(3000);
        expect(rig.bridge.getStatus().consoles.A.native?.sessions).to.equal(tablets.length);
      };
      await clock.pass(100_000);
      const silences = (): number => rig.reads.filter((path) => channels.slice(4).some((n) => path.startsWith(`/ch/${n}/`))).length;
      const known = rig.asked(2);
      await join();
      expect(rig.asked(2), "the link opens: all read again").to.be.above(known);
      await clock.pass(100_000);
      const before = silences();
      await join();
      await join();
      await clock.pass(20_000);
      expect(silences() - before, "one every eight seconds, as before it joined").to.be.at.most(4);
      expect(rig.writable(1)).to.equal(true);
      // All gone, the link closed a while after; one comes back.
      for (const tablet of tablets.splice(0)) {
        tablet.close();
      }
      await clock.pass(40_000);
      expect(rig.bridge.getStatus().consoles.A.native?.upstream).to.equal("disconnected");
      const [silentBefore, readBefore] = [silences(), rig.asked(2)];
      await join();
      expect(rig.asked(2), "read again").to.be.above(readBefore);
      await clock.pass(20_000);
      expect(silences() - silentBefore, "not the silent ones, but at their turns").to.be.at.most(3);
    } finally {
      for (const tablet of tablets) {
        tablet.close();
      }
      await native.stop();
    }
  });

  /** How long someone else's reads take, one every `everyMs` while `ms` pass: sorted. */
  const othersWait = async ({ clock, client }: Rig, ms: number, everyMs: number): Promise<number[]> => {
    const waits: number[] = [];
    let asked = 0;
    const timer = setInterval(() => {
      const at = clock.now;
      asked += 1;
      void client.get("/ch/1/fdr").then(() => waits.push(clock.now - at));
    }, everyMs);
    await clock.pass(ms);
    clearInterval(timer);
    await clock.until(() => waits.length === asked, 20_000);
    return waits.sort((a, b) => a - b);
  };

  for (const latencyMs of [100, 200, 400]) {
    it(`a console ${latencyMs} ms to answer: writable once each insert was read, without a rest, nobody else kept waiting for more than one`, async () => {
      const channels = Array.from({ length: 40 }, (_, i) => i + 1);
      await using rig = await Rig.start({ kind: "ch", strips: channels, slots: { 40: 1 }, latencyMs });
      const { clock } = rig;
      // The hundred names of the console, eight at a time, read as the server starts.
      await clock.pass(115 * latencyMs);
      expect(rig.writable(1)).to.equal(false);
      const waits = await othersWait(rig, 50 * latencyMs, 5 * latencyMs);
      expect(waits[Math.floor(waits.length * 0.95)], "one of the inserts', a heartbeat, its own").to.be.at.most(3 * latencyMs + 50);
      expect(await clock.until(() => rig.writable(1), 300_000)).to.be.below(300_000);
      expect(clock.now, "eighty reads, a hundred names, the others' and the heartbeats").to.be.below(210 * latencyMs);
    });
  }

  it("a console 200 ms to answer, silent for the first twenty of forty strips: the heartbeats' checks do not keep the last one from being read", async () => {
    const channels = Array.from({ length: 40 }, (_, i) => i + 1);
    await using rig = await Rig.start({ kind: "ch", strips: channels, slots: { 40: 1 }, latencyMs: 200, silent: channels.slice(0, 20) });
    // Twenty timeouts and as many rests, two at a time a second apart; then forty reads.
    expect(await rig.clock.until(() => rig.writable(1), 300_000)).to.be.below(85_000);
  });

  it("a console 200 ms to answer, someone asking for more meanwhile: a check rests two seconds at most, not for the queue it waited in", async () => {
    const strips = Array.from({ length: 16 }, (_, i) => i + 1);
    await using rig = await Rig.start({ kind: "bus", strips, slots: Object.fromEntries(strips.map((strip) => [strip, strip])), latencyMs: 200 });
    const { clock } = rig;
    expect(await clock.until(() => rig.writable(16), 60_000)).to.be.below(60_000);
    await clock.pass(60_000);
    // A fifth of the console's time is others'.
    const others = setInterval(() => void rig.client.get("/ch/1/fdr"), 1000);
    await clock.pass(30_000);
    const asked = rig.asked(16);
    await clock.until(() => rig.asked(16) > asked, 60_000);
    // Just missed, the last one read: the whole next check, twenty seconds with a rest after each.
    await clock.pass(1000);
    rig.hold(16, "NONE");
    expect(await clock.until(() => !rig.writable(16), 60_000)).to.be.below(16_000);
    clearInterval(others);
    await clock.pass(5000);
  });

  for (const [when, announcedOff] of [
    ["just before the bridge is turned off and on", false],
    ["while the bridge is off, just before it is turned on", true],
  ] as const) {
    it(`a scene announced ${when}, applied with no push once it is on: the right it takes away leaves`, async () => {
      await using rig = await Rig.start({ kind: "bus", strips: [1], slots: { 1: 1 } });
      const { clock } = rig;
      expect(await clock.until(() => rig.writable(1), 5000)).to.be.below(5000);
      await clock.pass(3000);
      if (announcedOff) {
        await rig.configure({ bridgeEnabled: false });
      }
      rig.loadScene();
      await clock.pass(100);
      if (!announcedOff) {
        await rig.configure({ bridgeEnabled: false });
      }
      await clock.pass(200);
      await rig.configure({ bridgeEnabled: true });
      expect(await clock.until(() => rig.writable(1), 200), "read before the scene is applied").to.be.below(200);
      rig.hold(1, "NONE");
      expect(await clock.until(() => !rig.writable(1), 7000)).to.be.at.most(1700);
    });
  }

  it("a scene announced just before the console is connected to anew, applied with no push once it is: the right it takes away leaves", async () => {
    await using rig = await Rig.start({ kind: "bus", strips: [1], slots: { 1: 1 } });
    const { clock, client } = rig;
    expect(await clock.until(() => rig.writable(1), 5000)).to.be.below(5000);
    // Just after a heartbeat's check: no other one before the scene has settled.
    const asked = rig.asked(1);
    await clock.until(() => rig.asked(1) > asked, 10_000);
    rig.loadScene();
    await clock.pass(100);
    await rig.configure({ discoveryPort: 2299 });
    expect(rig.client, "another client").to.not.equal(client);
    expect(await clock.until(() => rig.writable(1), 500), "read before the scene is applied").to.be.below(500);
    rig.hold(1, "NONE");
    expect(await clock.until(() => !rig.writable(1), 7000)).to.be.at.most(1700);
  });

  it("a console 400 ms to answer, asked for more than it can by others for a minute, the queue full: no right is lost, one moved with its push heard leaves", async () => {
    await using rig = await Rig.start({ kind: "bus", strips: [1, 2], slots: { 1: 1, 2: 2 }, latencyMs: 400 });
    const { clock } = rig;
    await clock.pass(60_000);
    expect([rig.writable(1), rig.writable(2)], "given").to.deep.equal([true, true]);
    const others = setInterval(() => void rig.client.get("/ch/1/fdr").catch(() => undefined), 20);
    await clock.pass(10_000);
    expect(rig.client.getQueueDepth(), "full").to.be.at.least(99);
    for (let i = 0; i < 100; i += 1) {
      await clock.pass(500);
      expect([rig.writable(1), rig.writable(2)], `${clock.now}`).to.deep.equal([true, true]);
    }
    rig.push(2, "NONE");
    await clock.pass(100);
    expect([rig.writable(1), rig.writable(2)]).to.deep.equal([true, false]);
    clearInterval(others);
    await clock.pass(60_000);
    expect([rig.writable(1), rig.writable(2)]).to.deep.equal([true, false]);
  });

  for (const [strips, holding, latencyMs, pushEveryMs] of [
    [2, 2, 400, 0],
    [40, 2, 400, 300],
    [40, 16, 400, 0],
    [40, 2, 90, 0],
    [40, 2, 90, 300],
  ] as const) {
    it(`a console ${latencyMs} ms to answer, the queue full, ${holding} of ${strips} strips holding an FX${pushEveryMs > 0 ? `, another one pushed every ${pushEveryMs} ms` : ""}: an FX moved unheard leaves at the next check, the others still served`, async () => {
      const channels = Array.from({ length: strips }, (_, i) => i + 1);
      await using rig = await Rig.start({ kind: "ch", strips: channels, slots: Object.fromEntries(channels.slice(0, holding).map((strip) => [strip, strip])), latencyMs });
      const { clock } = rig;
      expect(await clock.until(() => rig.writable(1) && rig.writable(2), 200_000), "given").to.be.below(200_000);
      // The names read as the server starts.
      await clock.pass(60_000);
      let served = 0;
      const others = setInterval(
        () =>
          void rig.client.get("/ch/1/fdr").then(
            () => (served += 1),
            () => undefined,
          ),
        20,
      );
      const pushes = pushEveryMs > 0 ? setInterval(() => rig.push(20, "NONE"), pushEveryMs) : undefined;
      await clock.pass(60_000);
      expect(rig.client.getQueueDepth(), "full").to.be.at.least(99);
      expect(rig.writable(2), "nothing moved").to.equal(true);
      served = 0;
      await clock.pass(60_000);
      // One of theirs between two of a check's.
      expect(served, "the others").to.be.at.least(((holding > 2 ? 0.4 : 0.65) * 60_000) / latencyMs);
      rig.hold(2, "NONE");
      // The heartbeat, a second for the request under way, then two requests a strip, as many of the others' and a rest.
      expect(await clock.until(() => !rig.writable(2), 100_000), "moved").to.be.below(7000 + 1000 + 4 * holding * latencyMs + 3000);
      clearInterval(others);
      clearInterval(pushes);
      await clock.pass(30_000);
    });
  }

  /** Sixteen strips that hold an FX and eight that hold none, all known, the names read. */
  const sixteenHolders = async (latencyMs: number): Promise<Rig> => {
    const channels = Array.from({ length: 24 }, (_, i) => i + 1);
    const rig = await Rig.start({ kind: "ch", strips: channels, slots: Object.fromEntries(channels.slice(0, 16).map((n) => [n, n])), latencyMs });
    await rig.clock.pass(150 * latencyMs + 15_000);
    expect(channels.slice(0, 16).filter((slot) => !rig.writable(slot)), "given").to.deep.equal([]);
    return rig;
  };

  it("a console 90 ms to answer, asked for three quarters of what it can by others: the checks of sixteen FX hardly keep them waiting, nor follow one another without a pause", async () => {
    await using rig = await sixteenHolders(90);
    const waits: number[] = [];
    let failed = 0;
    const { clock } = rig;
    const others = setInterval(() => {
      const at = clock.now;
      void rig.client.get("/ch/1/fdr").then(
        () => waits.push(clock.now - at),
        () => (failed += 1),
      );
    }, 125);
    await clock.pass(10_000);
    const asked = rig.reads.length;
    await clock.pass(60_000);
    expect(rig.reads.length - asked, "of six hundred requests at most").to.be.below(200);
    // Moved just after its turn at worst: that check, a pause, the next one.
    rig.hold(16, "NONE");
    expect(await clock.until(() => !rig.writable(16), 60_000)).to.be.below(30_000);
    clearInterval(others);
    await clock.pass(5000);
    expect(failed).to.equal(0);
    waits.sort((a, b) => a - b);
    expect(waits[Math.floor(waits.length * 0.95)], "the request under way, one of the inserts', a heartbeat, its own").to.be.at.most(400);
  });

  it("a console 90 ms to answer, asked for ten things a second of the eleven it can by others: a check still going on at the next heartbeat asks for the inserts that give an FX alone, not ahead of the others", async () => {
    await using rig = await sixteenHolders(90);
    const { clock } = rig;
    const waits: number[] = [];
    const others = setInterval(() => {
      const at = clock.now;
      void rig.client.get("/ch/1/fdr").then(() => waits.push(clock.now - at));
    }, 100);
    await clock.pass(100_000);
    const strips = Array.from({ length: 16 }, (_, i) => i + 1);
    for (const strip of strips) {
      rig.hold(strip, "NONE");
    }
    // Thirty-two requests a second or so apart would take twice that.
    expect(await clock.until(() => strips.every((slot) => !rig.writable(slot)), 100_000)).to.be.below(27_000);
    clearInterval(others);
    await clock.pass(5000);
    waits.sort((a, b) => a - b);
    expect(waits[Math.floor(waits.length / 2)]).to.be.below(1100);
  });

  it("a console 90 ms to answer, the queue full: a check asks for the sixteen inserts that give an FX alone, two of the others' requests between two, and every right gone leaves with it", async () => {
    await using rig = await sixteenHolders(90);
    const { clock } = rig;
    const heartbeat = rig.ownHeartbeats();
    let served = 0;
    const others = setInterval(
      () =>
        void rig.client.get("/ch/1/fdr").then(
          () => (served += 1),
          () => undefined,
        ),
      20,
    );
    await clock.pass(15_000);
    expect(rig.client.getQueueDepth(), "full").to.be.at.least(99);
    const strips = Array.from({ length: 16 }, (_, i) => i + 1);
    for (const strip of strips) {
      rig.hold(strip, "NONE");
    }
    const [asked, before] = [rig.reads.length, served];
    heartbeat();
    const took = await clock.until(() => strips.every((slot) => !rig.writable(slot)), 60_000);
    // A second for a request of the read under way, one for the check's first, then three requests' time for each.
    expect(took).to.be.below(2000 + 16 * 3 * 90 + 500);
    expect(rig.reads.length - asked, "one each, and that read's").to.be.within(16, 17);
    expect(served - before, "the others'").to.be.at.least(28);
    clearInterval(others);
    await clock.pass(15_000);
  });

  it("someone always waiting before each request, for less than a second: an FX moved as forty strips are read leaves a second or two after the heartbeat, not once they all are", async () => {
    const channels = Array.from({ length: 40 }, (_, i) => i + 1);
    await using rig = await Rig.start({ kind: "ch", strips: channels, slots: { 1: 1 }, latencyMs: 100 });
    const { clock, client } = rig;
    await clock.pass(40_000);
    expect(rig.writable(1), "given").to.equal(true);
    const heartbeat = rig.ownHeartbeats();
    let on = true;
    for (let i = 0; i < 8; i += 1) {
      void (async () => {
        while (on) {
          await client.get("/ch/1/fdr").catch(() => (on = false));
        }
      })();
    }
    await clock.pass(2000);
    // A strip that holds none, pushed: they are all read again, a minute's worth.
    rig.push(20, "NONE");
    const [asked, all] = [rig.asked(1), rig.reads.length];
    await clock.until(() => rig.asked(1) > asked, 10_000);
    await clock.pass(3000);
    rig.hold(1, "NONE");
    heartbeat();
    expect(await clock.until(() => !rig.writable(1), 60_000)).to.be.below(1000 + 2 * 900 + 500);
    // The rest is read after it, by the retries.
    expect(await clock.until(() => new Set(rig.reads.slice(all).filter((path) => path.endsWith("/postins/ins"))).size === 40, 120_000)).to.be.below(120_000);
    on = false;
    await clock.pass(5000);
  });

  it("a request of a read that gives way to a check is not sent later, nor asked for twice", async () => {
    await using rig = await Rig.start({ kind: "ch", strips: [1, 2, 3], slots: { 1: 1 }, latencyMs: 100 });
    const { clock, client } = rig;
    await clock.pass(20_000);
    const heartbeat = rig.ownHeartbeats();
    const known = [rig.asked(2), rig.asked(3)] as const;
    const waiting = Array.from({ length: 40 }, () => client.get("/ch/1/fdr"));
    rig.push(2, "NONE");
    await clock.pass(200);
    const asked = rig.reads.length;
    expect(client.getQueueDepth(), "the read's first request behind them").to.equal(40);
    heartbeat();
    // A second, then as long for the check's own.
    await clock.pass(2300);
    expect(rig.reads.slice(asked), "the check's alone, ahead of them").to.deep.equal(["/ch/1/preins/ins"]);
    await clock.during(Promise.all(waiting));
    await clock.pass(5000);
    expect([rig.asked(2), rig.asked(3)], "once more, by the retry").to.deep.equal([known[0] + 1, known[1] + 1]);
  });

  it("the checks of a console 120 ms to answer last as long as a heartbeat's seven seconds, one strip pushed that answers no more: another that answers again after a minute gives its FX all the same", async () => {
    const channels = Array.from({ length: 22 }, (_, i) => i + 1);
    await using rig = await Rig.start({ kind: "ch", strips: channels, slots: Object.fromEntries(channels.slice(0, 14).map((n) => [n, n])), latencyMs: 120 });
    const { clock } = rig;
    await clock.pass(15_000);
    rig.silent.add(19);
    rig.push(19, "NONE");
    await clock.pass(20_000);
    expect(rig.writable(3), "given").to.equal(true);
    rig.silent.add(3);
    expect(await clock.until(() => !rig.writable(3), 60_000), "two checks").to.be.below(26_000);
    await clock.pass(60_000);
    rig.silent.delete(3);
    // The longest wait between two retries, thirty seconds, then the check it comes due during.
    expect(await clock.until(() => rig.writable(3), 180_000)).to.be.below(38_000);
    await clock.pass(2000);
  });

  it("a profile saved every two seconds, a console 90 ms to answer: the FX moved unheard from the last strips read lose their right at the next heartbeat's check", async () => {
    await using rig = await sixteenHolders(90);
    const { clock } = rig;
    const { bridgeProfiles } = rig.settings;
    let saves = 0;
    const saving = setInterval(() => {
      saves += 1;
      void rig.save({ bridgeProfiles: (bridgeProfiles as object[]).map((profile) => ({ ...profile, name: `Sub ${saves}` })) });
    }, 2000);
    await clock.pass(4500);
    for (const strip of [14, 15, 16]) {
      rig.hold(strip, "NONE");
    }
    // The heartbeat, a second for the read under way, then sixteen strips and their rests.
    expect(await clock.until(() => [14, 15, 16].every((slot) => !rig.writable(slot)), 60_000)).to.be.below(14_000);
    clearInterval(saving);
    await clock.pass(5000);
    expect(saves).to.be.above(2);
  });

  it("strips added to a profile while the checks of fourteen FX take most of the time: they are read within two heartbeats or so", async () => {
    const channels = Array.from({ length: 38 }, (_, i) => i + 1);
    const giving = channels.slice(0, 14);
    const profileOf = (ch: readonly number[]) => ({ bridgeProfiles: [{ id: "sub", name: "Sub", match: { ip: "127.0.0.1" }, mode: "allow", scope: "full", allow: { ch } }] });
    await using rig = await Rig.start({ kind: "ch", strips: channels, slots: { ...Object.fromEntries(giving.map((n) => [n, n])), 38: 15 }, latencyMs: 90 }, profileOf(giving));
    const { clock } = rig;
    await clock.pass(40_000);
    expect(giving.filter((slot) => !rig.writable(slot)), "given").to.deep.equal([]);
    const asked = rig.asked(1);
    await clock.until(() => rig.asked(1) > asked, 10_000);
    await clock.pass(3000);
    await rig.configure(profileOf(channels));
    // All seventy-six reads, a rest for the first of them, would take nine seconds.
    expect(await clock.until(() => rig.writable(15), 120_000)).to.be.below(18_500);
    // A right gone leaves at the next check all the same, the others' reads still left.
    rig.hold(3, "NONE");
    expect(await clock.until(() => !rig.writable(3), 60_000)).to.be.below(12_000);
    await clock.pass(2000);
  });

  it("a heartbeat answered just after a dozen pushes, others' requests always waiting: the FX moved unheard leaves before the strips pushed are read", async () => {
    const channels = Array.from({ length: 40 }, (_, i) => i + 1);
    await using rig = await Rig.start({ kind: "ch", strips: channels, slots: { 40: 1 }, latencyMs: 100 });
    const { clock, client } = rig;
    await clock.pass(40_000);
    expect(rig.writable(1), "given").to.equal(true);
    const heartbeat = rig.ownHeartbeats();
    let on = true;
    for (let i = 0; i < 8; i += 1) {
      void (async () => {
        while (on) {
          await client.get("/ch/1/fdr").catch(() => (on = false));
        }
      })();
    }
    await clock.pass(3000);
    rig.hold(40, "NONE");
    for (let strip = 5; strip <= 16; strip += 1) {
      rig.push(strip, "NONE");
    }
    await clock.pass(20);
    heartbeat();
    // The reads begin, one request behind the eight others'.
    expect(await clock.until(() => !rig.writable(1), 60_000)).to.be.below(2000);
    on = false;
    await clock.pass(5000);
  });

  for (const [latencyMs, within] of [
    [90, 700],
    [400, 3500],
  ] as const) {
    it(`a console ${latencyMs} ms to answer, fourteen FX given: another one inserted just before a heartbeat is writable once its strip is read, not once those fourteen are`, async () => {
      const channels = Array.from({ length: 38 }, (_, i) => i + 1);
      await using rig = await Rig.start({ kind: "ch", strips: channels, slots: Object.fromEntries(channels.slice(0, 14).map((n) => [n, n])), latencyMs });
      const { clock } = rig;
      await clock.pass(250 * latencyMs);
      expect(rig.writable(14), "given").to.equal(true);
      const heartbeat = rig.ownHeartbeats();
      await clock.pass(40_000);
      rig.push(30, "FX15");
      rig.hold(14, "NONE");
      await clock.pass(20);
      heartbeat();
      expect(await clock.until(() => rig.writable(15), 60_000)).to.be.below(within);
      expect(await clock.until(() => !rig.writable(14), 60_000), "moved unheard: the check goes on").to.be.below(40 * latencyMs + 2000);
      await clock.pass(5000);
    });
  }

  it("a heartbeat answered just after a push, forty requests waiting: the check waits a second at most for the strip pushed", async () => {
    await using rig = await Rig.start({ kind: "ch", strips: [1, 2, 3], slots: { 1: 1 }, latencyMs: 100 });
    const { clock, client } = rig;
    await clock.pass(20_000);
    const heartbeat = rig.ownHeartbeats();
    await clock.pass(5000);
    const waiting = Array.from({ length: 40 }, () => client.get("/ch/1/fdr"));
    rig.push(2, "FX2");
    rig.hold(1, "NONE");
    await clock.pass(20);
    heartbeat();
    // A second for the strip pushed, another for its own request, then ahead of the others.
    expect(await clock.until(() => !rig.writable(1), 20_000)).to.be.below(2500);
    await clock.during(Promise.all(waiting));
    expect(await clock.until(() => rig.writable(2), 20_000), "the retry's").to.be.below(3000);
  });

  /** One of `listed` strips that gave an FX, `holding` others giving one, is silent until its right is gone and half a minute more. */
  const lostThenBack = async (latencyMs: number, holding: number, listed: number): Promise<Rig> => {
    const channels = Array.from({ length: listed }, (_, i) => i + 1);
    const rig = await Rig.start({ kind: "ch", strips: channels, slots: { ...Object.fromEntries(channels.slice(0, holding).map((n) => [n, n])), [listed]: 16 }, latencyMs });
    await rig.clock.pass(90_000);
    expect(rig.writable(16), "given").to.equal(true);
    rig.silent.add(listed);
    expect(await rig.clock.until(() => !rig.writable(16), 120_000), "two checks").to.be.below(30_000);
    await rig.clock.pass(30_000);
    rig.silent.delete(listed);
    return rig;
  };

  for (const [latencyMs, holding, listed] of [
    [400, 6, 17],
    [400, 8, 24],
    [300, 15, 30],
  ] as const) {
    it(`a console ${latencyMs} ms to answer, its checks of ${holding + 1} FX of ${listed} strips cut each time: a strip that answers again gives its FX within half a minute`, async () => {
      await using rig = await lostThenBack(latencyMs, holding, listed);
      expect(await rig.clock.until(() => rig.writable(16), 600_000)).to.be.below(32_000);
      await rig.clock.pass(2000);
    });
  }

  for (const [latencyMs, holding, listed, everyMs] of [
    [400, 6, 17, 3000],
    [400, 8, 24, 3000],
    [300, 15, 30, 3000],
    // Many known strips, left by each of the reads those pushes call for.
    [400, 2, 38, 13_000],
  ] as const) {
    it(`a console ${latencyMs} ms to answer, ${holding + 1} FX of ${listed} strips, an insert pushed every ${everyMs} ms: a strip that answers again gives its FX all the same`, async () => {
      await using rig = await lostThenBack(latencyMs, holding, listed);
      const pushes = setInterval(() => rig.push(holding + 1, "NONE", "postins"), everyMs);
      // Each read makes a check, some ten seconds: one for the retry to find, one that gives way before its turn, then its own.
      expect(await rig.clock.until(() => rig.writable(16), 600_000)).to.be.below(45_000);
      clearInterval(pushes);
      await rig.clock.pass(5000);
    });
  }

  for (const [latencyMs, holding, listed, lost] of [
    [400, 6, 14, 1],
    // A strip takes more than a second to read: the check due cuts it in the middle.
    [600, 3, 12, 1],
    [400, 9, 24, 2],
  ] as const) {
    it(`a console ${latencyMs} ms to answer, ${holding} FX given of ${listed} strips, ${lost} that answered before now silent for good: one never heard has its turn too`, async () => {
      const channels = Array.from({ length: listed }, (_, i) => i + 1);
      const never = listed - lost;
      await using rig = await Rig.start({ kind: "ch", strips: channels, slots: Object.fromEntries(channels.slice(0, holding).map((n) => [n, n])), latencyMs, silent: [never] });
      await rig.clock.pass(150_000);
      for (const strip of channels.slice(never)) {
        rig.silent.add(strip);
      }
      await rig.clock.pass(60_000);
      rig.silent.delete(never);
      rig.hold(never, "FX16");
      expect(await rig.clock.until(() => rig.writable(16), 600_000)).to.be.below(60_000);
      await rig.clock.pass(2000);
    });
  }

  for (const [latencyMs, holding, listed, silentStrips, withinMs] of [
    [90, 14, 24, 2, 45_000],
    [90, 14, 24, 4, 45_000],
    [200, 14, 24, 4, 60_000],
    [400, 14, 24, 3, 45_000],
    [400, 14, 24, 4, 60_000],
    [600, 4, 20, 3, 60_000],
  ] as const) {
    it(`a console ${latencyMs} ms to answer, ${holding} FX given of ${listed} strips, ${silentStrips} that never answered: each gives its FX within ${withinMs / 1000} s of answering, for the first time or again`, async () => {
      const channels = Array.from({ length: listed }, (_, i) => i + 1);
      const silent = channels.slice(-silentStrips);
      await using rig = await Rig.start({ kind: "ch", strips: channels, slots: Object.fromEntries(channels.slice(0, holding).map((n) => [n, n])), latencyMs, silent });
      const { clock } = rig;
      await clock.pass(120_000);
      for (const [turn, strip] of [...silent, silent[0], silent[1]].entries()) {
        await clock.pass(40_000 + turn * 7300);
        rig.hold(strip, "FX16");
        rig.silent.delete(strip);
        expect(await clock.until(() => rig.writable(16), 600_000), `${strip}, turn ${turn}`).to.be.below(withinMs);
        rig.silent.add(strip);
        rig.push(strip, "NONE");
      }
      await clock.pass(3000);
    }).timeout(60_000);
  }

  for (const [latencyMs, holding, listed] of [
    [90, 8, 16],
    [400, 14, 24],
  ] as const) {
    it(`a console ${latencyMs} ms to answer: a strip silent for twenty minutes gives its FX within a minute once it answers, two others silent for three minutes`, async () => {
      const channels = Array.from({ length: listed }, (_, i) => i + 1);
      await using rig = await Rig.start({ kind: "ch", strips: channels, slots: { ...Object.fromEntries(channels.slice(0, holding).map((n) => [n, n])), [listed]: 16 }, latencyMs });
      const { clock } = rig;
      await clock.pass(60_000);
      rig.silent.add(listed);
      expect(await clock.until(() => !rig.writable(16), 60_000), "two checks").to.be.below(60_000);
      await clock.pass(20 * 60_000);
      rig.silent.add(holding + 1).add(holding + 2);
      await clock.pass(3 * 60_000);
      rig.silent.delete(listed);
      expect(await clock.until(() => rig.writable(16), 1_200_000)).to.be.below(60_000);
      await clock.pass(3000);
    }).timeout(60_000);
  }

  it("a silent strip that answers just as a check due cuts the read it is in is read whole, or first at the next turn", async () => {
    await using rig = await Rig.start({ kind: "ch", strips: [1, 2, 3], slots: { 1: 1, 3: 3 }, latencyMs: 90, silent: [2, 3] });
    const { clock } = rig;
    const heartbeat = rig.ownHeartbeats();
    const { side } = rig as unknown as { side: { silentRetry: { putBack(ms: number): void } } };
    await clock.pass(60_000);
    rig.silent.delete(3);
    for (let turn = 0; turn < 6 && !rig.writable(3); turn += 1) {
      const asked = rig.asked(2);
      expect(await clock.until(() => rig.asked(2) > asked, 60_000), "strip 2 has its turn").to.be.below(60_000);
      // Late enough for the two of them at the next turn: the first times out, and rests as long; the check is due meanwhile.
      side.silentRetry.putBack(-20_000);
      await clock.pass(1005);
      heartbeat();
      await clock.pass(10_000);
    }
    expect(rig.writable(3)).to.equal(true);
  });

  // Its strip waited behind all those the read of them all had left, a few at each pause between two checks: two minutes.
  for (const [latencyMs, holding, others, withinMs] of [
    [400, 14, 24, 30_000],
    [200, 14, 24, 20_000],
    [90, 14, 24, 12_000],
    [400, 6, 24, 30_000],
  ] as const) {
    it(`a console ${latencyMs} ms to answer, ${holding} FX given and ${others} other strips: an FX just inserted, its first answer lost, is given within ${withinMs / 1000} s`, async () => {
      const channels = Array.from({ length: holding + others }, (_, i) => i + 1);
      await using rig = await Rig.start({ kind: "ch", strips: channels, slots: Object.fromEntries(channels.slice(0, holding).map((n) => [n, n])), latencyMs });
      const { clock } = rig;
      await clock.pass(180_000);
      for (const turn of [0, 1, 2, 3]) {
        await clock.pass(60_000 + turn * 2300);
        const strip = holding + 3 + turn;
        const asked = rig.asked(strip);
        rig.silent.add(strip);
        rig.push(strip, "FX16");
        const askedAfter = await clock.until(() => rig.asked(strip) > asked, 60_000);
        rig.silent.delete(strip);
        expect(askedAfter + (await clock.until(() => rig.writable(16), 600_000)), `turn ${turn}`).to.be.below(withinMs);
        rig.push(strip, "NONE");
        await clock.until(() => !rig.writable(16), 60_000);
      }
      await clock.pass(3000);
    }).timeout(60_000);
  }

  // The pause after the read a save calls for, which made a check, was lost to a wait of a second.
  for (const [latencyMs, withinMs] of [
    [200, 28_000],
    [400, 64_000],
  ] as const) {
    it(`a console ${latencyMs} ms to answer, fourteen FX given: twenty-four strips added to the profile are read within ${withinMs / 1000} s`, async () => {
      const channels = Array.from({ length: 38 }, (_, i) => i + 1);
      const listing = (ch: readonly number[]) => ({ bridgeProfiles: [{ id: "sub", name: "Sub", match: { ip: "127.0.0.1" }, mode: "allow", scope: "full", allow: { ch } }] });
      await using rig = await Rig.start({ kind: "ch", strips: channels, slots: { ...Object.fromEntries(channels.slice(0, 14).map((n) => [n, n])), 38: 16 }, latencyMs }, listing(channels.slice(0, 14)));
      const { clock } = rig;
      for (const more of [0, 2300, 4600]) {
        await clock.pass(120_000 + more);
        void rig.save(listing(channels));
        expect(await clock.until(() => rig.writable(16), 600_000), "the last of them").to.be.below(withinMs);
        await rig.configure(listing(channels.slice(0, 14)));
      }
    }).timeout(60_000);
  }

  it("a strip a check left that is also to be read again is asked for once after it", async () => {
    await using rig = await Rig.start({ kind: "ch", strips: [1, 2, 3, 4, 5, 6], slots: { 1: 1 }, latencyMs: 90 });
    const { clock } = rig;
    await clock.pass(30_000);
    rig.ownHeartbeats();
    await clock.pass(10_000);
    const side = rig.side as unknown as { putOff: Set<string>; readBetween(left: readonly { kind: "ch"; index: number }[]): Promise<void> };
    side.putOff.add("ch:5");
    const before = [5, 6].map((strip) => rig.asked(strip));
    await clock.during(
      side.readBetween([
        { kind: "ch", index: 5 },
        { kind: "ch", index: 6 },
      ]),
    );
    expect([5, 6].map((strip, i) => rig.asked(strip) - before[i])).to.deep.equal([1, 1]);
  });

  for (const silentStrips of [0, 4]) {
    it(`a console 90 ms to answer, asked for eight things a second by others, its checks of fifteen FX lasting past the next heartbeat, ${silentStrips} strips silent: an FX moved in unheard is found all the same`, async () => {
      const channels = Array.from({ length: 24 }, (_, i) => i + 1);
      await using rig = await Rig.start({ kind: "ch", strips: channels, slots: Object.fromEntries(channels.slice(0, 15).map((n) => [n, n])), latencyMs: 90, silent: channels.slice(15, 15 + silentStrips) });
      const { clock } = rig;
      await clock.pass(90_000);
      const others = setInterval(() => void rig.client.get("/ch/1/fdr"), 125);
      await clock.pass(60_000);
      for (const strip of [24, 21]) {
        rig.hold(strip, "FX16");
        // Two checks, and what each leaves of the strips that hold none.
        expect(await clock.until(() => rig.writable(16), 300_000), `${strip}`).to.be.below(30_000);
        rig.hold(strip, "NONE");
        expect(await clock.until(() => !rig.writable(16), 60_000)).to.be.below(30_000);
      }
      clearInterval(others);
      await clock.pass(5000);
    });
  }

  for (const holding of [8, 16]) {
    it(`a console 90 ms to answer, asked for eight things a second by others, ${holding} FX given and four strips that never answer: those are asked for four times a minute at most, the others hardly kept waiting`, async () => {
      const channels = Array.from({ length: holding + 8 }, (_, i) => i + 1);
      const silent = channels.slice(holding, holding + 4);
      await using rig = await Rig.start({ kind: "ch", strips: channels, slots: Object.fromEntries(channels.slice(0, holding).map((n) => [n, n])), latencyMs: 90, silent });
      await rig.clock.pass(80_000);
      const asked = rig.reads.length;
      const waits = await othersWait(rig, 180_000, 125);
      expect(rig.reads.slice(asked).filter((path) => silent.some((strip) => path.startsWith(`/ch/${strip}/`))).length, "four a minute").to.be.at.most(12);
      expect(waits[Math.floor(waits.length / 2)], "half of them").to.be.below(330);
      expect(waits[Math.floor(waits.length * 0.95)], "behind two that time out").to.be.below(1200);
      expect(waits.at(-1), "their rests, none taken from them by the retries before").to.be.below(1800);
    });
  }

  it("a console 90 ms to answer, asked for eight things a second by others, four known strips gone silent: asked for later and later too", async () => {
    const channels = Array.from({ length: 16 }, (_, i) => i + 1);
    await using rig = await Rig.start({ kind: "ch", strips: channels, slots: Object.fromEntries(channels.slice(0, 8).map((n) => [n, n])), latencyMs: 90 });
    await rig.clock.pass(18_000);
    const silent = channels.slice(8, 12);
    for (const strip of silent) {
      rig.silent.add(strip);
    }
    await othersWait(rig, 100_000, 125);
    const asked = rig.reads.length;
    const waits = await othersWait(rig, 90_000, 125);
    expect(rig.reads.slice(asked).filter((path) => silent.some((strip) => path.startsWith(`/ch/${strip}/`))).length).to.be.at.most(7);
    expect(waits[Math.floor(waits.length / 2)], "half of them").to.be.below(330);
  });

  it("the console gone while others ask ten things a second: seen at the first heartbeat unanswered, and all read again once it is back", async () => {
    await using rig = await Rig.start({ kind: "bus", strips: [1], slots: { 1: 1 } });
    const { clock } = rig;
    await clock.pass(10_000);
    const others = setInterval(() => void rig.client.get("/ch/1/fdr").catch(() => undefined), 100);
    await clock.pass(20_000);
    expect(rig.writable(1), "a busy server is no outage").to.equal(true);
    rig.off = true;
    expect(await clock.until(() => !rig.writable(1), 60_000), "seen").to.be.below(10_000);
    rig.hold(1, "FX2");
    rig.off = false;
    expect(await clock.until(() => rig.writable(2), 60_000), "read again").to.be.below(20_000);
    clearInterval(others);
    await clock.pass(2000);
  });
});
