import { expect } from "chai";
import dgram from "node:dgram";
import osc from "osc";
import type { OscArgument } from "osc";
import { MacResolver } from "../../../src/plugins/wing/wing-bridge-identity.js";
import { WingBridge, type BridgeSettings } from "../../../src/plugins/wing/wing-bridge.js";
import { BridgeProfileSchema, emptyBridgeSafes, type BridgeProfile } from "../../../src/plugins/wing/wing-config.js";
import { WingStateCache } from "../../../src/plugins/wing/wing-state-cache.js";
import { WingMockServer } from "./wing-mock-server.js";
import { WingNativeMock } from "./wing-native-mock.js";
import { bridgeInternals } from "./bridge-internals.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const msg = (address: string, args: OscArgument[] = []) => Buffer.from(osc.writeMessage({ address, args }, { metadata: true }));
const APP = "127.0.0.50";
const ARP_APP = `? (${APP}) at aa:bb:cc:00:00:50 [ether] on eth0`;

/**
 * A profiled OSC app arriving while every OSC slot is held, one client per (forged) address: through a
 * real WingBridge, so whether the app is "known" comes from its profile and the ARP table, not a stub.
 */
/** The identity clock (performance.now, monotonic): tests let time pass on it as on Date.now. */
const realPerf = performance.now.bind(performance);
const restorePerf = (): void => {
  delete (performance as { now?: unknown }).now;
};

