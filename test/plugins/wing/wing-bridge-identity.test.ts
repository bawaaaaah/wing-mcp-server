import { expect } from "chai";
import {
  arpCommand,
  clock,
  crowdVictim,
  GroupedLruMap,
  IDENTITIES_PER_ADDRESS,
  IDENTITY_CACHE_LIMIT,
  LruMap,
  MacResolver,
  matchProfile,
  normalizeMac,
  parseArpOutput,
  parseArpTable,
  parseDeviceModel,
  runSystemArp,
  systemArpLookup,
  systemArpTable,
  TABLE_READ_INTERVAL_MS,
  TABLE_READ_TIMEOUT_MS,
  type ArpTableLookup,
} from "../../../src/plugins/wing/wing-bridge-identity.js";
import { WingBridge, bridgeSettingsFromConfig } from "../../../src/plugins/wing/wing-bridge.js";
import { WingStateCache } from "../../../src/plugins/wing/wing-state-cache.js";
import { BridgeProfileSchema, WingConfigSchema, type BridgeProfile } from "../../../src/plugins/wing/wing-config.js";
import { bridgeInternals } from "./bridge-internals.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const profile = (id: string, match: BridgeProfile["match"]): BridgeProfile => BridgeProfileSchema.parse({ id, name: id, match, mode: "allow" });

