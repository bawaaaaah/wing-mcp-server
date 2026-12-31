// BridgeConsoleSide: one console's side of the bridge on its own, behind a fake bridge (its host)
// and a fake OSC client: attaching, reading the safe strips' patches and the mix strips' FX, the
// retries while some patch is unknown, and the policies built from what was read.

import { expect } from "chai";
import type { TimerSet } from "../../../src/core/timer-set.js";
import { EventEmitter } from "node:events";
import { BridgeConsoleSide, oscReachability, type BridgeSideClient, type BridgeSideHost, type ConsolePush, type InsertPush, type InsertStrip, type SideRuleSettings } from "../../../src/plugins/wing/wing-bridge-side.js";
import { BridgeProfileSchema, emptyBridgeSafes, type BridgeConsole } from "../../../src/plugins/wing/wing-config.js";
import type { WingBranchResult, WingGetResult, WingParamChange, WingSubscriptionHandle } from "../../../src/plugins/wing/wing-osc-client.js";
import { WingQueueWaitTimeoutError, WingRequestDroppedError } from "../../../src/plugins/wing/wing-errors.js";
import { WingStateCache } from "../../../src/plugins/wing/wing-state-cache.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

class FakeSubscription extends EventEmitter implements WingSubscriptionHandle {
  closed = false;
  renewals = 0;
  close(): void {
    this.closed = true;
  }
  renew(): void {
    this.renewals += 1;
  }
}

class FakeClient extends EventEmitter implements BridgeSideClient {
  readonly reads: string[] = [];
  readonly subscriptions: FakeSubscription[] = [];
  failSubscribe = false;
  constructor(private readonly answer: (path: string) => WingGetResult | WingBranchResult | Error) {
    super();
  }
  async get(path: string, { onSent }: { onSent?: () => void } = {}): Promise<WingGetResult | WingBranchResult> {
    onSent?.();
    this.reads.push(path);
    const result = this.answer(path);
    if (result instanceof Error) {
      throw result;
    }
    return result;
  }
  subscribe(): WingSubscriptionHandle {
    if (this.failSubscribe) {
      throw new Error("no socket");
    }
    const subscription = new FakeSubscription();
    this.subscriptions.push(subscription);
    return subscription;
  }
  getLastActivityAt(): number | null {
    return null;
  }
}

/** FX`slot` inserted in channel 9, which nobody follows. */
const moved = (slot: number): InsertPush => ({ kind: "ch", index: 9, node: "preins", value: `FX${slot}` });

const leaf = (path: string, value: number | string): WingGetResult => ({ path, kind: "leaf", valueKind: typeof value === "number" ? "int" : "string", value });

/** Channel 1 patched from A:7 (no alt), FX3 inserted pre on bus 2. */
const patched = (path: string): WingGetResult | Error => {
  if (path.endsWith("/in/conn/grp")) {
    return leaf(path, "A");
  }
  if (path.endsWith("/in/conn/in")) {
    return leaf(path, 7);
  }
  if (path.endsWith("/in/conn/altgrp")) {
    return leaf(path, "OFF");
  }
  if (path.endsWith("/in/conn/altin")) {
    return leaf(path, 1);
  }
  if (path === "/bus/2/preins/ins") {
    return leaf(path, "FX3");
  }
  if (path === "/bus/2/postins/ins") {
    return leaf(path, "NONE");
  }
  return new Error(`unexpected read ${path}`);
};

/** A console asked one thing at a time, as the real client does, `rttMs` to answer and `timeoutMs` to give up on what is silent. */
class SerialClient extends FakeClient {
  timeouts = 0;
  /** How long it was waited for in all. */
  busyMs = 0;
  silent: (path: string) => boolean = () => false;
  private last: Promise<unknown> = Promise.resolve();
  constructor(
    answer: (path: string) => WingGetResult,
    private readonly rttMs: number,
    private readonly timeoutMs: number,
  ) {
    super(answer);
  }
  override get(path: string, { onSent }: { onSent?: () => void } = {}): Promise<WingGetResult | WingBranchResult> {
    const mine = this.last.then(async () => {
      onSent?.();
      const silent = this.silent(path);
      const ms = silent ? this.timeoutMs : this.rttMs;
      if (ms > 0) {
        await sleep(ms);
      }
      this.busyMs += ms;
      if (silent) {
        this.timeouts += 1;
        throw new Error("timeout");
      }
      return super.get(path);
    });
    this.last = mine.catch(() => undefined);
    return mine;
  }
  /** How long someone else's reads take, asked for every 20 ms for `ms`: sorted. */
  async latencies(ms: number): Promise<number[]> {
    const taken: Promise<number>[] = [];
    for (const until = performance.now() + ms; performance.now() < until; await sleep(20)) {
      const at = performance.now();
      taken.push(this.get("/ch/1/fdr").then(() => performance.now() - at));
    }
    return (await Promise.all(taken)).sort((a, b) => a - b);
  }
}

