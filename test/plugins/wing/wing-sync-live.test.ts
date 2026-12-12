// Two-console sync, third review: live behaviour against a console modelled like WingOscClient (one
// request at a time, in order), with and without an echo to the writer, with acks lost or never
// coming; plus the resync flag, the loop breaker, settings repaired at load and turning sync off.

import { expect } from "chai";
import { EventEmitter } from "node:events";
import { parseStoredWingConfig, WingSyncConfigSchema, type WingConfig, type WingSyncConfig } from "../../../src/plugins/wing/wing-config.js";
import type { WingPluginContext } from "../../../src/plugins/wing/wing-plugin.js";
import {
  SYNC_IN_FLIGHT_MAX_MS,
  syncEchoMatches,
  syncFaderStepDb,
  WingSyncEngine,
  type WingSyncEndpoint,
  type WingSyncEngineOptions,
  type WingSyncError,
  type WingSyncSubscription,
} from "../../../src/plugins/wing/wing-sync.js";
import { validateSyncConfig } from "../../../src/plugins/wing/wing-sync-ops.js";

type Value = number | string;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A console behind a serial FIFO client: one request at a time, `latency` ms each, in order. */
class SerialConsole implements WingSyncEndpoint {
  readonly state = new Map<string, Value>();
  readonly bulkSets: { base: string; assignments: Record<string, Value> }[] = [];
  private readonly handle = Object.assign(new EventEmitter(), { close: () => undefined });
  private chain: Promise<unknown> = Promise.resolve();
  /** Whether a write is pushed back to the writer at all (unknown on a real WING). */
  echo = true;
  /** Push the echo this long after the ack instead of before it (-1: before). */
  echoAfterAckMs = -1;
  latency = 0;
  /** The next writes are applied (and echoed) but their ack is lost: they reject like a timeout. */
  loseAck = 0;
  lostAckDelay = 20;
  /** Every write from now on never answers. */
  hang = false;
  /** The next writes are refused with this ack. */
  refuse = 0;
  /** How this console stores a value it is sent. */
  storeAs: (path: string, value: Value) => Value = (_p, v) => v;
  /** Called when a write is applied, before it is acked (a test clock's hop). */
  onApply: () => void = () => undefined;
  /** Called right before a write's echo is pushed (with `echoAfterAckMs`). */
  onEcho: () => void = () => undefined;
  depth = 0;
  maxDepth = 0;

  constructor(initial: Record<string, Value> = {}) {
    for (const [p, v] of Object.entries(initial)) this.state.set(p, v);
  }