describe("wing-bridge-identity", () => {
  // Most tests let time pass by stepping Date.now: the monotonic clock (performance.now) passes as
  // much then (to the 10 ms, as the steps are), so the identity clock (see clock) passes it once. A
  // test of a wall clock stepped (NTP) or run ahead (a suspend) sets `wallClockOnly`: the monotonic
  // clock goes on as it is.
  const realDateNow = Date.now;
  const realPerfNow = performance.now.bind(performance);
  let wallClockOnly = false;
  beforeEach(() => {
    wallClockOnly = false;
    performance.now = () => realPerfNow() + (wallClockOnly || Date.now === realDateNow ? 0 : Math.round((Date.now() - realDateNow()) / 10) * 10);
  });
  afterEach(() => {
    delete (performance as { now?: unknown }).now;
  });

  it("reads the model WING-Q's WebView sends", () => {
    // Captured from WING-Q on a Galaxy Tab S8.
    const ua =
      "Mozilla/5.0 (Linux; Android 16; SM-X700 Build/BP2A.250605.031.A3; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/156.0.8078.47 Safari/537.36";
    expect(parseDeviceModel(ua)).to.equal("SM-X700");
    expect(parseDeviceModel("Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X)")).to.equal("iPad");
    expect(parseDeviceModel(undefined)).to.equal(null);
  });

  it("reads the model in linear time, whatever the user agent holds (no ReDoS on a long run of spaces)", () => {
    const long = 50_000;
    const crafted = [
      "Mozilla/5.0 (Linux;" + " ".repeat(long) + "x",
      "Mozilla/5.0 (Linux; a" + " ".repeat(long) + "x",
      "Mozilla/5.0 (Linux; a" + " b".repeat(long / 2) + " Buil",
      "; ".repeat(long / 2) + "x",
      ";" + "\t".repeat(long) + "Build/",
    ];
    for (const ua of crafted) {
      const start = performance.now();
      expect(parseDeviceModel(ua)).to.equal(null);
      expect(performance.now() - start, `parse of a ${ua.length}-character user agent`).to.be.lessThan(50);
    }
  });

  it("reads the same model as before from the forms a WebView sends", () => {
    const cases: [string, string | null][] = [
      ["Mozilla/5.0 (Linux; Android 14; SM-T500 Build/UP1A; wv)", "SM-T500"],
      ["Mozilla/5.0 (Linux; Android 14;   Pixel Tablet   Build/AP2A)", "Pixel Tablet"],
      ["Mozilla/5.0 (Linux; U; Android 4.0; Galaxy Nexus\tBuild/ICL53F)", "Galaxy Nexus"],
      ["Mozilla/5.0 (Linux; Android 14; Build/AP2A)", null],
      ["Mozilla/5.0 (Linux; Android 14; a Build/x Build/y)", "a"],
      ["Mozilla/5.0 (Linux; Android 14; (x) Build/AP2A)", null],
      ["Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)", "iPhone"],
    ];
    for (const [ua, model] of cases) {
      expect(parseDeviceModel(ua), ua).to.equal(model);
    }
  });

  it("normalises MAC addresses and reads them from arp output on macOS and Linux", () => {
    expect(normalizeMac("A:b:C:1:2:3")).to.equal("0a:0b:0c:01:02:03");
    expect(normalizeMac("0A-0B-0C-01-02-03")).to.equal("0a:0b:0c:01:02:03");
    expect(normalizeMac("nope")).to.equal(null);
    expect(parseArpOutput("? (192.168.20.20) at 2a:f:3c:4d:5e:6f on en0 ifscope [ethernet]")).to.equal("2a:0f:3c:4d:5e:6f");
    expect(parseArpOutput("Address  HWtype  HWaddress  Flags Mask  Iface\n192.168.20.20  ether  2a:0f:3c:4d:5e:6f  C  eth0")).to.equal("2a:0f:3c:4d:5e:6f");
    expect(parseArpOutput("? (192.168.20.20) at (incomplete) on en0")).to.equal(null);
  });

  it("caches lookups and never throws", async () => {
    let calls = 0;
    const resolver = new MacResolver(async () => {
      calls += 1;
      return "? (10.0.0.2) at 1:2:3:4:5:6 on en0";
    });
    expect(await resolver.lookup("10.0.0.2")).to.equal("01:02:03:04:05:06");
    expect(await resolver.lookup("10.0.0.2")).to.equal("01:02:03:04:05:06");
    expect(calls).to.equal(1);
    const failing = new MacResolver(async () => {
      throw new Error("no arp");
    });
    expect(await failing.lookup("10.0.0.3")).to.equal(null);
  });

  /** Steps performance.now() (the resolver's clock) by `offset()` ms until the returned restore is called. */
  const stepClock = (offset: () => number): (() => void) => {
    const real = performance.now.bind(performance);
    performance.now = () => real() + offset();
    return () => {
      delete (performance as { now?: unknown }).now;
    };
  };

  it("MacResolver.lastFound: the MAC last found at an address, kept when a later lookup finds none, within an age", async () => {
    let answer = "? (10.0.0.6) at aa:bb:cc:dd:ee:ff [ether] on eth0";
    const resolver = new MacResolver(async () => answer);
    expect(resolver.lastFound("10.0.0.6", 60_000)).to.equal(null);
    await resolver.lookup("10.0.0.6");
    expect(resolver.lastFound("10.0.0.6", 60_000)).to.equal("aa:bb:cc:dd:ee:ff");
    let offset = 120_000;
    const restore = stepClock(() => offset);
    try {
      answer = "";
      expect(await resolver.lookup("10.0.0.6")).to.equal(null);
      expect(resolver.lastFound("10.0.0.6", 60_000)).to.equal(null);
      expect(resolver.lastFound("10.0.0.6", 180_000)).to.equal("aa:bb:cc:dd:ee:ff");
      answer = "? (10.0.0.6) at 11:22:33:44:55:66 [ether] on eth0";
      offset = 240_000;
      await resolver.lookup("10.0.0.6");
      expect(resolver.lastFound("10.0.0.6", 0)).to.equal("11:22:33:44:55:66");
    } finally {
      restore();
    }
  });

  it("MacResolver: newcomers held at a full house are answered from one read of the whole table: every one waiting, a read at a time, 200 ms apart", async function () {
    this.timeout(10_000);
    const reads: { at: number; ips: readonly string[] }[] = [];
    const pending: (() => void)[] = [];
    let running = 0;
    let most = 0;
    const arpCalls: string[] = [];
    const resolver = new MacResolver(
      () =>
        new Promise<string>((resolve) => {
          arpCalls.push("x");
          pending.push(() => resolve(""));
        }),
      undefined,
      (ips) => {
        reads.push({ at: Date.now(), ips });
        running += 1;
        most = Math.max(most, running);
        return new Promise((resolve) =>
          pending.push(() => {
            running -= 1;
            resolve(new Map(ips.map((ip) => [ip, ip === "10.9.0.7" ? "aa:bb:cc:dd:ee:07" : null])));
          }),
        );
      },
    );
    const settleAll = async () => {
      for (const settle of pending.splice(0)) {
        settle();
      }
      await sleep(5);
    };
    const first = resolver.tryHeldLookup("10.9.0.1");
    const waiting = Array.from({ length: 9 }, (_, i) => resolver.tryHeldLookup(`10.9.0.${i + 2}`));
    // Asked again while waiting: the same answer, the address waiting once.
    const again = resolver.tryHeldLookup("10.9.0.7");
    await sleep(5);
    expect(reads.map((read) => read.ips.length)).to.deep.equal([1]);
    // The other lanes are untouched by it: 4 lookups, and 2 more for reserved addresses.
    for (let n = 1; n <= 4; n += 1) {
      expect(resolver.tryLookup(`10.9.1.${n}`), `normal ${n}`).to.not.equal(null);
    }
    expect(resolver.tryLookup("10.9.1.5")).to.equal(null);
    for (let n = 1; n <= 2; n += 1) {
      expect(resolver.tryLookup(`10.9.2.${n}`, true), `reserved ${n}`).to.not.equal(null);
    }
    expect(arpCalls).to.have.length(6);
    await settleAll();
    // The second read, 200 ms after the first, answers the 9 that waited, at once.
    expect(reads.map((read) => read.ips.length)).to.deep.equal([1]);
    await sleep(TABLE_READ_INTERVAL_MS);
    expect(reads.map((read) => read.ips.length)).to.deep.equal([1, 9]);
    await settleAll();
    expect(await first).to.equal(null);
    expect(await Promise.all(waiting.map(async (answer) => answer))).to.deep.equal([null, null, null, null, null, "aa:bb:cc:dd:ee:07", null, null, null]);
    expect(await again).to.equal("aa:bb:cc:dd:ee:07");
    // Found lately: answered from the cache, no read.
    expect(await resolver.tryHeldLookup("10.9.0.7")).to.equal("aa:bb:cc:dd:ee:07");
    // A MAC found is kept (shared cache); none found is answered again for a second without reading.
    expect(resolver.lastFound("10.9.0.7", 1000)).to.equal("aa:bb:cc:dd:ee:07");
    expect(await resolver.tryHeldLookup("10.9.0.1")).to.equal(null);
    expect(reads).to.have.length(2);
    // A read every 200 ms at most, however fast each one answers: those asking meanwhile wait for it.
    for (let n = 10; n < 17; n += 1) {
      void resolver.tryHeldLookup(`10.9.3.${n}`);
      await settleAll();
    }
    while (reads.length < 3) {
      await settleAll();
    }
    expect(reads.slice(2).map((read) => read.ips)).to.deep.equal([["10.9.3.10", "10.9.3.11", "10.9.3.12", "10.9.3.13", "10.9.3.14", "10.9.3.15", "10.9.3.16"]]);
    for (let i = 1; i < reads.length; i += 1) {
      expect((reads[i] as { at: number }).at - (reads[i - 1] as { at: number }).at).to.be.at.least(TABLE_READ_INTERVAL_MS - 5);
    }
    await settleAll();
    expect(most).to.equal(1);
  });

  it("MacResolver: no more than 1024 addresses wait for the next table read", () => {
    const resolver = new MacResolver(async () => "", undefined, () => new Promise(() => undefined));
    for (let n = 0; n <= 1024; n += 1) {
      expect(resolver.tryHeldLookup(`10.8.${Math.floor(n / 256)}.${n % 256}`), String(n)).to.not.equal(null);
    }
    expect(resolver.tryHeldLookup("10.8.9.9")).to.equal(null);
  });

  for (const [rate, every] of [
    [5000, 1000],
    [20_000, 120],
    [20_000, 1000],
  ] as const) {
    it(`MacResolver: ${rate} new forged addresses a second, a {mac} app asking every ${every} ms: answered within half a second, reads ${TABLE_READ_INTERVAL_MS} ms apart, one at a time`, async function () {
      this.timeout(20_000);
      const APP = "10.0.0.50";
      const reads: number[] = [];
      let reading = 0;
      let most = 0;
      // The table holds the app (it ARPed for this server before sending), never a forged address.
      const resolver = new MacResolver(async () => "", 256, async (ips) => {
        reads.push(performance.now());
        reading += 1;
        most = Math.max(most, reading);
        await sleep(3);
        reading -= 1;
        return new Map<string, string | null>([...ips.map((ip): [string, null] => [ip, null]), [APP, "aa:bb:cc:00:00:50"]]);
      });
      let sent = 0;
      let flooding = true;
      const started = performance.now();
      const flood = (async () => {
        while (flooding) {
          const due = Math.floor(((performance.now() - started) / 1000) * rate);
          for (; sent < due; sent += 1) {
            void resolver.tryHeldLookup(`11.${Math.floor(sent / 65536) % 256}.${Math.floor(sent / 256) % 256}.${sent % 256}`);
          }
          await sleep(2);
        }
      })();
      let answeredAfter: number | null = null;
      try {
        await sleep(1137);
        const asking = performance.now();
        while (performance.now() - asking < 4000) {
          const answer = resolver.tryHeldLookup(APP);
          if (answer !== null && (await answer) === "aa:bb:cc:00:00:50") {
            answeredAfter = performance.now() - asking;
            break;
          }
          await sleep(every);
        }
      } finally {
        flooding = false;
        await flood;
      }
      expect(sent).to.be.above(rate);
      expect(answeredAfter, "the app answered").to.not.equal(null);
      expect(answeredAfter as number).to.be.below(500);
      expect(most).to.equal(1);
      for (let i = 1; i < reads.length; i += 1) {
        expect((reads[i] as number) - (reads[i - 1] as number), `read ${i}`).to.be.at.least(TABLE_READ_INTERVAL_MS - 5);
      }
      // Evenly paced: no second-long gap while newcomers wait.
      for (let i = 1; i < reads.length; i += 1) {
        expect((reads[i] as number) - (reads[i - 1] as number), `gap ${i}`).to.be.below(TABLE_READ_INTERVAL_MS + 150);
      }
    });
  }

  it("MacResolver: a newcomer not in the last table read waits for the next one, which starts no earlier than 200 ms after the last", async () => {
    const reads: { at: number; ips: readonly string[] }[] = [];
    let table = new Map<string, string>();
    const resolver = new MacResolver(async () => "", undefined, async (ips) => {
      reads.push({ at: performance.now(), ips });
      return new Map<string, string | null>([...ips.map((ip): [string, null] => [ip, null]), ...table]);
    });
    expect(await resolver.tryHeldLookup("10.7.0.1")).to.equal(null);
    // Joined the table since: not in the last read, so the next read answers it, 200 ms after the first.
    table = new Map([["10.7.0.2", "aa:bb:cc:00:07:02"]]);
    const t0 = performance.now();
    expect(await resolver.tryHeldLookup("10.7.0.2")).to.equal("aa:bb:cc:00:07:02");
    expect(reads).to.have.length(2);
    expect((reads[1] as { at: number }).at - (reads[0] as { at: number }).at).to.be.at.least(TABLE_READ_INTERVAL_MS - 5);
    expect(performance.now() - t0).to.be.below(TABLE_READ_INTERVAL_MS + 150);
    // In the last read: answered from it at once, no read, no place among those waiting needed.
    table = new Map([["10.7.0.3", "aa:bb:cc:00:07:03"]]);
    void resolver.tryHeldLookup("10.7.0.4");
    await sleep(TABLE_READ_INTERVAL_MS + 50);
    expect(reads).to.have.length(3);
    expect(await resolver.tryHeldLookup("10.7.0.3")).to.equal("aa:bb:cc:00:07:03");
    expect(reads).to.have.length(3);
    // And kept: what ARP last found there.
    expect(resolver.lastFound("10.7.0.3", 1000)).to.equal("aa:bb:cc:00:07:03");
    // Only while that read is recent (400 ms): later, a newcomer waits for a read of its own.
    table = new Map([["10.7.0.5", "aa:bb:cc:00:07:05"]]);
    void resolver.tryHeldLookup("10.7.0.6");
    await sleep(TABLE_READ_INTERVAL_MS + 50);
    expect(reads).to.have.length(4);
    table = new Map();
    await sleep(2 * TABLE_READ_INTERVAL_MS + 20);
    expect(await resolver.tryHeldLookup("10.7.0.5")).to.equal(null);
    expect(reads).to.have.length(5);
  });

  it("MacResolver: a wall clock stepped back neither stalls the next table read nor keeps a MAC found or a read past its time", async () => {
    wallClockOnly = true;
    let table = new Map<string, string>([["10.8.0.5", "aa:bb:cc:00:08:05"]]);
    let arp = "? (10.8.0.6) at aa:bb:cc:00:08:06 [ether] on eth0";
    const resolver = new MacResolver(async () => arp, undefined, async (ips) => new Map<string, string | null>([...ips.map((ip): [string, null] => [ip, null]), ...table]));
    const realNow = Date.now;
    let skew = 0;
    let elapsed = 0;
    // The wall clock passes as the monotonic one does, `skew` stepped.
    Date.now = () => realNow() + elapsed + skew;
    const restore = stepClock(() => elapsed);
    try {
      expect(await resolver.tryHeldLookup("10.8.0.1")).to.equal(null);
      expect(await resolver.tryHeldLookup("10.8.0.5")).to.equal("aa:bb:cc:00:08:05");
      expect(await resolver.lookup("10.8.0.6")).to.equal("aa:bb:cc:00:08:06");
      // 50 s on, an NTP step 40 s back; the addresses are other devices' a few seconds later.
      elapsed = 50_000;
      skew = -40_000;
      table = new Map([["10.8.0.5", "de:ad:be:ef:08:05"]]);
      arp = "? (10.8.0.6) at de:ad:be:ef:08:06 [ether] on eth0";
      const t0 = performance.now();
      expect(await resolver.tryHeldLookup("10.8.0.9")).to.equal(null);
      expect(await resolver.tryHeldLookup("10.8.0.10")).to.equal(null);
      expect(performance.now() - t0, "two reads, paced as ever").to.be.below(2 * TABLE_READ_INTERVAL_MS + 200);
      // A minute after they were found, as the clock that does not step counts it: looked up again.
      elapsed = 61_000;
      expect(await resolver.tryHeldLookup("10.8.0.5")).to.equal("de:ad:be:ef:08:05");
      expect(await resolver.lookup("10.8.0.6")).to.equal("de:ad:be:ef:08:06");
      expect(resolver.lastFound("10.8.0.6", 60_000)).to.equal("de:ad:be:ef:08:06");
    } finally {
      Date.now = realNow;
      restore();
    }
  });

  it("clock: runs as the monotonic clock does while the wall clock keeps pace in whole milliseconds, never back, skipping a reading that is not a number, and as far as the wall clock ran over a second ahead of it", () => {
    wallClockOnly = true;
    const realNow = Date.now;
    const coupled = performance.now.bind(performance);
    let mono = 0;
    let wall = 0;
    performance.now = () => mono;
    Date.now = () => wall;
    try {
      clock();
      const start = clock();
      // 1000 calls 0.5 ms apart: the wall clock ticks a millisecond every other one.
      for (let i = 1; i <= 1000; i += 1) {
        mono = i * 0.5;
        wall = Math.floor(mono);
        clock();
      }
      expect(clock() - start).to.be.closeTo(500, 1e-6);
      // Both clocks seen going back (a test's restore): the clock stays.
      const before = clock();
      mono -= 10_000;
      wall -= 5;
      expect(clock()).to.equal(before);
      // A wall clock set back an hour: the clock goes on as the monotonic one does.
      wall -= 3_600_000;
      mono += 200;
      expect(clock() - before).to.be.closeTo(200, 1e-6);
      // A suspend: 10 minutes on the wall clock, none on the monotonic one.
      const asleep = clock();
      wall += 600_000;
      expect(clock() - asleep).to.equal(600_000);
      // Up to a second more on the wall clock: the monotonic clock's; past it, the wall clock's, the
      // lead counted from its lowest (both steps).
      const close = clock();
      wall += 1100;
      mono += 100;
      expect(clock() - close).to.be.closeTo(100, 1e-6);
      const past = clock();
      wall += 1102;
      mono += 101;
      expect(clock() - past).to.be.closeTo(101 + 2001, 1e-6);
      // A lead of exactly a second is not counted; a millisecond more is.
      const edge = clock();
      wall += 1000;
      expect(clock() - edge).to.equal(0);
      wall -= 1000;
      clock();
      wall += 1001;
      expect(clock() - edge).to.equal(1001);
      // A wall reading that is not finite is skipped: no infinite lead.
      const infinite = clock();
      const finite = wall;
      wall = Number.POSITIVE_INFINITY;
      expect(clock()).to.equal(infinite);
      wall = finite + 10;
      mono += 10;
      expect(clock() - infinite).to.be.closeTo(10, 1e-6);
      // Two wall-only steps of 600 ms: the first within the second's slack, the two past it together.
      const steps = clock();
      wall += 600;
      expect(clock() - steps).to.equal(0);
      wall += 600;
      expect(clock() - steps).to.equal(1200);
      // A reading that is not a number is skipped: the clock neither freezes nor jumps.
      const odd = clock();
      mono = Number.NaN;
      wall = Number.NaN;
      expect(clock()).to.equal(odd);
      mono = 5_000_000;
      wall = 7_000_000;
      clock();
      const resumed = clock();
      mono += 300;
      wall += 300;
      expect(clock() - resumed).to.be.closeTo(300, 1e-6);
      mono = Number.NaN;
      wall += 250;
      expect(clock() - resumed, "the wall clock alone, within its slack").to.be.closeTo(300, 1e-6);
      mono = 5_000_550;
      expect(clock() - resumed, "the monotonic clock back: what it ran meanwhile").to.be.closeTo(550, 1e-6);
      // Corners: a 10-minute suspend while the wall clock is set back an hour counts none of it; set
      // back an hour and forward again counts that hour (ages longer, never shorter than the monotonic clock's).
      const corner = clock();
      wall += 600_000 - 3_600_000;
      expect(clock() - corner).to.be.closeTo(0, 1e-6);
      const phantom = clock();
      wall -= 3_600_000;
      clock();
      wall += 3_600_000;
      expect(clock() - phantom).to.be.closeTo(3_600_000, 1e-6);
    } finally {
      Date.now = realNow;
      performance.now = coupled;
    }
  });

  it("MacResolver: a wall clock stepped either way neither frees nor holds the budget for new addresses: it is a second on the monotonic clock", async () => {
    wallClockOnly = true;
    const resolver = new MacResolver(async () => "");
    const realNow = Date.now;
    let skew = 0;
    let step = 0;
    Date.now = () => realNow() + skew;
    const restore = stepClock(() => step);
    try {
      for (let i = 0; i < 10; i += 1) {
        await resolver.tryLookup(`10.8.1.${i}`);
      }
      expect(resolver.tryLookup("10.8.1.100"), "the second's budget spent").to.equal(null);
      skew = 3_600_000;
      expect(resolver.tryLookup("10.8.1.101"), "an hour ahead on the wall: still spent").to.equal(null);
      skew = -3_600_000;
      expect(resolver.tryLookup("10.8.1.102"), "an hour back on the wall: still spent").to.equal(null);
      step = 1001;
      expect(resolver.tryLookup("10.8.1.103"), "a second on: free again").to.not.equal(null);
    } finally {
      Date.now = realNow;
      restore();
    }
  });

  it("MacResolver: a wall clock that ran ahead of the monotonic one (a suspend, a step ahead) ages a MAC found and a table read as far: looked up again", async () => {
    wallClockOnly = true;
    let table = new Map<string, string>([["10.8.2.5", "aa:bb:cc:00:08:25"]]);
    let reads = 0;
    let arp = "? (10.8.2.6) at aa:bb:cc:00:08:26 [ether] on eth0";
    let arps = 0;
    const resolver = new MacResolver(
      async () => {
        arps += 1;
        return arp;
      },
      undefined,
      async (ips) => {
        reads += 1;
        return new Map<string, string | null>([...ips.map((ip): [string, null] => [ip, null]), ...table]);
      },
    );
    expect(await resolver.lookup("10.8.2.6")).to.equal("aa:bb:cc:00:08:26");
    expect(await resolver.tryHeldLookup("10.8.2.5")).to.equal("aa:bb:cc:00:08:25");
    expect(reads).to.equal(1);
    const realNow = Date.now;
    Date.now = () => realNow() + 3_600_000;
    try {
      arp = "";
      table = new Map();
      // An hour on the wall clock the monotonic one did not count (performance.now() stops while
      // suspended): the MAC and the read are an hour old, the devices maybe gone; both looked up again.
      expect(resolver.lastFound("10.8.2.6", 60_000)).to.equal(null);
      expect(await resolver.lookup("10.8.2.6")).to.equal(null);
      expect(arps).to.equal(2);
      expect(await resolver.tryHeldLookup("10.8.2.5")).to.equal(null);
      expect(reads).to.equal(2);
    } finally {
      Date.now = realNow;
    }
  });

  it("MacResolver: a newcomer coming while a slow table read runs is answered when that read ends if it found its MAC, not after a read of its own", async function () {
    this.timeout(10_000);
    const reads: (readonly string[])[] = [];
    const resolver = new MacResolver(async () => "", undefined, async (ips) => {
      reads.push(ips);
      await sleep(1700);
      return new Map<string, string | null>([...ips.map((ip): [string, null] => [ip, null]), ["10.8.3.2", "aa:bb:cc:00:08:32"]]);
    });
    const first = resolver.tryHeldLookup("10.8.3.1");
    await sleep(100);
    const late = resolver.tryHeldLookup("10.8.3.2");
    const absent = resolver.tryHeldLookup("10.8.3.3");
    expect(await late).to.equal("aa:bb:cc:00:08:32");
    expect(reads, "answered by the read running").to.have.length(1);
    // Kept as any MAC a read found: known at once when asked again (a replayed datagram, isKnownDevice).
    expect(resolver.lastFound("10.8.3.2", 60_000)).to.equal("aa:bb:cc:00:08:32");
    expect(await resolver.tryHeldLookup("10.8.3.2")).to.equal("aa:bb:cc:00:08:32");
    expect(await first).to.equal(null);
    // One the read found nothing for waits for a read of its own.
    expect(await absent).to.equal(null);
    expect(reads).to.deep.equal([["10.8.3.1"], ["10.8.3.3"]]);
    expect(resolver.stats).to.deep.equal({ lookups: 3, found: 1 });
  });

  it("MacResolver: an address asked again while the table read for it runs waits for that read: one read, counted once", async function () {
    this.timeout(10_000);
    const reads: (readonly string[])[] = [];
    const releases: (() => void)[] = [];
    const resolver = new MacResolver(async () => "", undefined, async (ips) => {
      reads.push(ips);
      await new Promise<void>((resolve) => releases.push(resolve));
      return new Map<string, string | null>([["10.8.4.1", "aa:bb:cc:00:08:41"], ["10.8.4.2", null]]);
    });
    const found = resolver.tryHeldLookup("10.8.4.1");
    await sleep(10);
    // Asked again while that read runs: the same answer, no second waiter, no second read.
    expect(resolver.tryHeldLookup("10.8.4.1")).to.equal(found);
    const none = resolver.tryHeldLookup("10.8.4.2");
    releases.shift()?.();
    expect(await found).to.equal("aa:bb:cc:00:08:41");
    // 10.8.4.2 came during the first read, which found nothing for it: its own read, asked again during it.
    while (reads.length < 2) {
      await sleep(10);
    }
    expect(resolver.tryHeldLookup("10.8.4.2")).to.equal(none);
    releases.shift()?.();
    expect(await none).to.equal(null);
    await sleep(TABLE_READ_INTERVAL_MS + 50);
    expect(reads).to.deep.equal([["10.8.4.1"], ["10.8.4.2"]]);
    expect(resolver.stats).to.deep.equal({ lookups: 2, found: 1 });
  });

  it("MacResolver: a table reader answering no Map answers none, raises nothing, and reads go on", async () => {
    let bad = true;
    const resolver = new MacResolver(async () => "", undefined, (async (ips: readonly string[]) => (bad ? undefined : new Map(ips.map((ip) => [ip, "aa:bb:cc:00:09:01"])))) as unknown as ArpTableLookup);
    expect(await Promise.race([resolver.tryHeldLookup("10.9.0.1"), sleep(1000).then(() => "never settled")])).to.equal(null);
    bad = false;
    expect(await resolver.tryHeldLookup("10.9.0.2")).to.equal("aa:bb:cc:00:09:01");
  });

  it("MacResolver: a table reader answering a Map that throws when read, or holds no MAC text, answers none and settles every waiter; reads go on", async function () {
    this.timeout(10_000);
    class Throwing extends Map<string, string | null> {
      override get(): string | null {
        throw new Error("get");
      }
      override *[Symbol.iterator](): MapIterator<[string, string | null]> {
        yield ["10.9.1.1", "aa:bb:cc:00:09:11"];
        throw new Error("iterate");
      }
    }
    let mode: "throw" | "odd" | "ok" = "throw";
    const resolver = new MacResolver(async () => "", undefined, (async (ips: readonly string[]) =>
      mode === "throw" ? new Throwing() : mode === "odd" ? new Map<unknown, unknown>([[ips[0], 42], [7, "aa:bb:cc:00:09:12"]]) : new Map(ips.map((ip) => [ip, "aa:bb:cc:00:09:13"]))) as unknown as ArpTableLookup);
    const settled = (answer: Promise<string | null> | null) => Promise.race([answer, sleep(1000).then(() => "never settled")]);
    expect(await settled(resolver.tryHeldLookup("10.9.1.1"))).to.equal(null);
    expect(resolver.lastFound("10.9.1.1", 60_000), "nothing kept from a read that threw").to.equal(null);
    mode = "odd";
    expect(await settled(resolver.tryHeldLookup("10.9.1.2"))).to.equal(null);
    mode = "ok";
    expect(await settled(resolver.tryHeldLookup("10.9.1.3"))).to.equal("aa:bb:cc:00:09:13");
  });

  it("MacResolver: a MAC the last table read found is kept when it answers a newcomer, even one it answered none just before", async () => {
    let table = new Map<string, string>();
    const resolver = new MacResolver(async () => "", undefined, async (ips) => new Map<string, string | null>([...ips.map((ip): [string, null] => [ip, null]), ...table]));
    expect(await resolver.tryHeldLookup("10.7.1.7")).to.equal(null);
    // It joins the table; the next read (for another newcomer) holds it.
    table = new Map([["10.7.1.7", "aa:bb:cc:00:07:17"]]);
    expect(await resolver.tryHeldLookup("10.7.1.8")).to.equal(null);
    expect(await resolver.tryHeldLookup("10.7.1.7")).to.equal("aa:bb:cc:00:07:17");
    expect(resolver.lastFound("10.7.1.7", 1000)).to.equal("aa:bb:cc:00:07:17");
  });

  it("MacResolver: none found for a held newcomer never goes into the shared cache; a MAC found does", async () => {
    let arpCalls = 0;
    const resolver = new MacResolver(
      async () => {
        arpCalls += 1;
        return "";
      },
      undefined,
      async (ips) => new Map(ips.map((ip) => [ip, ip === "10.6.0.2" ? "aa:bb:cc:00:06:02" : null])),
    );
    expect(await resolver.tryHeldLookup("10.6.0.1")).to.equal(null);
    expect(resolver.cacheSize).to.equal(0);
    // The ordinary lane still looks it up: no "none" was shared with it.
    await resolver.tryLookup("10.6.0.1");
    expect(arpCalls).to.equal(1);
    await sleep(TABLE_READ_INTERVAL_MS + 20);
    expect(await resolver.tryHeldLookup("10.6.0.2")).to.equal("aa:bb:cc:00:06:02");
    expect(resolver.lastFound("10.6.0.2", 1000)).to.equal("aa:bb:cc:00:06:02");
  });

  it("MacResolver: a table read that never settles is given up after 2.5 s, one that throws or rejects answers none; reads go on after each", async function () {
    this.timeout(10_000);
    let mode: "hang" | "throw" | "reject" | "ok" = "hang";
    let reads = 0;
    const resolver = new MacResolver(async () => "", undefined, (ips) => {
      reads += 1;
      if (mode === "hang") {
        return new Promise(() => undefined);
      }
      if (mode === "throw") {
        throw new Error("spawn failed");
      }
      if (mode === "reject") {
        return Promise.reject(new Error("EIO"));
      }
      return Promise.resolve(new Map(ips.map((ip) => [ip, "aa:bb:cc:00:05:01"])));
    });
    const t0 = performance.now();
    expect(await resolver.tryHeldLookup("10.5.0.1")).to.equal(null);
    expect(performance.now() - t0).to.be.within(TABLE_READ_TIMEOUT_MS - 50, TABLE_READ_TIMEOUT_MS + 400);
    mode = "throw";
    const answers: (Promise<string | null> | null)[] = [];
    expect(() => answers.push(resolver.tryHeldLookup("10.5.0.2"))).to.not.throw();
    expect(answers[0], "held").to.be.instanceOf(Promise);
    expect(await answers[0]).to.equal(null);
    mode = "reject";
    expect(await resolver.tryHeldLookup("10.5.0.3")).to.equal(null);
    mode = "ok";
    expect(await resolver.tryHeldLookup("10.5.0.4")).to.equal("aa:bb:cc:00:05:01");
    expect(reads).to.equal(4);
  });

  it("runs arp from its absolute place, never from PATH, hidden on Windows; per address `arp -n ip`, on Windows `arp -a ip`", async () => {
    const has = (...paths: string[]) => (path: string) => paths.includes(path);
    expect(arpCommand("linux", has("/usr/sbin/arp", "/sbin/arp"))).to.equal("/usr/sbin/arp");
    expect(arpCommand("linux", has("/sbin/arp"))).to.equal("/sbin/arp");
    expect(arpCommand("darwin", has("/usr/sbin/arp"))).to.equal("/usr/sbin/arp");
    expect(arpCommand("linux", has())).to.equal(null);
    expect(arpCommand("win32", has(), { SystemRoot: "D:\\Win" })).to.equal("D:\\Win\\System32\\ARP.EXE");
    // Empty is unset: never a path relative to the working directory.
    expect(arpCommand("win32", has(), { SystemRoot: "" })).to.equal("C:\\Windows\\System32\\ARP.EXE");
    const asked: string[][] = [];
    for (const platform of ["win32", "darwin", "freebsd"] as const) {
      await systemArpLookup({ platform, run: async (args) => (asked.push(args), "") })("10.0.0.5");
    }
    expect(asked).to.deep.equal([["-a", "10.0.0.5"], ["-n", "10.0.0.5"], ["-n", "10.0.0.5"]]);
  });

  it("looks for arp once where it is, and while it is not there again once a minute at most", async () => {
    let looks = 0;
    let at = 0;
    let where: string | null = null;
    const run = runSystemArp("linux", () => ((looks += 1), where), () => at);
    expect(await run(["-n", "10.0.0.1"])).to.equal("");
    expect(await run(["-n", "10.0.0.2"])).to.equal("");
    at = 59_999;
    expect(await run(["-n", "10.0.0.3"])).to.equal("");
    expect(looks).to.equal(1);
    // Installed since: found a minute on, and then never looked for again.
    where = process.execPath;
    at = 60_000;
    expect(await run(["-e", "process.stdout.write('found')"])).to.equal("found");
    at = 500_000;
    expect(await run(["-e", "process.stdout.write('again')"])).to.equal("again");
    expect(looks).to.equal(2);
  });

  it("takes each table line's own address, where its format puts it", () => {
    const table = [
      "1.2.3.4.5 aa:bb:cc:dd:ee:01",
      "foo-10.0.0.9.example (10.0.0.77) at aa:bb:cc:dd:ee:04 on en0 [ethernet]",
      "Interface: 10.0.0.2 --- 0x4 aa-bb-cc-dd-ee-09",
      "  10.0.0.5              aa-bb-cc-dd-ee-05     dynamic",
      "10.0.0.6         0x1         0x2         aa:bb:cc:dd:ee:06     *        eth0",
      "? (10.0.0.7) at aa:bb:cc:dd:ee:07 on en0 ifscope [ethernet]",
    ].join("\n");
    expect(Object.fromEntries(parseArpTable(table))).to.deep.equal({
      "10.0.0.77": "aa:bb:cc:dd:ee:04",
      "10.0.0.5": "aa:bb:cc:dd:ee:05",
      "10.0.0.6": "aa:bb:cc:dd:ee:06",
      "10.0.0.7": "aa:bb:cc:dd:ee:07",
    });
  });

  it("reads the whole neighbour table: Linux /proc/net/arp, arp -an, Windows arp -a", async () => {
    const proc = "IP address       HW type     Flags       HW address            Mask     Device\n10.0.0.5         0x1         0x2         aa:bb:cc:dd:ee:05     *        eth0\n10.0.0.5         0x1         0x2         aa:bb:cc:dd:ee:99     *        eth1\n10.0.0.6         0x1         0x0         00:00:00:00:00:00     *        eth0\n";
    const bsd = "? (10.0.0.5) at aa:bb:cc:dd:ee:05 on en0 ifscope [ethernet]\n? (10.0.0.6) at (incomplete) on en0 ifscope [ethernet]\n";
    const win = "\nInterface: 10.0.0.2 --- 0x4\n  Internet Address      Physical Address      Type\n  10.0.0.5              aa-bb-cc-dd-ee-05     dynamic\n  10.0.0.255            ff-ff-ff-ff-ff-ff     static\n";
    const asked: string[][] = [];
    for (const [platform, text] of [
      ["linux", proc],
      ["darwin", bsd],
      ["win32", win],
    ] as const) {
      const table = systemArpTable({ platform, readTable: async () => text, exec: async (args) => (asked.push(args), text) });
      expect(Object.fromEntries(await table(["10.0.0.5", "10.0.0.6", "10.0.0.2", "10.0.0.255"])), platform).to.deep.equal({ "10.0.0.5": "aa:bb:cc:dd:ee:05", "10.0.0.6": null, "10.0.0.2": null, "10.0.0.255": null });
    }
    expect(asked).to.deep.equal([["-an"], ["-a"]]);
    // Every address the table holds a MAC for, asked or not (they answer later newcomers).
    expect((await systemArpTable({ platform: "linux", readTable: async () => proc })(["10.0.0.6"])).get("10.0.0.5")).to.equal("aa:bb:cc:dd:ee:05");
    // /proc unreadable: arp all the same.
    const hidden = systemArpTable({ platform: "linux", readTable: async () => Promise.reject(new Error("EACCES")), exec: async () => bsd });
    expect((await hidden(["10.0.0.5"])).get("10.0.0.5")).to.equal("aa:bb:cc:dd:ee:05");
  });

  it("caps the MAC cache and runs one arp per IP however many ask at once", async () => {
    let calls = 0;
    const resolver = new MacResolver(async () => {
      calls += 1;
      return "? (10.0.0.2) at 1:2:3:4:5:6 on en0";
    }, 4);
    const same = await Promise.all([1, 2, 3].map(() => resolver.lookup("10.0.0.2")));
    expect(same).to.deep.equal(["01:02:03:04:05:06", "01:02:03:04:05:06", "01:02:03:04:05:06"]);
    expect(calls).to.equal(1);
    for (let n = 1; n <= 20; n += 1) {
      await resolver.lookup(`10.0.1.${n}`);
    }
    expect(resolver.cacheSize).to.equal(4);
  });

  it("tryLookup runs at most 4 ARP lookups at once, and at most 10 for new addresses a second", async () => {
    let calls = 0;
    const release: (() => void)[] = [];
    const resolver = new MacResolver(
      (ip) =>
        new Promise((resolve) => {
          calls += 1;
          release.push(() => resolve(`? (${ip}) at 1:2:3:4:5:6 on en0`));
        }),
    );
    const started = Array.from({ length: 8 }, (_, n) => resolver.tryLookup(`10.0.2.${n}`));
    expect(started.map((p) => p !== null)).to.deep.equal([true, true, true, true, false, false, false, false]);
    // The same address again joins the lookup running for it.
    const again = resolver.tryLookup("10.0.2.0");
    expect(again).to.not.equal(null);
    expect(calls).to.equal(4);
    for (const r of release.splice(0)) {
      r();
    }
    await Promise.all([...started.filter((p) => p !== null), again]);
    // Answered from the cache: no slot needed, even with every slot taken.
    const busy = ["10.0.2.4", "10.0.2.5", "10.0.2.6", "10.0.2.7"].map((ip) => resolver.tryLookup(ip));
    expect(busy.every((p) => p !== null)).to.equal(true);
    expect(await resolver.tryLookup("10.0.2.0")).to.equal("01:02:03:04:05:06");
    expect(calls).to.equal(8);
    for (const r of release.splice(0)) {
      r();
    }
    await Promise.all(busy.filter((p) => p !== null));

    const realNow = Date.now;
    let offset = 0;
    Date.now = () => realNow() + offset;
    try {
      const fast = new MacResolver(async () => "");
      const look = async (ip: string): Promise<boolean> => {
        const p = fast.tryLookup(ip);
        if (p) {
          await p;
        }
        return p !== null;
      };
      expect(await look("10.0.3.0")).to.equal(true);
      offset = 500;
      let lookedUp = 1;
      for (let n = 1; n < 30; n += 1) {
        if (await look(`10.0.3.${n}`)) {
          lookedUp += 1;
        }
      }
      expect(lookedUp).to.equal(10);
      expect(fast.stats.lookups).to.equal(10);
      // A second on: the first one's slot is free again, and its "none found" is stale.
      offset = 1001;
      expect(await look("10.0.3.100")).to.equal(true);
      // An address looked up before is not new: asked again past the budget for new ones.
      expect(await look("10.0.3.0")).to.equal(true);
      expect(await look("10.0.3.101")).to.equal(false);
      // A reserved address (a TCP session, an IP a profile names) is not held to that budget.
      const reserved = fast.tryLookup("10.0.3.102", true);
      expect(reserved).to.not.equal(null);
      await reserved;
    } finally {
      Date.now = realNow;
    }
  });

  it("WingBridge: a flood of new addresses costs at most 10 ARP lookups a second, and a resolved identity re-routes its own address only", async () => {
    const bridge = new WingBridge(new WingStateCache());
    const internals = bridgeInternals(bridge) as unknown as {
      macResolver: MacResolver;
      osc: { recheckRoutes(address?: string): void } | null;
      native: { recheckRoutes(address?: string): void } | null;
      identify(client: { address: string; userAgent?: string }): unknown;
    };
    let arpCalls = 0;
    internals.macResolver = new MacResolver(async (ip) => {
      arpCalls += 1;
      return ip === "10.0.4.1" ? "? (10.0.4.1) at aa:bb:cc:dd:ee:ff [ether] on eth0" : "";
    });
    await bridge.configure(bridgeSettingsFromConfig(WingConfigSchema.parse({ host: "10.0.0.1", bridgeProfiles: [profile("by-mac", { mac: "AA:BB:CC:DD:EE:FF" })] })));
    const rechecked: (string | undefined)[] = [];
    internals.osc = { recheckRoutes: (address) => rechecked.push(address) };
    internals.native = { recheckRoutes: (address) => rechecked.push(address) };
    for (let n = 1; n <= 200; n += 1) {
      internals.identify({ address: `10.0.4.${n}` });
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(arpCalls).to.be.at.most(10);
    // Each identity resolved re-routed the clients at its own address, OSC and native: never everyone.
    expect(rechecked).to.have.length(2 * arpCalls);
    expect(rechecked.every((address) => address !== undefined && /^10\.0\.4\.\d+$/.test(address))).to.equal(true);
    expect(rechecked).to.include("10.0.4.1");
    // An address not looked up yet is still being identified, and is looked up when budget allows.
    expect(internals.identify({ address: "10.0.4.200" })).to.equal(null);
    internals.osc = null;
    internals.native = null;
    await bridge.close();
  });

  it("WingBridge re-routes nobody when a lookup changes nothing it already answered", async () => {
    const bridge = new WingBridge(new WingStateCache());
    const internals = bridgeInternals(bridge) as unknown as {
      macResolver: MacResolver;
      osc: { recheckRoutes(address?: string): void } | null;
      identify(client: { address: string; userAgent?: string }): unknown;
    };
    internals.macResolver = new MacResolver(async () => "");
    // No profile needs a MAC: the identity is answered at once, MAC unknown.
    await bridge.configure(bridgeSettingsFromConfig(WingConfigSchema.parse({ host: "10.0.0.1", bridgeProfiles: [profile("by-ip", { ip: "10.0.0.9" })] })));
    const rechecked: (string | undefined)[] = [];
    internals.osc = { recheckRoutes: (address) => rechecked.push(address) };
    expect(internals.identify({ address: "10.0.5.1" })).to.deep.equal({ ip: "10.0.5.1", mac: null, model: null });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(rechecked).to.deep.equal([]);
    internals.osc = null;
    await bridge.close();
  });

  it("WingBridge re-routes an address when a lookup finds another MAC than it answered, and only then", async () => {
    const bridge = new WingBridge(new WingStateCache());
    const internals = bridgeInternals(bridge) as unknown as {
      macResolver: MacResolver;
      identities: LruMap<string, { identity: { ip: string; mac: string | null; model: string | null } | null; at: number; looking: boolean; since: number }>;
      osc: { recheckRoutes(address?: string): void } | null;
      identify(client: { address: string; userAgent?: string }): unknown;
    };
    let arp = "? (10.0.5.2) at aa:bb:cc:dd:ee:ff [ether] on eth0";
    internals.macResolver = new MacResolver(async () => arp);
    await bridge.configure(bridgeSettingsFromConfig(WingConfigSchema.parse({ host: "10.0.0.1", bridgeProfiles: [profile("by-mac", { mac: "AA:BB:CC:DD:EE:FF" })] })));
    const rechecked: (string | undefined)[] = [];
    internals.osc = { recheckRoutes: (address) => rechecked.push(address) };
    internals.identify({ address: "10.0.5.2", userAgent: "first" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(rechecked).to.deep.equal(["10.0.5.2"]);
    // Another app there is answered at once from what ARP found: its own lookup, finding the same, re-routes nobody.
    expect(internals.identify({ address: "10.0.5.2", userAgent: "second" })).to.deep.equal({ ip: "10.0.5.2", mac: "aa:bb:cc:dd:ee:ff", model: null });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(rechecked).to.deep.equal(["10.0.5.2"]);
    // A refresh finding another MAC there (another device took the IP) re-routes it.
    arp = "? (10.0.5.2) at 11:22:33:44:55:66 [ether] on eth0";
    const realNow = Date.now;
    Date.now = () => realNow() + 61_000;
    try {
      internals.identify({ address: "10.0.5.2", userAgent: "first" });
      await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      Date.now = realNow;
    }
    expect(rechecked).to.deep.equal(["10.0.5.2", "10.0.5.2"]);
    internals.osc = null;
    await bridge.close();
  });

  it("GroupedLruMap: at most so many entries per group and so many groups, least recently used dropped", () => {
    const map = new GroupedLruMap<string, number>(2, 2, (key) => key.split("|")[0] ?? "");
    map.set("a|1", 1).set("a|2", 2).set("a|3", 3);
    expect(map.has("a|1")).to.equal(false);
    expect(map.size).to.equal(2);
    map.set("b|1", 1);
    // has() does not make a group recent: "a" stays the least recently used and goes first.
    expect(map.has("a|2")).to.equal(true);
    map.set("c|1", 1);
    expect(map.has("a|2")).to.equal(false);
    expect(map.get("b|1")).to.equal(1);
    // A group emptied by delete() no longer counts against the group limit.
    expect(map.delete("b|1")).to.equal(true);
    expect(map.delete("b|1")).to.equal(false);
    map.set("d|1", 4);
    expect(map.get("c|1")).to.equal(1);
    expect(map.get("d|1")).to.equal(4);
    map.clear();
    expect(map.size).to.equal(0);
    expect(() => new GroupedLruMap(2, 0, () => "")).to.throw(RangeError);
  });

  it("LruMap keeps the most recently used entries within its limit", () => {
    const lru = new LruMap<string, number>(2);
    lru.set("a", 1).set("b", 2);
    expect(lru.get("a")).to.equal(1); // "a" is now the most recent
    lru.set("c", 3);
    expect(lru.has("b")).to.equal(false);
    expect(lru.get("a")).to.equal(1);
    expect(lru.get("c")).to.equal(3);
    lru.set("c", 4).set("d", 5);
    expect(lru.size).to.equal(2);
    expect(lru.has("a")).to.equal(false);
    expect(() => new LruMap(0)).to.throw(RangeError);
  });

  it("WingBridge keeps a bounded identity cache however many user agents a host sends", async () => {
    const bridge = new WingBridge(new WingStateCache());
    const internals = bridgeInternals(bridge) as unknown as {
      macResolver: MacResolver;
      identities: LruMap<string, unknown>;
      identify(client: { address: string; userAgent?: string }): unknown;
    };
    let arpCalls = 0;
    internals.macResolver = new MacResolver(async () => {
      arpCalls += 1;
      return "";
    });
    internals.identify({ address: "10.0.0.6", userAgent: "tablet" });
    for (let n = 0; n < IDENTITY_CACHE_LIMIT + 100; n += 1) {
      internals.identify({ address: "10.0.0.7", userAgent: `flood ${n}` });
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
    // A few user agents per address: the flood churns its own address's entries, never another's.
    expect(internals.identities.size).to.equal(IDENTITIES_PER_ADDRESS + 1);
    expect(internals.identities.has("10.0.0.6|tablet")).to.equal(true);
    expect(internals.identities.has(`10.0.0.7|flood ${IDENTITY_CACHE_LIMIT + 99}`)).to.equal(true);
    expect(arpCalls).to.equal(2);
    // Addresses are capped too, least recently used dropped.
    for (let n = 0; n < IDENTITY_CACHE_LIMIT + 10; n += 1) {
      internals.identities.set(`10.1.${Math.floor(n / 256)}.${n % 256}|`, { identity: null, at: 0, looking: false, since: 0 });
    }
    expect(internals.identities.size).to.equal(IDENTITY_CACHE_LIMIT);
    expect(internals.identities.has("10.0.0.6|tablet")).to.equal(false);
    await bridge.close();
  });

  it("WingBridge answers from the MAC ARP found for the address when a client's own entry was churned out", async () => {
    const bridge = new WingBridge(new WingStateCache());
    const internals = bridgeInternals(bridge) as unknown as {
      macResolver: MacResolver;
      identities: LruMap<string, unknown>;
      identify(client: { address: string; userAgent?: string }): unknown;
    };
    internals.macResolver = new MacResolver(async (ip) => (ip === "10.0.0.6" ? "? (10.0.0.6) at aa:bb:cc:dd:ee:ff [ether] on eth0" : ""));
    await bridge.configure(bridgeSettingsFromConfig(WingConfigSchema.parse({ host: "10.0.0.1", bridgeProfiles: [profile("by-mac", { mac: "AA:BB:CC:DD:EE:FF" })] })));
    const tablet = { address: "10.0.0.6", userAgent: "tablet" };
    internals.identify(tablet);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(bridge.decideRoute(tablet)).to.deep.include({ kind: "routed" });
    // Many user agents from the same address push the tablet's own entry out.
    for (let n = 0; n < 2 * IDENTITIES_PER_ADDRESS; n += 1) {
      internals.identify({ address: "10.0.0.6", userAgent: `other ${n}` });
    }
    expect(internals.identities.has("10.0.0.6|tablet")).to.equal(false);
    // Its writes are judged by its profile at once, not held as being identified (nor refused).
    expect(internals.identify(tablet)).to.deep.equal({ ip: "10.0.0.6", mac: "aa:bb:cc:dd:ee:ff", model: null });
    const route = bridge.decideRoute(tablet);
    expect(route.kind === "routed" ? route.policy : route).to.deep.equal({ kind: "profile", id: "by-mac" });
    // An address ARP never answered for has no such fallback.
    expect(internals.identify({ address: "10.0.0.8", userAgent: "x" })).to.equal(null);
    // Nor one ARP answered for longer ago than a pin lasts (an IP reused by another device).
    const realNow = Date.now;
    Date.now = () => realNow() + 5 * 60_000 + 1000;
    try {
      expect(internals.identify({ address: "10.0.0.6", userAgent: "yet another" })).to.equal(null);
    } finally {
      Date.now = realNow;
    }
    await bridge.close();
  });

  it("WingBridge routes by what ARP last found at an address for a minute only; it stays known by it for 5", async () => {
    const bridge = new WingBridge(new WingStateCache());
    const internals = bridgeInternals(bridge) as unknown as { macResolver: MacResolver; identify(client: { address: string; userAgent?: string }): unknown };
    let answers = true;
    // Once it stops answering, lookups never settle: what is answered meanwhile is what ARP found before.
    internals.macResolver = new MacResolver((ip) =>
      answers ? Promise.resolve(ip === "10.0.0.6" ? "? (10.0.0.6) at aa:bb:cc:dd:ee:ff [ether] on eth0" : "") : new Promise<string>(() => undefined),
    );
    await bridge.configure(bridgeSettingsFromConfig(WingConfigSchema.parse({ host: "10.0.0.1", bridgeProfiles: [profile("by-mac", { mac: "AA:BB:CC:DD:EE:FF" })] })));
    internals.identify({ address: "10.0.0.6", userAgent: "tablet" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    answers = false;
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + 50_000;
      expect(internals.identify({ address: "10.0.0.6", userAgent: "app 1" })).to.deep.equal({ ip: "10.0.0.6", mac: "aa:bb:cc:dd:ee:ff", model: null });
      Date.now = () => realNow() + 61_000;
      // A new client at that IP, a minute on: being identified, not routed by that MAC.
      expect(internals.identify({ address: "10.0.0.6", userAgent: "app 2" })).to.equal(null);
      expect(bridge.decideRoute({ address: "10.0.0.6", userAgent: "app 2" })).to.deep.equal({ kind: "routed", console: "A", policy: { kind: "pending" } });
      // Still known (the client caps never let it go for an unknown one) for 5 minutes.
      expect(bridge.isKnownDevice({ address: "10.0.0.6", userAgent: "app 3" })).to.equal(true);
    } finally {
      Date.now = realNow;
      await bridge.close();
    }
  });

  it("WingBridge drops the pins of other MACs at an address once ARP finds another MAC there", async () => {
    const bridge = new WingBridge(new WingStateCache());
    const internals = bridgeInternals(bridge) as unknown as { macResolver: MacResolver; identify(client: { address: string; userAgent?: string }): unknown };
    let mac = "aa:bb:cc:dd:ee:ff";
    internals.macResolver = new MacResolver(async (ip) => (ip === "10.0.0.6" ? `? (10.0.0.6) at ${mac} [ether] on eth0` : ""));
    await bridge.configure(bridgeSettingsFromConfig(WingConfigSchema.parse({ host: "10.0.0.1", bridgeProfiles: [profile("by-mac", { mac: "AA:BB:CC:DD:EE:FF" })] })));
    internals.identify({ address: "10.0.0.6", userAgent: "tablet" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(bridge.isKnownDevice({ address: "10.0.0.6", userAgent: "other" })).to.equal(true);
    // DHCP hands the IP to another device: the first lookup finding it there unpins the profile's MAC.
    mac = "11:22:33:44:55:66";
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + 61_000;
      internals.identify({ address: "10.0.0.6", userAgent: "newcomer" });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(bridge.isKnownDevice({ address: "10.0.0.6", userAgent: "newcomer" })).to.equal(false);
      expect(bridge.isKnownDevice({ address: "10.0.0.6", userAgent: "other" })).to.equal(false);
    } finally {
      Date.now = realNow;
      await bridge.close();
    }
  });

  it("WingBridge keeps a MAC ARP no longer finds at an address for 5 minutes after it last found it, no longer", async () => {
    const bridge = new WingBridge(new WingStateCache());
    const internals = bridgeInternals(bridge) as unknown as {
      macResolver: MacResolver;
      identify(client: { address: string; userAgent?: string }): { mac: string | null } | null;
      osc: { getClients(): { address: string }[]; recheckRoutes(address?: string): void } | null;
      recheckUnknownMacs(): void;
      macWarnings(): string[];
    };
    let arpHasIt = true;
    let lookups = 0;
    internals.macResolver = new MacResolver(async (ip) => {
      lookups += 1;
      return ip === "10.0.0.6" && arpHasIt ? "? (10.0.0.6) at aa:bb:cc:dd:ee:ff [ether] on eth0" : "";
    });
    await bridge.configure(bridgeSettingsFromConfig(WingConfigSchema.parse({ host: "10.0.0.1", bridgeProfiles: [profile("by-mac", { mac: "AA:BB:CC:DD:EE:FF" })] })));
    // An OSC app at that IP (forged datagrams, say, from a device that left): listed, and every datagram identified.
    const rechecked: (string | undefined)[] = [];
    internals.osc = { getClients: () => [{ address: "10.0.0.6" }], recheckRoutes: (address) => rechecked.push(address) };
    const realNow = Date.now;
    let offset = 0;
    Date.now = () => realNow() + offset;
    try {
      internals.identify({ address: "10.0.0.6" });
      await new Promise((resolve) => setTimeout(resolve, 10));
      arpHasIt = false;
      for (const minute of [1.5, 3, 4.5]) {
        offset = minute * 60_000;
        internals.recheckUnknownMacs();
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(internals.identify({ address: "10.0.0.6" })?.mac).to.equal("aa:bb:cc:dd:ee:ff");
      }
      offset = 5 * 60_000 + 1000;
      // Before anything is looked up again: not known by it any more, and being identified again
      // (never answered "no MAC" before ARP says so), looked up at once.
      expect(bridge.isKnownDevice({ address: "10.0.0.6" })).to.equal(false);
      const before = lookups;
      expect(internals.identify({ address: "10.0.0.6" })).to.equal(null);
      expect(lookups).to.equal(before + 1);
      await new Promise((resolve) => setTimeout(resolve, 10));
      // ARP answered none: no MAC, and the status says the profile's device is served as unknown.
      expect(internals.identify({ address: "10.0.0.6" })).to.deep.equal({ ip: "10.0.0.6", mac: null, model: null });
      expect(internals.macWarnings().join("\n")).to.match(/profile "by-mac".*aa:bb:cc:dd:ee:ff.*10\.0\.0\.6.*served as unknown/);
      // Back in the ARP table: known again, and its address re-routed (it was answered no MAC meanwhile).
      arpHasIt = true;
      offset = 5 * 60_000 + 2500;
      rechecked.length = 0;
      internals.identify({ address: "10.0.0.6" });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(rechecked).to.include("10.0.0.6");
      expect(bridge.isKnownDevice({ address: "10.0.0.6" })).to.equal(true);
      expect(internals.macWarnings().join("\n")).to.not.match(/served as unknown/);
    } finally {
      Date.now = realNow;
      internals.osc = null;
      await bridge.close();
    }
  });

  for (const [what, toB] of [
    ["an allow-list profile on console A", false],
    ["a profile routing to console B", true],
  ] as const) {
    it(`WingBridge: a device ${what}, keyed on MAC, back after 6 quiet minutes is identified again, never routed as "no MAC"`, async () => {
      const bridge = new WingBridge(new WingStateCache());
      const internals = bridgeInternals(bridge) as unknown as { macResolver: MacResolver };
      let lookups = 0;
      let answer = (): void => undefined;
      // ARP lists it all along; each lookup answers when the test says so.
      internals.macResolver = new MacResolver(async (ip) => {
        lookups += 1;
        await new Promise<void>((resolve) => (answer = () => resolve()));
        return `? (${ip}) at aa:bb:cc:dd:ee:ff [ether] on eth0`;
      });
      const mus = BridgeProfileSchema.parse({ id: "mus", name: "mus", match: { mac: "AA:BB:CC:DD:EE:FF" }, mode: "allow", ...(toB ? { console: "B" } : {}) });
      await bridge.configure(bridgeSettingsFromConfig(WingConfigSchema.parse({ host: "10.0.0.1", bridgeProfiles: [mus] })));
      const realNow = Date.now;
      let offset = 0;
      Date.now = () => realNow() + offset;
      const routed = { kind: "routed", console: toB ? "B" : "A", policy: { kind: "profile", id: "mus" } };
      try {
        // An OSC app, then a native tablet (a user agent) at another address, 20 minutes later.
        for (const [base, client] of [
          [0, { address: "10.0.0.6" }],
          [20 * 60_000, { address: "10.0.0.7", userAgent: "WING-Q (SM-X700)" }],
        ] as const) {
          offset = base;
          bridge.decideRoute(client);
          answer();
          await new Promise((resolve) => setTimeout(resolve, 10));
          expect(bridge.decideRoute(client)).to.deep.equal(routed);
          // Quiet for 6 minutes (nothing listed it meanwhile): looked up again, held meanwhile, never
          // routed nor judged as a device with no MAC (the global safes, or refused for B).
          offset = base + 6 * 60_000;
          const before = lookups;
          expect(bridge.decideRoute(client)).to.deep.equal(toB ? { kind: "identifying" } : { kind: "routed", console: "A", policy: { kind: "pending" } });
          expect(lookups).to.equal(before + 1);
          // The hold counts from now, not from when it was first seen.
          offset = base + 6 * 60_000 + 4000;
          expect(bridge.decideRoute(client).kind).to.not.equal("refused");
          answer();
          await new Promise((resolve) => setTimeout(resolve, 10));
          expect(bridge.decideRoute(client)).to.deep.equal(routed);
        }
      } finally {
        Date.now = realNow;
        answer();
        await bridge.close();
      }
    });
  }

  describe("WingBridge on a clock of its own (identity ages only, whatever the wall or monotonic clock reads)", () => {
    let now = 10;
    const tick = () => new Promise((resolve) => setTimeout(resolve, 10));
    const setup = async (arp: () => string) => {
      now = 10;
      const bridge = new WingBridge(new WingStateCache(), () => now);
      const internals = bridgeInternals(bridge) as unknown as {
        macResolver: MacResolver;
        identities: LruMap<string, unknown>;
        identify(client: { address: string; userAgent?: string }): unknown;
        macWarnings(): string[];
      };
      internals.macResolver = new MacResolver(async () => arp());
      await bridge.configure(bridgeSettingsFromConfig(WingConfigSchema.parse({ host: "10.0.0.1", bridgeProfiles: [profile("foh", { mac: "AA:BB:CC:DD:EE:FF" })] })));
      return { bridge, internals };
    };

    it("a client never answered (the lookup caps refused it) is looked up again at once, the clock just started", async () => {
      const { bridge, internals } = await setup(() => "? (10.0.0.6) at aa:bb:cc:dd:ee:ff [ether] on eth0");
      const resolver = internals.macResolver;
      const tryLookup = resolver.tryLookup.bind(resolver);
      let asked = 0;
      resolver.tryLookup = (ip, reserved) => (asked++ === 0 ? null : tryLookup(ip, reserved));
      internals.identify({ address: "10.0.0.6" });
      expect(asked).to.equal(1);
      now = 20;
      internals.identify({ address: "10.0.0.6" });
      expect(asked, "due at once: never answered").to.equal(2);
      await tick();
      expect(bridge.isKnownDevice({ address: "10.0.0.6" })).to.equal(true);
      await bridge.close();
    });

    it("a profile's MAC pinned to an IP lasts 5 minutes on that clock", async () => {
      const { bridge, internals } = await setup(() => "? (10.0.0.6) at aa:bb:cc:dd:ee:ff [ether] on eth0");
      internals.identify({ address: "10.0.0.6" });
      await tick();
      // Nothing else holds it: another user agent there, a resolver that never found it.
      internals.macResolver = new MacResolver(async () => "");
      const other = { address: "10.0.0.6", userAgent: "other" };
      now = 10 + 5 * 60_000;
      expect(bridge.isKnownDevice(other), "pinned").to.equal(true);
      now = 10 + 5 * 60_000 + 1;
      expect(bridge.isKnownDevice(other), "5 minutes on").to.equal(false);
      await bridge.close();
    });

    it("a profile's MAC lost at an IP is warned of for 5 minutes on that clock", async () => {
      const { bridge, internals } = await setup(() => "");
      internals.identities.set("10.0.0.6|", { identity: { ip: "10.0.0.6", mac: "aa:bb:cc:dd:ee:ff", model: null }, at: now, looking: false, since: now, macFoundAt: now - 6 * 60_000 });
      internals.identify({ address: "10.0.0.6" });
      await tick();
      now = 10 + 5 * 60_000;
      expect(internals.macWarnings().join("\n")).to.match(/"foh"'s MAC aa:bb:cc:dd:ee:ff .* at 10\.0\.0\.6 /);
      now = 10 + 5 * 60_000 + 1;
      expect(internals.macWarnings().join("\n")).to.not.match(/aa:bb:cc:dd:ee:ff/);
      await bridge.close();
    });
  });

  it("WingBridge warns of a profile's MAC no longer in the ARP table where a client was known by it, until ARP finds it or for 5 minutes", async () => {
    const bridge = new WingBridge(new WingStateCache());
    const internals = bridgeInternals(bridge) as unknown as {
      macResolver: MacResolver;
      identities: LruMap<string, unknown>;
      identify(client: { address: string }): unknown;
      macWarnings(): string[];
    };
    const arp = new Map<string, string>();
    internals.macResolver = new MacResolver(async (ip) => (arp.has(ip) ? `? (${ip}) at ${arp.get(ip)} [ether] on eth0` : ""));
    const profiles = [profile("foh", { mac: "AA:BB:CC:DD:EE:FF" }), profile("mon", { mac: "11:22:33:44:55:66" })];
    await bridge.configure(bridgeSettingsFromConfig(WingConfigSchema.parse({ host: "10.0.0.1", bridgeProfiles: profiles })));
    const realNow = Date.now;
    let offset = 0;
    Date.now = () => realNow() + offset;
    const lost = (): string => internals.macWarnings().join("\n");
    /** A client at `ip` known by `mac` until it aged; ARP then finds what `arp` holds. */
    const lose = async (ip: string, mac: string): Promise<void> => {
      internals.identities.set(`${ip}|`, { identity: { ip, mac, model: null }, at: Number.NEGATIVE_INFINITY, looking: false, since: Number.NEGATIVE_INFINITY, macFoundAt: clock() - 6 * 60_000 });
      internals.identify({ address: ip });
      await new Promise((resolve) => setTimeout(resolve, 10));
    };
    try {
      await lose("10.0.0.6", "aa:bb:cc:dd:ee:ff");
      expect(lost()).to.match(/profile "foh"'s MAC aa:bb:cc:dd:ee:ff .* at 10\.0\.0\.6 /);
      // Not a profile's MAC: nothing to say.
      await lose("10.0.0.8", "99:99:99:99:99:99");
      expect(lost()).to.not.match(/99:99/);
      // Found again elsewhere (it moved): no longer lost.
      arp.set("10.0.0.9", "aa:bb:cc:dd:ee:ff");
      internals.identify({ address: "10.0.0.9" });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(lost()).to.equal("");
      // Another MAC found where it was lost (DHCP gave the IP to another device): no longer said there.
      offset = 1000;
      await lose("10.0.0.6", "11:22:33:44:55:66");
      expect(lost()).to.match(/"mon"/);
      arp.set("10.0.0.6", "02:00:00:00:00:01");
      offset = 2500;
      internals.identities.clear();
      internals.identify({ address: "10.0.0.6" });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(lost()).to.equal("");
      // Said for 5 minutes after ARP last answered none there.
      arp.clear();
      offset = 4000;
      await lose("10.0.0.7", "11:22:33:44:55:66");
      offset = 4000 + 5 * 60_000 - 1000;
      expect(lost()).to.match(/"mon"/);
      offset = 4000 + 5 * 60_000 + 1000;
      expect(lost()).to.equal("");
      offset = 4000;
      // A profile removed: its MAC is no longer said lost.
      await lose("10.0.0.7", "11:22:33:44:55:66");
      expect(lost()).to.match(/"mon"/);
      await bridge.configure(bridgeSettingsFromConfig(WingConfigSchema.parse({ host: "10.0.0.1", bridgeProfiles: [profiles[0]] })));
      expect(lost()).to.equal("");
    } finally {
      Date.now = realNow;
      await bridge.close();
    }
  });

  it("WingBridge keeps warning of a profile's MAC lost for as long as ARP keeps answering none there, and when a lookup straddling the 5 minutes answers none", async () => {
    const bridge = new WingBridge(new WingStateCache());
    const internals = bridgeInternals(bridge) as unknown as { macResolver: MacResolver; identify(client: { address: string }): unknown; macWarnings(): string[] };
    let present = true;
    let slow = false;
    let answer = (): void => undefined;
    internals.macResolver = new MacResolver(async (ip) => {
      if (slow) {
        await new Promise<void>((resolve) => (answer = resolve));
      }
      return present ? `? (${ip}) at aa:bb:cc:dd:ee:ff [ether] on eth0` : "";
    });
    await bridge.configure(bridgeSettingsFromConfig(WingConfigSchema.parse({ host: "10.0.0.1", bridgeProfiles: [profile("foh", { mac: "AA:BB:CC:DD:EE:FF" })] })));
    const realNow = Date.now;
    let offset = 0;
    Date.now = () => realNow() + offset;
    const tick = () => new Promise((resolve) => setTimeout(resolve, 10));
    try {
      // S1: found, then gone from ARP for 16 minutes, asked every 20 s.
      internals.identify({ address: "10.0.0.6" });
      await tick();
      present = false;
      const states: string[] = [];
      for (let s = 20; s <= 16 * 60; s += 20) {
        offset = s * 1000;
        internals.identify({ address: "10.0.0.6" });
        await tick();
        if (s > 5 * 60 + 20) {
          states.push(internals.macWarnings().some((w) => /"foh"/.test(w)) ? "warned" : `silent at ${s} s`);
        }
      }
      expect(states.filter((state) => state !== "warned")).to.deep.equal([]);
      // Another device found there (DHCP gave the IP away), then none: the profile's MAC is not said lost there any more.
      offset += 2000;
      internals.macResolver = new MacResolver(async (ip) => (ip === "10.0.0.6" ? `? (${ip}) at 02:00:00:00:00:01 [ether] on eth0` : ""));
      internals.identify({ address: "10.0.0.6" });
      await tick();
      expect(internals.macWarnings().join("\n")).to.not.match(/"foh"/);
      internals.macResolver = new MacResolver(async () => "");
      offset += 70_000;
      internals.identify({ address: "10.0.0.6" });
      await tick();
      expect(internals.macWarnings().join("\n")).to.not.match(/"foh"/);
      internals.macResolver = new MacResolver(async (ip) => {
        if (slow) {
          await new Promise<void>((resolve) => (answer = resolve));
        }
        return present ? `? (${ip}) at aa:bb:cc:dd:ee:ff [ether] on eth0` : "";
      });
      // S2: a lookup started before the MAC aged answers none after: warned too.
      present = true;
      offset += 2000;
      internals.identify({ address: "10.0.0.7" });
      await tick();
      const foundAt = offset;
      present = false;
      slow = true;
      offset = foundAt + 5 * 60_000 - 500;
      internals.identify({ address: "10.0.0.7" });
      await tick();
      offset = foundAt + 5 * 60_000 + 500;
      answer();
      await tick();
      expect(internals.macWarnings().join("\n")).to.match(/"foh"'s MAC aa:bb:cc:dd:ee:ff .* at 10\.0\.0\.7 /);
    } finally {
      Date.now = realNow;
      await bridge.close();
    }
  });

  it("WingBridge knows a device only from a profile naming its IP or MAC, never from a model alone", async () => {
    const bridge = new WingBridge(new WingStateCache());
    const internals = bridgeInternals(bridge) as unknown as {
      identities: LruMap<string, { identity: { ip: string; mac: string | null; model: string | null } | null; at: number; looking: boolean; since: number; macFoundAt: number }>;
    };
    await bridge.configure(
      bridgeSettingsFromConfig(
        WingConfigSchema.parse({
          host: "10.0.0.1",
          bridgeProfiles: [profile("by-ip", { ip: "10.0.0.9" }), profile("by-mac", { mac: "aa:bb:cc:dd:ee:ff" }), profile("by-model", { model: "SM-X700" })],
        }),
      ),
    );
    const ua = "Mozilla/5.0 (Linux; Android 16; SM-X700 Build/BP2A; wv)";
    expect(bridge.isKnownDevice({ address: "10.0.0.9" })).to.equal(true);
    expect(bridge.isKnownDevice({ address: "10.0.0.5", userAgent: ua })).to.equal(false);
    // A MAC counts once it is known for that client.
    expect(bridge.isKnownDevice({ address: "10.0.0.6" })).to.equal(false);
    internals.identities.set("10.0.0.6|", { identity: { ip: "10.0.0.6", mac: "aa:bb:cc:dd:ee:ff", model: null }, at: clock(), looking: false, since: clock(), macFoundAt: clock() });
    expect(bridge.isKnownDevice({ address: "10.0.0.6" })).to.equal(true);
    await bridge.close();
  });

  it("crowdVictim: from the address holding the most (the newcomer counted), least recently active there, never a smaller one", () => {
    type C = { a: string; t: number; known?: boolean };
    const of = { address: (c: C) => c.a, lastActive: (c: C) => c.t, eligible: (c: C) => !c.known };
    const crowd: C[] = [
      { a: "x", t: 5 },
      { a: "y", t: 1 },
      { a: "y", t: 9 },
      { a: "y", t: 3 },
      { a: "z", t: 2 },
      { a: "z", t: 0 },
    ];
    // y holds 3: its least recently active goes, though x and z hold older ones.
    expect(crowdVictim(crowd, "w", of)).to.equal(crowd[1]);
    // A newcomer from z (3 with it) ties with y: z pays for its own newcomer, never y.
    expect(crowdVictim(crowd, "z", of)).to.equal(crowd[5]);
    expect(crowdVictim(crowd.map((c) => (c.a === "z" ? { ...c, t: c.t + 100 } : c)), "z", of)).to.deep.equal({ a: "z", t: 100 });
    // From y (4 with it): y alone may pay.
    expect(crowdVictim(crowd, "y", of)).to.equal(crowd[1]);
    // y's are known and may not go; z and x hold fewer than a newcomer from y would: none.
    const knownY = crowd.map((c) => (c.a === "y" ? { ...c, known: true } : c));
    expect(crowdVictim(knownY, "y", of)).to.equal(null);
    // ... but from anywhere else, z (2) is the most crowded that may pay.
    expect(crowdVictim(knownY, "w", of)).to.deep.equal({ a: "z", t: 0 });
    // Everyone alone, the newcomer too: nobody is let go for it (it is refused).
    expect(crowdVictim([{ a: "p", t: 4 }, { a: "q", t: 2 }], "r", of)).to.equal(null);
    // ... unless it comes from an address that already holds one: that one goes.
    expect(crowdVictim([{ a: "p", t: 4 }, { a: "q", t: 2 }], "p", of)).to.deep.equal({ a: "p", t: 4 });
    expect(crowdVictim([], "r", of)).to.equal(null);
    // breakTies (a profiled newcomer): the most crowded address pays, a tie or a smaller one included.
    const singles = [
      { a: "p", t: 4 },
      { a: "q", t: 2 },
    ];
    expect(crowdVictim(singles, "r", { ...of, breakTies: true })).to.deep.equal({ a: "q", t: 2 });
    expect(crowdVictim([...singles, { a: "r", t: 0, known: true }, { a: "r", t: 1, known: true }], "r", { ...of, breakTies: true })).to.deep.equal({ a: "q", t: 2 });
    expect(crowdVictim([{ a: "p", t: 4 }, { a: "q", t: 2 }, { a: "p", t: 9 }], "r", { ...of, breakTies: true })).to.deep.equal({ a: "p", t: 4 });
  });

  it("WingBridge keeps knowing a device by its profile's MAC however many user agents churn the identity cache", async () => {
    const bridge = new WingBridge(new WingStateCache());
    const internals = bridgeInternals(bridge) as unknown as {
      macResolver: MacResolver;
      identities: LruMap<string, unknown>;
      identify(client: { address: string; userAgent?: string }): unknown;
    };
    internals.macResolver = new MacResolver(async (ip) => (ip === "10.0.0.6" ? "? (10.0.0.6) at aa:bb:cc:dd:ee:ff [ether] on eth0" : ""));
    await bridge.configure(bridgeSettingsFromConfig(WingConfigSchema.parse({ host: "10.0.0.1", bridgeProfiles: [profile("by-mac", { mac: "AA:BB:CC:DD:EE:FF" })] })));
    internals.identify({ address: "10.0.0.6" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(bridge.isKnownDevice({ address: "10.0.0.6" })).to.equal(true);
    for (let n = 0; n < IDENTITY_CACHE_LIMIT + 44; n += 1) {
      internals.identify({ address: "10.0.0.7", userAgent: `churn ${n}` });
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
    // Another address's user agents never push its entry out.
    expect(internals.identities.has("10.0.0.6|")).to.equal(true);
    expect(bridge.isKnownDevice({ address: "10.0.0.6" })).to.equal(true);
    expect(bridge.isKnownDevice({ address: "10.0.0.6", userAgent: "another app on it" })).to.equal(true);
    expect(bridge.isKnownDevice({ address: "10.0.0.7" })).to.equal(false);
    await bridge.close();
  });

  it("WingBridge forgets a profile's MAC pinned to an IP 5 minutes after it was last seen there", async () => {
    const bridge = new WingBridge(new WingStateCache());
    const internals = bridgeInternals(bridge) as unknown as {
      macResolver: MacResolver;
      identities: LruMap<string, unknown>;
      identify(client: { address: string; userAgent?: string }): unknown;
    };
    let arpHasIt = true;
    internals.macResolver = new MacResolver(async (ip) => (ip === "10.0.0.6" && arpHasIt ? "? (10.0.0.6) at aa:bb:cc:dd:ee:ff [ether] on eth0" : ""));
    await bridge.configure(bridgeSettingsFromConfig(WingConfigSchema.parse({ host: "10.0.0.1", bridgeProfiles: [profile("by-mac", { mac: "AA:BB:CC:DD:EE:FF" })] })));
    const realNow = Date.now;
    let offset = 0;
    Date.now = () => realNow() + offset;
    try {
      internals.identify({ address: "10.0.0.6", userAgent: "app" });
      await new Promise((resolve) => setTimeout(resolve, 10));
      // Only the pin knows it now (the user agent's cache entry is gone).
      internals.identities.clear();
      expect(bridge.isKnownDevice({ address: "10.0.0.6" })).to.equal(true);
      // Seen there again at 4 minutes: the 5 minutes count from then.
      offset = 4 * 60_000;
      internals.identify({ address: "10.0.0.6", userAgent: "app" });
      await new Promise((resolve) => setTimeout(resolve, 10));
      internals.identities.clear();
      offset = 8 * 60_000;
      expect(bridge.isKnownDevice({ address: "10.0.0.6" })).to.equal(true);
      // ARP no longer has it: what identify still answers there (the MAC kept since ARP found it at 4
      // minutes) renews nothing: forgotten 5 minutes after ARP last found it.
      arpHasIt = false;
      internals.identities.set("10.0.0.6|app", { identity: { ip: "10.0.0.6", mac: "aa:bb:cc:dd:ee:ff", model: null }, at: Number.NEGATIVE_INFINITY, looking: false, since: Number.NEGATIVE_INFINITY, macFoundAt: clock() - 4 * 60_000 });
      expect(internals.identify({ address: "10.0.0.6", userAgent: "app" })).to.deep.include({ mac: "aa:bb:cc:dd:ee:ff" });
      await new Promise((resolve) => setTimeout(resolve, 10));
      internals.identities.clear();
      // A lookup finding nothing there unpins nothing (the pin alone knows it, the resolver's cache churned).
      const resolver = internals.macResolver;
      internals.macResolver = new MacResolver(async () => "");
      expect(bridge.isKnownDevice({ address: "10.0.0.6" })).to.equal(true);
      internals.macResolver = resolver;
      offset = 9 * 60_000 + 1;
      expect(bridge.isKnownDevice({ address: "10.0.0.6" })).to.equal(false);
      // ... and an answer for another address never pins it there.
      internals.identities.set("10.0.0.9|app", { identity: { ip: "10.0.0.9", mac: "aa:bb:cc:dd:ee:ff", model: null }, at: clock(), looking: false, since: Number.NEGATIVE_INFINITY, macFoundAt: clock() });
      internals.identify({ address: "10.0.0.9", userAgent: "app" });
      internals.identities.clear();
      expect(bridge.isKnownDevice({ address: "10.0.0.9", userAgent: "other" })).to.equal(false);
    } finally {
      Date.now = realNow;
      await bridge.close();
    }
  });

  it("WingBridge knows a device by what ARP found at its address when its own entry is gone, a profile added since included", async () => {
    const bridge = new WingBridge(new WingStateCache());
    const internals = bridgeInternals(bridge) as unknown as {
      macResolver: MacResolver;
      identities: LruMap<string, unknown>;
      identify(client: { address: string; userAgent?: string }): unknown;
    };
    internals.macResolver = new MacResolver(async (ip) => (ip === "10.0.0.6" ? "? (10.0.0.6) at aa:bb:cc:dd:ee:ff [ether] on eth0" : ""));
    await bridge.configure(bridgeSettingsFromConfig(WingConfigSchema.parse({ host: "10.0.0.1", bridgeProfiles: [profile("by-ip", { ip: "10.0.0.9" })] })));
    internals.identify({ address: "10.0.0.6", userAgent: "tablet" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    // The MAC's profile comes after it was looked up (nothing pinned it), and its entry is gone.
    await bridge.configure(bridgeSettingsFromConfig(WingConfigSchema.parse({ host: "10.0.0.1", bridgeProfiles: [profile("by-mac", { mac: "AA:BB:CC:DD:EE:FF" })] })));
    internals.identities.clear();
    expect(bridge.isKnownDevice({ address: "10.0.0.6", userAgent: "tablet" })).to.equal(true);
    expect(bridge.isKnownDevice({ address: "10.0.0.7", userAgent: "tablet" })).to.equal(false);
    // For as long as a pin would last (not only the minute it is routed by).
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + 4 * 60_000;
      expect(bridge.isKnownDevice({ address: "10.0.0.6", userAgent: "tablet" })).to.equal(true);
      Date.now = () => realNow() + 5 * 60_000 + 1000;
      expect(bridge.isKnownDevice({ address: "10.0.0.6", userAgent: "tablet" })).to.equal(false);
    } finally {
      Date.now = realNow;
    }
    await bridge.close();
  });

  it("WingBridge keeps a profile's MAC pinned for a connected device that stays idle while ARP finds it (the MAC recheck)", async () => {
    const bridge = new WingBridge(new WingStateCache());
    const internals = bridgeInternals(bridge) as unknown as {
      macResolver: MacResolver;
      identities: LruMap<string, unknown>;
      osc: { getClients(): { address: string }[]; recheckRoutes(address?: string): void } | null;
      identify(client: { address: string; userAgent?: string }): unknown;
      recheckUnknownMacs(): void;
    };
    let arpHasIt = true;
    internals.macResolver = new MacResolver(async (ip) => (ip === "10.0.0.6" && arpHasIt ? "? (10.0.0.6) at aa:bb:cc:dd:ee:ff [ether] on eth0" : ""));
    await bridge.configure(bridgeSettingsFromConfig(WingConfigSchema.parse({ host: "10.0.0.1", bridgeProfiles: [profile("by-mac", { mac: "AA:BB:CC:DD:EE:FF" })] })));
    const realNow = Date.now;
    let offset = 0;
    Date.now = () => realNow() + offset;
    try {
      internals.identify({ address: "10.0.0.6" });
      await new Promise((resolve) => setTimeout(resolve, 10));
      internals.osc = { getClients: () => [{ address: "10.0.0.6" }], recheckRoutes: () => undefined };
      // Connected and silent: every recheck a minute on looks it up again, and ARP finding it renews the pin.
      for (const minute of [4, 8, 12]) {
        offset = minute * 60_000;
        internals.recheckUnknownMacs();
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      arpHasIt = false;
      offset = 16 * 60_000;
      expect(bridge.isKnownDevice({ address: "10.0.0.6", userAgent: "another app on it" })).to.equal(true);
      // Gone (not connected): it lapses 5 minutes after ARP last found it, whatever answers that MAC at another address.
      internals.osc = { getClients: () => [], recheckRoutes: () => undefined };
      internals.recheckUnknownMacs();
      offset = 16.5 * 60_000;
      internals.identities.set("10.0.0.9|", { identity: { ip: "10.0.0.9", mac: "aa:bb:cc:dd:ee:ff", model: null }, at: clock(), looking: false, since: Number.NEGATIVE_INFINITY, macFoundAt: clock() });
      internals.identify({ address: "10.0.0.9" });
      offset = 17 * 60_000 + 1;
      expect(bridge.isKnownDevice({ address: "10.0.0.6", userAgent: "another app on it" })).to.equal(false);
    } finally {
      Date.now = realNow;
      internals.osc = null;
      await bridge.close();
    }
  });

  it("WingBridge's MAC recheck looks every silent unknown client up in turn, however many wait: none starves", async () => {
    const bridge = new WingBridge(new WingStateCache());
    const internals = bridgeInternals(bridge) as unknown as {
      macResolver: MacResolver;
      osc: { getClients(): { address: string }[]; recheckRoutes(address?: string): void } | null;
      identify(client: { address: string; userAgent?: string }): unknown;
      recheckUnknownMacs(): void;
    };
    const looked: string[] = [];
    internals.macResolver = new MacResolver(async (ip) => {
      looked.push(ip);
      return ip === "10.0.6.99" ? "? (10.0.6.99) at aa:bb:cc:dd:ee:ff [ether] on eth0" : "";
    });
    await bridge.configure(bridgeSettingsFromConfig(WingConfigSchema.parse({ host: "10.0.0.1", bridgeProfiles: [profile("by-mac", { mac: "AA:BB:CC:DD:EE:FF" })] })));
    // 12 OSC apps ARP never finds (silent, listed first), then the one a profile names.
    const clients = [...Array.from({ length: 12 }, (_, n) => `10.0.6.${n + 1}`), "10.0.6.99"].map((address) => ({ address }));
    internals.osc = { getClients: () => clients, recheckRoutes: () => undefined };
    const realNow = Date.now;
    let offset = 0;
    Date.now = () => realNow() + offset;
    try {
      // 4 lookups a round at most: 13 clients take 4 rounds, the longest waiting first.
      for (let round = 0; round < 4; round += 1) {
        offset = round * 1100;
        internals.recheckUnknownMacs();
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(new Set(looked).size).to.equal(13);
      expect(internals.identify({ address: "10.0.6.99" })).to.deep.equal({ ip: "10.0.6.99", mac: "aa:bb:cc:dd:ee:ff", model: null });
    } finally {
      Date.now = realNow;
      internals.osc = null;
      await bridge.close();
    }
  });

  it("WingBridge holds a client the lookup caps keep refusing only as long as any other, then refuses it", async () => {
    const bridge = new WingBridge(new WingStateCache());
    const internals = bridgeInternals(bridge) as unknown as { macResolver: MacResolver; identify(client: { address: string; userAgent?: string }): unknown };
    // Lookups that never answer hold all 4 slots.
    internals.macResolver = new MacResolver(() => new Promise<string>(() => undefined));
    const toB = BridgeProfileSchema.parse({ id: "mon", name: "mon", match: { mac: "AA:BB:CC:DD:EE:FF" }, mode: "allow", console: "B" });
    await bridge.configure(bridgeSettingsFromConfig(WingConfigSchema.parse({ host: "10.0.0.1", bridgeProfiles: [toB] })));
    for (let n = 1; n <= 4; n += 1) {
      internals.identify({ address: `10.0.7.${n}` });
    }
    const target = { address: "10.0.7.99" };
    expect(bridge.decideRoute(target)).to.deep.equal({ kind: "identifying" });
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + 4000;
      expect(bridge.decideRoute(target)).to.deep.equal({ kind: "identifying" });
      Date.now = () => realNow() + 6000;
      const route = bridge.decideRoute(target);
      expect(route.kind).to.equal("refused");
      expect(route.kind === "refused" ? route.reason : "").to.match(/^MAC address not looked up yet .*refused rather than served by the default console$/);
      expect(route.kind === "refused" ? route.refusal : null).to.deep.equal({ code: "mac_not_looked_up" });
    } finally {
      Date.now = realNow;
      await bridge.close();
    }
  });

  it("WingBridge's MAC recheck keeps lookups in reserve for tablets holding a native session and addresses a profile names", async () => {
    const bridge = new WingBridge(new WingStateCache());
    const internals = bridgeInternals(bridge) as unknown as {
      macResolver: MacResolver;
      osc: { getClients(): { address: string }[]; recheckRoutes(address?: string): void } | null;
      native: { getStatus(): { sessions: { address: string; userAgent: string | null }[] }; recheckRoutes(address?: string): void } | null;
      recheckUnknownMacs(): void;
    };
    const looked: string[] = [];
    internals.macResolver = new MacResolver((ip) => {
      looked.push(ip);
      return new Promise<string>(() => undefined);
    });
    await bridge.configure(
      bridgeSettingsFromConfig(
        WingConfigSchema.parse({ host: "10.0.0.1", bridgeProfiles: [profile("by-mac", { mac: "AA:BB:CC:DD:EE:FF" }), profile("both", { ip: "10.0.8.50", mac: "11:22:33:44:55:66" })] }),
      ),
    );
    // A crowd of OSC addresses (forged, say) holds every ordinary slot, its lookups never answering.
    internals.osc = { getClients: () => [...Array.from({ length: 8 }, (_, n) => ({ address: `10.0.8.${n + 1}` })), { address: "10.0.8.50" }], recheckRoutes: () => undefined };
    internals.native = { getStatus: () => ({ sessions: [{ address: "10.0.8.60:5000", userAgent: null }, { address: "10.0.8.61:5001", userAgent: null }, { address: "10.0.8.62:5002", userAgent: null }] }), recheckRoutes: () => undefined };
    try {
      internals.recheckUnknownMacs();
      expect(looked.slice(0, 4)).to.deep.equal(["10.0.8.1", "10.0.8.2", "10.0.8.3", "10.0.8.4"]);
      // Two more for the address a profile names and the first native tablet; no more than that.
      expect(looked.slice(4)).to.deep.equal(["10.0.8.50", "10.0.8.60"]);
    } finally {
      internals.osc = null;
      internals.native = null;
      await bridge.close();
    }
  });

  it("WingBridge hands isKnownDevice to both transports' client caps", async () => {
    const bridge = new WingBridge(new WingStateCache());
    try {
      const base = bridgeSettingsFromConfig(WingConfigSchema.parse({ host: "127.0.0.1", bridgeProfiles: [profile("by-ip", { ip: "127.0.0.9" })] }));
      await bridge.configure({ ...base, enabled: true, osc: true, native: true, oscPort: 0, nativePort: 0, bindAddress: "127.0.0.1" });
      const internals = bridgeInternals(bridge) as unknown as {
        osc: { opts: { isKnown?: (c: { address: string }) => boolean } } | null;
        native: { opts: { safety: { isKnown?: (c: { address: string; port: number; userAgent?: string }) => boolean } } } | null;
      };
      expect(internals.osc?.opts.isKnown?.({ address: "127.0.0.9" })).to.equal(true);
      expect(internals.osc?.opts.isKnown?.({ address: "127.0.0.8" })).to.equal(false);
      expect(internals.native?.opts.safety.isKnown?.({ address: "127.0.0.9", port: 5000 })).to.equal(true);
      expect(internals.native?.opts.safety.isKnown?.({ address: "127.0.0.8", port: 5000 })).to.equal(false);
    } finally {
      await bridge.close();
    }
  });

  it("prefers the most specific matching profile; one with no criterion is everyone's default", () => {
    const profiles = [profile("everyone", {}), profile("tabs", { model: "SM-X700" }), profile("paul", { model: "SM-X700", ip: "10.0.0.9" })];
    expect(matchProfile(profiles, { ip: "10.0.0.9", mac: null, model: "SM-X700" })?.id).to.equal("paul");
    expect(matchProfile(profiles, { ip: "10.0.0.5", mac: null, model: "SM-X700" })?.id).to.equal("tabs");
    expect(matchProfile(profiles, { ip: "10.0.0.5", mac: null, model: null })?.id).to.equal("everyone");
    expect(matchProfile(profiles.slice(1), { ip: "10.0.0.5", mac: null, model: null })).to.equal(null);
  });

  it("matches a profile on every criterion it gives, and never on one the client lacks", () => {
    const profiles = [profile("by-mac", { mac: "01:02:03:04:05:06" }), profile("by-model-ip", { model: "sm-x700", ip: "10.0.0.9" }), profile("by-ip", { ip: "10.0.0.9" })];
    expect(matchProfile(profiles, { ip: "10.0.0.1", mac: "01:02:03:04:05:06", model: null })?.id).to.equal("by-mac");
    expect(matchProfile(profiles, { ip: "10.0.0.9", mac: null, model: "SM-X700" })?.id).to.equal("by-model-ip");
    expect(matchProfile(profiles, { ip: "10.0.0.9", mac: null, model: null })?.id).to.equal("by-ip");
    expect(matchProfile(profiles, { ip: "10.0.0.7", mac: null, model: "SM-X700" })).to.equal(null);
  });
});
