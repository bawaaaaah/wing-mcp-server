// BridgeConsoleSide: one console's side of the bridge on its own, behind a fake bridge (its host)
// and a fake OSC client: attaching, reading the safe strips' patches and the mix strips' FX, the
// retries while some patch is unknown, and the policies built from what was read.

import { expect } from "chai";
import type { TimerSet } from "../../../src/core/timer-set.js";
import { EventEmitter } from "node:events";
import { BridgeConsoleSide, oscReachability, type BridgeSideClient, type BridgeSideHost, type ConsolePush, type InsertPush, type InsertStrip, type SideRuleSettings } from "../../../src/plugins/wing/wing-bridge-side.js";
import { BridgeProfileSchema, emptyBridgeSafes, type BridgeConsole } from "../../../src/plugins/wing/wing-config.js";
import type { WingBranchResult, WingGetResult, WingParamChange, WingSubscriptionHandle } from "../../../src/plugins/wing/wing-osc-client.js";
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
  async get(path: string): Promise<WingGetResult | WingBranchResult> {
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
      override async get(path: string): Promise<WingGetResult | WingBranchResult> {
        const result = await super.get(path);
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
      override async get(path: string): Promise<WingGetResult | WingBranchResult> {
        return silent ? new Promise(() => undefined) : super.get(path);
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

  it("its reads abandoned in the middle, an insert pushed later is followed by a read all the same", async () => {
    const side = sideOf("A", mixOfBus2());
    let answering = false;
    const client = new (class extends FakeClient {
      override async get(path: string): Promise<WingGetResult | WingBranchResult> {
        const result = super.get(path);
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
      override async get(path: string): Promise<WingGetResult | WingBranchResult> {
        const result = await super.get(path);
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
    expect(client.reads.filter((path) => path.endsWith("/ins")).length - reads, "the one sent already").to.equal(1);
    // On again: a read due, then off before it is.
    host.on = true;
    side.insertChanged(moved(5));
    side.turnedOff();
    host.on = false;
    void side.resolveInserts();
    await sleep(100);
    expect(client.reads.length - reads).to.equal(1);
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

  it("a steady stream of insert pushes does not keep the inserts from being read, nor gives back what it took", async () => {
    const host = mixOfBus2();
    host.mix = [{ kind: "bus", index: 2 }, { kind: "bus", index: 3 }];
    host.settings = { ...(host.settings as SideRuleSettings), safes: { ...emptyBridgeSafes(), bus: [2, 3] } };
    const side = sideOf("A", host);
    let postOf2 = "NONE";
    const client = new (class extends FakeClient {
      override async get(path: string): Promise<WingGetResult | WingBranchResult> {
        const result = await super.get(path);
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
