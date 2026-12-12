// Two-console sync: what syncs (resolution, directions per master, scopes) and how live changes
// move between two fake consoles without flooding or ping-ponging.

import { expect } from "chai";
import { EventEmitter } from "node:events";
import { WingConfigSchema, WingSyncConfigSchema, type WingSyncConfig } from "../../../src/plugins/wing/wing-config.js";
import {
  edgesFor,
  listSyncedStrips,
  parseStripPath,
  resolveStripSync,
  WingSyncEngine,
  type WingSyncEndpoint,
  type WingSyncSubscription,
} from "../../../src/plugins/wing/wing-sync.js";

type Value = number | string;

/** A console: a flat path -> value map, whose writes (and operator moves) are pushed back like the real one's. */
class FakeConsole implements WingSyncEndpoint {
  readonly state = new Map<string, Value>();
  readonly bulkSets: { base: string; assignments: Record<string, Value> }[] = [];
  private readonly handle = Object.assign(new EventEmitter(), { close: () => undefined });

  constructor(initial: Record<string, Value> = {}) {
    for (const [p, v] of Object.entries(initial)) this.state.set(p, v);
  }

  async dump(base: string): Promise<Record<string, Value>> {
    const out: Record<string, Value> = {};
    for (const [p, v] of this.state) {
      if (p.startsWith(`${base}/`)) out[p.slice(base.length + 1).replace(/\//g, ".")] = v;
    }
    return out;
  }

  async bulkSet(base: string, assignments: Record<string, Value>): Promise<{ ok: boolean; status: string }> {
    this.bulkSets.push({ base, assignments: { ...assignments } });
    for (const [k, v] of Object.entries(assignments)) {
      const path = `${base}/${k.replace(/\./g, "/")}`;
      this.state.set(path, v);
      // The console pushes every change, ours included — the echo the engine must recognise.
      setImmediate(() => this.handle.emit("change", { path, value: v }));
    }
    return { ok: true, status: "OK" };
  }

  subscribe(): WingSyncSubscription {
    return this.handle as unknown as WingSyncSubscription;
  }

  /** Someone moves a control on this console's surface. */
  operator(path: string, value: Value): void {
    this.state.set(path, value);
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

  it("both: an earlier echo landing after a later write is still recognised", async () => {
    const { engine, A, B } = setup({ direction: "both", strips: [{ kind: "ch", a: 1 }] });
    A.operator("/ch/1/eq/1g", 1);
    await wait(15);
    A.operator("/ch/1/eq/1g", 2);
    await wait(40);
    // Out-of-order echo of the first write:
    B.operator("/ch/1/eq/1g", 1);
    await wait(20);
    expect(A.bulkSets).to.have.length(0);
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
    for (let i = 1; i <= 10; i++) A.operator("/ch/1/eq/1g", i);
    A.operator("/ch/1/eq/1f", 1000);
    await wait(30);
    expect(B.bulkSets).to.deep.equal([{ base: "/ch/1", assignments: { "eq.1g": 10, "eq.1f": 1000 } }]);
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

  it("never writes a value the other console already holds", async () => {
    const { engine, A, B } = setup({ strips: [{ kind: "ch", a: 1 }] });
    B.operator("/ch/1/eq/1g", 3);
    A.operator("/ch/1/eq/1g", 3.01);
    await wait(20);
    expect(B.bulkSets).to.have.length(0);
    expect((await engine.status({ compare: false })).counters.skippedMatching).to.equal(1);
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
