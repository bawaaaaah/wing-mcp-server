// Two-console sync, third review: live behaviour against a console modelled like WingOscClient (one
// request at a time, in order), with and without an echo to the writer, with acks lost or never
// coming; plus the resync flag, the loop breaker, settings repaired at load and turning sync off.

import { expect } from "chai";
import { EventEmitter } from "node:events";
import { parseStoredWingConfig, WingSyncConfigSchema, type WingConfig, type WingSyncConfig } from "../../../src/plugins/wing/wing-config.js";
import type { WingPluginContext } from "../../../src/plugins/wing/wing-plugin.js";
import {
  SYNC_ECHO_SETTLE_MS,
  SYNC_META_CACHE_MAX,
  syncMetaCacheSize,
  SYNC_IN_FLIGHT_MAX_MS,
  SYNC_REACTION_HOLD_MS,
  SYNC_TRIPPED_MEMORY_MS,
  SYNC_UNANSWERED_MS,
  syncEchoMatches,
  syncFaderStepDb,
  syncValuesEqual,
  WingSyncEngine,
  type WingSyncEndpoint,
  type WingSyncEngineOptions,
  type WingSyncLastError,
  type WingSyncSubscription,
} from "../../../src/plugins/wing/wing-sync.js";
import { syncChangesNeedingConfirm } from "./gate-reasons.js";
import { validateSyncConfig } from "../../../src/plugins/wing/wing-sync-ops.js";
import { WingQueueOverflowError, WingQueueWaitTimeoutError, WingValueError } from "../../../src/plugins/wing/wing-errors.js";

type Value = number | string;
/** A console's echo lag after the ack well past a write's round trip (the sixth review's replays use 60 ms). */
const SYNC_LATE_ECHO_MS = 60;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/**
 * Resolves once `done()` holds, or after `ms` all the same (the assertions that follow then say what
 * went wrong): what runs on the engine's timers may run late on a loaded machine.
 */
async function until(done: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!done() && Date.now() < end) {
    await wait(5);
  }
}
/** Resolves when `console` next applies a write (its onApply hook), the write landing there. */
const nextApply = (target: SerialConsole): Promise<void> => new Promise((resolve) => (target.onApply = resolve));