  async dump(base: string): Promise<Record<string, Value>> {
    const out: Record<string, Value> = {};
    for (const [p, v] of this.state) if (p.startsWith(`${base}/`)) out[p.slice(base.length + 1).replace(/\//g, ".")] = v;
    return out;
  }

  bulkSet(base: string, assignments: Record<string, Value>): Promise<{ ok: boolean; status: string }> {
    this.depth++;
    this.maxDepth = Math.max(this.maxDepth, this.depth);
    const run = this.chain.then(async () => {
      try {
        if (this.hang) await new Promise(() => undefined);
        if (this.latency) await wait(this.latency);
        if (this.refuse > 0) {
          this.refuse--;
          return { ok: false, status: "VALUE ERROR" };
        }
        this.bulkSets.push({ base, assignments: { ...assignments } });
        const pushes: [string, Value][] = [];
        for (const [k, sent] of Object.entries(assignments)) {
          const path = `${base}/${k.replace(/\./g, "/")}`;
          const v = this.storeAs(path, sent);
          this.state.set(path, v);
          pushes.push([path, v]);
        }
        this.onApply();
        if (this.echo) {
          if (this.echoAfterAckMs < 0) for (const [p, v] of pushes) this.push(p, v);
          else
            setTimeout(() => {
              this.onEcho();
              pushes.forEach(([p, v]) => this.push(p, v));
            }, this.echoAfterAckMs);
        }
        if (this.loseAck > 0) {
          this.loseAck--;
          await wait(this.lostAckDelay);
          throw new Error("WING OSC request timed out after 1000ms");
        }
        return { ok: true, status: "OK" };
      } finally {
        this.depth--;
      }
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  subscribe(): WingSyncSubscription {
    return this.handle as unknown as WingSyncSubscription;
  }

  push(path: string, value: Value): void {
    this.handle.emit("change", { path, value });
  }

  operator(path: string, value: Value): void {
    this.state.set(path, value);
    this.push(path, value);
  }
}

function syncConfig(patch: Record<string, unknown> = {}): WingSyncConfig {
  return WingSyncConfigSchema.parse({ enabled: true, peerHost: "10.0.0.2", ...patch });
}

/** Engine on a hand-driven clock (or the real one with `real`), both consoles subscribed. */
function setup(patch: Record<string, unknown> = {}, opts: WingSyncEngineOptions & { real?: boolean } = {}) {
  let t = 1_000_000;
  const { real, ...engineOpts } = opts;
  const engine = new WingSyncEngine({ debounceMs: 5, echoWindowMs: 800, ...(real ? {} : { now: () => t }), ...engineOpts });
  engine.configure(syncConfig(patch));
  const A = new SerialConsole();
  const B = new SerialConsole();
  engine.attach("A", A, { subscribe: true });
  engine.attach("B", B, { subscribe: true });
  const errors: WingSyncError[] = [];
  engine.on("sync-error", (e: WingSyncError) => errors.push(e));
  return { engine, A, B, errors, advance: (ms: number) => void (t += ms) };
}

const BOTH = { direction: "both", scopes: ["fader", "mute", "eq", "sends"], strips: [{ kind: "ch", a: 1 }] };
const resync = async (engine: WingSyncEngine) => (await engine.status({ compare: false })).needsResync;

describe("wing sync (third review): one lane per strip", () => {
  it("1: a strip's flushes never overlap, so a slow console cannot get a stale value last", async () => {
    // Regression: two flushes of ch 1 were out at once; B answering slower than the debounce took
    // eq.1g 6 before the older eq.1g 1 and kept 1 (A = 6, B = 1).
    const { engine, A, B } = setup({ direction: "toSlave", scopes: ["fader", "eq"], strips: [{ kind: "ch", a: 1 }] }, { debounceMs: 30, real: true });
    B.latency = 50;
    A.operator("/ch/1/fdr", -10);
    A.operator("/ch/1/eq/1g", 1);
    await wait(40);
    A.operator("/ch/1/eq/1g", 3);
    A.operator("/ch/1/eq/1g", 6);
    await wait(400);
    expect(B.state.get("/ch/1/eq/1g")).to.equal(6);
    expect(B.bulkSets.map((b) => b.assignments)).to.deep.equal([{ fdr: -10 }, { "eq.1g": 1 }, { "eq.1g": 6 }]);
    expect(B.maxDepth, "one request per strip in B's queue").to.equal(1);
    engine.stop();
  });

  it("8: a scene recall on A (48 strips x many keys) keeps B's queue within one request per strip", async () => {
    const { engine, A, B } = setup({ direction: "toSlave", scopes: ["fader", "mute", "eq", "dyn", "gate"], syncAll: true }, { debounceMs: 30, real: true });
    B.latency = 2;
    const keys = ["fdr", "mute", "eq/1g", "eq/2g", "eq/3g", "dyn/thr", "gate/thr"];
    for (const [i, k] of keys.entries()) {
      for (let n = 1; n <= 40; n++) A.operator(`/ch/${n}/${k}`, k === "mute" ? 1 : -i - 1);
      for (let n = 1; n <= 8; n++) A.operator(`/aux/${n}/${k}`, k === "mute" ? 1 : -i - 1);
      await wait(10);
    }
    await engine.flushPending();
    expect(B.maxDepth).to.be.at.most(48);
    for (let n = 1; n <= 40; n++) expect(B.state.get(`/ch/${n}/gate/thr`), `ch ${n}`).to.equal(-7);
    expect((await engine.status({ compare: false })).counters.errors).to.equal(0);
    engine.stop();
  });

  it("8: a scene recall forgets what that console was thought to hold", async () => {
    const { engine, A, B } = setup({ master: "B", strips: [{ kind: "ch", a: 1, scopes: ["fader"] }] });
    A.push("/ch/1/fdr", -10); // A known to hold -10
    B.operator("/ch/1/fdr", -10);
    await wait(20);
    expect(A.bulkSets, "already there").to.have.length(0);
    A.push("/$ctl/lib/$actidx", 3);
    B.operator("/ch/1/fdr", -10);
    await wait(20);
    expect(A.bulkSets.map((b) => b.assignments)).to.deep.equal([{ fdr: -10 }]);
    engine.stop();
  });

  it("8: a burst of failures is emitted once a second, every one counted", async () => {
    const { engine, A, B, errors } = setup({ direction: "toSlave", scopes: ["fader"], syncAll: true }, { real: true });
    B.refuse = 1000;
    for (let n = 1; n <= 20; n++) A.operator(`/ch/${n}/fdr`, -n);
    await engine.flushPending();
    expect((await engine.status({ compare: false })).counters.errors).to.equal(20);
    expect(errors).to.have.length(1);
    await wait(1100);
    expect(errors).to.have.length(2);
    expect(errors[1]?.repeated).to.equal(19);
    engine.stop();
  });
});

describe("wing sync (third review): writes that throw or never answer", () => {
  it("2: a write whose ack is lost may have been applied: its late echo is not written back to the source", async () => {
    // Regression: a timeout was taken as "changed nothing" (forgotten); the console had applied it,
    // and its late echo was carried back to A as an operator move (A's fader jumped back to -10).
    const { engine, A, B } = setup(BOTH, { real: true });
    await engine.status();
    B.echo = false;
    B.loseAck = 1;
    B.lostAckDelay = 30;
    A.operator("/ch/1/fdr", -10);
    await wait(15);
    A.operator("/ch/1/fdr", -5);
    await wait(60);
    B.push("/ch/1/fdr", -10); // the late echoes, as from a busy console
    B.push("/ch/1/fdr", -5);
    await wait(200);
    expect(A.bulkSets, "nothing written back to A").to.have.length(0);
    expect([A.state.get("/ch/1/fdr"), B.state.get("/ch/1/fdr")]).to.deep.equal([-5, -5]);
    const status = await engine.status({ compare: false });
    expect(status.needsResync).to.equal(true);
    expect(status.counters.echoesIgnored).to.equal(2);
    engine.stop();
  });

  it("2: both writes timing out, their echoes coming after: nothing written back", async () => {
    const { engine, A, B } = setup(BOTH, { real: true });
    B.echo = false;
    B.loseAck = 2;
    B.lostAckDelay = 25;
    A.operator("/ch/1/fdr", -10);
    await wait(12);
    A.operator("/ch/1/fdr", -5);
    await wait(80);
    B.push("/ch/1/fdr", -10);
    await wait(20);
    B.push("/ch/1/fdr", -5);
    await wait(200);
    expect(A.bulkSets).to.have.length(0);
    expect(A.state.get("/ch/1/fdr")).to.equal(-5);
    engine.stop();
  });

  it("2: after a timeout the value is not assumed on the target: the same value is written again", async () => {
    const { engine, A, B } = setup({ ...BOTH, direction: "toSlave" });
    B.push("/ch/1/fdr", -20);
    B.loseAck = 1;
    A.operator("/ch/1/fdr", -10);
    await wait(60);
    A.operator("/ch/1/fdr", -20); // B may hold -10 or -20: not skipped as "already there"
    await wait(30);
    expect(B.bulkSets.map((b) => b.assignments)).to.deep.equal([{ fdr: -10 }, { fdr: -20 }]);
    engine.stop();
  });

  it("10: a write that never answers stops counting as in flight after SYNC_IN_FLIGHT_MAX_MS", async () => {
    // Regression: a hung write stayed in flight forever, and every later move of the key on B was
    // dropped as a conflict.
    const { engine, A, B, advance } = setup(BOTH);
    await engine.status();
    B.hang = true;
    A.operator("/ch/1/fdr", -10);
    await wait(15);
    B.operator("/ch/1/fdr", -4);
    await wait(15);
    expect(A.state.get("/ch/1/fdr"), "in flight: conflict").to.equal(-10);
    advance(SYNC_IN_FLIGHT_MAX_MS + 1000);
    B.operator("/ch/1/fdr", -3);
    await wait(15);
    expect(A.state.get("/ch/1/fdr")).to.equal(-3);
    expect(await resync(engine)).to.equal(true);
    engine.stop();
  });

  it("10: a slave move dropped as a conflict asks for a resync", async () => {
    const { engine, A, B } = setup(BOTH);
    await engine.status();
    expect(await resync(engine)).to.equal(false);
    B.latency = 30;
    A.operator("/ch/1/fdr", -7);
    await wait(15); // the write to B is in its queue
    B.operator("/ch/1/fdr", -3);
    await wait(60);
    expect([A.state.get("/ch/1/fdr"), B.state.get("/ch/1/fdr")]).to.deep.equal([-7, -7]);
    expect(await resync(engine)).to.equal(true);
    engine.stop();
  });
});

describe("wing sync (third review): echo guard, with or without an echo to the writer", () => {
  for (const echo of [true, false]) {
    it(`4: an operator toggling back to an earlier synced value is carried (console ${echo ? "echoes" : "does not echo"} writes)`, async () => {
      // Regression: without an echo, A muting 1 then 0 left both values as echo candidates for
      // 800 ms; B's operator muting within that time was dropped as the echo of the first write.
      const { engine, A, B } = setup(BOTH, { real: true });
      B.echo = echo;
      A.operator("/ch/1/mute", 1);
      await wait(15);
      A.operator("/ch/1/mute", 0);
      await wait(15);
      B.operator("/ch/1/mute", 1);
      await wait(250);
      expect([A.state.get("/ch/1/mute"), B.state.get("/ch/1/mute")]).to.deep.equal([1, 1]);
      expect(B.bulkSets.map((b) => b.assignments)).to.deep.equal([{ mute: 1 }, { mute: 0 }]);
      engine.stop();
    });

    it(`9: a one-step nudge on B right after a sync write is carried (console ${echo ? "echoes" : "does not echo"})`, async () => {
      for (const [level, path] of [[-45, "/ch/1/fdr"], [0, "/ch/1/fdr"], [-70, "/ch/1/fdr"], [-20, "/ch/1/send/1/lvl"]] as const) {
        const { engine, A, B } = setup(BOTH);
        B.echo = echo;
        A.operator(path, level);
        await wait(15);
        const nudged = level - syncFaderStepDb(level);
        B.operator(path, nudged);
        await wait(15);
        expect(A.state.get(path), `${path} ${level} -> ${nudged}`).to.equal(nudged);
        engine.stop();
      }
    });
  }

  it("4: a console pushing after it acks, a newer write acked before the older echo: nothing written back", async () => {
    const { engine, A, B } = setup(BOTH, { real: true });
    B.echoAfterAckMs = 20;
    A.operator("/ch/1/fdr", -10);
    await wait(8);
    A.operator("/ch/1/fdr", -5); // sent and acked before the echo of -10 comes
    await wait(250);
    expect(A.bulkSets).to.have.length(0);
    expect((await engine.status({ compare: false })).counters.echoesIgnored).to.equal(2);
    engine.stop();
  });

  it("9: echo tolerance is strictly under half a step, faders and send levels alike", () => {
    for (let level = -80; level <= 10; level += 0.5) {
      for (const path of ["/ch/1/fdr", "/ch/1/send/3/lvl", "/ch/1/main/1/lvl"]) {
        const step = syncFaderStepDb(level);
        expect(syncEchoMatches(level, level, path)).to.equal(true);
        expect(syncEchoMatches(level, level - step, path), `${path} ${level} one step down`).to.equal(false);
        expect(syncEchoMatches(level, level + step, path), `${path} ${level} one step up`).to.equal(false);
        expect(syncEchoMatches(level, level - step / 2, path), `${path} ${level} half a step`).to.equal(false);
        expect(syncEchoMatches(level, level + step / 3, path), `${path} ${level} a third of a step`).to.equal(true);
      }
    }
    expect(syncEchoMatches("-oo", -144, "/ch/1/fdr")).to.equal(true);
    expect(syncEchoMatches("-oo", -142.6, "/ch/1/fdr")).to.equal(false);
  });
});

describe("wing sync (third review): loop breaker", () => {
  /** Each console stores what it is sent `delta` off and pushes it right after its ack; every hop takes `hopMs`. */
  function looping(hopMs: number, opts: WingSyncEngineOptions = {}) {
    const rig = setup({ ...BOTH, scopes: ["eq", "mute"] }, { debounceMs: 1, ...opts });
    for (const [c, delta] of [[rig.A, 0.3], [rig.B, -0.3]] as const) {
      c.echoAfterAckMs = 2;
      c.storeAs = (path, v) => (path.endsWith("/eq/1g") ? Number(v) + delta : v);
      c.onApply = () => rig.advance(hopMs);
    }
    return rig;
  }

  it("3: a slow loop (160 ms a hop) is caught, and only that key is paused", async () => {
    // Regression: reversals were counted within one second, so 7 hops at 160 ms never tripped it.
    const { engine, A, B, errors } = looping(160, { loopPauseMs: 60_000 });
    A.operator("/ch/1/eq/1g", 3);
    await wait(200);
    expect(errors.map((e) => e.message).join()).to.match(/eq\.1g bounced between the consoles/);
    const status = await engine.status({ compare: false });
    expect(status.pausedKeys.map((p) => [p.strip, p.key])).to.deep.equal([["ch 1", "eq.1g"]]);
    expect(status.needsResync).to.equal(true);
    const writes = A.bulkSets.length + B.bulkSets.length;
    expect(writes).to.be.lessThan(12);
    await wait(50);
    expect(A.bulkSets.length + B.bulkSets.length, "paused").to.equal(writes);
    // The strip is not paused: another key still syncs.
    A.operator("/ch/1/mute", 1);
    await wait(30);
    expect(B.state.get("/ch/1/mute")).to.equal(1);
    engine.stop();
  });

  it("3: a console answering our write 250 ms later, a few steps off, is still a loop", async () => {
    const { engine, A, B, errors, advance } = looping(0, { loopPauseMs: 60_000 });
    for (const c of [A, B]) c.onEcho = () => advance(250);
    A.operator("/ch/1/eq/1g", 3);
    await wait(200);
    expect(errors.map((e) => e.message).join()).to.match(/eq\.1g bounced/);
    expect(A.bulkSets.length + B.bulkSets.length).to.be.lessThan(12);
    engine.stop();
  });

  it("3: when the pause ends, the master's value is written once and the slave's own rounding of it is accepted", async () => {
    const { engine, A, B, errors } = looping(160, { loopPauseMs: 100 });
    A.operator("/ch/1/eq/1g", 3);
    await wait(80);
    expect(errors).to.have.length(1);
    const masterValue = A.state.get("/ch/1/eq/1g") as number;
    await wait(300);
    expect(B.bulkSets.at(-1)?.assignments).to.deep.equal({ "eq.1g": masterValue });
    expect(B.state.get("/ch/1/eq/1g")).to.be.closeTo(masterValue - 0.3, 1e-9);
    expect(A.state.get("/ch/1/eq/1g")).to.equal(masterValue);
    const writes = A.bulkSets.length + B.bulkSets.length;
    await wait(200);
    expect(A.bulkSets.length + B.bulkSets.length, "the loop did not start again").to.equal(writes);
    expect(errors).to.have.length(1);
    engine.stop();
  });

  it("3: two people riding the same fader on both consoles is not a loop", async () => {
    const { engine, A, B, errors, advance } = setup(BOTH);
    for (let i = 0; i < 20; i++) {
      (i % 2 ? A : B).operator("/ch/1/fdr", -20 + i * 0.5);
      await wait(8);
      advance(120);
    }
    expect(errors).to.deep.equal([]);
    expect((await engine.status({ compare: false })).pausedKeys).to.deep.equal([]);
    expect([A.state.get("/ch/1/fdr"), B.state.get("/ch/1/fdr")]).to.deep.equal([-10.5, -10.5]);
    engine.stop();
  });
});

describe("wing sync (third review): needsResync", () => {
  it("5: an initial sync whose strips were all SKIPPED, or a compare of no strip, does not clear it", async () => {
    const { engine, A, B } = setup({ direction: "toSlave", scopes: ["fader"], strips: [{ kind: "ch", a: 1 }] });
    A.state.set("/ch/1/fdr", -10);
    B.state.set("/ch/1/fdr", 0);
    expect(await resync(engine)).to.equal(true);
    const report = await engine.initialSync({ edge: "B->A" });
    expect(report.strips.map((s) => s.status)).to.deep.equal(["SKIPPED"]);
    expect(await resync(engine)).to.equal(true);
    expect(B.state.get("/ch/1/fdr")).to.equal(0);

    const empty = setup({ direction: "both", scopes: ["fader"], strips: [] });
    await empty.engine.status({ compare: true });
    expect(await resync(empty.engine), "nothing was compared").to.equal(true);
    engine.stop();
    empty.engine.stop();
  });

  it("5: a reason to resync that comes up while a check runs is not cleared by it", async () => {
    const { engine, A, B } = setup({ direction: "toSlave", scopes: ["fader"], strips: [{ kind: "ch", a: 1 }] });
    A.state.set("/ch/1/fdr", -10);
    B.latency = 20;
    const running = engine.initialSync();
    await wait(5);
    engine.noteHeartbeat("A", false);
    engine.noteHeartbeat("A", false);
    engine.noteHeartbeat("A", true); // A back from an outage, mid-run
    const report = await running;
    expect(report.strips.map((s) => s.status)).to.deep.equal(["OK"]);
    expect(await resync(engine)).to.equal(true);
    await engine.initialSync();
    expect(await resync(engine)).to.equal(false);
    engine.stop();
  });

  it("11: sync turned on, or pointed at another peer, starts with needsResync; the first missed heartbeat forgets what B held", async () => {
    const { engine, A, B } = setup({ direction: "toSlave", scopes: ["fader"], strips: [{ kind: "ch", a: 1 }] });
    expect((await engine.status({ compare: false })).peer.needsResync).to.equal(true);
    await engine.status();
    expect(await resync(engine)).to.equal(false);
    engine.configure(syncConfig({ direction: "toSlave", scopes: ["fader"], strips: [{ kind: "ch", a: 1 }] }));
    expect(await resync(engine), "same settings").to.equal(false);
    engine.configure(syncConfig({ direction: "toSlave", scopes: ["fader", "mute"], strips: [{ kind: "ch", a: 1 }] }));
    expect(await resync(engine), "same peer").to.equal(false);
    engine.configure(syncConfig({ peerHost: "10.0.0.3", direction: "toSlave", scopes: ["fader", "mute"], strips: [{ kind: "ch", a: 1 }] }));
    expect(await resync(engine), "another peer").to.equal(true);
    await engine.status();

    B.push("/ch/1/fdr", -10);
    A.operator("/ch/1/fdr", -10);
    await wait(15);
    expect(B.bulkSets, "known to be there").to.have.length(0);
    engine.noteHeartbeat("B", false);
    A.operator("/ch/1/fdr", -10);
    await wait(15);
    expect(B.bulkSets, "forgotten at the first miss").to.have.length(1);
    expect(await resync(engine), "one miss is not an outage").to.equal(false);
    engine.stop();
  });
});

describe("wing sync (third review): settings changing under a running sync", () => {
  function fortyChannels() {
    const rig = setup({ direction: "toSlave", scopes: ["fader"], syncAll: true });
    for (let n = 1; n <= 40; n++) {
      rig.A.state.set(`/ch/${n}/fdr`, -10);
      rig.B.state.set(`/ch/${n}/fdr`, 0);
    }
    rig.B.latency = 3;
    return rig;
  }

  it("7: turning sync off stops an initial sync in progress", async () => {
    const { engine, B } = fortyChannels();
    const running = engine.initialSync();
    await wait(30);
    const before = B.bulkSets.length;
    engine.configure(syncConfig({ enabled: false, direction: "toSlave", scopes: ["fader"], syncAll: true }));
    const report = await running;
    expect(B.bulkSets.length).to.be.at.most(before + 1);
    expect(report.strips.filter((s) => s.status === "SKIPPED").length).to.be.greaterThan(0);
    engine.stop();
  });

  it("7: a strip excluded mid-run is not written, and the run does not clear needsResync", async () => {
    const { engine, B } = fortyChannels();
    const running = engine.initialSync();
    await wait(20);
    engine.configure(syncConfig({ direction: "toSlave", scopes: ["fader"], syncAll: true, strips: [{ kind: "ch", a: 30, enabled: false }] }));
    const report = await running;
    expect(B.state.get("/ch/30/fdr")).to.equal(0);
    expect(report.strips.find((s) => s.a === 30)).to.include({ status: "SKIPPED" });
    expect(await resync(engine)).to.equal(true);
    engine.stop();
  });
});

describe("wing sync (third review): settings", () => {
  const ctxWith = (sync: WingSyncConfig | undefined) => ({ getConfig: () => ({ host: "10.0.0.1", sync }) }) as unknown as WingPluginContext;

  it("12: turning sync off works even when the rest of the body is invalid", () => {
    const current = syncConfig({ scopes: ["fader"], strips: [{ kind: "ch", a: 1 }] });
    for (const body of [{ enabled: false, scopes: [] }, { enabled: false, strips: [{ kind: "ch", a: 1 }, { kind: "ch", a: 1 }] }, { enabled: false, peerOscPort: 0 }]) {
      expect(validateSyncConfig(ctxWith(current), body), JSON.stringify(body)).to.deep.equal({ ...current, enabled: false });
    }
    expect(() => validateSyncConfig(ctxWith(current), { enabled: true, scopes: [] })).to.throw(/scope/);
  });

  it("6: a stored sync section is repaired strip by strip, the rest kept and the raw section returned", () => {
    const raw = {
      enabled: true,
      peerHost: "10.0.0.2",
      scopes: ["fader", "oldscope"],
      strips: [
        { kind: "ch", a: 1 },
        { kind: "ch", a: 1, b: 2 }, // duplicate on A: dropped
        { kind: "ch", a: 41 }, // out of range: dropped
        { kind: "ch", a: 3, b: 7, scopes: ["fader", "oldscope"] }, // disabled, kept as an exclusion
        { kind: "ch", a: 5, enabled: false },
      ],
    };
    const loaded = parseStoredWingConfig({ host: "10.0.0.1", sync: raw });
    expect(loaded?.syncInvalid).to.deep.equal({ raw });
    expect(loaded?.config.sync).to.deep.include({ enabled: false, peerHost: "10.0.0.2", scopes: ["fader"] });
    expect(loaded?.config.sync?.strips).to.deep.equal([
      { kind: "ch", a: 1, direction: "inherit", scopes: "inherit" },
      { kind: "ch", a: 3, b: 7, enabled: false, direction: "inherit", scopes: "inherit" },
      { kind: "ch", a: 5, enabled: false, direction: "inherit", scopes: "inherit" },
    ]);
  });

  it("6: sync and another field both invalid: every field that parses is kept", () => {
    const boxMap = { A: [{ range: [1, 8], device: "DL16" }] };
    const loaded = parseStoredWingConfig({ host: "10.0.0.1", showMode: "yes", boxMap, sync: { enabled: true, peerHost: "10.0.0.2", scopes: [] } });
    expect(loaded).to.not.equal(null);
    expect(loaded!.config).to.deep.include({ host: "10.0.0.1", showMode: false });
    expect(loaded!.config.boxMap).to.deep.equal(boxMap);
    expect(loaded!.config.sync).to.deep.include({ enabled: false, peerHost: "10.0.0.2" });
    expect(loaded!.otherIssue).to.match(/showMode/);
    expect(loaded!.syncIssue).to.match(/scope/);
  });

  it("6: the plugin writes an untouched invalid sync section back as stored; the issue stays until sync is saved", async () => {
    const { WingPlugin } = await import("../../../src/plugins/wing/wing-plugin.js");
    const { EventBus } = await import("../../../src/core/event-bus.js");
    const rawSync = { enabled: true, peerHost: "10.0.0.2", scopes: [], strips: [{ kind: "ch", a: 41 }] };
    const saved: Record<string, unknown>[] = [];
    const store = { get: () => ({ host: "", sync: rawSync }), set: async (c: unknown) => void saved.push(c as Record<string, unknown>) };
    const plugin = new WingPlugin(store, new EventBus());
    const warn = console.warn;
    console.warn = () => undefined;
    try {
      await plugin.start();
      const engine = (plugin as unknown as { syncEngine: WingSyncEngine }).syncEngine;
      expect((await engine.status({ compare: false })).configIssue).to.match(/no longer valid/);
      const config = plugin.getConfig() as WingConfig;
      expect(config.sync?.enabled).to.equal(false);
      // An unrelated save: the stored sync section goes back as it was.
      await plugin.setConfig({ ...config, showMode: true });
      expect(saved.at(-1)?.sync).to.deep.equal(rawSync);
      expect((plugin.getConfig() as WingConfig).showMode).to.equal(true);
      engine.resetCounters();
      expect((await engine.status({ compare: false })).configIssue, "sticky").to.match(/no longer valid/);
      // Sync saved: the new settings are stored, the issue is over.
      const next = syncConfig({ enabled: false, scopes: ["eq"] });
      await plugin.setConfig({ ...(plugin.getConfig() as WingConfig), sync: next });
      expect(saved.at(-1)?.sync).to.deep.equal(next);
      expect((await engine.status({ compare: false })).configIssue).to.equal(null);
    } finally {
      console.warn = warn;
      await plugin.stop();
    }
  });
});
