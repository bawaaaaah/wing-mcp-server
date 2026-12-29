// Two-console sync: what syncs (resolution, directions per master, scopes) and how live changes
// move between two fake consoles without flooding or ping-ponging.

import { expect } from "chai";
import { EventEmitter } from "node:events";
import { WingOscTimeoutError } from "../../../src/plugins/wing/wing-errors.js";
import { parseStoredWingConfig, WingConfigSchema, WingSyncConfigSchema, type WingSyncConfig } from "../../../src/plugins/wing/wing-config.js";
import {
  edgesFor,
  listSyncedStrips,
  parseStripPath,
  resolveStripSync,
  syncEchoMatches,
  syncValuesEqual,
  WingSyncEngine,
  type WingSyncEndpoint,
  type WingSyncSubscription,
} from "../../../src/plugins/wing/wing-sync.js";

type Value = number | string;

/** A console: a flat path -> value map, whose writes (and operator moves) are pushed back like the real one's. */
class FakeConsole implements WingSyncEndpoint {
  readonly state = new Map<string, Value>();
  readonly bulkSets: { base: string; assignments: Record<string, Value>; opts?: Record<string, unknown> }[] = [];
  private readonly handle = Object.assign(new EventEmitter(), { close: () => undefined });
  /**
   * Like a real WING subscribed with "/*s": a fader change is pushed twice, plain and on its "$"
   * shadow, which holds the value after this console's own DCA (`dcaOffset` dB). Off when undefined.
   */
  dcaOffset: number | undefined;
  /** Whether a write is pushed back (the echo). */
  echo = true;
  /** The next bulk-sets answer this (an error ack) or throw it (an Error). */
  failures: ({ ok: false; status: string } | Error)[] = [];
  /** While set, dump() waits for it: a slow console, to interleave live changes with an initial sync. */
  dumpGate: Promise<void> | null = null;
  /** While set, bulkSet() waits for it before answering. */
  bulkSetGate: Promise<void> | null = null;
  /** How this console stores a number it is sent (its own quantization); as is by default. */
  storeAs: (value: number) => number = (value) => value;

  constructor(initial: Record<string, Value> = {}) {
    for (const [p, v] of Object.entries(initial)) {
      this.state.set(p, v);
    }
  }

  private push(path: string, value: Value): void {
    this.handle.emit("change", { path, value });
    if (this.dcaOffset !== undefined && path.endsWith("/fdr") && typeof value === "number") {
      this.handle.emit("change", { path, value: value + this.dcaOffset, shadow: true });
    }
  }