/** A console behind a serial FIFO client: one request at a time, `latency` ms each, in order. */
class SerialConsole implements WingSyncEndpoint {
  readonly state = new Map<string, Value>();
  readonly bulkSets: { base: string; assignments: Record<string, Value> }[] = [];
  /** How many times the engine closed the subscription handle. */
  closes = 0;
  private readonly handle = Object.assign(new EventEmitter(), { close: () => void this.closes++ });
  private chain: Promise<unknown> = Promise.resolve();
  /** Whether a write is pushed back to the writer at all (unknown on a real WING). */
  echo = true;
  /** Push the echo this long after the ack instead of before it (-1: before). */
  echoAfterAckMs = -1;
  /**
   * A late echo (`echoAfterAckMs`) pushes what the console holds by then, not the value written: a
   * console pushes its changes in order, so an operator's move made since was pushed after the
   * write's own change (what the engine sees then is that move, twice), never before it.
   */
  echoCurrent = false;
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
    for (const [p, v] of Object.entries(initial)) {
      this.state.set(p, v);
    }
  }

  async dump(base: string): Promise<Record<string, Value>> {
    const out: Record<string, Value> = {};
    for (const [p, v] of this.state) {
      if (p.startsWith(`${base}/`)) {
        out[p.slice(base.length + 1).replace(/\//g, ".")] = v;
      }
    }
    return out;
  }

  bulkSet(base: string, assignments: Record<string, Value>): Promise<{ ok: boolean; status: string }> {
    this.depth++;
    this.maxDepth = Math.max(this.maxDepth, this.depth);
    const run = this.chain.then(async () => {
      try {
        if (this.hang) {
          await new Promise(() => undefined);
        }
        if (this.latency) {
          await wait(this.latency);
        }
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
          if (this.echoAfterAckMs < 0) {
            for (const [p, v] of pushes) {
              this.push(p, v);
            }
          } else {
            setTimeout(() => {
              this.onEcho();
              pushes.forEach(([p, v]) => this.push(p, this.echoCurrent ? (this.state.get(p) as Value) : v));
            }, this.echoAfterAckMs);
          }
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
  const errors: WingSyncLastError[] = [];
  engine.on("sync-error", (e: WingSyncLastError) => errors.push(e));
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
      for (let n = 1; n <= 40; n++) {
        A.operator(`/ch/${n}/${k}`, k === "mute" ? 1 : -i - 1);
      }
      for (let n = 1; n <= 8; n++) {
        A.operator(`/aux/${n}/${k}`, k === "mute" ? 1 : -i - 1);
      }
      await wait(10);
    }
    await engine.flushPending();
    expect(B.maxDepth).to.be.at.most(48);
    for (let n = 1; n <= 40; n++) {
      expect(B.state.get(`/ch/${n}/gate/thr`), `ch ${n}`).to.equal(-7);
    }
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
    for (let n = 1; n <= 20; n++) {
      A.operator(`/ch/${n}/fdr`, -n);
    }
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

    it(`9: a one-step nudge on B after a sync write is carried (console ${echo ? "echoes" : "does not echo"})`, async () => {
      for (const [level, path] of [[-45, "/ch/1/fdr"], [0, "/ch/1/fdr"], [-70, "/ch/1/fdr"], [-20, "/ch/1/send/1/lvl"]] as const) {
        const { engine, A, B } = setup(BOTH);
        B.echo = echo;
        // After the write landed on B, not a fixed time after the move on A: on a loaded machine the
        // debounce runs late, and a nudge made while the write is in flight is a conflict (fifth review).
        const landed = nextApply(B);
        A.operator(path, level);
        await landed;
        await wait(10); // and acked: a timer runs after the ack's promise callbacks, however late
        // A console echoing our write has used up its reaction with the echo: a nudge right after is
        // the operator's. One that does not echo was never seen to push our writes back: a push near
        // our value right after it is held (SYNC_REACTION_HOLD_MS), then carried (fifth review 1).
        const nudged = level - syncFaderStepDb(level);
        B.operator(path, nudged);
        await wait(echo ? 15 : SYNC_REACTION_HOLD_MS + 30);
        await until(() => A.state.get(path) === nudged);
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
  function looping(hopMs: number, opts: WingSyncEngineOptions = {}, delta = 3) {
    const rig = setup({ ...BOTH, scopes: ["eq", "mute"] }, { debounceMs: 1, ...opts });
    for (const [c, d] of [[rig.A, delta], [rig.B, -delta]] as const) {
      c.echoAfterAckMs = 2;
      c.storeAs = (path, v) => (path.endsWith("/eq/1g") ? Number(v) + d : v);
      c.onApply = () => rig.advance(hopMs);
    }
    return rig;
  }

  it("3: a slow loop (160 ms a hop) is caught, and only that key is paused", async () => {
    // Regression: reversals were counted within one second, so 7 hops at 160 ms never tripped it.
    // (Each console stores the value 3 dB off: far, so not taken as its own rounding of our write.)
    const { engine, A, B, errors } = looping(160, { loopPauseMs: 60_000 });
    A.operator("/ch/1/eq/1g", 3);
    await wait(200);
    expect(errors.map((e) => e.message).join()).to.match(/^ch 1 eq\.1g bounced between the consoles/);
    expect(errors[0]?.strip).to.equal("ch 1");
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

  it("3 (fifth review 1): a console answering 250 ms later, 0.3 dB off, is no longer taken as storing our write: the breaker catches the loop", async () => {
    // Fourth review 2 took any push within 500 ms and max(0.5, 2%) of our write as the console's own
    // take on it: an operator's 3 -> 3.3 dB nudge was dropped silently. Now "near" is a hair
    // (1e-3 relative for a gain) and SYNC_NEAR_REACTION_MS: such a console bounces, and the
    // breaker pauses the key and asks for a resync.
    const { engine, A, B, errors, advance } = looping(0, { loopPauseMs: 60_000 }, 0.3);
    for (const c of [A, B]) {
      c.onEcho = () => advance(250);
    }
    await engine.status({ compare: true });
    A.operator("/ch/1/eq/1g", 3);
    await wait(200);
    expect(errors.map((e) => e.message).join()).to.match(/^ch 1 eq\.1g bounced between the consoles/);
    const status = await engine.status({ compare: false });
    expect(status.needsResync).to.equal(true);
    expect(status.resyncReason).to.equal("paused-key");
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
    expect(B.state.get("/ch/1/eq/1g")).to.be.closeTo(masterValue - 3, 1e-9);
    expect(A.state.get("/ch/1/eq/1g")).to.equal(masterValue);
    const writes = A.bulkSets.length + B.bulkSets.length;
    await wait(200);
    expect(A.bulkSets.length + B.bulkSets.length, "the loop did not start again").to.equal(writes);
    expect(errors).to.have.length(1);
    // Fourth review 2 (T1a): the key is remembered; the next single move is not a new loop.
    A.operator("/ch/1/eq/1g", 6);
    await wait(100);
    expect(B.bulkSets.at(-1)?.assignments).to.deep.equal({ "eq.1g": 6 });
    expect(A.bulkSets.length + B.bulkSets.length).to.equal(writes + 1);
    expect(errors, "not tripped again").to.have.length(1);
    expect((await engine.status({ compare: false })).pausedKeys).to.deep.equal([]);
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
  const ctxWith = (sync: WingSyncConfig | undefined) => ({ getConfig: () => ({ host: "10.0.0.1", oscPort: 2223, sync }) }) as unknown as WingPluginContext;

  it("a malformed peerHost is refused when new, kept when already saved, and warned about in the status", async () => {
    const saved = syncConfig({ peerHost: "-b.lan" });
    expect(() => validateSyncConfig(ctxWith(undefined), { ...saved })).to.throw(/not a valid hostname/);
    // The route compares against console A's port too.
    const local = (oscPort: number) => ({ getConfig: () => ({ host: "127.0.0.1", oscPort, sync: undefined }) }) as unknown as WingPluginContext;
    expect(() => validateSyncConfig(local(3000), syncConfig({ peerHost: "localhost", peerOscPort: 3000 }))).to.throw(/must differ/);
    expect(validateSyncConfig(local(3000), syncConfig({ peerHost: "localhost", peerOscPort: 2223 })).peerHost).to.equal("localhost");
    expect(() => validateSyncConfig(ctxWith(syncConfig({ peerHost: "10.0.0.5" })), { ...saved })).to.throw(/not a valid hostname/);
    expect(validateSyncConfig(ctxWith(saved), { ...saved, scopes: ["fader"] }).peerHost, "unchanged: kept").to.equal("-b.lan");
    const { engine } = setup({ peerHost: "-b.lan" });
    expect((await engine.status({ compare: false })).configWarning).to.match(/not a valid hostname/);
    expect((await engine.status({ compare: false })).configIssue).to.equal(null);
    engine.configure(syncConfig({ peerHost: "wing-b.local" }));
    expect((await engine.status({ compare: false })).configWarning).to.equal(null);
    engine.stop();
  });

  it("12: invalid settings are refused, enabled: false among them or not (turning sync off is never validated: see saveSyncOff)", () => {
    const current = syncConfig({ scopes: ["fader"], strips: [{ kind: "ch", a: 1 }] });
    const invalid: [Record<string, unknown>, RegExp][] = [
      [{ enabled: false, scopes: [] }, /^scopes: At least one scope/],
      [{ enabled: false, strips: [{ kind: "ch", a: 1 }, { kind: "ch", a: 1 }] }, /listed twice/],
      [{ enabled: false, peerOscPort: 0 }, /^peerOscPort: /],
      [{ enabled: true, scopes: [] }, /scopes: At least one scope/],
    ];
    for (const [body, issue] of invalid) {
      expect(() => validateSyncConfig(ctxWith(current), body), JSON.stringify(body)).to.throw(WingValueError, issue);
    }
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
    expect(loaded?.syncInvalid, "as stored, turned off").to.deep.equal({ raw: { ...raw, enabled: false } });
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
      // An unrelated save: the stored sync section goes back as it was, turned off.
      await plugin.setConfig({ ...config, showMode: true });
      expect(saved.at(-1)?.sync).to.deep.equal({ ...rawSync, enabled: false });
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

describe("wing sync (fourth review)", () => {
  for (const master of ["A", "B"] as const) {
    it(`1: a slave or master move of a later chunk's key during a multi-section flush is not swapped (master ${master})`, async () => {
      // Regression (T11): the keys of the chunks not sent yet were invisible to the conflict rule:
      // B's fader move was carried to A while A's own fader move was still waiting for its chunk to
      // B, which then overwrote B's: A -5, B -20, no conflict, no resync.
      const { engine, A, B } = setup({ ...BOTH, master }, { real: true, debounceMs: 30 });
      B.latency = 100;
      A.latency = 2;
      A.state.set("/ch/1/fdr", -10);
      B.state.set("/ch/1/fdr", -10);
      await engine.status({ compare: true });
      expect(await resync(engine)).to.equal(false);
      A.operator("/ch/1/eq/1g", 3);
      A.operator("/ch/1/fdr", -20);
      await wait(50); // the eq chunk is on its way to B, the fader chunk waits for it
      B.operator("/ch/1/fdr", -5);
      await wait(600);
      const winner = master === "A" ? -20 : -5;
      expect([A.state.get("/ch/1/fdr"), B.state.get("/ch/1/fdr")]).to.deep.equal([winner, winner]);
      expect(B.state.get("/ch/1/eq/1g")).to.equal(3);
      const status = await engine.status({ compare: false });
      expect(status.counters.conflicts).to.be.greaterThan(0);
      expect(status.needsResync).to.equal(true);
      engine.stop();
    });
  }

  const grid = (step: number, offset: number) => (v: Value) => Number((Math.round((Number(v) - offset) / step) * step + offset).toFixed(4));
  const roundsFaders = (c: SerialConsole, offset: number) => {
    c.storeAs = (p, v) => (p.endsWith("/fdr") ? grid(0.05, offset)(v) : v);
  };

  for (const echoAfterAckMs of [-1, 3]) {
    it(`2: consoles rounding differently: an ordinary move is no conflict, no resync, no hop back (echo ${echoAfterAckMs < 0 ? "before" : "after"} the ack)`, async () => {
      // Regression (T1a/T1b): B storing -5 as -4.975 pushed a value that matched no write: carried back
      // to A (a loop the breaker tripped on), or, before the ack, counted as a conflict with a resync.
      const { engine, A, B, errors } = setup(BOTH, { real: true, debounceMs: 10 });
      roundsFaders(A, 0);
      roundsFaders(B, 0.025);
      for (const c of [A, B]) {
        c.echoAfterAckMs = echoAfterAckMs;
        c.latency = 2;
      }
      await engine.status({ compare: true });
      A.operator("/ch/1/fdr", -5);
      await wait(150);
      A.operator("/ch/1/fdr", -6);
      await wait(150);
      const status = await engine.status({ compare: false });
      expect(A.bulkSets, "nothing written back to A").to.have.length(0);
      expect(B.bulkSets.map((b) => b.assignments)).to.deep.equal([{ fdr: -5 }, { fdr: -6 }]);
      expect([A.state.get("/ch/1/fdr"), B.state.get("/ch/1/fdr")]).to.deep.equal([-6, -5.975]);
      expect(status.counters.conflicts).to.equal(0);
      expect(status.needsResync).to.equal(false);
      expect(errors).to.deep.equal([]);
      engine.stop();
    });
  }

  it("2: an operator dragging on the slave is never pulled back by the master's rounding (T1c)", async () => {
    const { engine, A, B, errors } = setup({ ...BOTH, master: "B" }, { real: true, debounceMs: 30 });
    roundsFaders(B, 0.025);
    A.echoAfterAckMs = B.echoAfterAckMs = 3;
    A.latency = B.latency = 2;
    let last = 0;
    for (let i = 0; i < 25; i++) {
      last = -6 - i * 0.2;
      A.operator("/ch/1/fdr", last);
      await wait(20);
      expect(A.state.get("/ch/1/fdr"), `step ${i}`).to.equal(last);
    }
    await wait(150);
    expect(A.bulkSets, "nothing written to the slave under the finger").to.have.length(0);
    expect(A.state.get("/ch/1/fdr")).to.equal(last);
    expect(B.state.get("/ch/1/fdr")).to.be.closeTo(last, 0.03);
    const status = await engine.status({ compare: false });
    expect(errors).to.deep.equal([]);
    expect(status.pausedKeys).to.deep.equal([]);
    expect(status.counters.dropped).to.equal(0);
    engine.stop();
  });

  it("4: a move pushed after an uncertain (timed-out) write is the console moving on: its value is carried again (T9)", async () => {
    const { engine, A, B, advance } = setup(BOTH, { debounceMs: 2 });
    B.echo = false;
    B.loseAck = 1;
    B.lostAckDelay = 5;
    A.operator("/ch/1/mute", 1);
    await wait(30);
    advance(500);
    B.operator("/ch/1/mute", 0);
    await wait(20);
    expect(A.state.get("/ch/1/mute")).to.equal(0);
    advance(500);
    B.operator("/ch/1/mute", 1); // Regression: swallowed as the late echo of the timed-out write
    await wait(20);
    expect([A.state.get("/ch/1/mute"), B.state.get("/ch/1/mute")]).to.deep.equal([1, 1]);
    engine.stop();
  });

  it("4: same with a fader (T9b)", async () => {
    const { engine, A, B, advance } = setup(BOTH, { debounceMs: 2 });
    B.echo = false;
    B.loseAck = 1;
    B.lostAckDelay = 5;
    A.operator("/ch/1/fdr", -10);
    await wait(30);
    advance(1000);
    B.operator("/ch/1/fdr", -12);
    await wait(20);
    advance(1000);
    B.operator("/ch/1/fdr", -10);
    await wait(20);
    expect([A.state.get("/ch/1/fdr"), B.state.get("/ch/1/fdr")]).to.deep.equal([-10, -10]);
    engine.stop();
  });

  for (const [name, error] of [
    ["the queue was full", () => new WingQueueOverflowError("WING OSC request queue is full")],
    ["it waited in the queue too long", () => new WingQueueWaitTimeoutError("WING OSC request waited more than 10000ms in the queue")],
  ] as const) {
    it(`4: a write refused before it was sent (${name}) leaves no echo candidate behind`, async () => {
      const { engine, A, B } = setup(BOTH, { debounceMs: 2 });
      let refuse = 2;
      const send = B.bulkSet.bind(B);
      B.bulkSet = (base, assignments) => (refuse-- > 0 ? Promise.reject(error()) : send(base, assignments));
      A.operator("/ch/1/mute", 1);
      await wait(15);
      A.operator("/ch/1/mute", 0);
      await wait(15);
      expect(B.bulkSets, "nothing reached B").to.have.length(0);
      B.operator("/ch/1/mute", 1); // the operator's, not an echo of a write that never left
      await wait(20);
      expect(A.state.get("/ch/1/mute")).to.equal(1);
      expect(await resync(engine)).to.equal(true);
      engine.stop();
    });
  }

  it("a write the console refuses: its keys told, never among those written; a strip that only syncs the other way says so", async () => {
    const { engine, A, B } = setup({ ...BOTH, direction: "toSlave", master: "A" }, { real: true });
    A.state.set("/ch/1/fdr", -10);
    B.state.set("/ch/1/fdr", -5);
    B.refuse = 1;
    const refused = await engine.initialSync();
    expect(refused).to.deep.include({ ok: false, totalChanged: 0 });
    expect(refused.strips[0]).to.deep.include({ status: "VALUE ERROR", changed: [], refused: ["fdr"] });
    const written = await engine.initialSync();
    expect(written.strips[0]).to.deep.include({ status: "OK" }).and.not.have.property("refused");
    const other = await engine.initialSync({ edge: "B->A" });
    expect(other.strips[0]).to.deep.include({ status: "SKIPPED", error: "this strip only syncs A->B" });
    engine.stop();
  });

  it("5: a forced edge overwriting the master's just-made move drops that move instead of swapping (T5)", async () => {
    const { engine, A, B } = setup({ ...BOTH, master: "B" }, { real: true, debounceMs: 30 });
    A.state.set("/ch/1/fdr", -10);
    B.state.set("/ch/1/fdr", -10);
    B.operator("/ch/1/fdr", -3);
    await wait(5);
    const report = await engine.initialSync({ edge: "A->B" });
    expect(report.strips.map((s) => s.status)).to.deep.equal(["OK"]);
    await wait(100);
    expect([A.state.get("/ch/1/fdr"), B.state.get("/ch/1/fdr")]).to.deep.equal([-10, -10]);
    expect(A.bulkSets, "the parked B->A move is not sent").to.have.length(0);
    expect(await resync(engine)).to.equal(true);
    engine.stop();
  });

  it("6: a write that never answers frees its lane after inFlightMaxMs; initialSync does not hang; stop() frees lanes and holds (T4)", async () => {
    const { engine, A, B } = setup(BOTH, { real: true, debounceMs: 5, inFlightMaxMs: 80 });
    B.hang = true;
    A.operator("/ch/1/fdr", -20);
    await wait(20);
    const internals = engine as unknown as { lanes: Map<string, unknown>; holds: Map<string, number> };
    expect(internals.lanes.size).to.equal(1);
    const started = Date.now();
    const report = await engine.initialSync();
    expect(Date.now() - started).to.be.lessThan(1000);
    expect(report.strips.map((s) => s.status)).to.deep.equal(["ERROR"]);
    expect(report.strips[0]?.error).to.match(/no answer within 80 ms/);
    expect(internals.holds.size).to.equal(0);

    // A lane hung again, stopped mid-wait: nothing left behind, a restart starts clean.
    A.operator("/ch/1/fdr", -21);
    await wait(20);
    const sync = engine.initialSync();
    await wait(5);
    engine.stop();
    expect([internals.lanes.size, internals.holds.size]).to.deep.equal([0, 0]);
    await sync;
    const [A2, B2] = [new SerialConsole(), new SerialConsole()];
    engine.configure(syncConfig({ ...BOTH, master: "B" }));
    engine.attach("A", A2, { subscribe: true });
    engine.attach("B", B2, { subscribe: true });
    A2.operator("/ch/1/fdr", -7);
    await wait(40);
    expect(B2.state.get("/ch/1/fdr")).to.equal(-7);
    await wait(150); // the old lanes time out: they must not free or start the new ones
    expect([internals.lanes.size, internals.holds.size]).to.deep.equal([0, 0]);
    B2.operator("/ch/1/mute", 1);
    await wait(40);
    expect(A2.state.get("/ch/1/mute")).to.equal(1);
    engine.stop();
  });

  it("9: when a pause ends, the catch-up write follows the current settings (T8)", async () => {
    const rig = setup({ ...BOTH, scopes: ["eq", "mute"] }, { debounceMs: 1, loopPauseMs: 150 });
    for (const [c, d] of [[rig.A, 3], [rig.B, -3]] as const) {
      c.echoAfterAckMs = 2;
      c.storeAs = (path, v) => (path.endsWith("/eq/1g") ? Number(v) + d : v);
      c.onApply = () => rig.advance(160);
    }
    const { engine, A, B, errors } = rig;
    A.operator("/ch/1/eq/1g", 3);
    await wait(80);
    expect(errors).to.have.length(1);
    const n = B.bulkSets.length;
    engine.configure(syncConfig({ ...BOTH, scopes: ["mute"] }));
    await wait(300);
    expect(B.bulkSets.slice(n), "eq is no longer synced").to.deep.equal([]);
    engine.stop();
  });

  it("8: another console attached in A's place while sync is on asks for a resync of both (T10)", async () => {
    const { engine, A, B } = setup(BOTH, { debounceMs: 2 });
    A.state.set("/ch/1/fdr", -3);
    B.state.set("/ch/1/fdr", -3);
    await engine.status({ compare: true });
    expect(await resync(engine)).to.equal(false);
    engine.attach("A", new SerialConsole({ "/ch/1/fdr": -40 }), { subscribe: true });
    const status = await engine.status({ compare: false });
    expect([status.needsResync, status.peer.needsResync]).to.deep.equal([true, true]);
    engine.consoleReplaced(); // what the plugin calls after a host change (it detaches A first)
    expect(await resync(engine)).to.equal(true);
  });

  it("11: lastError.strip names the strip like pausedKeys, by its index on A ('ch 1')", async () => {
    const { engine, A, B, errors } = setup({ ...BOTH, strips: [{ kind: "ch", a: 1, b: 5 }] }, { debounceMs: 2 });
    B.refuse = 1;
    A.operator("/ch/1/fdr", -10);
    await wait(20);
    expect(errors[0]).to.include({ strip: "ch 1" });
    expect(errors[0]?.message).to.match(/^\/ch\/5: VALUE ERROR/);
    A.state.set("/ch/1/mute", 1);
    B.refuse = 1;
    await engine.initialSync();
    expect((await engine.status({ compare: false })).lastError).to.include({ strip: "ch 1" });
    engine.stop();
  });
});

describe("wing sync (fourth review): plugin config", () => {
  async function bootPlugin(stored: Record<string, unknown>) {
    const { WingPlugin } = await import("../../../src/plugins/wing/wing-plugin.js");
    const { EventBus } = await import("../../../src/core/event-bus.js");
    // The sync route from the plugin's own module graph: mocha loads this file as CommonJS, so its
    // static imports are other instances of these modules, and the show-mode clearance one of them
    // issues is unknown to the other (the plugin would refuse a confirmed save as unchecked).
    const { saveSyncConfig: save } = await import("../../../src/plugins/wing/wing-sync-ops.js");
    let disk: unknown = stored;
    const store = { get: () => disk, set: async (c: unknown) => void (disk = c) };
    const plugin = new WingPlugin(store, new EventBus());
    await plugin.start();
    const ctx = (plugin as unknown as { buildContext(): WingPluginContext }).buildContext();
    return { plugin, ctx, save, disk: () => disk as Record<string, unknown> };
  }
  const quiet = async (fn: () => Promise<void>) => {
    const [warn, error] = [console.warn, console.error];
    console.warn = console.error = () => undefined;
    try {
      await fn();
    } finally {
      console.warn = warn;
      console.error = error;
    }
  };

  it("7: an invalid stored section is replaced when the repaired settings are saved as shown, or turned off", async () => {
    await quiet(async () => {
      const rawSync = { enabled: true, peerHost: "10.0.0.2", scopes: [], strips: [{ kind: "ch", a: 41 }, { kind: "ch", a: 2 }] };
      const { plugin, ctx, save, disk } = await bootPlugin({ host: "", sync: rawSync });
      try {
        expect((await ctx.sync.status({ compare: false })).configIssue).to.match(/no longer valid/);
        const repaired = ctx.getConfig().sync;
        await save(ctx, repaired);
        expect((await ctx.sync.status({ compare: false })).configIssue).to.equal(null);
        expect(disk().sync).to.deep.equal(repaired);
      } finally {
        await plugin.stop();
      }
      const again = await bootPlugin({ host: "", sync: rawSync });
      try {
        // Invalid settings are refused, enabled: false among them: nothing saved, the issue stays.
        const refused = await again.save(again.ctx, { enabled: false, scopes: [] }).then(
          () => undefined,
          (err: unknown) => err,
        );
        expect(String(refused)).to.match(/^WingConfigValueError: scopes: /);
        expect((await again.ctx.sync.status({ compare: false })).configIssue).to.match(/no longer valid/);
        expect(again.disk().sync).to.deep.equal(rawSync);
        await again.save(again.ctx, { enabled: false }); // the panic switch
        expect((await again.ctx.sync.status({ compare: false })).configIssue).to.equal(null);
        expect((again.disk().sync as { enabled: boolean }).enabled).to.equal(false);
      } finally {
        await again.plugin.stop();
      }
    });
  });

  it("3/8: the generic config route keeps sync when the body has none, and in show mode refuses what the sync route would ask to confirm", async () => {
    await quiet(async () => {
      const sync = syncConfig({ scopes: ["eq"], strips: [{ kind: "ch", a: 1 }] });
      const { plugin, ctx, save, disk } = await bootPlugin({ host: "", showMode: true, sync });
      try {
        const withoutSync: Record<string, unknown> = { ...ctx.getConfig() };
        delete withoutSync.sync;
        await plugin.setConfig({ ...withoutSync, bridgeName: "FOH" });
        expect(ctx.getConfig().sync).to.deep.equal(sync);
        expect(disk().sync).to.deep.equal(sync);

        const wider = { ...sync, scopes: ["eq", "fader"], direction: "both" };
        let refused = "";
        await plugin.setConfig({ ...ctx.getConfig(), sync: wider }).catch((e: Error) => (refused = e.message));
        expect(refused).to.match(/Show mode is on/).and.to.match(/\/sync\/config/);
        expect(ctx.getConfig().sync).to.deep.equal(sync);

        refused = "";
        await plugin.setConfig({ ...ctx.getConfig(), host: "10.0.0.9" }).catch((e: Error) => (refused = e.message));
        expect(refused).to.match(/console A host changed/);
        expect(ctx.getConfig().host).to.equal("");

        // Narrowing is never refused; the sync route, with its own confirm, saves the rest.
        await plugin.setConfig({ ...ctx.getConfig(), sync: { ...sync, enabled: false } });
        expect(ctx.getConfig().sync?.enabled).to.equal(false);
        await save(ctx, wider, { confirm: true });
        expect(ctx.getConfig().sync).to.deep.include({ direction: "both" });
      } finally {
        await plugin.stop();
      }
    });
  });

  it("8: console A's host changing while sync is on is a show-mode reason", () => {
    const sync = syncConfig({ scopes: ["eq"], strips: [{ kind: "ch", a: 1 }] });
    const at = (host: string, oscPort = 2223) => ({ host, oscPort });
    expect(syncChangesNeedingConfirm(sync, sync, { before: at("10.0.0.1"), after: at("10.0.0.9") })).to.deep.equal(["console A host changed"]);
    expect(syncChangesNeedingConfirm(sync, sync, { before: at("10.0.0.1"), after: at(" 10.0.0.1 ") })).to.deep.equal([]);
    expect(syncChangesNeedingConfirm(sync, sync, { before: at("10.0.0.1"), after: at("10.0.0.1", 2224) })).to.deep.equal(["console A OSC port changed (2223 -> 2224)"]);
    expect(syncChangesNeedingConfirm({ ...sync, enabled: false }, { ...sync, enabled: false }, { before: at("a"), after: at("b") })).to.deep.equal([]);
  });
});

describe("wing sync (fifth review)", () => {
  const CFG = { direction: "both", scopes: ["fader", "mute", "eq", "dyn", "pan"], strips: [{ kind: "ch", a: 1 }] };
  const grid = (step: number, offset: number) => (v: Value) => Number((Math.round((Number(v) - offset) / step) * step + offset).toFixed(4));

  /**
   * A's value `v0` synced to B, then B's operator moves it to `v1` `dt` ms after the write landed.
   * Timed from the write landing on B, not from the move on A: on a loaded machine the debounce and
   * the round trip run late, and a move made while the write is in flight is another case (a conflict,
   * below). The move reaching A is waited for too (bounded): the hold and the carry are timers as well.
   */
  async function nudge(echo: "none" | "before" | "after", path: string, v0: number, v1: number, dt: number, master: "A" | "B" = "A") {
    const { engine, A, B } = setup({ ...CFG, master }, { real: true, debounceMs: 10 });
    for (const c of [A, B]) {
      c.latency = 3;
      c.echo = echo !== "none";
      if (echo === "after") {
        c.echoAfterAckMs = 3;
      }
    }
    await engine.status({ compare: true }); // both empty: nothing differs, the flag is cleared
    const landed = nextApply(B);
    A.operator(path, v0);
    await landed;
    await wait(dt);
    B.operator(path, v1);
    await wait(SYNC_REACTION_HOLD_MS + 120);
    await until(() => A.state.get(path) === v1);
    const status = await engine.status({ compare: false });
    engine.stop();
    return { a: A.state.get(path), b: B.state.get(path), status };
  }

  it("1: on a console that does not echo, a small nudge right after a sync write is carried, never dropped (faders and other parameters)", async () => {
    const cases: [string, number, number][] = [
      ["/ch/1/fdr", -5, -5 + 0.039],
      ["/ch/1/fdr", -5, -5 + 2 * 0.039],
      ["/ch/1/fdr", -5, -5 + 4 * 0.039],
      ["/ch/1/eq/1g", 3, 3.5],
      ["/ch/1/eq/1q", 2, 2.5],
      ["/ch/1/eq/1f", 1000, 1020],
      ["/ch/1/dyn/thr", -20, -20.5],
      ["/ch/1/pan", 0, 0.5],
    ];
    const runs = cases.flatMap(([path, v0, v1]) =>
      [20, 100, 300].flatMap((dt) => (["A", "B"] as const).map(async (master) => ({ path, v1, dt, master, ...(await nudge("none", path, v0, v1, dt, master)) }))),
    );
    for (const r of await Promise.all(runs)) {
      const what = `${r.path} -> ${r.v1}, ${r.dt} ms after, master ${r.master}`;
      expect([r.a, r.b], what).to.deep.equal([r.v1, r.v1]);
      expect(r.status.needsResync, what).to.equal(false);
    }
  });

  it("1: a console that echoes takes the same nudges as moves too", async () => {
    const runs = (["before", "after"] as const).flatMap((echo) =>
      [["/ch/1/fdr", -5, -5 + 0.039], ["/ch/1/eq/1g", 3, 3.5], ["/ch/1/eq/1f", 1000, 1020]].map(async ([path, v0, v1]) => ({
        echo, path, v1, ...(await nudge(echo, path as string, v0 as number, v1 as number, 20)),
      })),
    );
    for (const r of await Promise.all(runs)) {
      expect([r.a, r.b], `${r.path} echo ${r.echo}`).to.deep.equal([r.v1, r.v1]);
    }
  });

  it("1: a nudge on a console that does not echo, while our write to it is in flight, is a conflict; what it holds is not assumed from it", async () => {
    const { engine, A, B } = setup(CFG, { real: true, debounceMs: 10 });
    A.echo = B.echo = false;
    A.latency = 3;
    B.latency = 40;
    await engine.status({ compare: true });
    A.operator("/ch/1/fdr", -5);
    await wait(25); // the write to B is in flight
    B.operator("/ch/1/fdr", -5.1); // then our write lands over it: B holds -5
    await wait(SYNC_REACTION_HOLD_MS + 100);
    let status = await engine.status({ compare: false });
    expect([A.state.get("/ch/1/fdr"), B.state.get("/ch/1/fdr")]).to.deep.equal([-5, -5]);
    expect(status.counters.conflicts).to.equal(1);
    expect(status.needsResync).to.equal(true);
    expect(status.resyncReason).to.equal("conflict");
    // Regression: B was taken to hold -5.1 (the swallowed push): A going to -5.1 was skipped as matching.
    B.latency = 3;
    A.operator("/ch/1/fdr", -5.1);
    await wait(60);
    expect(B.state.get("/ch/1/fdr")).to.equal(-5.1);
    status = await engine.status({ compare: false });
    expect(status.counters.skippedMatching).to.equal(0);
    engine.stop();
  });

  /**
   * Random moves on both consoles for `ms`; returns where they ended and the flag. "late": echoes
   * pushed SYNC_LATE_ECHO_MS after the ack, past the next write of a key moved quickly.
   */
  async function fuzzRun(seed: number, echo: "none" | "before" | "after" | "late", master: "A" | "B", roundB: boolean) {
    let x = seed;
    const rnd = () => (x = (x * 1664525 + 1013904223) % 2 ** 32) / 2 ** 32;
    const keys = ["/ch/1/fdr", "/ch/1/mute", "/ch/1/eq/1g", "/ch/1/eq/1f", "/ch/1/dyn/thr"];
    const { engine, A, B } = setup({ ...CFG, master }, { real: true, debounceMs: 30 });
    for (const c of [A, B]) {
      c.latency = 1 + Math.floor(rnd() * 8);
      c.echo = echo !== "none";
      if (echo === "after" || echo === "late") {
        c.echoAfterAckMs = echo === "late" ? SYNC_LATE_ECHO_MS : 3;
        c.echoCurrent = true;
      }
      for (const k of keys) {
        c.state.set(k, k.endsWith("mute") ? 0 : k.endsWith("1f") ? 1000 : -10);
      }
    }
    if (roundB) {
      B.storeAs = (p, v) => (p.endsWith("/fdr") ? grid(0.05, 0.025)(v) : v);
    }
    await engine.initialSync();
    await engine.status({ compare: true });
    const cur: Record<string, number> = { "/ch/1/fdr": -10, "/ch/1/eq/1g": -10, "/ch/1/eq/1f": 1000, "/ch/1/dyn/thr": -10 };
    const end = Date.now() + 1200;
    while (Date.now() < end) {
      const c = rnd() < 0.5 ? A : B;
      const k = keys[Math.floor(rnd() * keys.length)] as string;
      const step = (k.endsWith("1f") ? 5 : 0.05) * (1 + Math.floor(rnd() * 3)) * (rnd() < 0.5 ? -1 : 1);
      const v = k.endsWith("mute") ? (rnd() < 0.5 ? 0 : 1) : (cur[k] = Number(((cur[k] as number) + step).toFixed(3)));
      c.operator(k, roundB && c === B ? B.storeAs(k, v) : v);
      await wait(rnd() < 0.85 ? 40 + Math.floor(rnd() * 300) : Math.floor(rnd() * 30));
    }
    await wait(SYNC_REACTION_HOLD_MS + 900);
    await engine.flushPending();
    const status = await engine.status({ compare: false });
    engine.stop();
    const same = (k: string) => {
      const [a, b] = [A.state.get(k), B.state.get(k)];
      return a === b || (roundB && k.endsWith("/fdr") && b === grid(0.05, 0.025)(a as Value));
    };
    return { seed, echo, master, roundB, diff: keys.filter((k) => !same(k)).map((k) => `${k}: ${A.state.get(k)} / ${B.state.get(k)}`), needsResync: status.needsResync };
  }

  it("1: fuzz, consoles that echo or not, before or after the ack, one rounding: any divergence comes with needsResync", async function () {
    this.timeout(30_000);
    const runs = [];
    for (const echo of ["none", "before", "after", "late"] as const) {
      for (const master of ["A", "B"] as const) {
        for (const roundB of echo === "none" ? [false] : [false, true]) {
          for (let i = 0; i < 12; i++) {
            runs.push(fuzzRun(7 + i * 7919 + (master === "B" ? 1 : 0), echo, master, roundB));
          }
        }
      }
    }
    const results = await Promise.all(runs);
    const silent = results.filter((r) => r.diff.length > 0 && !r.needsResync);
    expect(silent, JSON.stringify(silent.slice(0, 3))).to.deep.equal([]);
  });

  for (const echoAfterAckMs of [-1, 3]) {
    it(`2: a console's reaction to a write is not taken for a newer write still in flight (echo ${echoAfterAckMs < 0 ? "before" : "after"} the ack)`, async function () {
      this.timeout(10_000);
      // Regression: the reaction scan ran newest first and consumed the in-flight write: its own
      // reaction then matched nothing and was carried back to A, under the operator's finger.
      const drag = async (master: "A" | "B") => {
        const { engine, A, B, errors } = setup({ ...BOTH, master }, { real: true, debounceMs: 30 });
        for (const c of [A, B]) {
          c.state.set("/ch/1/fdr", -6);
        }
        await engine.initialSync();
        await engine.status({ compare: true });
        A.latency = 3;
        B.latency = 60;
        A.echoAfterAckMs = B.echoAfterAckMs = echoAfterAckMs;
        B.storeAs = (p, value) => (p.endsWith("/fdr") ? grid(0.05, 0.025)(value) : value);
        let v = -6;
        for (let i = 0; i < 40; i++) {
          v = Number((v - 0.05).toFixed(3));
          A.operator("/ch/1/fdr", v);
          await wait(40);
          expect(A.state.get("/ch/1/fdr"), `master ${master} step ${i}`).to.equal(v);
        }
        await wait(SYNC_REACTION_HOLD_MS + 300);
        const status = await engine.status({ compare: false });
        expect(A.bulkSets, `master ${master}: nothing written back to A`).to.have.length(0);
        expect(status.counters.conflicts).to.equal(0);
        expect(status.needsResync).to.equal(false);
        expect(errors).to.deep.equal([]);
        expect(B.state.get("/ch/1/fdr")).to.equal(grid(0.05, 0.025)(v));
        engine.stop();
      };
      await Promise.all([drag("A"), drag("B")]);
    });
  }

  it("3: a key the loop breaker tripped on is forgotten after SYNC_TRIPPED_MEMORY_MS, and its rule needs a console seen to push back", async () => {
    const rig = setup({ ...BOTH, scopes: ["eq", "mute"] }, { debounceMs: 1, loopPauseMs: 100 });
    for (const [c, d] of [[rig.A, 3], [rig.B, -3]] as const) {
      c.echoAfterAckMs = 2;
      c.storeAs = (path, v) => (path.endsWith("/eq/1g") ? Number(v) + d : v);
      c.onApply = () => rig.advance(160);
    }
    const { engine, A, B, errors, advance } = rig;
    A.operator("/ch/1/eq/1g", 3);
    await wait(80);
    expect(errors).to.have.length(1);
    await wait(300); // the pause ends; the catch-up write and its fast reaction settle
    for (const c of [A, B]) {
      c.onApply = () => undefined;
    }
    // Within the memory: B's fast reaction 3 dB off is taken as how it stores the value.
    let writesToA = A.bulkSets.length;
    A.operator("/ch/1/eq/1g", 6);
    await wait(60);
    expect(A.bulkSets.length, "remembered").to.equal(writesToA);
    // Past it: the same reaction is a move again, carried back.
    advance(SYNC_TRIPPED_MEMORY_MS + 1000);
    A.operator("/ch/1/eq/1g", 9);
    await wait(60);
    expect(A.bulkSets.at(-1)?.assignments, "forgotten").to.deep.equal({ "eq.1g": 6 });
    engine.stop();

    // And a tripped key on a console just attached (not seen to push back yet): held, then carried.
    const again = setup({ ...BOTH, scopes: ["eq", "mute"] }, { debounceMs: 1, loopPauseMs: 100 });
    for (const [c, d] of [[again.A, 3], [again.B, -3]] as const) {
      c.echoAfterAckMs = 2;
      c.storeAs = (path, v) => (path.endsWith("/eq/1g") ? Number(v) + d : v);
      c.onApply = () => again.advance(160);
    }
    again.A.operator("/ch/1/eq/1g", 3);
    await wait(80);
    expect(again.errors).to.have.length(1);
    await wait(300);
    for (const c of [again.A, again.B]) {
      c.onApply = () => undefined;
    }
    const B2 = new SerialConsole();
    B2.echoAfterAckMs = 2;
    B2.storeAs = (path, v) => (path.endsWith("/eq/1g") ? Number(v) - 3 : v);
    again.engine.attach("B", B2, { subscribe: true });
    writesToA = again.A.bulkSets.length;
    again.A.operator("/ch/1/eq/1g", 6);
    await wait(SYNC_REACTION_HOLD_MS + 60);
    expect(again.A.bulkSets.slice(writesToA).map((b) => b.assignments)).to.deep.equal([{ "eq.1g": 3 }]);
    again.engine.stop();
  });

  it("4: stop() then configure() with the same settings asks for a resync of both", async () => {
    const { engine, A, B } = setup(BOTH, { debounceMs: 2 });
    A.state.set("/ch/1/fdr", -3);
    B.state.set("/ch/1/fdr", -3);
    await engine.status({ compare: true });
    expect(await resync(engine)).to.equal(false);
    const config = engine.getConfig();
    engine.stop();
    engine.configure(config);
    engine.attach("A", A, { subscribe: true });
    engine.attach("B", B, { subscribe: true });
    const status = await engine.status({ compare: false });
    expect([status.needsResync, status.peer.needsResync, status.resyncReason]).to.deep.equal([true, true, "not-compared"]);
    // Only the first configure after a stop: an unrelated save later changes nothing.
    await engine.status({ compare: true });
    engine.configure(config);
    expect(await resync(engine)).to.equal(false);
    engine.stop();
  });

  it("5: a chunk left out after a settings change is no longer 'on its way' while the next chunk is out", async () => {
    const { engine, A, B } = setup({ ...BOTH, scopes: ["eq", "dyn", "fader"] }, { real: true, debounceMs: 2 });
    B.latency = 40;
    A.operator("/ch/1/eq/1g", 3);
    A.operator("/ch/1/dyn/thr", -20);
    A.operator("/ch/1/fdr", -5);
    await wait(15); // the eq chunk is out
    engine.configure(syncConfig({ ...BOTH, scopes: ["eq", "fader"] }));
    await wait(45); // the dyn chunk was left out, the fader chunk is out
    const outgoing = (engine as unknown as { outgoing: Map<string, Map<string, number>> }).outgoing;
    expect([...(outgoing.get("B|/ch/1")?.keys() ?? [])]).to.deep.equal([]);
    await engine.flushPending();
    expect(B.bulkSets.map((b) => b.assignments)).to.deep.equal([{ "eq.1g": 3 }, { fdr: -5 }]);
    engine.stop();
  });

  it("2: the master's move after the slave's pending move (itself lost to our write in flight) is a conflict at the flush: the slave's move is dropped", async () => {
    // isConflict compares the TARGET's changedAt with the source move's tick. The master's move is
    // not queued (our earlier write of the key to it is in flight: one conflict), so only its tick
    // tells that the slave's pending move of the key, sent next, would land over it (a second one).
    const { engine, A, B } = setup(BOTH, { real: true, debounceMs: 10 });
    for (const c of [A, B]) {
      c.echo = false;
    }
    await engine.status({ compare: true });
    A.latency = 80;
    B.operator("/ch/1/fdr", -5); // flushed to A: in flight for 80 ms
    await wait(25);
    B.operator("/ch/1/fdr", -6); // pending behind that lane
    await wait(5);
    A.operator("/ch/1/fdr", -7); // the target moves it after, while our write is in flight
    await wait(600);
    await engine.flushPending();
    const status = await engine.status({ compare: false });
    engine.stop();
    expect(status.counters.conflicts, "the in-flight conflict, and the flush's").to.equal(2);
    expect(status.needsResync).to.equal(true);
    expect(status.resyncReason).to.equal("conflict");
    expect(A.bulkSets.map((b) => b.assignments), "the slave's -6 was not carried over the master's move").to.deep.equal([{ fdr: -5 }]);
  });

  it("6: a sync save whose config write fails keeps the stored section and its issue", async () => {
    const { WingPlugin } = await import("../../../src/plugins/wing/wing-plugin.js");
    const { EventBus } = await import("../../../src/core/event-bus.js");
    const rawSync = { enabled: true, peerHost: "10.0.0.2", scopes: [], strips: [{ kind: "ch", a: 41 }] };
    let fail = false;
    const saved: Record<string, unknown>[] = [];
    const store = {
      get: () => ({ host: "", sync: rawSync }),
      set: async (c: unknown) => {
        if (fail) {
          throw new Error("disk full");
        }
        saved.push(c as Record<string, unknown>);
      },
    };
    const plugin = new WingPlugin(store, new EventBus());
    const warn = console.warn;
    console.warn = () => undefined;
    try {
      await plugin.start();
      const engine = (plugin as unknown as { syncEngine: WingSyncEngine }).syncEngine;
      const next = syncConfig({ enabled: false, scopes: ["eq"] });
      fail = true;
      let thrown: unknown;
      await plugin.setConfig({ ...(plugin.getConfig() as WingConfig), sync: next }).catch((e: unknown) => (thrown = e));
      expect(String(thrown)).to.match(/disk full/);
      expect((await engine.status({ compare: false })).configIssue, "still stored as it was").to.match(/no longer valid/);
      // An unrelated save after it still writes the stored section back as it was, turned off.
      fail = false;
      await plugin.setConfig({ ...(plugin.getConfig() as WingConfig), showMode: true });
      expect(saved.at(-1)?.sync).to.deep.equal({ ...rawSync, enabled: false });
      await plugin.setConfig({ ...(plugin.getConfig() as WingConfig), sync: next });
      expect(saved.at(-1)?.sync).to.deep.equal(next);
      expect((await engine.status({ compare: false })).configIssue).to.equal(null);
    } finally {
      console.warn = warn;
      await plugin.stop();
    }
  });

  it("7: console B re-attached during an initial sync: the run ends that strip as ERROR, without a sync-error, writing nothing more", async () => {
    const { engine, A, B, errors } = setup(BOTH, { real: true, debounceMs: 2 });
    A.state.set("/ch/1/fdr", -3);
    A.state.set("/ch/1/eq/1g", 4);
    B.state.set("/ch/1/fdr", -9);
    B.state.set("/ch/1/eq/1g", 0);
    B.latency = 40;
    const run = engine.initialSync();
    await wait(15); // the first chunk is out
    const B2 = new SerialConsole({ "/ch/1/fdr": -20, "/ch/1/eq/1g": 1 });
    engine.attach("B", B2, { subscribe: true });
    const report = await run;
    expect(report.strips.map((s) => s.status)).to.deep.equal(["ERROR"]);
    expect(report.strips[0]?.error).to.match(/console B was disconnected or replaced/);
    expect(errors).to.deep.equal([]);
    expect(B.bulkSets).to.have.length(1);
    expect(B2.bulkSets).to.have.length(0);
    const status = await engine.status({ compare: false });
    expect([status.needsResync, status.resyncReason]).to.deep.equal([true, "console-replaced"]);
    engine.stop();
  });

  it("8: resyncReason says why needsResync is set: the most severe reason since it was cleared", async () => {
    const { engine, A, B } = setup(BOTH, { debounceMs: 2 });
    const reason = async () => (await engine.status({ compare: false })).resyncReason;
    expect(await reason()).to.equal("not-compared");
    A.state.set("/ch/1/fdr", -3);
    B.state.set("/ch/1/fdr", -3);
    await engine.status({ compare: true });
    expect(await reason()).to.equal(null);
    // A refused write.
    B.refuse = 1;
    A.operator("/ch/1/fdr", -4);
    await wait(20);
    expect(await reason()).to.equal("write-failed");
    // A conflict is less severe: the reason stays.
    B.echo = false;
    B.latency = 30;
    A.operator("/ch/1/fdr", -5);
    await wait(10);
    B.operator("/ch/1/fdr", -5.5);
    await wait(SYNC_REACTION_HOLD_MS + 60);
    expect((await engine.status({ compare: false })).counters.conflicts).to.be.greaterThan(0);
    expect(await reason()).to.equal("write-failed");
    B.latency = 0;
    B.echo = true;
    await engine.initialSync();
    expect(await reason()).to.equal(null);
    // Then only a conflict.
    B.latency = 30;
    A.operator("/ch/1/fdr", -6);
    await wait(10);
    B.operator("/ch/1/fdr", -6.5); // far: a move, pushed while our write to B is in flight
    await wait(60);
    expect(await reason()).to.equal("conflict");
    // A console back after an outage, then another console in A's place: the most severe wins.
    engine.noteHeartbeat("B", false);
    engine.noteHeartbeat("B", false);
    engine.noteHeartbeat("B", true);
    expect(await reason()).to.equal("peer-outage");
    engine.consoleReplaced();
    expect(await reason()).to.equal("console-replaced");
    B.latency = 0;
    await engine.initialSync();
    expect(await reason()).to.equal(null);
    engine.stop();
  });
});

// The fifth review's fuzz failed now and then in a full `npm test` run (a loaded event loop shifts
// when acks land against the operators' moves): each case below is one such run, on the hand-driven
// clock, and failed before the fix with the two consoles apart and needsResync false.
describe("wing sync (fuzz under load): any divergence comes with needsResync", () => {
  const CFG = { direction: "both", scopes: ["fader", "mute", "eq", "dyn"], strips: [{ kind: "ch", a: 1 }] };
  const KEYS = ["/ch/1/fdr", "/ch/1/mute", "/ch/1/eq/1g", "/ch/1/dyn/thr"];
  const grid = (v: Value) => Number((Math.round((Number(v) - 0.025) / 0.05) * 0.05 + 0.025).toFixed(4));

  async function rig(master: "A" | "B", echo: boolean, roundB = false) {
    const r = setup({ ...CFG, master }, { debounceMs: 2 });
    for (const c of [r.A, r.B]) {
      c.echo = echo;
      for (const k of KEYS) {
        c.state.set(k, k.endsWith("mute") ? 0 : -10);
      }
    }
    if (roundB) {
      r.B.storeAs = (p, v) => (p.endsWith("/fdr") ? grid(v) : v);
    }
    await r.engine.initialSync();
    await r.engine.status({ compare: true });
    return r;
  }

  /** Where the consoles ended, and the flag: apart (beyond B's own rounding) only with needsResync. */
  async function settle({ engine, A, B }: Awaited<ReturnType<typeof rig>>, roundB = false) {
    await wait(SYNC_REACTION_HOLD_MS + 50);
    await engine.flushPending();
    const status = await engine.status({ compare: false });
    engine.stop();
    const apart = KEYS.filter((k) => {
      const [a, b] = [A.state.get(k), B.state.get(k)];
      return a !== b && !(roundB && k.endsWith("/fdr") && b === grid(a as Value));
    });
    return { apart, status, a: (k: string) => A.state.get(k), b: (k: string) => B.state.get(k) };
  }

  it("a console's own take on our write, held, then the write taken as answered when it is seen to push back: a later move near it is not its echo", async () => {
    const r = await rig("A", true, true);
    r.A.operator("/ch/1/fdr", -10.15); // B stores -10.125, pushed while the write is in flight: held
    await wait(20);
    r.A.operator("/ch/1/dyn/thr", -9.95); // B's prompt echo: it pushes back, the held push was its take
    await wait(20);
    r.advance(400); // well within the echo window of the fader write
    r.B.operator("/ch/1/fdr", -10.175); // B's operator, within echo tolerance of -10.15
    await wait(20);
    const { apart, status, a } = await settle(r, true);
    expect(apart, `needsResync ${status.needsResync}`).to.deep.equal([]);
    expect(a("/ch/1/fdr")).to.equal(-10.175);
  });

  it("a push near an older acked write while a newer one is in flight is a conflict, not a move carried later", async () => {
    const r = await rig("A", false);
    r.B.operator("/ch/1/dyn/thr", -9.9);
    await wait(20); // A holds -9.9, acked
    r.A.latency = 40;
    r.B.operator("/ch/1/dyn/thr", -10);
    await wait(10); // the write of -10 to A is in flight
    r.A.operator("/ch/1/dyn/thr", -9.95); // within echo tolerance of the acked -9.9; -10 lands over it
    const { apart, status, a, b } = await settle(r);
    expect([a("/ch/1/dyn/thr"), b("/ch/1/dyn/thr")]).to.deep.equal([-10, -10]);
    expect(apart).to.deep.equal([]);
    expect([status.needsResync, status.resyncReason]).to.deep.equal([true, "conflict"]);
  });

  it("a held move the other console's move was written over meanwhile is lost (a conflict), not carried to swap the two", async () => {
    const r = await rig("A", false);
    r.A.operator("/ch/1/fdr", -9.6);
    await wait(20); // B holds -9.6, acked
    r.B.operator("/ch/1/fdr", -9.65); // right after, near it: a possible reaction, held
    await wait(20);
    r.A.operator("/ch/1/fdr", -9.75); // carried to B, over B's held move
    const { apart, status, a, b } = await settle(r);
    expect([a("/ch/1/fdr"), b("/ch/1/fdr")]).to.deep.equal([-9.75, -9.75]);
    expect(apart).to.deep.equal([]);
    expect([status.needsResync, status.resyncReason]).to.deep.equal([true, "conflict"]);
  });

  it("on a console not seen to push back, going back a while later to a value a write set is a move, not that write's echo", async () => {
    const r = await rig("B", false);
    r.B.operator("/ch/1/dyn/thr", -10.05);
    await wait(20);
    r.B.operator("/ch/1/dyn/thr", -9.9);
    await wait(20); // A was written -10.05, then -9.9
    r.advance(300);
    r.A.operator("/ch/1/dyn/thr", -10.05);
    await wait(SYNC_ECHO_SETTLE_MS + 30);
    r.A.operator("/ch/1/dyn/thr", -9.9);
    await wait(20);
    const { apart, status, b } = await settle(r);
    expect(apart, `needsResync ${status.needsResync}`).to.deep.equal([]);
    expect(b("/ch/1/dyn/thr")).to.equal(-9.9);
  });

  it("an operator pressing the mute just written is no echo: it does not teach that the console pushes back", async () => {
    const r = await rig("A", false);
    r.A.operator("/ch/1/mute", 1);
    await wait(20);
    r.B.operator("/ch/1/mute", 1); // at once, by chance
    r.A.operator("/ch/1/dyn/thr", -10.5);
    await wait(20);
    r.advance(300);
    r.B.operator("/ch/1/dyn/thr", -10.45); // within echo tolerance of the write, a while after it
    await wait(20);
    const { apart, status, a } = await settle(r);
    expect(apart, `needsResync ${status.needsResync}`).to.deep.equal([]);
    expect(a("/ch/1/dyn/thr")).to.equal(-10.45);
  });

  it("two nudges right after two writes, taken for reactions: once a write goes unanswered, the console does not push back and a resync is asked for", async () => {
    const r = await rig("A", false);
    r.A.operator("/ch/1/fdr", -10.1);
    await wait(20);
    r.B.operator("/ch/1/fdr", -10.15); // a possible reaction, held
    r.A.operator("/ch/1/eq/1g", -9.5);
    await wait(20);
    r.B.operator("/ch/1/eq/1g", -9.45); // a second, to a later write: taken as "it pushes back"
    await wait(20);
    r.A.operator("/ch/1/dyn/thr", -20);
    await wait(20); // never answered
    r.advance(1000);
    const { apart, status } = await settle(r);
    expect(apart).to.deep.equal(["/ch/1/fdr", "/ch/1/eq/1g"]);
    expect([status.needsResync, status.resyncReason]).to.deep.equal([true, "conflict"]);
  });

  it("a second push for one write, after the console's own take on it was held, is a move: never dropped with it", async () => {
    const r = await rig("A", true, true);
    r.A.operator("/ch/1/fdr", -10.05); // B stores -10.025, pushed in flight: held
    await wait(20);
    r.B.operator("/ch/1/fdr", -10.075); // B's operator, right after
    r.A.operator("/ch/1/dyn/thr", -9.95); // B's prompt echo: it pushes back
    await wait(20);
    const { apart, status } = await settle(r, true);
    expect(apart, `needsResync ${status.needsResync}`).to.deep.equal([]);
  });
});

describe("wing sync (sixth review)", () => {
  /** Where `path` ended on each console, and the flag, after `moves` on A `gapMs` apart; echoes `lagMs` after the ack. */
  async function lateEcho(path: string, moves: Value[], gapMs: number, lagMs: number) {
    const { engine, A, B } = setup(BOTH, { real: true, debounceMs: 30 });
    for (const c of [A, B]) {
      c.latency = 2;
      c.echoAfterAckMs = lagMs;
    }
    await engine.status({ compare: true });
    for (const v of moves) {
      A.operator(path, v);
      await wait(gapMs);
    }
    await wait(900);
    await engine.flushPending();
    const status = await engine.status({ compare: false });
    engine.stop();
    return { a: A.state.get(path), b: B.state.get(path), status };
  }

  it("1: the late echo of an older write, after a newer one was acked, does not set what the console holds (no write skipped on it)", async function () {
    this.timeout(10_000);
    // Regression: the echo of mute 1 came after the ack of mute 0 and was stored as what B holds:
    // the next write of mute 1 was skipped as matching (A = 1, B = 0, needsResync false).
    const runs = await Promise.all([
      lateEcho("/ch/1/mute", [1, 0, 1], 40, SYNC_LATE_ECHO_MS),
      lateEcho("/ch/1/fdr", [-5, -5.1, -5], 40, SYNC_LATE_ECHO_MS),
    ]);
    for (const r of runs) {
      expect(r.a === r.b || r.status.needsResync, `A ${r.a} B ${r.b}`).to.equal(true);
    }
    expect(runs.map((r) => r.status.counters.skippedMatching)).to.deep.equal([0, 0]);
  });

  it("2: a write whose echo was taken (an operator setting the value in flight) is still in flight: a move then is a conflict, not carried", async () => {
    // Regression: on consoles that do not echo, B's operator set the mute A's write was carrying
    // while it was in flight (taken for its echo, the write's entry consumed), then moved it back:
    // with no entry left the write no longer counted as in flight, the move was carried to A and our
    // write landed on B after it (A = 0, B = 1, needsResync false).
    const { engine, A, B } = setup(BOTH, { real: true, debounceMs: 30 });
    for (const c of [A, B]) {
      c.latency = 2;
      c.echo = false;
    }
    B.latency = 60;
    await engine.status({ compare: true });
    A.operator("/ch/1/mute", 1);
    await wait(45); // the write to B is in flight
    B.operator("/ch/1/mute", 1);
    await wait(10);
    B.operator("/ch/1/mute", 0);
    await wait(500);
    await engine.flushPending();
    const status = await engine.status({ compare: false });
    engine.stop();
    const [a, b] = [A.state.get("/ch/1/mute"), B.state.get("/ch/1/mute")];
    expect(a === b || status.needsResync, `A ${a} B ${b}`).to.equal(true);
    expect([status.counters.conflicts, status.resyncReason]).to.deep.equal([1, "conflict"]);
  });

  it("3: a name or a choice is text: one that reads as a number is not the same as another spelling of it", async () => {
    expect(syncValuesEqual("2", "02", "/ch/1/name")).to.equal(false);
    expect(syncValuesEqual("1k0", "1000", "/ch/1/name")).to.equal(false);
    expect(syncValuesEqual("10", "10.0", "/ch/1/name")).to.equal(false);
    expect(syncEchoMatches("7", "7.05", "/ch/1/name")).to.equal(false);
    expect(syncEchoMatches("2", "02", "/ch/1/name")).to.equal(false);
    // Numbers keep reading dump shorthand.
    expect(syncValuesEqual("1k0", 1000, "/ch/1/eq/1f")).to.equal(true);
    expect(syncEchoMatches("1k50", 1500, "/ch/1/eq/1f")).to.equal(true);

    // Regression: "02" after "2" was skipped as matching (B kept "2"), and the compare and the
    // initial sync saw no difference.
    const { engine, A, B } = setup({ direction: "both", scopes: ["name"], strips: [{ kind: "ch", a: 1 }] }, { real: true, debounceMs: 10 });
    A.state.set("/ch/1/name", "1");
    B.state.set("/ch/1/name", "1");
    await engine.status({ compare: true });
    A.operator("/ch/1/name", "2");
    await wait(60);
    A.operator("/ch/1/name", "02");
    await wait(300);
    expect(B.state.get("/ch/1/name")).to.equal("02");
    B.state.set("/ch/1/name", "2"); // behind sync's back
    const status = await engine.status({ compare: true });
    expect(status.strips[0]?.differing).to.deep.equal(["name"]);
    const report = await engine.initialSync({});
    expect(report.totalChanged).to.equal(1);
    expect(B.state.get("/ch/1/name")).to.equal("02");
    engine.stop();
  });

  it("4: the writes of an initial sync no push answered are pruned once over, not scanned on every push for ever", async () => {
    // Regression: after a 48-strip initial sync to a console that does not echo, its 7,296 dead
    // entries stayed and were scanned on every push of that console (168 us a push).
    const { engine, A, B, advance } = setup({ direction: "toSlave", scopes: ["eq"], strips: [{ kind: "ch", a: 1 }, { kind: "ch", a: 2 }] });
    B.echo = false;
    for (const n of [1, 2]) {
      for (const band of [1, 2, 3, 4]) {
        A.state.set(`/ch/${n}/eq/${band}g`, band);
      }
    }
    await engine.initialSync();
    const writtenToB = (engine as unknown as { sides: Record<"A" | "B", { written: Map<string, unknown[]> }> }).sides.B.written;
    expect(writtenToB.size).to.equal(8);
    advance(5000);
    B.operator("/ch/1/eq/5g", 1); // any push of B
    expect(writtenToB.size).to.equal(0);
    engine.stop();
  });

  it("5: a write left unanswered is weighed SYNC_UNANSWERED_MS after its ack, with no push or status needed", async () => {
    const { engine, A, B } = setup(BOTH, { real: true, debounceMs: 5 });
    B.echo = false;
    const sideB = (engine as unknown as { sides: Record<"A" | "B", { silent: boolean }> }).sides.B;
    A.operator("/ch/1/eq/1g", 3);
    await wait(30);
    expect(sideB.silent).to.equal(false);
    await wait(SYNC_UNANSWERED_MS + 50);
    expect(sideB.silent).to.equal(true);
    engine.stop();
  });

  it("5: a check that cleared the resync flag also clears the doubt: a later unanswered write asks for no resync", async () => {
    // Regression: pushes not carried on the strength of "B pushes back" (here B's own take on a
    // fader write) were still doubted after a clean compare: a later unanswered write raised a
    // "conflict" resync with nothing lost.
    const { engine, A, B } = setup(BOTH, { real: true, debounceMs: 10 });
    B.storeAs = (p, v) => (p.endsWith("/fdr") ? Number((Math.round((Number(v) - 0.025) / 0.05) * 0.05 + 0.025).toFixed(4)) : v);
    for (const c of [A, B]) {
      c.latency = 2;
    }
    A.operator("/ch/1/eq/1g", 3); // B's exact prompt echo: it pushes back
    await wait(40);
    A.operator("/ch/1/fdr", -5); // B stores -4.975: its own take, not carried back (doubtful)
    await wait(40);
    B.operator("/ch/1/fdr", -5.025);
    await wait(SYNC_UNANSWERED_MS + 400);
    let status = await engine.status({ compare: true });
    expect([A.state.get("/ch/1/fdr"), B.state.get("/ch/1/fdr")]).to.deep.equal([-5.025, -5.025]);
    expect(status.needsResync, "a clean compare").to.equal(false);
    B.echo = false; // from now on B leaves our writes unanswered
    A.operator("/ch/1/eq/1g", 4);
    await wait(SYNC_UNANSWERED_MS + 200);
    status = await engine.status({ compare: false });
    expect(B.state.get("/ch/1/eq/1g")).to.equal(4);
    expect([status.needsResync, status.resyncReason]).to.deep.equal([false, null]);
    engine.stop();
  });

  it("6: on a console seen to leave a write unanswered, one operator move matching a write by chance does not teach that it pushes back", async () => {
    // Regression: B (no echo) left a write unanswered, then its operator set the fader to the value
    // just written, at once: taken as a prompt echo, "B pushes back" was learned, and B's next nudge
    // right after a write was dropped as B's own take on it (A 3, B 3.02).
    const { engine, A, B } = setup(BOTH, { real: true, debounceMs: 5 });
    for (const c of [A, B]) {
      c.latency = 2;
      c.echo = false;
    }
    const internals = engine as unknown as { sides: Record<"A" | "B", { silent: boolean; pushesBack: boolean }> };
    A.operator("/ch/1/eq/2g", 1);
    await wait(SYNC_UNANSWERED_MS + 60);
    expect(internals.sides.B.silent, "B left a write unanswered").to.equal(true);
    await engine.status({ compare: true });
    A.operator("/ch/1/fdr", -5);
    await wait(12);
    B.operator("/ch/1/fdr", -5); // by chance, at once: looks like an exact prompt echo
    await wait(30);
    expect(internals.sides.B.pushesBack).to.equal(false);
    A.operator("/ch/1/eq/1g", 3);
    await wait(12);
    B.operator("/ch/1/eq/1g", 3.02); // a nudge right after the write
    await wait(SYNC_REACTION_HOLD_MS + 100);
    const status = await engine.status({ compare: false });
    expect([A.state.get("/ch/1/eq/1g"), B.state.get("/ch/1/eq/1g")]).to.deep.equal([3.02, 3.02]);
    expect(status.needsResync).to.equal(false);
    engine.stop();
  });

  it("7: echo tolerance off the fader taper: scaled to the parameter's range, and only for a prompt push", async () => {
    expect(syncEchoMatches(0.5, 0.55, "/ch/1/eq/1q"), "a Q is 0.44 to 10: 0.05 is no rounding").to.equal(false);
    expect(syncEchoMatches(2, 2.01, "/ch/1/eq/1q")).to.equal(true);
    expect(syncEchoMatches(3, 3.05, "/ch/1/eq/1g"), "a gain is -15 to 15 dB").to.equal(true);
    expect(syncEchoMatches(1000, 1004, "/ch/1/eq/1f")).to.equal(true);

    // Regression: on a console seen to push back, a nudge within echo tolerance of a write whose
    // echo was lost was taken for that echo anywhen in its 800 ms echo life, and dropped.
    const { engine, A, B } = setup(BOTH, { real: true, debounceMs: 5 });
    for (const c of [A, B]) {
      c.latency = 2;
    }
    A.operator("/ch/1/eq/2g", 1); // B's exact prompt echo: it pushes back
    await wait(40);
    await engine.status({ compare: true });
    B.echo = false; // the echo of the next write is lost
    A.operator("/ch/1/eq/1g", 3);
    await wait(300);
    B.operator("/ch/1/eq/1g", 3.05); // B's operator, a while later, within tolerance of 3
    await wait(SYNC_REACTION_HOLD_MS + 100);
    const status = await engine.status({ compare: false });
    expect([A.state.get("/ch/1/eq/1g"), B.state.get("/ch/1/eq/1g")]).to.deep.equal([3.05, 3.05]);
    expect(status.needsResync).to.equal(false);
    engine.stop();
  });

  it("8: status() reports, per console, whether it pushes our writes back, whether it left one unanswered, and its last echo's lag", async () => {
    const { engine, A, B } = setup(BOTH, { real: true, debounceMs: 5 });
    for (const c of [A, B]) {
      c.latency = 2;
    }
    B.echoAfterAckMs = 40;
    A.echo = false;
    let status = await engine.status({ compare: false });
    expect(status.consoles).to.deep.equal({
      A: { pushesBack: false, silent: false, lastEchoLagMs: null, lastEchoBeforeAck: null, down: false },
      B: { pushesBack: false, silent: false, lastEchoLagMs: null, lastEchoBeforeAck: null, down: false },
    });
    A.operator("/ch/1/eq/1g", 3); // B echoes 40 ms after its ack
    B.operator("/ch/1/eq/2g", 2); // A never echoes
    await wait(SYNC_UNANSWERED_MS + 100);
    status = await engine.status({ compare: false });
    expect(status.consoles.A).to.deep.equal({ pushesBack: false, silent: true, lastEchoLagMs: null, lastEchoBeforeAck: null, down: false });
    expect(status.consoles.B.pushesBack).to.equal(true);
    expect(status.consoles.B.silent).to.equal(false);
    expect(status.consoles.B.lastEchoBeforeAck).to.equal(false);
    expect(status.consoles.B.lastEchoLagMs).to.be.within(35, 150);
    B.echoAfterAckMs = -1;
    A.operator("/ch/1/eq/1g", 4); // echoed before the ack
    await wait(40);
    status = await engine.status({ compare: false });
    expect(status.consoles.B.lastEchoBeforeAck).to.equal(true);
    expect(status.consoles.B.lastEchoLagMs).to.be.within(0, 40);
    engine.stop();
  });
});

describe("wing sync: a throwing write listener", () => {
  it("does not turn an acked live write into a failed one, nor break an initial sync", async () => {
    const { engine, A, B, errors } = setup({ direction: "toSlave", scopes: ["fader"], strips: [{ kind: "ch", a: 1 }] }, { real: true });
    engine.on("write", () => {
      throw new Error("listener bug");
    });
    const warn = console.warn;
    console.warn = () => undefined;
    try {
      A.operator("/ch/1/fdr", -7);
      await wait(40);
      expect(B.state.get("/ch/1/fdr")).to.equal(-7);
      expect(errors).to.deep.equal([]);
      const status = await engine.status({ compare: false });
      expect(status.counters).to.include({ writes: 1, errors: 0 });
      expect(status.resyncReason).to.not.equal("write-failed");
      A.state.set("/ch/1/fdr", -3);
      const report = await engine.initialSync({});
      expect(report.ok).to.equal(true);
      expect(B.state.get("/ch/1/fdr")).to.equal(-3);
    } finally {
      console.warn = warn;
      engine.stop();
    }
  });
});


describe("wing sync: what attach() and stop() forget (characterization)", () => {
  const ALL_FALSE = { pushesBack: false, silent: false, lastEchoLagMs: null, lastEchoBeforeAck: null, down: false };

  it("1: attach forgets what was learned of a console's echo", async () => {
    const { engine, A, B } = setup(BOTH, { real: true, debounceMs: 5 });
    for (const c of [A, B]) {
      c.latency = 2;
    }
    B.echoAfterAckMs = 40;
    A.echo = false;
    A.operator("/ch/1/eq/1g", 3); // B echoes 40 ms after its ack
    B.operator("/ch/1/eq/2g", 2); // A never echoes
    await wait(SYNC_UNANSWERED_MS + 100);
    let status = await engine.status({ compare: false });
    expect(status.consoles.A.silent, "learned: A leaves writes unanswered").to.equal(true);
    expect(status.consoles.B.pushesBack, "learned: B pushes back").to.equal(true);
    expect(status.consoles.B.lastEchoLagMs).to.not.equal(null);
    engine.attach("A", new SerialConsole(), { subscribe: true });
    engine.attach("B", new SerialConsole(), { subscribe: true });
    status = await engine.status({ compare: false });
    expect(status.consoles).to.deep.equal({ A: ALL_FALSE, B: ALL_FALSE });
    engine.stop();
  });

  it("2: attach forgets what the console was thought to hold", async () => {
    const { engine, A, B } = setup({ direction: "toSlave", scopes: ["fader"], strips: [{ kind: "ch", a: 1 }] });
    A.operator("/ch/1/fdr", -10);
    await wait(20);
    expect(B.state.get("/ch/1/fdr")).to.equal(-10);
    const skipped = (await engine.status({ compare: false })).counters.skippedMatching;
    const B2 = new SerialConsole({ "/ch/1/fdr": -40 });
    engine.attach("B", B2, { subscribe: true });
    A.operator("/ch/1/fdr", -10);
    await wait(20);
    expect(B2.state.get("/ch/1/fdr"), "written, not skipped as matching").to.equal(-10);
    expect((await engine.status({ compare: false })).counters.skippedMatching).to.equal(skipped);
    engine.stop();
  });

  it("3: attach restarts the heartbeat count, and forgets that the console was down", async () => {
    const { engine } = setup({ direction: "toSlave", scopes: ["fader"], strips: [{ kind: "ch", a: 1 }] });
    engine.noteHeartbeat("B", false);
    engine.attach("B", new SerialConsole({ "/ch/1/fdr": -10 }), { subscribe: true });
    engine.noteHeartbeat("B", false);
    expect((await engine.status({ compare: false })).peer.state, "one miss since the attach").to.not.equal("error");

    // Side A: B's way back from "error" (setPeerState) asks for a resync of its own.
    engine.noteHeartbeat("A", false);
    engine.noteHeartbeat("A", false); // A taken as down
    engine.attach("A", new SerialConsole({ "/ch/1/fdr": -10 }), { subscribe: true });
    await engine.status({ compare: true });
    expect(await resync(engine), "in step after the compare").to.equal(false);
    engine.noteHeartbeat("A", true);
    expect(await resync(engine), "a down flag left from the previous console would ask for a resync").to.equal(false);
    engine.stop();
  });

  it("4: attach drops the pushes held for that console only", async () => {
    const { engine, A, B } = setup({ direction: "both", scopes: ["fader", "dyn"], strips: [{ kind: "ch", a: 1 }] });
    for (const c of [A, B]) {
      c.echo = false;
    }
    A.operator("/ch/1/fdr", -9.6); // written to B
    B.operator("/ch/1/dyn/thr", -9.6); // written to A
    await wait(20);
    B.operator("/ch/1/fdr", -9.65); // right after, near it: a possible reaction, held on B
    A.operator("/ch/1/dyn/thr", -9.65); // the same, held on A
    const B2 = new SerialConsole();
    B2.echo = false;
    engine.attach("B", B2, { subscribe: true });
    const toA = A.bulkSets.length;
    await wait(SYNC_REACTION_HOLD_MS + 60);
    expect(A.bulkSets.slice(toA), "B's held push was dropped, not carried").to.deep.equal([]);
    expect(B2.state.get("/ch/1/dyn/thr"), "A's held push was carried").to.equal(-9.65);
    engine.stop();
  });

  it("5: attach does not set or clear needsResync by itself", async () => {
    const { engine, B } = setup(BOTH);
    await engine.status({ compare: true });
    expect(await resync(engine)).to.equal(false);
    engine.attach("B", B, { subscribe: true }); // the same endpoint again
    expect(await resync(engine), "same endpoint").to.equal(false);
    engine.attach("B", null);
    engine.attach("B", new SerialConsole(), { subscribe: true });
    expect(await resync(engine), "after a detach: not a replacement (the plugin calls consoleReplaced)").to.equal(false);
    engine.markDesynced("A");
    expect(await resync(engine)).to.equal(true);
    engine.attach("A", new SerialConsole(), { subscribe: true });
    engine.attach("A", null);
    expect(await resync(engine), "a flag set before survives attaches").to.equal(true);
    engine.stop();
  });

  it("5: attach does not clear needsResync, same endpoint or detach", async () => {
    const { engine, A } = setup(BOTH);
    await engine.status({ compare: true });
    engine.markDesynced("A");
    engine.attach("A", A, { subscribe: true }); // the same endpoint again
    expect(await resync(engine), "same endpoint").to.equal(true);
    engine.attach("A", null);
    expect(await resync(engine), "detached").to.equal(true);
    engine.stop();
  });

  it("6: attach closes the previous console's subscription", async () => {
    const { engine, A, B } = setup(BOTH);
    const B2 = new SerialConsole();
    engine.attach("B", B2, { subscribe: true });
    expect((B.subscribe() as unknown as EventEmitter).listenerCount("change")).to.equal(0);
    expect((B.subscribe() as unknown as EventEmitter).listenerCount("renewal-gap"), "its renewal-gap listener too").to.equal(0);
    expect(B.closes, "its handle closed once").to.equal(1);
    B.operator("/ch/1/fdr", -5);
    await wait(20);
    expect(A.bulkSets, "the old console's push").to.deep.equal([]);
    B2.operator("/ch/1/fdr", -5);
    await wait(20);
    expect(A.bulkSets.map((b) => b.assignments), "the new console's push").to.deep.equal([{ fdr: -5 }]);
    engine.stop();
  });

  it("6b: attach leaves nothing of the previous console behind (every per-attachment field is back to a fresh state)", async () => {
    const { engine, A, B } = setup(BOTH, { real: true, debounceMs: 5 });
    type Internals = { sides: Record<"A" | "B", object & { constructor: new (side: string) => object }> };
    const sides = (engine as unknown as Internals).sides;
    const kept = ["endpoint", "subscription", "weighTimer", "needsResync"];
    const snapshot = (state: object): Record<string, unknown> => {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(state)) {
        if (kept.includes(k)) {
          continue;
        }
        out[k] = v instanceof Map ? [...(v as Map<string, unknown>)].map(([key, val]) => [key, val instanceof Set ? [...(val as Set<unknown>)] : val]) : v;
      }
      return out;
    };
    const fresh = (side: "A" | "B") => snapshot(new sides[side].constructor(side));
    await engine.status({ compare: true });
    for (const c of [A, B]) {
      c.latency = 2;
    }
    A.operator("/ch/1/eq/1g", 3); // written to B, echoed: B pushes back, lastEcho, known, writtenAt, ackedTime
    B.operator("/ch/1/eq/1g", 4); // a move: changedAt, pushedTime
    await wait(30);
    for (const c of [A, B]) {
      c.echo = false;
    }
    A.operator("/ch/1/fdr", -10);
    B.operator("/ch/1/eq/1f", 1000);
    await wait(30); // acked both ways, left unanswered: `written` holds them
    for (const c of [A, B]) {
      c.latency = 80;
    }
    A.operator("/ch/1/mute", 1); // in flight to B: `open`
    B.operator("/ch/1/eq/2g", 2); // in flight to A
    for (const side of ["A", "B"] as const) {
      for (let i = 0; i < 2; i++) {
        engine.noteHeartbeat(side, false); // down
      }
    }
    A.operator("/ch/1/eq/3g", 5); // pushed, not in flight: `known` (after the misses, which forget it)
    B.operator("/ch/1/eq/4g", 6);
    await wait(20);
    // What cannot be reached with a console model alone is set by hand.
    for (const side of ["A", "B"] as const) {
      Object.assign(sides[side], { silent: true, doubtful: true, echoProof: 7, pushesBack: true, lastEcho: { lagMs: 1, beforeAck: false } });
    }
    const before = { A: snapshot(sides.A), B: snapshot(sides.B) };
    for (const side of ["A", "B"] as const) {
      for (const key of Object.keys(fresh(side))) {
        expect(before[side][key], `${side}.${key} is set before the attach`).to.not.deep.equal(fresh(side)[key]);
      }
    }
    engine.attach("A", new SerialConsole(), { subscribe: true });
    engine.attach("B", new SerialConsole(), { subscribe: true });
    for (const side of ["A", "B"] as const) {
      expect(snapshot(sides[side]), side).to.deep.equal(fresh(side));
    }
    engine.stop();
  });

  it("7: stop resets both consoles, and nothing is written or reported after it", async () => {
    const { engine, A, B, errors } = setup(BOTH, { real: true, debounceMs: 5 });
    for (const c of [A, B]) {
      c.latency = 2;
    }
    A.operator("/ch/1/eq/1g", 3); // B's prompt echo: it pushes back
    await wait(30);
    expect((await engine.status({ compare: false })).consoles.B.pushesBack).to.equal(true);
    B.echo = false;
    A.operator("/ch/1/eq/1g", 4); // acked, left unanswered: weighed after SYNC_UNANSWERED_MS
    await wait(30);
    const writes: unknown[] = [];
    engine.on("write", (w) => writes.push(w));
    engine.stop();
    let status = await engine.status({ compare: false });
    expect([status.consoleAttached, status.peerAttached]).to.deep.equal([false, false]);
    expect(status.consoles).to.deep.equal({ A: ALL_FALSE, B: ALL_FALSE });
    await wait(SYNC_UNANSWERED_MS + 100);
    status = await engine.status({ compare: false });
    expect(status.consoles).to.deep.equal({ A: ALL_FALSE, B: ALL_FALSE });
    expect([writes, errors]).to.deep.equal([[], []]);
  });
});

describe("wing sync: memories are bounded", () => {
  const maps = (engine: WingSyncEngine, side: "A" | "B") =>
    (engine as unknown as { sides: Record<"A" | "B", Record<string, Map<string, unknown>>> }).sides[side] as Record<string, Map<string, unknown>>;

  it("known keeps exactly the newest maxKnownPaths, a re-set path counts as newest, and the engine keeps working", async () => {
    const { engine, A, B } = setup({ master: "B", scopes: ["fader"], syncAll: true }, { maxKnownPaths: 4 });
    for (let n = 1; n <= 4; n++) {
      A.push(`/ch/${n}/fdr`, -n);
    }
    A.push("/ch/1/fdr", -11); // refreshed: now the newest
    A.push("/ch/5/fdr", -5); // evicts the oldest, ch 2
    expect([...maps(engine, "A").known.keys()]).to.deep.equal(["/ch/3/fdr", "/ch/4/fdr", "/ch/1/fdr", "/ch/5/fdr"]);
    for (let n = 6; n <= 40; n++) {
      A.push(`/ch/${n}/fdr`, -n);
    }
    expect([...maps(engine, "A").known.keys()]).to.deep.equal([37, 38, 39, 40].map((n) => `/ch/${n}/fdr`));
    for (const name of ["changedAt", "pushedTime"]) {
      expect(maps(engine, "A")[name]?.size, name).to.equal(4);
    }
    B.operator("/ch/1/fdr", -20);
    await wait(30);
    expect(A.state.get("/ch/1/fdr"), "sync still carries after eviction").to.equal(-20);
    engine.stop();
  });

  it("the maps an ack and a move fill are bounded too (known by the ack, changedAt, pushedTime, writtenAt, ackedTime)", async () => {
    const { engine, A, B } = setup({ master: "B", scopes: ["fader"], syncAll: true }, { maxKnownPaths: 5 });
    A.echo = false; // A's known is then filled by the acks alone
    for (let n = 1; n <= 12; n++) {
      B.operator(`/ch/${n}/fdr`, -n);
    }
    await wait(80);
    for (const name of ["known", "changedAt", "pushedTime", "writtenAt", "ackedTime"]) {
      expect(maps(engine, "A")[name]?.size, `A.${name}`).to.be.at.most(5);
      expect(maps(engine, "B")[name]?.size, `B.${name}`).to.be.at.most(5);
    }
    expect(maps(engine, "A").known.size, "A's known filled by the acks of the carried writes").to.equal(5);
    expect(A.state.get("/ch/12/fdr")).to.equal(-12);
    expect(B.state.size).to.equal(12);
    engine.stop();
  });

  it("maxKnownPaths below 1 is read as 1", () => {
    const { engine, A } = setup({ master: "B", scopes: ["fader"], syncAll: true }, { maxKnownPaths: 0 });
    A.push("/ch/1/fdr", -1);
    A.push("/ch/2/fdr", -2);
    expect([...maps(engine, "A").known.keys()]).to.deep.equal(["/ch/2/fdr"]);
    engine.stop();
  });

  it("bounces and the ackedTime of writes that threw are bounded too", async () => {
    const { engine, A, B } = setup({ master: "B", scopes: ["fader"], syncAll: true }, { maxKnownPaths: 5 });
    const internals = engine as unknown as { bounces: Map<string, unknown>; noteBounce(strip: string, key: string, target: "A" | "B", path: string, value: number): boolean };
    for (let i = 0; i < 3000; i++) {
      internals.noteBounce("ch:1", `invented${i}`, "A", `/ch/1/invented${i}`, i);
    }
    expect(internals.bounces.size).to.equal(5);
    A.loseAck = 12; // the writes to A are applied but never acked: the throw path (uncertainWrite)
    for (let n = 1; n <= 12; n++) {
      B.operator(`/ch/${n}/fdr`, -n);
    }
    await wait(500);
    expect(maps(engine, "A").ackedTime.size).to.be.within(1, 5);
    engine.stop();
  });

  it("a paused key whose master value was forgotten flags the slave's side for resync", async () => {
    const { engine } = setup({ master: "B", scopes: ["fader"], syncAll: true });
    const internals = engine as unknown as { pausedKeys: Map<string, { until: number; timer: NodeJS.Timeout }>; endPause(id: string): void; sides: Record<"A" | "B", { needsResync: boolean }> };
    internals.pausedKeys.set("ch:1|fdr", { until: 0, timer: setTimeout(() => undefined, 1) });
    internals.sides.A.needsResync = false;
    internals.sides.B.needsResync = false;
    internals.endPause("ch:1|fdr");
    expect({ A: internals.sides.A.needsResync, B: internals.sides.B.needsResync }, "master B: the slave is A").to.deep.equal({ A: true, B: false });
    engine.stop();
  });

  it("the catalog memo stops growing at SYNC_META_CACHE_MAX distinct templates", () => {
    const letters = "abcdefghijklmnopqrstuvwxyz";
    for (let i = 0; i < SYNC_META_CACHE_MAX + 500; i++) {
      const name = `q${letters[i % 26]}${letters[Math.floor(i / 26) % 26]}${letters[Math.floor(i / 676) % 26]}${letters[Math.floor(i / 17576)]}`;
      syncValuesEqual("a", "b", `/ch/1/${name}`);
    }
    expect(syncMetaCacheSize()).to.be.greaterThan(1000).and.at.most(SYNC_META_CACHE_MAX);
  });
});