class FakeHost implements BridgeSideHost {
  settings: SideRuleSettings | null = { safes: { ...emptyBridgeSafes(), ch: [1] }, safesMode: "blacklist", safesScope: "mix", protectGlobal: true, profiles: [] };
  on = true;
  routesToB = false;
  mix: InsertStrip[] = [];
  rebuilds = 0;
  readonly errors: string[] = [];
  readonly pushes: [BridgeConsole, ConsolePush][] = [];
  readonly changes: [BridgeConsole, WingParamChange][] = [];
  side: BridgeConsoleSide | null = null;
  configured(): boolean {
    return this.settings !== null;
  }
  enabled(): boolean {
    return this.on;
  }
  usesB(): boolean {
    return this.routesToB;
  }
  safeStrips(kind: "ch" | "aux"): number[] {
    return this.settings?.safes[kind] ?? [];
  }
  insertStrips(): InsertStrip[] {
    return this.mix;
  }
  rulesChanged(): void {
    this.rebuilds += 1;
    if (this.settings) {
      this.side?.rebuild(this.settings);
    }
  }
  noteError(message: string): void {
    this.errors.push(message);
  }
  onPush(consoleId: BridgeConsole, msg: ConsolePush): void {
    this.pushes.push([consoleId, msg]);
  }
  onChange(consoleId: BridgeConsole, change: WingParamChange): void {
    this.changes.push([consoleId, change]);
  }
}

function sideOf(id: BridgeConsole, host: FakeHost, cache: WingStateCache | null = null): BridgeConsoleSide {
  const side = new BridgeConsoleSide(id, host, { cache, subscribes: id === "B" });
  host.side = side;
  return side;
}