  async dump(base: string): Promise<Record<string, Value>> {
    if (this.dumpGate) {
      await this.dumpGate;
    }
    const out: Record<string, Value> = {};
    for (const [p, v] of this.state) {
      if (p.startsWith(`${base}/`)) {
        out[p.slice(base.length + 1).replace(/\//g, ".")] = v;
      }
    }
    return out;
  }

  async bulkSet(base: string, assignments: Record<string, Value>, opts?: Record<string, unknown>): Promise<{ ok: boolean; status: string }> {
    if (this.bulkSetGate) {
      await this.bulkSetGate;
    }
    const failure = this.failures.shift();
    if (failure instanceof Error) {
      throw failure;
    }
    if (failure) {
      return failure;
    }
    this.bulkSets.push({ base, assignments: { ...assignments }, ...(opts ? { opts } : {}) });
    for (const [k, sent] of Object.entries(assignments)) {
      const path = `${base}/${k.replace(/\./g, "/")}`;
      const v = typeof sent === "number" ? this.storeAs(sent) : sent;
      this.state.set(path, v);
      // The console pushes every change, ours included — the echo the engine must recognise.
      if (this.echo) {
        setImmediate(() => this.push(path, v));
      }
    }
    return { ok: true, status: "OK" };
  }

  subscribe(): WingSyncSubscription {
    return this.handle as unknown as WingSyncSubscription;
  }

  /** Someone moves a control on this console's surface. */
  operator(path: string, value: Value): void {
    this.state.set(path, value);
    this.push(path, value);
  }

  /** A push of `value` with nothing changing on the surface (an echo, delivered by hand). */
  pushOnly(path: string, value: Value): void {
    this.handle.emit("change", { path, value });
  }

  writtenPaths(): string[] {
    return this.bulkSets.flatMap((b) => Object.keys(b.assignments).map((k) => `${b.base}/${k.replace(/\./g, "/")}`));
  }
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function syncConfig(patch: Record<string, unknown> = {}): WingSyncConfig {
  return WingSyncConfigSchema.parse({ enabled: true, peerHost: "10.0.0.2", ...patch });
}

function setup(patch: Record<string, unknown> = {}, a: Record<string, Value> = {}, b: Record<string, Value> = {}) {
  const engine = new WingSyncEngine({ debounceMs: 5, echoWindowMs: 500 });
  engine.configure(syncConfig(patch));
  const A = new FakeConsole(a);
  const B = new FakeConsole(b);
  engine.attach("A", A, { subscribe: true });
  engine.attach("B", B, { subscribe: true });
  return { engine, A, B };
}

describe("wing sync: config", () => {
  it("defaults to off, master A, toSlave, processing scopes only", () => {
    const s = WingSyncConfigSchema.parse({});
    expect(s).to.include({ enabled: false, master: "A", direction: "toSlave", peerOscPort: 2223, syncAll: false });
    expect(s.scopes).to.deep.equal(["eq", "dyn", "gate", "filters"]);
    expect(s.strips).to.deep.equal([]);
  });

  it("is optional in the plugin config and refuses inconsistent settings", () => {
    expect(WingConfigSchema.parse({ host: "" }).sync).to.equal(undefined);
    expect(() => WingSyncConfigSchema.parse({ enabled: true })).to.throw(/host is required/);
    expect(() => WingSyncConfigSchema.parse({ strips: [{ kind: "ch", a: 1, b: 2 }, { kind: "ch", a: 2 }] })).to.throw(/listed twice/);
    expect(() => WingSyncConfigSchema.parse({ strips: [{ kind: "aux", a: 9 }] })).to.throw(/1\.\.8/);
    expect(() => WingSyncConfigSchema.parse({ scopes: ["source"] })).to.throw();
  });
});

describe("wing sync: resolution", () => {
  it("maps directions to edges according to the master", () => {
    expect(edgesFor("toSlave", "A")).to.deep.equal(["A->B"]);
    expect(edgesFor("toSlave", "B")).to.deep.equal(["B->A"]);
    expect(edgesFor("toMaster", "A")).to.deep.equal(["B->A"]);
    expect(edgesFor("toMaster", "B")).to.deep.equal(["A->B"]);
    expect(edgesFor("both", "B")).to.deep.equal(["B->A", "A->B"]);
    expect(edgesFor("off", "A")).to.deep.equal([]);
  });

  it("syncs only listed strips, or ch/aux with syncAll, inheriting the globals", () => {
    const listed = syncConfig({ strips: [{ kind: "bus", a: 2 }] });
    expect(resolveStripSync(listed, { kind: "ch", a: 1 })).to.include({ enabled: false, origin: "none" });
    expect(resolveStripSync(listed, { kind: "bus", a: 2 })).to.deep.include({
      enabled: true, origin: "strip", b: 2, direction: "toSlave", scopes: ["eq", "dyn", "gate", "filters"], edges: ["A->B"],
    });
    const all = syncConfig({ syncAll: true, master: "B", direction: "both" });
    expect(resolveStripSync(all, { kind: "aux", a: 8 })).to.deep.include({ enabled: true, origin: "syncAll", edges: ["B->A", "A->B"] });
    expect(resolveStripSync(all, { kind: "bus", a: 1 }).enabled).to.equal(false);
    expect(resolveStripSync({ ...all, enabled: false }, { kind: "ch", a: 1 }).enabled).to.equal(false);
  });

  it("lets a strip override direction, scopes and enabled", () => {
    const s = syncConfig({
      syncAll: true,
      strips: [
        { kind: "ch", a: 1, scopes: ["fader", "mute"], direction: "toMaster" },
        { kind: "ch", a: 2, direction: "off" },
        { kind: "ch", a: 3, enabled: false },
        { kind: "ch", a: 4, b: 10, scopes: "inherit" },
      ],
    });
    expect(resolveStripSync(s, { kind: "ch", a: 1 })).to.deep.include({ scopes: ["fader", "mute"], edges: ["B->A"] });
    expect(resolveStripSync(s, { kind: "ch", a: 2 }).enabled).to.equal(false);
    expect(resolveStripSync(s, { kind: "ch", a: 3 }).enabled).to.equal(false);
    expect(resolveStripSync(s, { kind: "ch", a: 4 })).to.deep.include({ b: 10, scopes: ["eq", "dyn", "gate", "filters"] });
    const synced = listSyncedStrips(s);
    // ch 10 of B is fed by ch 4 of A, so syncAll's own ch 10 -> 10 is left out.
    expect(synced.some((x) => x.kind === "ch" && x.a === 10)).to.equal(false);
    expect(synced.some((x) => x.kind === "ch" && (x.a === 2 || x.a === 3))).to.equal(false);
    expect(synced.filter((x) => x.kind === "aux")).to.have.length(8);
  });

  it("reads a push path as strip + dump key", () => {
    expect(parseStripPath("/ch/12/eq/1g")).to.deep.equal({ kind: "ch", index: 12, key: "eq.1g" });
    expect(parseStripPath("/dca/1/fdr")).to.equal(null);
  });
});

describe("wing sync: live engine", () => {
  it("toSlave (master A) copies A's synced scopes to B, and nothing back", async () => {
    const { engine, A, B } = setup({ strips: [{ kind: "ch", a: 1 }] });
    A.operator("/ch/1/eq/1g", 3);
    A.operator("/ch/1/fdr", -5); // fader is not a default scope
    A.operator("/ch/2/eq/1g", 3); // ch 2 is not synced
    await wait(20);
    expect(B.writtenPaths()).to.deep.equal(["/ch/1/eq/1g"]);
    expect(B.state.get("/ch/1/eq/1g")).to.equal(3);
    B.operator("/ch/1/eq/1g", 6);
    await wait(20);
    expect(A.bulkSets).to.have.length(0);
    engine.stop();
  });

  it("toSlave with master B copies B to A", async () => {
    const { engine, A, B } = setup({ master: "B", strips: [{ kind: "ch", a: 1 }] });
    A.operator("/ch/1/dyn/thr", -20);
    B.operator("/ch/1/dyn/thr", -30);
    await wait(20);
    expect(B.bulkSets).to.have.length(0);
    expect(A.writtenPaths()).to.deep.equal(["/ch/1/dyn/thr"]);
    engine.stop();
  });

  it("toMaster (master A) copies B to A only", async () => {
    const { engine, A, B } = setup({ direction: "toMaster", strips: [{ kind: "ch", a: 1 }] });
    A.operator("/ch/1/gate/thr", -40);
    B.operator("/ch/1/flt/lc", 80);
    await wait(20);
    expect(B.bulkSets).to.have.length(0);
    expect(A.writtenPaths()).to.deep.equal(["/ch/1/flt/lc"]);
    engine.stop();
  });

  it("a strip with direction off syncs nothing", async () => {
    const { engine, A, B } = setup({ direction: "both", strips: [{ kind: "ch", a: 1, direction: "off" }] });
    A.operator("/ch/1/eq/1g", 3);
    B.operator("/ch/1/eq/2g", 3);
    await wait(20);
    expect(A.bulkSets.length + B.bulkSets.length).to.equal(0);
    engine.stop();
  });

  it("both: the echo of a sync write is not sent back (no ping-pong)", async () => {
    const { engine, A, B } = setup({ direction: "both", strips: [{ kind: "ch", a: 1 }] });
    A.operator("/ch/1/eq/1g", 3);
    await wait(40);
    expect(B.bulkSets).to.have.length(1);
    expect(A.bulkSets).to.have.length(0);
    const status = await engine.status({ compare: false });
    expect(status.counters.echoesIgnored).to.be.greaterThan(0);
    // A real move on B afterwards still goes to A, once.
    B.operator("/ch/1/eq/1g", -2);
    await wait(40);
    expect(A.bulkSets).to.have.length(1);
    expect(A.state.get("/ch/1/eq/1g")).to.equal(-2);
    expect(B.bulkSets).to.have.length(1);
    engine.stop();
  });

  it("both: during a drag, echoes arriving after the next write was sent are still recognised", async () => {
    const { engine, A, B } = setup({ direction: "both", strips: [{ kind: "ch", a: 1 }] });
    B.echo = false;
    A.operator("/ch/1/eq/1g", 1);
    await wait(15);
    A.operator("/ch/1/eq/1g", 2);
    await wait(15);
    // Both writes are out before either echo comes back.
    B.pushOnly("/ch/1/eq/1g", 1);
    B.pushOnly("/ch/1/eq/1g", 2);
    await wait(20);
    expect(B.bulkSets).to.have.length(2);
    expect(A.bulkSets).to.have.length(0);
    expect((await engine.status({ compare: false })).counters.echoesIgnored).to.equal(2);
    engine.stop();
  });

  it("an echo is consumed: the operator setting an earlier synced value again, within the window, is carried", async () => {
    // Regression: every value written stayed an "echo" for the whole window, so A toggling a bypass
    // 1 then 0 made B's operator setting 1 right after look like the echo of the first write.
    const { engine, A, B } = setup({ direction: "both", strips: [{ kind: "ch", a: 1 }] });
    A.operator("/ch/1/eq/on", 1);
    await wait(20);
    A.operator("/ch/1/eq/on", 0);
    await wait(20);
    expect(B.bulkSets.map((b) => b.assignments)).to.deep.equal([{ "eq.on": 1 }, { "eq.on": 0 }]);
    B.operator("/ch/1/eq/on", 1);
    await wait(20);
    expect(A.bulkSets.map((b) => b.assignments)).to.deep.equal([{ "eq.on": 1 }]);
    expect(A.state.get("/ch/1/eq/on")).to.equal(1);
    engine.stop();
  });

  it("drops a key's older remembered writes once a newer one is echoed", async () => {
    const { engine, A, B } = setup({ direction: "both", strips: [{ kind: "ch", a: 1 }] });
    B.echo = false;
    A.operator("/ch/1/eq/1g", 1);
    await wait(15);
    A.operator("/ch/1/eq/1g", 2);
    await wait(15);
    B.pushOnly("/ch/1/eq/1g", 2); // the newer write's echo: the console has moved past 1
    B.operator("/ch/1/eq/1g", 1); // so this 1 is the operator's
    await wait(20);
    expect(A.bulkSets.map((b) => b.assignments)).to.deep.equal([{ "eq.1g": 1 }]);
    engine.stop();
  });

  it("maps strip indexes when a != b, both ways", async () => {
    const { engine, A, B } = setup({ direction: "both", strips: [{ kind: "ch", a: 3, b: 7 }] });
    A.operator("/ch/3/eq/1g", 4);
    await wait(20);
    expect(B.writtenPaths()).to.deep.equal(["/ch/7/eq/1g"]);
    B.operator("/ch/7/dyn/thr", -12);
    B.operator("/ch/3/dyn/thr", -1); // B's ch 3 is not mapped
    await wait(20);
    expect(A.writtenPaths()).to.deep.equal(["/ch/3/dyn/thr"]);
    expect(A.state.get("/ch/3/dyn/thr")).to.equal(-12);
    engine.stop();
  });

  it("coalesces a burst on one strip into one write with the latest values", async () => {
    const { engine, A, B } = setup({ strips: [{ kind: "ch", a: 1 }] });
    for (let i = 1; i <= 10; i++) {
      A.operator("/ch/1/eq/1g", i);
    }
    A.operator("/ch/1/eq/1f", 1000);
    await wait(30);
    expect(B.bulkSets.map(({ base, assignments }) => ({ base, assignments }))).to.deep.equal([{ base: "/ch/1", assignments: { "eq.1g": 10, "eq.1f": 1000 } }]);
    engine.stop();
  });

  it("per-strip scopes replace the global ones", async () => {
    const { engine, A, B } = setup({ strips: [{ kind: "bus", a: 2, scopes: ["fader"] }] });
    A.operator("/bus/2/eq/1g", 3);
    A.operator("/bus/2/fdr", -3);
    await wait(20);
    expect(B.writtenPaths()).to.deep.equal(["/bus/2/fdr"]);
    engine.stop();
  });

  it("never writes a value the other console already holds, compared exactly", async () => {
    const { engine, A, B } = setup({ strips: [{ kind: "ch", a: 1 }] });
    B.operator("/ch/1/eq/1g", 3);
    A.operator("/ch/1/eq/1g", 3);
    await wait(20);
    expect(B.bulkSets).to.have.length(0);
    expect((await engine.status({ compare: false })).counters.skippedMatching).to.equal(1);
    // Regression: "already equal" used the echo guard's tolerance, so 3.01 was never sent over 3.
    A.operator("/ch/1/eq/1g", 3.01);
    await wait(20);
    expect(B.bulkSets.map((b) => b.assignments)).to.deep.equal([{ "eq.1g": 3.01 }]);
    engine.stop();
  });

  it("does nothing while disabled", async () => {
    const { engine, A, B } = setup({ strips: [{ kind: "ch", a: 1 }] });
    engine.configure(WingSyncConfigSchema.parse({ strips: [{ kind: "ch", a: 1 }] }));
    A.operator("/ch/1/eq/1g", 3);
    await wait(20);
    expect(B.bulkSets).to.have.length(0);
    engine.stop();
  });
});

describe("wing sync: initial sync and status", () => {
  const a = { "/ch/1/eq/1g": 3, "/ch/1/eq/on": 1, "/ch/1/fdr": 0, "/ch/1/name": "Kick" };
  const b = { "/ch/2/eq/1g": 0, "/ch/2/eq/on": 1, "/ch/2/fdr": -10, "/ch/2/name": "Other" };

  it("dry run reports only the differing keys under the strip's scopes, writing nothing", async () => {
    const { engine, B } = setup({ strips: [{ kind: "ch", a: 1, b: 2 }] }, a, b);
    const report = await engine.initialSync({ dryRun: true });
    expect(report).to.include({ dryRun: true, ok: true, totalChanged: 1 });
    expect(report.strips[0]).to.deep.include({ kind: "ch", a: 1, b: 2, edge: "A->B", status: "DRY RUN" });
    expect(report.strips[0]?.changed).to.deep.equal([{ key: "eq.1g", current: 0, next: 3 }]);
    expect(B.bulkSets).to.have.length(0);
    engine.stop();
  });

  it("pushes the diff, after which status reports the strip in sync; a forced edge the direction refuses is skipped", async () => {
    const { engine, A, B } = setup({ strips: [{ kind: "ch", a: 1, b: 2, scopes: ["eq", "name"] }] }, a, b);
    let status = await engine.status();
    expect(status.strips[0]).to.include({ outOfSync: 2 });
    const report = await engine.initialSync();
    expect(report.ok).to.equal(true);
    expect(report.strips[0]?.changed.map((c) => c.key).sort()).to.deep.equal(["eq.1g", "name"]);
    expect(B.state.get("/ch/2/name")).to.equal("Kick");
    expect(B.state.get("/ch/2/fdr")).to.equal(-10);
    status = await engine.status();
    expect(status.strips[0]).to.include({ outOfSync: 0, inSync: 3 });
    expect(status).to.include({ enabled: true, master: "A", consoleAttached: true, peerAttached: true });

    const refused = await engine.initialSync({ edge: "B->A" });
    expect(refused.strips[0]?.status).to.equal("SKIPPED");
    expect(A.bulkSets).to.have.length(0);
    // The echoes of the initial sync are not mistaken for operator moves.
    await wait(20);
    expect(A.bulkSets).to.have.length(0);
    engine.stop();
  });

  it("reports a missing console instead of throwing", async () => {
    const { engine } = setup({ strips: [{ kind: "ch", a: 1 }] });
    engine.attach("B", null);
    const report = await engine.initialSync();
    expect(report.ok).to.equal(false);
    expect(report.strips[0]).to.include({ status: "ERROR" });
    engine.stop();
  });
});

describe("wing sync: regressions", () => {
  it("ignores $ shadow pushes: in both with different DCA offsets there is no loop", async () => {
    // Regression: subscribed with "/*s", every fader change also arrives as its shadow (value after
    // the DCA). The shadow was synced as the fader, the other console's shadow came back as yet
    // another value, and the two consoles chased each other's DCA offset forever.
    const { engine, A, B } = setup({ direction: "both", strips: [{ kind: "ch", a: 1, scopes: ["fader"] }] });
    A.dcaOffset = -10;
    B.dcaOffset = 5;
    A.operator("/ch/1/fdr", -5);
    await wait(150);
    expect(B.bulkSets.map((b) => b.assignments)).to.deep.equal([{ fdr: -5 }]);
    expect(A.bulkSets).to.have.length(0);
    expect(B.state.get("/ch/1/fdr")).to.equal(-5);
    engine.stop();
  });

  it("initialSync({strips}) touches only synced strips; others are SKIPPED, not resolved anew", async () => {
    // Regression: a requested strip missing from the synced set fell back to resolveStripSync, which
    // ignores the "one strip of B has one source" exclusion: with ch 3 -> ch 7 listed, asking for
    // ch 7 overwrote B's ch 7 (fed by A's ch 3) with A's ch 7.
    const a = { "/ch/3/eq/1g": 3, "/ch/7/eq/1g": 7 };
    const b = { "/ch/7/eq/1g": 0 };
    const { engine, B } = setup({ syncAll: true, strips: [{ kind: "ch", a: 3, b: 7 }] }, a, b);
    const report = await engine.initialSync({ strips: [{ kind: "ch", a: 7 }, { kind: "bus", a: 1 }] });
    expect(report.strips.map((s) => [s.kind, s.a, s.status, s.error])).to.deep.equal([
      ["ch", 7, "SKIPPED", "not synced"],
      ["bus", 1, "SKIPPED", "not synced"],
    ]);
    expect(B.bulkSets).to.have.length(0);
    const real = await engine.initialSync({ strips: [{ kind: "ch", a: 3 }] });
    expect(real.strips[0]).to.include({ status: "OK", b: 7 });
    expect(B.state.get("/ch/7/eq/1g")).to.equal(3);
    engine.stop();
  });

  it("a failed write is retried with the same value, and a peer back from an error asks for a resync", async () => {
    // Regression: the failed value stayed "known" on the target, so the same value never went again.
    const { engine, A, B } = setup({ strips: [{ kind: "ch", a: 1 }] });
    B.failures.push({ ok: false, status: "VALUE ERROR" });
    A.operator("/ch/1/eq/1g", 3);
    await wait(20);
    expect(B.bulkSets).to.have.length(0);
    B.failures.push(new Error("socket closed"));
    A.operator("/ch/1/eq/1g", 3);
    await wait(20);
    expect(B.bulkSets).to.have.length(0);
    A.operator("/ch/1/eq/1g", 3);
    await wait(20);
    expect(B.bulkSets.map((b) => b.assignments)).to.deep.equal([{ "eq.1g": 3 }]);
    let status = await engine.status({ compare: false });
    expect(status.counters.errors).to.equal(2);
    // A failed live write left B unsynced for a while: flagged until a resync (here, a clean compare).
    expect(status.peer.needsResync).to.equal(true);
    expect(status.needsResync).to.equal(true);
    status = await engine.status({ compare: true });
    expect(status.strips[0]?.outOfSync).to.equal(0);
    expect(status.needsResync, "a compare without difference clears it").to.equal(false);

    engine.setPeerState("error", "timeout");
    engine.setPeerState("connected");
    status = await engine.status({ compare: false });
    expect(status.peer.needsResync).to.equal(true);
    // What B was thought to hold is forgotten: the same value goes again.
    A.operator("/ch/1/eq/1g", 3);
    await wait(20);
    expect(B.bulkSets).to.have.length(2);
    expect((await engine.initialSync({ dryRun: true })).ok).to.equal(true);
    expect((await engine.status({ compare: false })).peer.needsResync, "a dry run does not clear it").to.equal(true);
    await engine.initialSync();
    expect((await engine.status({ compare: false })).peer.needsResync).to.equal(false);
    engine.stop();
  });

  it("status and initial sync compare exactly", async () => {
    const { engine, B } = setup({ strips: [{ kind: "ch", a: 1 }] }, { "/ch/1/eq/1g": 3, "/ch/1/eq/1f": "1k50" }, { "/ch/1/eq/1g": 3.01, "/ch/1/eq/1f": 1500 });
    const status = await engine.status();
    expect(status.strips[0]).to.deep.include({ outOfSync: 1, inSync: 1, differing: ["eq.1g"] });
    const report = await engine.initialSync();
    expect(report.strips[0]?.changed).to.deep.equal([{ key: "eq.1g", current: 3.01, next: 3 }]);
    expect(B.state.get("/ch/1/eq/1g")).to.equal(3);
    engine.stop();
  });

  it("a console that cannot be asked: its code beside the words, in the strip's row, the report and lastError", async () => {
    const { engine, A, B } = setup({ strips: [{ kind: "ch", a: 1 }] }, { "/ch/1/eq/1g": 1 }, { "/ch/1/eq/1g": 2 });
    const words = "WING OSC request timed out after 1000ms";
    const failure = { code: "osc_timeout" };
    const refuse = async (): Promise<never> => {
      throw new WingOscTimeoutError(words);
    };
    const dump = B.dump.bind(B);
    B.dump = refuse;
    const row = (await engine.status({ compare: true })).strips[0];
    expect(row).to.deep.include({ error: words, failure });
    expect((await engine.initialSync()).strips[0]).to.deep.include({ status: "ERROR", error: words, failure });
    expect((await engine.status()).lastError).to.deep.include({ failure });
    B.dump = dump;
    // A live write.
    B.failures.push(new WingOscTimeoutError(words), new WingOscTimeoutError(words), new WingOscTimeoutError(words));
    engine.resetCounters();
    A.operator("/ch/1/eq/1g", 3);
    await wait(50);
    expect((await engine.status()).lastError).to.deep.include({ message: `/ch/1: ${words}`, failure });
    // Any other error has no code.
    engine.resetCounters();
    B.dump = async () => {
      throw new Error("a bug");
    };
    expect((await engine.initialSync()).strips[0]).to.include({ error: "a bug" }).and.not.have.property("failure");
    expect((await engine.status()).lastError).to.not.have.property("failure");
    engine.stop();
  });

  it("holds live writes during the initial sync of a strip and leaves out keys moved since the dump", async () => {
    // Regression: a live change made while the initial sync was dumping was written first, then
    // overwritten by the initial sync's older value.
    const { engine, A, B } = setup({ strips: [{ kind: "ch", a: 1 }] }, { "/ch/1/eq/1g": 3, "/ch/1/eq/2g": 1 }, { "/ch/1/eq/1g": 0, "/ch/1/eq/2g": 0 });
    let open!: () => void;
    B.dumpGate = new Promise<void>((resolve) => (open = resolve));
    const running = engine.initialSync();
    await wait(5); // A is dumped, B's dump is waiting
    A.operator("/ch/1/eq/1g", 5);
    await wait(20); // past the debounce: without the hold, this would already be written
    expect(B.bulkSets).to.have.length(0);
    B.dumpGate = null;
    open();
    const report = await running;
    expect(report.ok).to.equal(true);
    expect(B.bulkSets.map((b) => b.assignments)).to.deep.equal([{ "eq.2g": 1 }, { "eq.1g": 5 }]);
    expect(B.state.get("/ch/1/eq/1g")).to.equal(5);
    engine.stop();
  });

  it("sync writes are never journaled, even from inside a stale journal scope", async () => {
    // Regression: the peer client and its timers were created inside wing_sync_configure's
    // journal.runBatch scope, so every later live write to A read previous values (GETs on the
    // console) and recorded into that long-finished batch.
    const { WingMockServer } = await import("./wing-mock-server.js");
    const { WingOscClient } = await import("../../../src/plugins/wing/wing-osc-client.js");
    const { WingWriteJournal } = await import("../../../src/plugins/wing/wing-write-journal.js");
    const mock = new WingMockServer();
    const { oscPort } = await mock.start();
    const client = new WingOscClient({ host: "127.0.0.1", port: oscPort, requestTimeoutMs: 300 });
    await client.connect();
    const journal = new WingWriteJournal();
    client.setJournal(journal);
    let records = 0;
    let gets = 0;
    const record = journal.record.bind(journal);
    journal.record = (entries) => {
      records++;
      record(entries);
    };
    const get = client.get.bind(client);
    client.get = (path: string) => {
      gets++;
      return get(path);
    };
    const engine = new WingSyncEngine({ debounceMs: 5 });
    engine.configure(syncConfig({ master: "B", strips: [{ kind: "ch", a: 1, scopes: ["fader"] }] }));
    const B = new FakeConsole();
    engine.attach("A", client);
    engine.attach("B", B, { subscribe: true });
    try {
      await journal.runBatch("wing_sync_configure", async () => {
        // Like the peer's socket: born in the batch's scope, it fires after the batch is over.
        setTimeout(() => B.operator("/ch/1/fdr", -10), 20).unref();
      });
      await wait(150);
      expect(mock.getParam("/ch/1/fdr")).to.equal(-10);
      expect(records, "journal.record calls").to.equal(0);
      expect(gets, "previous-value GETs").to.equal(0);
      expect(journal.unsavedChanges().count).to.equal(1);
    } finally {
      engine.stop();
      await client.close();
      await mock.stop();
    }
  });

  it("journal.outsideBatch runs with no batch open", async () => {
    const { WingWriteJournal } = await import("../../../src/plugins/wing/wing-write-journal.js");
    const journal = new WingWriteJournal();
    await journal.runBatch("t", async () => {
      expect(journal.currentBatch()).to.not.equal(undefined);
      await journal.outsideBatch(async () => {
        await wait(1);
        expect(journal.currentBatch()).to.equal(undefined);
      });
    });
  });

  it("re-applying the same settings keeps pending writes; new settings keep those still valid", async () => {
    // Regression: every config save (any setting) re-configured the engine and dropped what was
    // waiting for its debounce.
    const { engine, A, B } = setup({ strips: [{ kind: "ch", a: 1 }, { kind: "ch", a: 2 }] });
    const engineWithSlowDebounce = engine as unknown as { debounceMs: number };
    engineWithSlowDebounce.debounceMs = 50;
    A.operator("/ch/1/eq/1g", 3);
    engine.configure(syncConfig({ strips: [{ kind: "ch", a: 1 }, { kind: "ch", a: 2 }] }));
    await wait(80);
    expect(B.bulkSets.map((b) => b.assignments)).to.deep.equal([{ "eq.1g": 3 }]);

    A.operator("/ch/1/eq/1g", 4);
    A.operator("/ch/2/eq/1g", 4);
    // ch 2 leaves sync: its pending write goes; ch 1's is still valid and is sent.
    engine.configure(syncConfig({ strips: [{ kind: "ch", a: 1 }] }));
    await wait(20);
    expect(B.bulkSets.map((b) => [b.base, b.assignments])).to.deep.equal([
      ["/ch/1", { "eq.1g": 3 }],
      ["/ch/1", { "eq.1g": 4 }],
    ]);
    engine.stop();
  });

  it("halt() turns sync off at once, its settings kept: a pending write dropped, nothing carried; false when off already or stopped, and stop() is not undone", async () => {
    const { engine, A, B } = setup({ strips: [{ kind: "ch", a: 1 }] });
    (engine as unknown as { debounceMs: number }).debounceMs = 50;
    A.operator("/ch/1/eq/1g", 3);
    expect(engine.halt()).to.equal(true);
    expect(engine.getConfig()).to.deep.equal({ ...syncConfig({ strips: [{ kind: "ch", a: 1 }] }), enabled: false });
    expect((await engine.status({ compare: false })).enabled).to.equal(false);
    A.operator("/ch/1/eq/1g", 4);
    await wait(80);
    expect(B.bulkSets, "the pending write dropped, the later move not carried").to.deep.equal([]);
    expect(engine.halt(), "off already").to.equal(false);
    engine.configure(syncConfig({ strips: [{ kind: "ch", a: 1 }] }));
    engine.stop();
    expect(engine.halt(), "stopped").to.equal(false);
    expect((engine as unknown as { stopped: boolean }).stopped, "still stopped").to.equal(true);
  });

  it("flush writes one chunk per section, plugin model first, keys in arrival order", async () => {
    const { engine, A, B } = setup({ strips: [{ kind: "ch", a: 1 }] });
    A.operator("/ch/1/dyn/thr", -20);
    A.operator("/ch/1/eq/1g", 1);
    A.operator("/ch/1/eq/2g", 1);
    A.operator("/ch/1/dyn/mdl", "COMP");
    A.operator("/ch/1/eq/1g", 2);
    await wait(30);
    expect(B.bulkSets.map((b) => Object.keys(b.assignments))).to.deep.equal([["dyn.mdl", "dyn.thr"], ["eq.2g", "eq.1g"]]);
    expect(B.bulkSets[0]?.opts).to.include({ journal: false });
    engine.stop();
  });

  it("does not carry a sidechain source between different strip indexes", async () => {
    const { engine, A, B } = setup({ strips: [{ kind: "ch", a: 3, b: 7, scopes: ["dyn", "gate"] }, { kind: "ch", a: 4, scopes: ["dyn"] }] }, {
      "/ch/3/dynsc/src": "CH.5", "/ch/3/gatesc/src": "CH.6", "/ch/3/dyn/thr": -10,
    }, { "/ch/7/dynsc/src": "OFF", "/ch/7/gatesc/src": "OFF", "/ch/7/dyn/thr": 0 });
    A.operator("/ch/3/dynsc/src", "CH.9");
    A.operator("/ch/4/dynsc/src", "CH.9"); // same index on both consoles: follows
    await wait(20);
    expect(B.writtenPaths()).to.deep.equal(["/ch/4/dynsc/src"]);
    const report = await engine.initialSync({ dryRun: true, strips: [{ kind: "ch", a: 3 }] });
    expect(report.strips[0]?.changed.map((c) => c.key)).to.deep.equal(["dyn.thr"]);
    engine.stop();
  });

  it("a disabled entry does not take its B strip away from syncAll", () => {
    const synced = listSyncedStrips(syncConfig({ syncAll: true, strips: [{ kind: "ch", a: 3, b: 7, enabled: false }] }));
    expect(synced.some((s) => s.kind === "ch" && s.a === 7 && s.b === 7)).to.equal(true);
    expect(synced.some((s) => s.kind === "ch" && s.a === 3)).to.equal(false);
  });

  it("validates peerHost against host and refuses empty scopes", () => {
    const sync = { enabled: true, peerHost: " WING.local " };
    expect(() => WingConfigSchema.parse({ host: "wing.local", sync })).to.throw(/must differ/);
    expect(() => WingConfigSchema.parse({ host: "wing.local", sync: { ...sync, enabled: false } })).to.not.throw();
    expect(() => WingConfigSchema.parse({ host: "10.0.0.1", sync })).to.not.throw();
    expect(() => WingSyncConfigSchema.parse({ scopes: [] })).to.throw(/scope/);
    expect(() => WingSyncConfigSchema.parse({ strips: [{ kind: "ch", a: 1, scopes: [] }] })).to.throw(/scope/);
  });

  it("after stop(), a write failing late records and publishes nothing; a throwing listener is contained", async () => {
    const { engine, A, B } = setup({ strips: [{ kind: "ch", a: 1 }] });
    let errors = 0;
    const warn = console.warn;
    console.warn = () => undefined;
    try {
      engine.on("sync-error", () => {
        errors++;
        throw new Error("listener bug");
      });
      B.failures.push({ ok: false, status: "VALUE ERROR" });
      A.operator("/ch/1/eq/1g", 1);
      await wait(20);
      expect(errors).to.equal(1);

      let release!: () => void;
      B.bulkSetGate = new Promise<void>((resolve) => (release = resolve));
      B.failures.push(new Error("late"));
      A.operator("/ch/1/eq/1g", 2);
      await wait(20); // the write is in flight
      engine.stop();
      release();
      await wait(10);
      expect(errors).to.equal(1);
      expect((await engine.status({ compare: false })).counters.errors).to.equal(1);
    } finally {
      console.warn = warn;
    }
  });
});

/** An engine on a hand-driven clock, both consoles subscribed. */
function setupWithClock(patch: Record<string, unknown> = {}, a: Record<string, Value> = {}, b: Record<string, Value> = {}) {
  let t = 1_000_000;
  const engine = new WingSyncEngine({ debounceMs: 5, echoWindowMs: 800, now: () => t });
  engine.configure(syncConfig(patch));
  const A = new FakeConsole(a);
  const B = new FakeConsole(b);
  engine.attach("A", A, { subscribe: true });
  engine.attach("B", B, { subscribe: true });
  return { engine, A, B, advance: (ms: number) => void (t += ms) };
}

function gate(console: FakeConsole): () => void {
  let open!: () => void;
  console.bulkSetGate = new Promise<void>((resolve) => (open = resolve));
  return () => {
    console.bulkSetGate = null;
    open();
  };
}

const BOTH = { direction: "both", scopes: ["fader", "mute", "eq"], strips: [{ kind: "ch", a: 1 }] };

describe("wing sync: second review regressions", () => {
  it("1: the echo window starts at the ack, so a write held in the console's queue past it is still recognised", async () => {
    // Regression: the window started when the write was sent; a queue holding it > 800 ms made its
    // late echo look like an operator move, written back to the source (A=-10, B=-5).
    const { engine, A, B, advance } = setupWithClock(BOTH);
    const open = gate(B);
    A.operator("/ch/1/fdr", -10);
    await wait(15); // the write to B is in flight, held in its queue
    advance(900);
    A.operator("/ch/1/fdr", -5);
    await wait(15);
    open();
    await wait(30);
    expect(A.bulkSets, "nothing written back to A").to.have.length(0);
    expect(A.state.get("/ch/1/fdr")).to.equal(-5);
    expect(B.state.get("/ch/1/fdr")).to.equal(-5);
    engine.stop();
  });

  it("2: a stored config whose sync section the stricter schema refuses still loads, sync alone disabled", () => {
    const base = { host: "10.0.0.1", showMode: true, boxMap: { A: [{ range: [1, 8], device: "DL16" }] } };
    for (const sync of [
      { enabled: true, peerHost: "10.0.0.1", scopes: ["eq"] },
      { enabled: false, scopes: [] },
      { enabled: true, peerHost: "10.0.0.2", strips: [{ kind: "ch", a: 1, scopes: [] }, { kind: "ch", a: 2 }] },
    ]) {
      const loaded = parseStoredWingConfig({ ...base, sync });
      expect(loaded, JSON.stringify(sync)).to.not.equal(null);
      expect(loaded!.config).to.deep.include({ host: "10.0.0.1", showMode: true });
      expect(loaded!.config.boxMap).to.deep.equal(base.boxMap);
      expect(loaded!.config.sync?.enabled).to.equal(false);
      expect(loaded!.syncIssue).to.match(/sync/);
    }
    const strips = parseStoredWingConfig({ ...base, sync: { enabled: true, peerHost: "10.0.0.2", strips: [{ kind: "ch", a: 1, scopes: [] }] } })!.config.sync?.strips;
    expect(strips?.[0]).to.include({ scopes: "inherit", enabled: false });
    // A field beyond repair goes back to its default, the rest of the section kept; not an object: set aside.
    const repairedField = parseStoredWingConfig({ ...base, sync: { enabled: true, master: "C", peerHost: "10.0.0.2" } })?.config;
    expect(repairedField?.host).to.equal("10.0.0.1");
    expect(repairedField?.sync).to.deep.include({ enabled: false, master: "A", peerHost: "10.0.0.2" });
    const setAside = parseStoredWingConfig({ ...base, sync: "yes" });
    expect(setAside?.config.sync).to.equal(undefined);
    expect(setAside?.syncInvalid).to.deep.equal({ raw: "yes" });
    // Valid: untouched.
    expect(parseStoredWingConfig({ ...base, sync: { enabled: false } })?.syncIssue).to.equal(null);
    // Saving stays strict.
    expect(() => WingConfigSchema.parse({ ...base, sync: { enabled: false, scopes: [] } })).to.throw(/scope/);
  });

  it("2: the plugin boots from such a config without persisting anything over it", async () => {
    const { WingPlugin } = await import("../../../src/plugins/wing/wing-plugin.js");
    const { EventBus } = await import("../../../src/core/event-bus.js");
    const stored = { host: "", showMode: true, boxMap: { A: [{ range: [1, 8], device: "DL16" }] }, sync: { enabled: false, scopes: [], peerHost: "10.0.0.2" } };
    let writes = 0;
    const store = { get: () => stored, set: async () => void writes++ };
    const plugin = new WingPlugin(store, new EventBus());
    const warn = console.warn;
    const warnings: string[] = [];
    console.warn = (...args: unknown[]) => void warnings.push(args.map(String).join(" "));
    try {
      await plugin.start();
      const config = plugin.getConfig() as { host: string; showMode: boolean; boxMap: unknown; sync?: WingSyncConfig };
      expect(config).to.deep.include({ host: "", showMode: true });
      expect(config.boxMap).to.deep.equal(stored.boxMap);
      expect(config.sync).to.deep.include({ enabled: false, peerHost: "10.0.0.2" });
      expect(writes, "nothing persisted").to.equal(0);
      expect(warnings.some((w) => /sync settings are no longer valid/.test(w))).to.equal(true);
      const engine = (plugin as unknown as { syncEngine: WingSyncEngine }).syncEngine;
      expect((await engine.status({ compare: false })).lastError?.message).to.match(/no longer valid/);
    } finally {
      console.warn = warn;
      await plugin.stop();
    }
  });

  it("3: console A back after missed heartbeats is desynced like B: known values forgotten, resync asked", async () => {
    const { engine, A, B } = setup({ ...BOTH, master: "B" }, { "/ch/1/eq/1g": 2 });
    expect((await engine.status({ compare: false })).needsResync, "sync just turned on").to.equal(true);
    B.operator("/ch/1/eq/1g", 2);
    await wait(20);
    // A pushed 2 earlier: known, so B's 2 is not written.
    A.pushOnly("/ch/1/eq/1g", 2);
    B.operator("/ch/1/eq/1g", 2);
    await wait(20);
    const before = A.bulkSets.length;
    expect((await engine.status()).needsResync, "a clean compare clears it").to.equal(false);
    engine.noteHeartbeat("A", false);
    engine.noteHeartbeat("A", true);
    expect((await engine.status({ compare: false })).needsResync, "one miss is not an outage").to.equal(false);
    A.pushOnly("/ch/1/eq/1g", 2); // known again (the first miss forgot it)
    engine.noteHeartbeat("A", false);
    engine.noteHeartbeat("A", false);
    engine.noteHeartbeat("A", true);
    const status = await engine.status({ compare: false });
    expect(status.needsResync).to.equal(true);
    expect(status.peer.needsResync, "the peer field stays B's").to.equal(false);
    B.operator("/ch/1/eq/1g", 2);
    await wait(20);
    expect(A.bulkSets.length, "A's known value was forgotten: written again").to.equal(before + 1);
    engine.stop();
  });

  it("3: the plugin's heartbeat of console A reaches the sync engine", async () => {
    const { WingPlugin } = await import("../../../src/plugins/wing/wing-plugin.js");
    const { EventBus } = await import("../../../src/core/event-bus.js");
    const plugin = new WingPlugin({ get: () => ({ host: "" }), set: async () => undefined }, new EventBus());
    const internals = plugin as unknown as { syncEngine: WingSyncEngine; onHeartbeat: (ok: boolean) => void };
    await plugin.start();
    const warn = console.warn;
    console.warn = () => undefined;
    try {
      internals.syncEngine.configure(syncConfig(BOTH));
      internals.onHeartbeat(false);
      internals.onHeartbeat(false);
      internals.onHeartbeat(true);
      expect((await internals.syncEngine.status({ compare: false })).needsResync).to.equal(true);
    } finally {
      console.warn = warn;
      await plugin.stop();
    }
  });

  it("console A's OSC port changing counts as another console A (needsResync), as a host change does", async () => {
    const { WingPlugin } = await import("../../../src/plugins/wing/wing-plugin.js");
    const { EventBus } = await import("../../../src/core/event-bus.js");
    let stored: unknown = { host: "", oscPort: 2223, warmCacheOnConnect: false };
    const plugin = new WingPlugin({ get: () => stored, set: async (c: unknown) => void (stored = c) }, new EventBus());
    const internals = plugin as unknown as { syncEngine: WingSyncEngine };
    await plugin.start();
    let replaced = 0;
    internals.syncEngine.consoleReplaced = () => void (replaced += 1);
    try {
      await plugin.setConfig({ ...(stored as object), showMode: true });
      expect(replaced, "an unrelated save").to.equal(0);
      await plugin.setConfig({ ...(stored as object), oscPort: 2300 });
      expect(replaced).to.equal(1);
    } finally {
      await plugin.stop();
    }
  });

  it("5: a value whose write is in flight is never skipped: a failed write cannot drop it for good", async () => {
    const { engine, A, B } = setup(BOTH);
    const open = gate(B);
    B.failures.push({ ok: false, status: "ERR" });
    A.operator("/ch/1/fdr", -10);
    await wait(15); // flush 1 in flight, will fail
    A.operator("/ch/1/fdr", -11);
    A.operator("/ch/1/fdr", -10);
    await wait(15); // flush 2: -10 again, must not be skipped as "already there"
    open();
    await wait(30);
    expect(B.state.get("/ch/1/fdr")).to.equal(-10);
    engine.stop();
  });

  it("5: going back to the value known before an in-flight write is written too", async () => {
    const { engine, A, B } = setup({ ...BOTH, direction: "toSlave" });
    B.pushOnly("/ch/1/fdr", -20); // B known to hold -20
    const open = gate(B);
    A.operator("/ch/1/fdr", -5);
    await wait(15); // -5 in flight
    A.operator("/ch/1/fdr", -20);
    await wait(15);
    open();
    await wait(30);
    expect(B.bulkSets.map((b) => b.assignments)).to.deep.equal([{ fdr: -5 }, { fdr: -20 }]);
    expect(B.state.get("/ch/1/fdr")).to.equal(-20);
    engine.stop();
  });

  it("6: peer B is in error only after two missed heartbeats; dropped writes and SKIPPED strips", async () => {
    const { engine, A } = setup({ strips: [{ kind: "ch", a: 1 }, { kind: "ch", a: 2, direction: "toMaster" }] });
    await engine.status(); // clean compare: clears the flag sync starts with
    engine.setPeerState("connected");
    engine.noteHeartbeat("B", false, "timeout");
    let status = await engine.status({ compare: false });
    expect(status.peer.state).to.equal("connected");
    engine.noteHeartbeat("B", true);
    expect((await engine.status({ compare: false })).needsResync).to.equal(false);
    engine.noteHeartbeat("B", false, "timeout");
    engine.noteHeartbeat("B", false, "timeout");
    status = await engine.status({ compare: false });
    expect(status.peer).to.include({ state: "error", error: "timeout", needsResync: false });
    engine.noteHeartbeat("B", true);
    status = await engine.status({ compare: false });
    expect(status.peer).to.include({ state: "connected", needsResync: true });
    // A forced edge leaves ch 2 SKIPPED, unchecked: the flag stays. A full run clears it.
    const report = await engine.initialSync({ edge: "A->B" });
    expect(report.strips.map((s) => s.status)).to.deep.equal(["OK", "SKIPPED"]);
    expect((await engine.status({ compare: false })).needsResync).to.equal(true);
    await engine.initialSync();
    expect((await engine.status({ compare: false })).needsResync).to.equal(false);
    // A write dropped (console B not attached) sets it.
    engine.attach("B", null);
    A.operator("/ch/1/eq/1g", 4);
    await wait(20);
    status = await engine.status({ compare: false });
    expect(status.counters.dropped).to.equal(1);
    expect(status.needsResync).to.equal(true);
    engine.stop();
  });

  it("7: an overdue echo left over does not swallow a later operator move to that value", async () => {
    const { engine, A, B } = setup(BOTH);
    B.echo = false; // the console lost (or merged) the echo
    A.operator("/ch/1/fdr", -10);
    await wait(20);
    expect(B.state.get("/ch/1/fdr")).to.equal(-10);
    B.operator("/ch/1/fdr", -3); // matches no write: the -10 left over is dropped
    await wait(20);
    expect(A.state.get("/ch/1/fdr")).to.equal(-3);
    B.operator("/ch/1/fdr", -10);
    await wait(20);
    expect(A.state.get("/ch/1/fdr"), "carried, not taken for the echo").to.equal(-10);
    engine.stop();
  });

  it("7: echoes are matched within half a console step, tighter than a plain write's read-back", () => {
    expect(syncEchoMatches(0, 0.015, "/ch/1/fdr")).to.equal(true);
    expect(syncEchoMatches(0, 0.04, "/ch/1/fdr"), "one step").to.equal(false);
    expect(syncEchoMatches(-45, -45.06, "/ch/1/fdr"), "coarser fader steps low down").to.equal(true);
    expect(syncEchoMatches(1000, 1004, "/ch/1/eq/1f")).to.equal(true);
    expect(syncEchoMatches(1000, 1015, "/ch/1/eq/1f"), "valuesMatch would take 1.5%").to.equal(false);
    expect(syncEchoMatches(100, 100.2, "/ch/1/eq/1f")).to.equal(true);
    expect(syncEchoMatches("1k50", 1500, "/ch/1/eq/1f")).to.equal(true);
    expect(syncEchoMatches(1, 0, "/ch/1/mute")).to.equal(false);
    expect(syncEchoMatches("Vox", "Vox ", "/ch/1/name")).to.equal(false);
  });

  it("8: an initial sync failing on a later chunk reports and publishes the chunks written before", async () => {
    const a = { "/ch/1/eq/1g": 3, "/ch/1/dyn/thr": -20 };
    const b = { "/ch/1/eq/1g": 0, "/ch/1/dyn/thr": 0 };
    const { engine, B } = setup({ scopes: ["eq", "dyn"], strips: [{ kind: "ch", a: 1 }] }, a, b);
    const writes: unknown[] = [];
    engine.on("write", (w: { assignments: unknown }) => writes.push(w.assignments));
    const bulkSet = B.bulkSet.bind(B);
    let n = 0;
    B.bulkSet = async (base, assignments, opts) => {
      if (++n === 2) {
        throw new Error("timeout");
      }
      return bulkSet(base, assignments, opts);
    };
    const report = await engine.initialSync();
    expect(report.ok).to.equal(false);
    expect(report.strips[0]).to.include({ status: "ERROR", error: "timeout" });
    expect(report.strips[0]?.changed).to.have.length(1);
    expect(writes).to.deep.equal([B.bulkSets[0]?.assignments]);
    engine.stop();
  });

  it("8: stop() during an initial sync writes no further chunk", async () => {
    const a = { "/ch/1/eq/1g": 3, "/ch/1/dyn/thr": -20, "/ch/1/gate/thr": -30 };
    const b = { "/ch/1/eq/1g": 0, "/ch/1/dyn/thr": 0, "/ch/1/gate/thr": 0 };
    const { engine, B } = setup({ scopes: ["eq", "dyn", "gate"], strips: [{ kind: "ch", a: 1 }] }, a, b);
    const open = gate(B);
    const running = engine.initialSync();
    await wait(10);
    engine.stop();
    open();
    await running;
    expect(B.bulkSets).to.have.length(1);
  });

  it("9: a value the target stores a hair differently is not differing; a key bouncing between the consoles trips the breaker", async () => {
    expect(syncValuesEqual(0.3, 0.3001)).to.equal(true);
    expect(syncValuesEqual(0.3, 0.301)).to.equal(false);
    expect(syncValuesEqual(1000, 1000.05)).to.equal(true);
    expect(syncValuesEqual(1000, 1000.5)).to.equal(false);

    const { engine, A, B } = setup(BOTH, { "/ch/1/eq/1g": 0.3 }, { "/ch/1/eq/1g": 0.3001 });
    const status = await engine.status();
    expect(status.strips[0]).to.deep.include({ outOfSync: 0 });

    // Two consoles that each move what they are sent beyond any echo tolerance: an endless loop.
    A.storeAs = (v) => v + 1;
    B.storeAs = (v) => v + 1;
    const errors: { message: string }[] = [];
    engine.on("sync-error", (e: { message: string }) => errors.push(e));
    A.operator("/ch/1/eq/1g", 0);
    await wait(250);
    const writes = A.bulkSets.length + B.bulkSets.length;
    expect(errors.some((e) => /bounced between the consoles/.test(e.message))).to.equal(true);
    expect(writes).to.be.lessThan(12);
    await wait(50);
    expect(A.bulkSets.length + B.bulkSets.length, "paused").to.equal(writes);
    expect((await engine.status({ compare: false })).needsResync).to.equal(true);
    engine.stop();
  });

  it("10: the same key moved on both consoles within one debounce: the master's value wins on both", async () => {
    for (const master of ["A", "B"] as const) {
      for (const order of ["A first", "B first"]) {
        const { engine, A, B } = setup({ ...BOTH, master });
        if (order === "A first") {
          A.operator("/ch/1/fdr", -7);
          B.operator("/ch/1/fdr", -3);
        } else {
          B.operator("/ch/1/fdr", -3);
          A.operator("/ch/1/fdr", -7);
        }
        await wait(40);
        const want = master === "A" ? -7 : -3;
        expect([A.state.get("/ch/1/fdr"), B.state.get("/ch/1/fdr")], `master ${master}, ${order}`).to.deep.equal([want, want]);
        expect((await engine.status({ compare: false })).counters.conflicts).to.equal(1);
        engine.stop();
      }
    }
  });

  it("10: a slave move made while the master's write to it is on its way loses to it", async () => {
    const { engine, A, B } = setup(BOTH);
    const open = gate(B);
    A.operator("/ch/1/fdr", -7);
    await wait(15); // the write to B is in flight
    B.operator("/ch/1/fdr", -3); // B's operator, but our -7 lands after
    open();
    await wait(40);
    expect(A.state.get("/ch/1/fdr")).to.equal(-7);
    expect(B.state.get("/ch/1/fdr")).to.equal(-7);
    engine.stop();
  });
});