describe("WingBridge OSC caps: a profiled app is known on its first arrival", function () {
  this.timeout(30_000);
  let native: WingNativeMock;
  let console_: WingMockServer;
  let bridge: WingBridge;
  const sockets: dgram.Socket[] = [];
  let arpCalls = 0;

  async function boot(profiles: BridgeProfile[]): Promise<number> {
    native = new WingNativeMock();
    const { port: nativePort } = await native.start();
    console_ = new WingMockServer({ applyPlainSets: true });
    const { oscPort, discoveryPort } = await console_.start();
    bridge = new WingBridge(new WingStateCache());
    (bridgeInternals(bridge) as unknown as { macResolver: MacResolver }).macResolver = new MacResolver(async (ip) => {
      arpCalls += 1;
      return ip === APP ? ARP_APP : "";
    });
    const settings: BridgeSettings = {
      enabled: true,
      osc: true,
      native: false,
      oscPort: 0,
      nativePort: 0,
      discovery: false,
      bindAddress: "0.0.0.0",
      name: "",
      advertiseHost: "127.0.0.1",
      serialMode: "derived",
      protectGlobal: true,
      safes: { ...emptyBridgeSafes(), bus: [3] },
      safesMode: "blacklist",
      safesScope: "mix",
      profiles,
      consoleHost: "127.0.0.1",
      consoleOscPort: oscPort,
      consoleNativePort: nativePort,
      consoleDiscoveryPort: discoveryPort,
      defaultConsole: "A",
    };
    await bridge.configure(settings);
    return (bridgeInternals(bridge) as unknown as { osc: { port: number } }).osc.port;
  }

  async function udp(address: string): Promise<dgram.Socket> {
    const sock = dgram.createSocket("udp4");
    await new Promise<void>((resolve) => sock.bind(0, address, () => resolve()));
    sockets.push(sock);
    return sock;
  }

  /** 64 clients from 64 addresses: every slot held, a tie everywhere. */
  async function fillWithForged(port: number): Promise<void> {
    for (let i = 0; i < 64; i += 1) {
      (await udp(`127.1.0.${i + 1}`)).send(msg("/*s"), port, "127.0.0.1");
    }
    await sleep(200);
    expect((bridgeInternals(bridge) as unknown as { osc: { getClients(): unknown[] } }).osc.getClients()).to.have.length(64);
  }

  /** Writes ch 1's fader from the app until the console has it, at most `tries` times: how many it took. */
  async function writesUntilApplied(app: dgram.Socket, port: number, tries = 10): Promise<number> {
    for (let n = 1; n <= tries; n += 1) {
      const value = -n - Math.random();
      app.send(msg("/ch/1/fdr", [{ type: "f", value }]), port, "127.0.0.1");
      await sleep(120);
      if (Math.abs(Number(console_.getParam("/ch/1/fdr")) - value) < 1e-3) {
        return n;
      }
    }
    return Infinity;
  }

  afterEach(async () => {
    for (const s of sockets.splice(0)) {
      s.close();
    }
    await bridge.close();
    await native.stop();
    await console_.stop();
  });

  const profile = (match: BridgeProfile["match"]): BridgeProfile => BridgeProfileSchema.parse({ id: "foh", name: "foh", match, mode: "safes" });

  for (const match of [{ mac: "aa:bb:cc:00:00:50" }, { ip: APP, mac: "aa:bb:cc:00:00:50" }, { ip: APP }]) {
    it(`profile ${JSON.stringify(match)}: admitted at a full house within its first writes`, async () => {
      const port = await boot([profile(match)]);
      await fillWithForged(port);
      const app = await udp(APP);
      // {mac}, {ip, mac}: its first datagram, held while its MAC is looked up, is handled then. {ip}:
      // known at once.
      expect(await writesUntilApplied(app, port)).to.equal(1);
      expect(bridge.isKnownDevice({ address: APP })).to.equal(true);
    });
  }

  it("a MAC-profiled app returning after its pin lapsed is looked up again and admitted", async () => {
    const port = await boot([profile({ mac: "aa:bb:cc:00:00:50" })]);
    const first = await udp(APP);
    expect(await writesUntilApplied(first, port)).to.be.at.most(2);
    first.close();
    sockets.splice(sockets.indexOf(first), 1);
    // Five minutes on: nothing of it is remembered (pin, identity, ARP answer).
    const internals = bridgeInternals(bridge) as unknown as { profileMacAt: Map<string, unknown>; identities: { clear(): void }; macResolver: MacResolver };
    internals.profileMacAt.clear();
    internals.identities.clear();
    internals.macResolver = new MacResolver(async (ip) => (ip === APP ? ARP_APP : ""));
    await fillWithForged(port);
    expect(bridge.isKnownDevice({ address: APP })).to.equal(false);
    const back = await udp(APP);
    expect(await writesUntilApplied(back, port)).to.equal(1);
  });

  it("an IP a profile names with a MAC is known once ARP finds that MAC there, not before: a forger at an absent device's IP is not", async () => {
    for (const [mac, known] of [
      ["aa:bb:cc:00:00:50", true],
      ["aa:bb:cc:00:00:51", false],
    ] as const) {
      await boot([profile({ ip: APP, mac })]);
      expect(bridge.isKnownDevice({ address: APP })).to.equal(false);
      const internals = bridgeInternals(bridge) as unknown as { identify(client: { address: string }): unknown; macResolver: MacResolver };
      internals.identify({ address: APP });
      await internals.macResolver.running(APP);
      await sleep(10);
      expect(bridge.isKnownDevice({ address: APP }), mac).to.equal(known);
      await bridge.close();
      await native.stop();
      await console_.stop();
    }
    // IP only: known at once.
    await boot([profile({ ip: APP })]);
    expect(bridge.isKnownDevice({ address: APP })).to.equal(true);
    expect(bridge.isKnownDevice({ address: "127.0.0.51" })).to.equal(false);
  });

  it("profiles keyed on IP only: a newcomer at a full house is decided on at once, nothing looked up for it", async () => {
    const port = await boot([profile({ ip: APP })]);
    await fillWithForged(port);
    await sleep(1100);
    const before = arpCalls;
    const stranger = await udp("127.0.0.60");
    stranger.send(msg("/ch/1/fdr", [{ type: "f", value: -3 }]), port, "127.0.0.1");
    await sleep(60);
    expect(arpCalls - before).to.equal(0);
    const lastError = (bridgeInternals(bridge) as unknown as { osc: { getStats(): { lastError: string | null } } }).osc.getStats().lastError;
    expect(lastError).to.match(/ignoring 127\.0\.0\.60/);
  });

  it("an allow-list app keyed on MAC, quiet for 6 minutes: its writes are still judged by its profile, never the global safes", async () => {
    const mus = BridgeProfileSchema.parse({
      id: "mus",
      name: "mus",
      match: { mac: "aa:bb:cc:00:00:50" },
      mode: "allow",
      allow: { ...emptyBridgeSafes(), bus: [3] },
      applyGlobal: false,
    });
    const port = await boot([mus]);
    const realNow = Date.now;
    try {
      const app = await udp(APP);
      const allowed = async (value: number): Promise<boolean> => {
        app.send(msg("/bus/3/fdr", [{ type: "f", value }]), port, "127.0.0.1");
        await sleep(150);
        return Math.abs(Number(console_.getParam("/bus/3/fdr")) - value) < 1e-3;
      };
      expect((await allowed(-1)) || (await allowed(-2))).to.equal(true);
      console_.setParam("/ch/1/fdr", 0);
      // Six minutes on, nothing having looked it up meanwhile: a burst of writes its profile refuses.
      Date.now = () => realNow() + 6 * 60_000 + 1000;
      performance.now = () => realPerf() + 6 * 60_000 + 1000;
      for (let i = 0; i < 5; i += 1) {
        app.send(msg("/ch/1/fdr", [{ type: "f", value: -20 - i }]), port, "127.0.0.1");
      }
      await sleep(300);
      expect(console_.getParam("/ch/1/fdr")).to.equal(0);
      expect(await allowed(-3)).to.equal(true);
    } finally {
      Date.now = realNow;
      restorePerf();
    }
  });

  for (const pps of [50, 200, 2000, 5000]) {
    it(`a MAC-only profiled app at a full house under ${pps} forged datagrams a second: admitted by one of the next two table reads, read every 200 ms at most, one at a time`, async function () {
      this.timeout(30_000);
      const port = await boot([profile({ mac: "aa:bb:cc:00:00:50" })]);
      await fillWithForged(port);
      const reads: number[] = [];
      let reading = 0;
      let most = 0;
      let asked = 0;
      // Which read (1st, 2nd, ...) first had the app's address.
      let appRead = -1;
      // One read of the neighbour table answers every address waiting; per-address lookups are not used for them.
      (bridgeInternals(bridge) as unknown as { macResolver: MacResolver }).macResolver = new MacResolver(
        async (ip) => (ip === APP ? ARP_APP : ""),
        undefined,
        async (ips) => {
          // Monotonic: the pacing is the resolver's, on that clock.
          reads.push(performance.now());
          if (appRead < 0 && ips.includes(APP)) {
            appRead = reads.length;
          }
          asked += ips.length;
          reading += 1;
          most = Math.max(most, reading);
          await sleep(20);
          reading -= 1;
          return new Map(ips.map((ip) => [ip, ip === APP ? "aa:bb:cc:00:00:50" : null]));
        },
      );
      const forgers: dgram.Socket[] = [];
      for (let i = 0; i < 300; i += 1) {
        forgers.push(await udp(`127.2.${Math.floor(i / 200)}.${(i % 200) + 1}`));
      }
      let flooding = true;
      let sent = 0;
      const flood = (async () => {
        const started = performance.now();
        while (flooding) {
          const due = Math.floor(((performance.now() - started) / 1000) * pps);
          for (; sent < due; sent += 1) {
            (forgers[sent % forgers.length] as dgram.Socket).send(msg("/ch/1/fdr"), port, "127.0.0.1");
          }
          await sleep(5);
        }
      })();
      try {
        await sleep(600);
        const app = await udp(APP);
        const readsBefore = reads.length;
        // Writes every 120 ms until one is applied: by the read after its first datagram, or the one after
        // that if a read had just started without it, however many forged newcomers wait.
        expect(await writesUntilApplied(app, port, 20)).to.be.at.most(10);
        expect(appRead - readsBefore, "the read that had it: the next, or the one after a read just started").to.be.within(1, 2);
      } finally {
        flooding = false;
        await flood;
      }
      expect(sent).to.be.at.least(pps / 2);
      expect(most).to.equal(1);
      expect(asked).to.be.above(0);
      for (let i = 1; i < reads.length; i += 1) {
        expect((reads[i] as number) - (reads[i - 1] as number)).to.be.at.least(195);
      }
    });
  }

  it("an IP a {ip, mac} profile names is looked up in the reserved lane: forged newcomers jamming theirs do not keep it out", async () => {
    const port = await boot([profile({ ip: APP, mac: "aa:bb:cc:00:00:50" })]);
    await fillWithForged(port);
    await sleep(1100);
    // The newcomers' lane, jammed: a forged newcomer's lookup that never ends.
    (bridgeInternals(bridge) as unknown as { macResolver: MacResolver }).macResolver = new MacResolver(async (ip) => {
      if (ip.startsWith("127.2.")) {
        await new Promise(() => undefined);
      }
      return ip === APP ? ARP_APP : "";
    });
    (await udp("127.2.0.1")).send(msg("/ch/1/fdr"), port, "127.0.0.1");
    await sleep(50);
    const app = await udp(APP);
    expect(await writesUntilApplied(app, port)).to.equal(1);
  });

  it("an unprofiled newcomer at a full house is still refused, and costs one lookup at most", async () => {
    const port = await boot([profile({ mac: "aa:bb:cc:00:00:50" })]);
    await fillWithForged(port);
    const before = arpCalls;
    const stranger = await udp("127.0.0.60");
    for (let i = 0; i < 5; i += 1) {
      stranger.send(msg("/ch/1/fdr", [{ type: "f", value: -3 }]), port, "127.0.0.1");
      await sleep(30);
    }
    await sleep(100);
    expect(console_.getParam("/ch/1/fdr")).to.not.equal(-3);
    expect(arpCalls - before).to.be.at.most(1);
  });
});