describe("BridgeConsoleSide", () => {
  it("starts with nothing attached, nothing protected and its reachability unknown", () => {
    const side = sideOf("A", new FakeHost());
    expect(side.client).to.equal(null);
    expect(side.globalPolicy.empty).to.equal(true);
    expect(side.reachability(Date.now())).to.deep.equal({ oscReachable: "unknown", oscLastAnswerAt: null });
    expect(side.safesState(0)).to.equal("none");
    side.close();
  });

  it("held by `using`, is closed when the block ends: nothing of its own stays pending", async () => {
    let timers: { readonly size: number };
    {
      using side = sideOf("A", new FakeHost());
      const own = (side as unknown as { timers: TimerSet }).timers;
      own.timeout(() => undefined, 60_000);
      timers = own;
      expect(timers.size).to.equal(1);
    }
    expect(timers.size).to.equal(0);
  });

  it("reads its safe strips' patches from its client, then the policy protects that input", async () => {
    const host = new FakeHost();
    const side = sideOf("A", host);
    const client = new FakeClient(patched);
    side.attach(client);
    expect(side.safesState(1), "until the patch is read").to.equal("resolving");
    await sleep(10);
    expect(side.safesState(1)).to.equal("ready");
    expect(client.reads).to.deep.equal(["/ch/1/in/conn/grp", "/ch/1/in/conn/in", "/ch/1/in/conn/altgrp", "/ch/1/in/conn/altin"]);
    expect(side.rules.walkTargets()).to.include("/io/in/A/7");
    side.close();
  });

  it("reads console A's patches from the state cache first, never console B's", async () => {
    const cache = new WingStateCache();
    for (const [leafName, value] of [["grp", "A"], ["in", 7], ["altgrp", "OFF"], ["altin", 1]] as const) {
      cache.applyChange({ path: `/ch/1/in/conn/${leafName}`, value });
    }
    const hostA = new FakeHost();
    const a = sideOf("A", hostA, cache);
    const clientA = new FakeClient(patched);
    a.attach(clientA);
    await sleep(10);
    expect(clientA.reads, "A: all from the cache").to.deep.equal([]);
    expect(a.safesState(1)).to.equal("ready");
    const hostB = new FakeHost();
    hostB.routesToB = true;
    const b = sideOf("B", hostB);
    const clientB = new FakeClient(patched);
    b.attach(clientB);
    await sleep(10);
    expect(clientB.reads).to.have.length(4);
    a.close();
    b.close();
  });

  it("console B reads nothing while no device is routed there", async () => {
    const host = new FakeHost();
    const side = sideOf("B", host);
    const client = new FakeClient(patched);
    side.attach(client);
    await sleep(10);
    expect(client.reads).to.deep.equal([]);
    side.close();
  });

  it("follows the FX inserted in the mix strips", async () => {
    const host = new FakeHost();
    host.settings = { safes: { ...emptyBridgeSafes(), bus: [2] }, safesMode: "whitelist", safesScope: "mix", protectGlobal: true, profiles: [] };
    host.mix = [{ kind: "bus", index: 2 }];
    const side = sideOf("A", host);
    const client = new FakeClient(patched);
    side.attach(client);
    await sleep(10);
    expect(client.reads).to.include.members(["/bus/2/preins/ins", "/bus/2/postins/ins"]);
    expect(side.globalPolicy.refusalFor("/fx/3/mix")).to.equal(null);
    expect(side.globalPolicy.refusalFor("/fx/4/mix")).to.not.equal(null);
    side.close();
  });

  const mixOfBus2 = (): FakeHost => {
    const host = new FakeHost();
    host.settings = { safes: { ...emptyBridgeSafes(), bus: [2] }, safesMode: "whitelist", safesScope: "mix", protectGlobal: true, profiles: [] };
    host.mix = [{ kind: "bus", index: 2 }];
    return host;
  };
  const inserts = (client: FakeClient): number => client.reads.filter((path) => path === "/bus/2/preins/ins").length;

  it("reads the inserts again until the console answers, its rules built again only when what they hold changed", async () => {
    const host = mixOfBus2();
    const side = sideOf("A", host);
    let up = false;
    const client = new FakeClient((path) => (up ? patched(path) : new Error("WING OSC client is not connected")));
    side.attach(client);
    await sleep(10);
    expect(side.globalPolicy.refusalFor("/fx/3/mix")).to.not.equal(null);
    const rebuilds = host.rebuilds;
    await sleep(1100);
    expect(inserts(client), "read again after a second").to.equal(2);
    expect(host.rebuilds, "nothing learnt").to.equal(rebuilds);
    up = true;
    await sleep(2100);
    expect(side.globalPolicy.refusalFor("/fx/3/mix")).to.equal(null);
    expect(host.rebuilds).to.equal(rebuilds + 1);
    await side.resolveInserts();
    expect(host.rebuilds, "read again, the same").to.equal(rebuilds + 1);
    side.close();
  }).timeout(5000);

  it("a link just opened reads the inserts again at once; none is read while the bridge is off or closing", async () => {
    const host = mixOfBus2();
    const side = sideOf("A", host);
    let up = false;
    const client = new FakeClient((path) => (up ? patched(path) : new Error("timeout")));
    side.attach(client);
    await sleep(10);
    up = true;
    side.linkOpened();
    await sleep(10);
    expect(side.globalPolicy.refusalFor("/fx/3/mix")).to.equal(null);
    side.linkOpened();
    await sleep(10);
    const reads = inserts(client);
    expect(reads, "known: read again all the same, a change may have gone unheard while the link was down").to.equal(3);
    host.on = false;
    side.insertChanged(moved(5));
    await sleep(100);
    expect(inserts(client), "all known, then off").to.equal(reads);
    host.on = true;
    side.insertChanged(moved(5));
    side.abandonReads();
    await sleep(100);
    expect(inserts(client), "closing").to.equal(reads);
    side.close();
  });

  it("any strip's insert changing reads those followed again from the console, not the cache, once for a burst; a read under way gives nothing back", async () => {
    const cache = new WingStateCache();
    cache.applyChange({ path: "/bus/2/preins/ins", value: "FX3" });
    const host = mixOfBus2();
    const side = sideOf("A", host, cache);
    let slot = "FX3";
    let answerNow: (() => void) | null = null;
    let held = false;
    const client = new (class extends FakeClient {
      override async get(path: string, opts?: { onSent?: () => void }): Promise<WingGetResult | WingBranchResult> {
        const result = await super.get(path, opts);
        if (held && path === "/bus/2/preins/ins") {
          held = false;
          await new Promise<void>((resolve) => (answerNow = resolve));
        }
        return result;
      }
    })((path) => (path === "/bus/2/preins/ins" ? leaf(path, slot) : patched(path)));
    side.attach(client);
    await sleep(10);
    expect(side.globalPolicy.refusalFor("/fx/3/mix")).to.equal(null);
    // Being read as FX3 when the engineer moves it to a strip nobody follows.
    held = true;
    void side.resolveInserts();
    await sleep(5);
    slot = "NONE";
    const reads = inserts(client);
    for (let i = 0; i < 100; i += 1) {
      side.insertChanged(moved(3));
    }
    expect(side.globalPolicy.refusalFor("/fx/3/mix"), "at once").to.not.equal(null);
    (answerNow as (() => void) | null)?.();
    await sleep(10);
    expect(side.globalPolicy.refusalFor("/fx/3/mix"), "the old answer").to.not.equal(null);
    expect(inserts(client) - reads, "none more yet").to.equal(0);
    await sleep(80);
    expect(side.globalPolicy.refusalFor("/fx/3/mix")).to.not.equal(null);
    expect(inserts(client) - reads, "once").to.equal(1);
    side.close();
  });

  it("an FX pushed into another strip is refused with that push, the console silent since, the other FX kept", async () => {
    const host = new FakeHost();
    host.settings = { safes: { ...emptyBridgeSafes(), bus: [1, 2, 3, 4, 5, 6, 7, 8] }, safesMode: "whitelist", safesScope: "mix", protectGlobal: true, profiles: [] };
    host.mix = [1, 2, 3, 4, 5, 6, 7, 8].map((index) => ({ kind: "bus", index }));
    const side = sideOf("A", host);
    let silent = false;
    const client = new (class extends FakeClient {
      override async get(path: string, opts?: { onSent?: () => void }): Promise<WingGetResult | WingBranchResult> {
        return silent ? new Promise(() => undefined) : super.get(path, opts);
      }
    })((path) => leaf(path, path.endsWith("/preins/ins") ? `FX${path.split("/")[2]}` : "NONE"));
    side.attach(client);
    await sleep(20);
    const given = (): number[] => [1, 2, 3, 4, 5, 6, 7, 8].filter((slot) => side.globalPolicy.refusalFor(`/fx/${slot}/mix`) === null);
    expect(given()).to.deep.equal([1, 2, 3, 4, 5, 6, 7, 8]);
    silent = true;
    side.insertChanged(moved(3));
    expect(given(), "at once").to.deep.equal([1, 2, 4, 5, 6, 7, 8]);
    // Into a followed strip: the one it left loses it, the one it replaces is out, and it is only given once read there.
    side.insertChanged({ kind: "bus", index: 5, node: "preins", value: "FX1" });
    side.insertChanged({ kind: "bus", index: 8, node: "preins", value: "NONE" });
    side.insertChanged({ kind: "bus", index: 2, node: "preins", value: "FX2" });
    expect(given()).to.deep.equal([2, 4, 6, 7]);
    await sleep(80);
    side.insertChanged(moved(4));
    expect(given(), "while they are read again").to.deep.equal([2, 6, 7]);
    side.close();
  });

  it("a push of a strip nobody follows leaves nothing kept of it", async () => {
    const side = sideOf("A", mixOfBus2());
    side.attach(new FakeClient(patched));
    await sleep(10);
    const kept = side as unknown as { justPushed: Set<string>; everAnswered: Set<string> };
    side.insertChanged(moved(5));
    side.insertChanged({ kind: "bus", index: 2, node: "preins", value: "FX3" });
    expect([[...kept.justPushed], [...kept.everAnswered]]).to.deep.equal([["bus:2"], ["bus:2"]]);
    side.close();
  });

  it("its reads abandoned in the middle, an insert pushed later is followed by a read all the same", async () => {
    const side = sideOf("A", mixOfBus2());
    let answering = false;
    const client = new (class extends FakeClient {
      override async get(path: string, opts?: { onSent?: () => void }): Promise<WingGetResult | WingBranchResult> {
        const result = super.get(path, opts);
        return answering ? result : new Promise(() => undefined);
      }
    })(patched);
    side.attach(client);
    side.abandonReads();
    answering = true;
    side.insertChanged(moved(5));
    await sleep(100);
    expect(side.globalPolicy.refusalFor("/fx/3/mix"), "read").to.equal(null);
    side.close();
  });

  it("a scene still changing inserts is left to settle: read once more after its last push, not before", async () => {
    const side = sideOf("A", mixOfBus2());
    const client = new FakeClient(patched);
    side.attach(client);
    await sleep(10);
    side.sceneLoaded();
    await sleep(1000);
    side.insertChanged(moved(5));
    await sleep(1000);
    const reads = client.reads.length;
    await sleep(700);
    expect(client.reads.length - reads, "the two inserts of bus 2").to.equal(2);
    await sleep(1600);
    expect(client.reads.length - reads, "once").to.equal(2);
    side.close();
  }).timeout(6000);

  it("the bridge turned off while a scene settles, its inserts being read or about to be: none is read any more", async () => {
    const host = mixOfBus2();
    const side = sideOf("A", host);
    const client = new (class extends FakeClient {
      override async get(path: string, opts?: { onSent?: () => void }): Promise<WingGetResult | WingBranchResult> {
        const result = await super.get(path, opts);
        await sleep(20);
        return result;
      }
    })(patched);
    side.attach(client);
    await sleep(100);
    const reads = client.reads.length;
    side.sceneLoaded();
    host.on = false;
    side.turnedOff();
    await sleep(1700);
    expect(client.reads.filter((path) => path.endsWith("/ins")).length - reads, "the one sent already at most").to.be.at.most(1);
    // On again: a read due, then off before it is.
    host.on = true;
    side.insertChanged(moved(5));
    side.turnedOff();
    host.on = false;
    void side.resolveInserts();
    await sleep(100);
    expect(client.reads.length - reads).to.be.at.most(1);
    side.close();
  }).timeout(4000);

  it("a scene loaded, then pushes maybe lost before it has settled: still read once more when it has", async () => {
    const side = sideOf("A", mixOfBus2());
    const client = new FakeClient(patched);
    side.attach(client);
    side.sceneLoaded();
    await sleep(300);
    side.pushesMayBeLost();
    await sleep(100);
    const reads = client.reads.length;
    await sleep(1600);
    expect(client.reads.length - reads).to.equal(2);
    side.close();
  }).timeout(4000);

  /** `count` channels listed, whose inserts `slotOf` tells (pre-insert only). */
  const listed = (count: number): FakeHost => {
    const channels = Array.from({ length: count }, (_, i) => i + 1);
    const host = new FakeHost();
    host.settings = { safes: { ...emptyBridgeSafes(), ch: channels }, safesMode: "whitelist", safesScope: "full", protectGlobal: true, profiles: [] };
    host.mix = channels.map((index) => ({ kind: "ch", index }));
    host.safeStrips = () => [];
    return host;
  };
  const insertsHolding = (slotOf: ReadonlyMap<number, number>) => (path: string): WingGetResult => {
    const [, , index, node] = path.split("/");
    const slot = node === "preins" ? slotOf.get(Number(index)) : undefined;
    return leaf(path, slot === undefined ? "NONE" : `FX${slot}`);
  };
  const at = (sorted: readonly number[], share: number): number => sorted[Math.floor(sorted.length * share)] ?? Infinity;

  it("a dozen strips the console never answers for: the others are given, a move still leaves at a heartbeat, and nobody else is kept waiting by them", async () => {
    const slots = new Map([[20, 1], [40, 2], [44, 3]]);
    const side = sideOf("A", listed(44));
    const client = new SerialClient(insertsHolding(slots), 0, 200);
    client.silent = (path) => path.endsWith("/ins") && Number(path.split("/")[2]) <= 12;
    side.attach(client);
    const refused = (slot: number): boolean => side.globalPolicy.refusalFor(`/fx/${slot}/mix`) !== null;
    const heartbeats = setInterval(() => side.checkInserts(), 300);
    try {
      for (const until = Date.now() + 25_000; [1, 2, 3].some(refused) && Date.now() < until; await sleep(20)) {
        // Read a few at a time, those never asked for first.
      }
      expect([1, 2, 3].filter(refused), "given all the same").to.deep.equal([]);
      const before = client.timeouts;
      const latencies = await client.latencies(6000);
      expect(client.timeouts - before, "twenty heartbeats, a few retries").to.be.at.most(6);
      expect(at(latencies, 0.5)).to.be.below(10);
      expect(at(latencies, 0.75)).to.be.below(20);
      slots.delete(40);
      await sleep(900);
      expect([1, 2, 3].filter(refused), "moved unheard").to.deep.equal([2]);
    } finally {
      clearInterval(heartbeats);
      side.close();
    }
  }).timeout(45_000);

  it("a slow console: a heartbeat's reads leave as much time as they take to the requests of others, two seconds at most, and a right gone still leaves", async () => {
    const slots = new Map(Array.from({ length: 16 }, (_, i): [number, number] => [i + 1, i + 1]));
    const side = sideOf("A", listed(24));
    const client = new SerialClient(insertsHolding(slots), 0, 1000);
    side.attach(client);
    await sleep(100);
    expect(side.globalPolicy.refusalFor("/fx/16/mix")).to.equal(null);
    (client as unknown as { rttMs: number }).rttMs = 150;
    slots.delete(16);
    const heartbeats = setInterval(() => side.checkInserts(), 1000);
    try {
      side.checkInserts();
      await sleep(3900);
      expect(client.busyMs, "half the time at most").to.be.below(2300).and.above(1500);
      for (const until = Date.now() + 8000; side.globalPolicy.refusalFor("/fx/16/mix") === null && Date.now() < until; await sleep(20)) {
        // Thirty-two reads.
      }
      expect(side.globalPolicy.refusalFor("/fx/16/mix")).to.be.a("string");
    } finally {
      clearInterval(heartbeats);
      side.close();
    }
  }).timeout(20_000);

  it("a read never sent, dropped after a while in the server's own queue, calls for no rest: the next one asks at once", async () => {
    const side = sideOf("A", listed(2));
    let dropped = false;
    const client = new (class extends FakeClient {
      override async get(path: string, opts?: { onSent?: () => void }): Promise<WingGetResult | WingBranchResult> {
        if (dropped) {
          await sleep(300);
          throw new WingQueueWaitTimeoutError("waited too long");
        }
        return super.get(path, opts);
      }
    })(insertsHolding(new Map([[1, 1]])));
    side.attach(client);
    await sleep(20);
    expect(side.globalPolicy.refusalFor("/fx/1/mix")).to.equal(null);
    dropped = true;
    side.checkInserts();
    // Then ahead of the queue, dropped too.
    await sleep(630);
    dropped = false;
    const reads = client.reads.length;
    side.checkInserts();
    await sleep(100);
    expect(client.reads.length - reads, "the four inserts, no rest before them").to.equal(4);
    side.close();
  });

  it("an FX pushed out of its strip while a check's request for it waits in the queue: the strips after it are still read by that check", async () => {
    const side = sideOf("A", listed(4));
    let queued = false;
    const client = new (class extends FakeClient {
      override async get(path: string, opts: { onSent?: () => void; signal?: AbortSignal } = {}): Promise<WingGetResult | WingBranchResult> {
        if (queued) {
          // The first alone, until it is given up.
          queued = false;
          await new Promise((resolve) => opts.signal?.addEventListener("abort", resolve));
          throw new WingRequestDroppedError();
        }
        return super.get(path, opts);
      }
    })(insertsHolding(new Map([[1, 1]])));
    side.attach(client);
    await sleep(20);
    const reads = client.reads.length;
    queued = true;
    side.checkInserts();
    await sleep(500);
    side.insertChanged(moved(1));
    await sleep(800);
    const askedOf3 = client.reads.slice(reads).filter((path) => path === "/ch/3/preins/ins");
    expect(askedOf3, "that check, then the read the push calls for").to.have.length(2);
    side.close();
  });

  it("a check due during a slow read follows it after a pause as long; while silent strips are asked again, at once", async () => {
    const slots = new Map([[1, 1]]);
    const side = sideOf("A", listed(4));
    const client = new SerialClient(insertsHolding(slots), 40, 200);
    side.attach(client);
    await sleep(100);
    side.checkInserts();
    await sleep(300);
    const reads = client.reads.length;
    expect(reads, "the read under way, and no check yet").to.equal(8);
    await sleep(900);
    expect(client.reads.length).to.equal(16);
    // Unknown, then silent: asked again in turn, each time by a retry a check comes before.
    client.silent = (path) => /^\/ch\/[234]\//.test(path);
    side.turnedOn();
    void side.resolveInserts();
    await sleep(1100);
    expect(side.globalPolicy.refusalFor("/fx/1/mix"), "given").to.equal(null);
    slots.delete(1);
    side.checkInserts();
    await sleep(700);
    expect(side.globalPolicy.refusalFor("/fx/1/mix"), "gone").to.be.a("string");
    side.close();
  }).timeout(5000);

  it("an FX inserted while silent strips are asked again is given without waiting for them", async () => {
    const slots = new Map([[1, 1]]);
    const side = sideOf("A", listed(4));
    const client = new SerialClient(insertsHolding(slots), 0, 400);
    client.silent = (path) => /^\/ch\/[234]\/preins/.test(path);
    side.attach(client);
    // Two silent, a rest between them; the retry a second later, on the third of them, then the first again.
    for (const until = Date.now() + 5000; client.timeouts < 2 && Date.now() < until; await sleep(5)) {
      // Its first read.
    }
    await sleep(1100);
    slots.set(1, 5);
    side.insertChanged({ kind: "ch", index: 1, node: "preins", value: "FX5" });
    for (const until = Date.now() + 5000; side.globalPolicy.refusalFor("/fx/5/mix") !== null && Date.now() < until; await sleep(5)) {
      // The one under way, then the strip pushed.
    }
    expect(side.globalPolicy.refusalFor("/fx/5/mix")).to.equal(null);
    expect(client.timeouts, "one of the two it would have read").to.equal(3);
    side.close();
  }).timeout(8000);

  it("the same FX in two strips, read after read: given to neither, asked for again twice, then left to the heartbeats", async () => {
    const slots = new Map([[1, 1], [2, 1], [3, 3]]);
    const side = sideOf("A", listed(20));
    const client = new FakeClient(insertsHolding(slots));
    side.attach(client);
    await sleep(3300);
    const given = (slot: number): boolean => side.globalPolicy.refusalFor(`/fx/${slot}/mix`) === null;
    expect([given(1), given(3)]).to.deep.equal([false, true]);
    expect(client.reads.length, "all of them, then the two after one second and after two more").to.equal(40 + 2 * 4);
    await sleep(4500);
    expect(client.reads.length, "no more").to.equal(48);
    slots.delete(1);
    side.checkInserts();
    await sleep(20);
    expect(given(1), "in one, at a heartbeat").to.equal(true);
    side.close();
  }).timeout(10_000);

  it("the same FX in two strips: a read stopped before them is not one more that found them so", async () => {
    const slots = new Map([[3, 1], [4, 1]]);
    const side = sideOf("A", listed(4));
    const client = new SerialClient(insertsHolding(slots), 0, 50);
    side.attach(client);
    await sleep(30);
    client.silent = (path) => /^\/ch\/[12]\//.test(path);
    void side.resolveInserts();
    await sleep(4000);
    expect(client.reads.filter((path) => path === "/ch/3/preins/ins").length, "the first read, then twice more").to.equal(3);
    side.close();
  }).timeout(6000);

  it("a silent strip whose turn comes during a read is asked for as it ends", async () => {
    const side = sideOf("A", listed(4));
    const client = new SerialClient(insertsHolding(new Map()), 0, 20);
    client.silent = (path) => path.startsWith("/ch/4/");
    side.attach(client);
    await sleep(60);
    expect(client.timeouts, "asked again a second later").to.equal(1);
    (client as unknown as { rttMs: number }).rttMs = 200;
    await sleep(600);
    void side.resolveInserts();
    // Six reads, as long a rest after each: its turn comes among them.
    await sleep(2100);
    expect(client.timeouts, "the read under way").to.equal(1);
    await sleep(700);
    expect(client.timeouts, "once it ended").to.equal(2);
    side.close();
  }).timeout(6000);

  it("the last silent strip no longer listed: nothing is woken up for it", async () => {
    const host = listed(4);
    const side = sideOf("A", host);
    const client = new FakeClient(insertsHolding(new Map()));
    side.attach(client);
    await sleep(30);
    const internals = side as unknown as { silentRetry: unknown; unreadRetry: unknown; readBetween(): Promise<void>; betweenSoon: unknown };
    // As they were when some were left.
    internals.silentRetry = { dueInMs: () => 0, turns: () => 1, putBack: () => undefined };
    internals.unreadRetry = { dueInMs: () => 0 };
    host.mix = host.mix.slice(0, 2);
    await internals.readBetween();
    expect(internals.betweenSoon).to.equal(null);
    side.close();
  });

  it("a strip whose last reply was lost, then the bridge turned off and on: pushed, it is read before the others again", async () => {
    const side = sideOf("A", listed(4));
    const client = new SerialClient(insertsHolding(new Map([[1, 1]])), 0, 20);
    side.attach(client);
    await sleep(30);
    client.silent = (path) => path.startsWith("/ch/3/");
    side.checkInserts();
    await sleep(100);
    expect(client.timeouts, "its last read").to.equal(1);
    client.silent = () => false;
    side.turnedOff();
    side.turnedOn();
    side.insertChanged({ kind: "ch", index: 3, node: "preins", value: "FX5" });
    side.checkInserts();
    const reads = client.reads.length;
    await sleep(150);
    const later = client.reads.slice(reads);
    expect(later.slice(later.lastIndexOf("/ch/3/preins/ins")).filter((path) => path.endsWith("/preins/ins")), "the last read of them all").to.have.length(4);
    side.close();
  });

  it("the bridge off as a read due begins: once on again, a push is followed by a read", async () => {
    const host = listed(1);
    const side = sideOf("A", host);
    const client = new FakeClient(insertsHolding(new Map([[1, 1]])));
    side.attach(client);
    await sleep(10);
    side.insertChanged({ kind: "ch", index: 1, node: "preins", value: "FX1" });
    host.on = false;
    await sleep(100);
    host.on = true;
    const reads = client.reads.length;
    side.insertChanged({ kind: "ch", index: 1, node: "preins", value: "FX1" });
    await sleep(100);
    expect(client.reads.length).to.equal(reads + 2);
    side.close();
  });

  it("an FX moved out of an insert that answers leaves at that check, the strip's other one silent", async () => {
    const slots = new Map([[1, 1], [2, 2]]);
    const side = sideOf("A", listed(2));
    const client = new SerialClient(insertsHolding(slots), 0, 50);
    side.attach(client);
    await sleep(30);
    client.silent = (path) => path === "/ch/1/postins/ins";
    side.checkInserts();
    await sleep(100);
    expect(side.globalPolicy.refusalFor("/fx/1/mix"), "a reply lost").to.equal(null);
    client.silent = (path) => path === "/ch/2/postins/ins";
    slots.set(2, 5);
    side.checkInserts();
    await sleep(100);
    expect([1, 2, 5].map((slot) => side.globalPolicy.refusalFor(`/fx/${slot}/mix`) === null)).to.deep.equal([true, false, true]);
    side.close();
  });

  it("a steady stream of insert pushes does not keep the inserts from being read, nor gives back what it took", async () => {
    const host = mixOfBus2();
    host.mix = [{ kind: "bus", index: 2 }, { kind: "bus", index: 3 }];
    host.settings = { ...(host.settings as SideRuleSettings), safes: { ...emptyBridgeSafes(), bus: [2, 3] } };
    const side = sideOf("A", host);
    let postOf2 = "NONE";
    const client = new (class extends FakeClient {
      override async get(path: string, opts?: { onSent?: () => void }): Promise<WingGetResult | WingBranchResult> {
        const result = await super.get(path, opts);
        await sleep(30);
        return result;
      }
    })((path) => leaf(path, path === "/bus/2/preins/ins" ? "FX3" : path === "/bus/2/postins/ins" ? postOf2 : path === "/bus/3/preins/ins" ? "FX6" : "NONE"));
    side.attach(client);
    await sleep(200);
    expect(side.globalPolicy.refusalFor("/fx/6/mix")).to.equal(null);
    postOf2 = "FX7";
    let gaveBack = false;
    // The engineer keeps moving FX3 about (its old insert never cleared by the console), and FX7 is now on bus 2.
    const stream = setInterval(() => side.insertChanged(moved(3)), 10);
    try {
      const until = Date.now() + 1200;
      await sleep(15);
      while (Date.now() < until && side.globalPolicy.refusalFor("/fx/7/mix") !== null) {
        gaveBack ||= side.globalPolicy.refusalFor("/fx/3/mix") === null;
        await sleep(5);
      }
      expect(side.globalPolicy.refusalFor("/fx/7/mix"), "read in spite of the stream").to.equal(null);
      expect(side.globalPolicy.refusalFor("/fx/6/mix")).to.equal(null);
      expect(gaveBack, "FX3 stays refused").to.equal(false);
    } finally {
      clearInterval(stream);
      side.close();
    }
  });

  it("pushes maybe lost: nothing given and all of /io/in refused at once, until read again; nothing while the bridge is off", async () => {
    const host = mixOfBus2();
    host.routesToB = true;
    const side = sideOf("B", host);
    let slot = "FX3";
    const client = new FakeClient((path) => (path === "/bus/2/preins/ins" ? leaf(path, slot) : patched(path)));
    side.attach(client);
    await sleep(10);
    const given = (path: string): boolean => side.globalPolicy.refusalFor(path) === null;
    expect(given("/fx/3/mix")).to.equal(true);
    slot = "FX4";
    const subscription = client.subscriptions[0];
    subscription?.emit("renewal-gap", { gapMs: 12_000, inactivityTimeoutMs: 10_000 });
    expect(given("/fx/3/mix"), "at once").to.equal(false);
    await sleep(10);
    expect([given("/fx/3/mix"), given("/fx/4/mix")]).to.deep.equal([false, true]);
    slot = "FX5";
    side.linkInDoubt();
    expect(subscription?.renewals, "subscribed again first").to.equal(1);
    expect(given("/fx/4/mix")).to.equal(false);
    await sleep(10);
    expect(given("/fx/5/mix")).to.equal(true);
    host.on = false;
    const reads = client.reads.length;
    side.linkInDoubt();
    await sleep(10);
    expect(client.reads.length, "off").to.equal(reads);
    side.close();
  });

  it("pushes maybe lost: a safe strip's patch is read again, all of /io/in refused until then", async () => {
    const side = sideOf("A", new FakeHost());
    let input = 7;
    side.attach(new FakeClient((path) => (path === "/ch/1/in/conn/in" ? leaf(path, input) : patched(path))));
    await sleep(10);
    expect(side.globalPolicy.refusalFor("/io/in/A/9/g")).to.equal(null);
    input = 9;
    side.pushesMayBeLost();
    expect(side.safesState(1)).to.equal("resolving");
    await sleep(10);
    expect(side.globalPolicy.refusalFor("/io/in/A/9/g")).to.be.a("string");
    expect(side.globalPolicy.refusalFor("/io/in/A/7/g")).to.equal(null);
    side.close();
  });

  it("forwards its client's pushes, and on B its own subscription's changes, until another client replaces it", () => {
    const host = new FakeHost();
    const side = sideOf("B", host);
    const first = new FakeClient(patched);
    side.attach(first);
    first.emit("push", { address: "/ch/1/fdr", args: [] });
    const subscription = first.subscriptions[0];
    expect(subscription, "B subscribes").to.not.equal(undefined);
    subscription?.emit("change", { path: "/ch/1/fdr", value: -6 });
    side.attach(new FakeClient(patched));
    first.emit("push", { address: "/ch/2/fdr", args: [] });
    subscription?.emit("change", { path: "/ch/2/fdr", value: -6 });
    expect(subscription?.closed).to.equal(true);
    expect(host.pushes.map(([id, msg]) => `${id}${msg.address}`)).to.deep.equal(["B/ch/1/fdr"]);
    expect(host.changes.map(([id, change]) => `${id}${change.path}`)).to.deep.equal(["B/ch/1/fdr"]);
    side.close();
  });

  it("console A keeps no subscription of its own; a subscription that fails is reported", () => {
    const hostA = new FakeHost();
    const a = sideOf("A", hostA);
    const clientA = new FakeClient(patched);
    a.attach(clientA);
    expect(clientA.subscriptions).to.deep.equal([]);
    const hostB = new FakeHost();
    const b = sideOf("B", hostB);
    const clientB = new FakeClient(patched);
    clientB.failSubscribe = true;
    b.attach(clientB);
    expect(hostB.errors).to.deep.equal(["could not subscribe to console B: no socket"]);
    a.close();
    b.close();
  });

  it("reads an unknown patch again after a second, until the console answers", async () => {
    const host = new FakeHost();
    const side = sideOf("A", host);
    let up = false;
    const client = new FakeClient((path) => (up ? patched(path) : new Error("timeout")));
    side.attach(client);
    await sleep(10);
    expect(side.safesState(1)).to.equal("resolving");
    const reads = client.reads.length;
    // The first retry is due after a second.
    await sleep(1100);
    expect(client.reads.length, "read again").to.be.above(reads);
    up = true;
    await sleep(2100);
    expect(side.safesState(1)).to.equal("ready");
    side.close();
  }).timeout(5000);

  it("does not retry while the bridge is off, nor once its reads are abandoned", async () => {
    const host = new FakeHost();
    host.on = false;
    const side = sideOf("A", host);
    const client = new FakeClient(() => new Error("timeout"));
    side.attach(client);
    await sleep(10);
    const whileOff = client.reads.length;
    await sleep(1100);
    expect(client.reads.length, "off: no retry").to.equal(whileOff);
    host.on = true;
    void side.resolveSources();
    await sleep(10);
    const reads = client.reads.length;
    side.abandonReads();
    await sleep(1100);
    expect(client.reads.length, "abandoned: no retry").to.equal(reads);
    side.close();
  }).timeout(4000);

  it("builds a policy for the profiles routed to its console only", () => {
    const host = new FakeHost();
    const side = sideOf("B", host);
    const onB = BridgeProfileSchema.parse({ id: "mon", name: "mon", mode: "safes", console: "B", match: { ip: "10.0.0.2" } });
    const onA = BridgeProfileSchema.parse({ id: "foh", name: "foh", mode: "safes", console: "A", match: { ip: "10.0.0.3" } });
    side.rebuild({ safes: emptyBridgeSafes(), safesMode: "blacklist", safesScope: "mix", protectGlobal: true, profiles: [onB, onA] });
    expect(side.profilePolicy("mon")).to.not.equal(undefined);
    expect(side.profilePolicy("foh")).to.equal(undefined);
    side.close();
  });

  it("reads reachability from its client's last answer", () => {
    const now = 1_000_000;
    expect(oscReachability({ client: { getLastActivityAt: () => now - 1000 }, clientSince: 0 }, now)).to.deep.equal({ oscReachable: "reachable", oscLastAnswerAt: now - 1000 });
  });
});
