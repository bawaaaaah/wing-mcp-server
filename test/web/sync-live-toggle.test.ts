import { expect } from "chai";
import {
  LIVE_IDLE,
  liveBusy,
  liveShownOn,
  liveToggleLine,
  queuedLiveStep,
  reduceLiveToggle,
  type LiveStep,
  type LiveToggleEvent,
  type LiveToggleState,
} from "../../web/src/pages/sync-model.js";

// The Live switch of the Sync tab (WingSyncTab.setLive / turnOff / turnOn) is a small state machine: a tap
// during a running sequence is queued or cancels a queued one (the last tap wins), an OFF is never blocked,
// an ON asks its usual questions. This file pins the behaviour of the component as it was BEFORE the state
// moved into `reduceLiveToggle`: `OldLive` below is a line-by-line transcription of those assignments, and
// the reducer is proven equal to it on every reachable event sequence. Two lines of the oracle changed
// since, on purpose (marked CHANGED IN ROUND 5): an OFF is sent at once, never after the page's save in
// flight (so it never says "after the save" when it runs), and an ON tapped during an OFF runs once the
// OFF is over even when the OFF failed (a failed OFF may have left sync off, in force but not saved).

// ---------------------------------------------------------------------------------------------------------
// The oracle: the imperative code of WingSyncTab.tsx before the refactor.
//   state flags   offQueued, offAfterSave, onWait, onQueued          (useState)
//   refs          liveBusyRef, inFlightRef, offQueuedRef, onQueuedRef
// `saving` is `savingRef.current !== null`, read at the moment the component reads it.
// ---------------------------------------------------------------------------------------------------------

type Step = "on" | "off";

class OldLive {
  // refs
  busy = false; // liveBusyRef
  inFlight: Step | null = null; // inFlightRef
  offQueuedRef = false;
  onQueuedRef = false;
  // state
  offQueued = false;
  offAfterSave = false;
  onWait = false;
  onQueued = false;

  clone(): OldLive {
    return Object.assign(new OldLive(), this);
  }

  /** setLive, first lines: a tap while the loop runs. (When idle, the tap starts the loop: see stepOn / stepOff.) */
  tap(enabled: boolean, saving: boolean): void {
    if (!this.busy) {
      throw new Error("a tap on an idle switch starts the loop, it is not a queued tap");
    }
    if (this.inFlight === "off") {
      this.onQueuedRef = enabled;
      this.onQueued = enabled;
    } else {
      this.offQueuedRef = !enabled;
      this.offAfterSave = saving;
      this.offQueued = !enabled;
    }
  }

  /** The loop starts an ON: `liveBusyRef = true` (first iteration), `inFlightRef = "on"`, `if (savingRef.current) setOnWait(true)`. */
  stepOn(saving: boolean): void {
    this.busy = true;
    this.inFlight = "on";
    if (saving) {
      this.onWait = true;
    }
  }

  /** turnOn: `await savingRef.current; setOnWait(false);` */
  saveAwaited(): void {
    this.onWait = false;
  }

  /** The loop after `await turnOn()`: `setOnWait(false); next = offQueuedRef.current ? false : null`. Returns the next step. */
  onSettled(): Step | null {
    this.onWait = false;
    return this.offQueuedRef ? "off" : null;
  }

  /** The loop starts an OFF: `inFlightRef = "off"`, then turnOff's first three lines. */
  stepOff(_saving: boolean): void {
    this.busy = true;
    this.inFlight = "off";
    this.offQueuedRef = true;
    // CHANGED IN ROUND 5: the OFF is sent at once, it never waits for the save (was `= saving`).
    this.offAfterSave = false;
    this.offQueued = true;
  }

  /** The loop after `await turnOff()`. Returns the next step: `queuedOn ? true : null`. */
  offSettled(_turnedOff: boolean): Step | null {
    this.inFlight = null;
    const queuedOn = this.onQueuedRef;
    this.onQueuedRef = false;
    this.onQueued = false;
    this.offQueuedRef = false;
    this.offQueued = false;
    this.offAfterSave = false;
    // CHANGED IN ROUND 5: the queued ON runs after a failed OFF too (was `queuedOn && turnedOff`).
    return queuedOn ? "on" : null;
  }

  /** The loop's `finally`. */
  finished(): void {
    this.inFlight = null;
    this.busy = false;
    this.offQueuedRef = false;
    this.onQueuedRef = false;
    this.offQueued = false;
    this.offAfterSave = false;
    this.onWait = false;
    this.onQueued = false;
  }
}

/** The pending request, as `live.isPending` / `live.variables?.config.enabled` read in the render. */
interface RequestView {
  readonly isPending: boolean;
  readonly variables: { readonly config: { readonly enabled: boolean } } | undefined;
}

/** Line 213: `const liveBusy = offQueued || onWait || onQueued || live.isPending;` */
function oldLiveBusy(o: OldLive, request: RequestView): boolean {
  return o.offQueued || o.onWait || o.onQueued || request.isPending;
}

/** Lines 204-211: what the switch shows. */
function oldLiveOn(o: OldLive, request: RequestView, savedEnabled: boolean): boolean {
  return o.onQueued
    ? true
    : o.offQueued
      ? false
      : o.onWait
        ? true
        : request.isPending && request.variables
          ? request.variables.config.enabled
          : savedEnabled;
}

/** The part of `lineText` that belongs to the switch; FALLS_THROUGH is `notice ?? …` (the rest of the chain). */
const FALLS_THROUGH = Symbol("falls through to the notice");
function oldLineText(o: OldLive, turningOn: boolean): string | typeof FALLS_THROUGH {
  return o.onQueued
    ? "Turning live sync off, then on again…"
    : o.offQueued
      ? o.offAfterSave
        ? "Turning live sync off after the save…"
        : "Turning live sync off…"
      : o.onWait
        ? "Turning live sync on after the save…"
        : turningOn
          ? "Turning live sync on…"
          : FALLS_THROUGH;
}

// ---------------------------------------------------------------------------------------------------------
// The oracle checks itself first, against what the component is documented to do (the plan's manual passes).
// ---------------------------------------------------------------------------------------------------------

describe("live toggle: the oracle (the component's imperative code, before the refactor)", () => {
  const request: RequestView = { isPending: false, variables: undefined };

  it("ON tapped idle: busy, ON in flight, no flag", () => {
    const o = new OldLive();
    o.stepOn(false);
    expect(o).to.include({ busy: true, inFlight: "on", offQueued: false, onWait: false, onQueued: false });
    expect(oldLiveBusy(o, request)).to.equal(false); // the dialog is open: gate busy, display not busy
    expect(o.onSettled()).to.equal(null);
    o.finished();
    expect(o.busy).to.equal(false);
  });

  it("ON tapped during a save: the switch shows ON, busy, 'on after the save'", () => {
    const o = new OldLive();
    o.stepOn(true);
    expect(oldLiveBusy(o, request)).to.equal(true);
    expect(oldLiveOn(o, request, false)).to.equal(true);
    expect(oldLineText(o, false)).to.equal("Turning live sync on after the save…");
    o.saveAwaited();
    expect(o.onWait).to.equal(false);
  });

  it("OFF tapped during an ON: shows OFF at once, runs OFF next", () => {
    const o = new OldLive();
    o.stepOn(false);
    o.tap(false, false);
    expect(oldLiveOn(o, request, true)).to.equal(false);
    expect(oldLineText(o, false)).to.equal("Turning live sync off…");
    expect(o.onSettled()).to.equal("off");
  });

  it("OFF then ON during an ON: the ON cancels the queued OFF", () => {
    const o = new OldLive();
    o.stepOn(false);
    o.tap(false, false);
    o.tap(true, false);
    expect(o.offQueued).to.equal(false);
    expect(o.onSettled()).to.equal(null);
  });

  it("ON tapped during an OFF: queued; runs after the OFF, failed or not", () => {
    const ok = new OldLive();
    ok.stepOff(false);
    ok.tap(true, false);
    expect(oldLineText(ok, false)).to.equal("Turning live sync off, then on again…");
    expect(ok.offSettled(true)).to.equal("on");

    const failed = new OldLive();
    failed.stepOff(false);
    failed.tap(true, false);
    expect(failed.offSettled(false)).to.equal("on");
  });

  it("ON then OFF during an OFF: nothing queued", () => {
    const o = new OldLive();
    o.stepOff(false);
    o.tap(true, false);
    o.tap(false, false);
    expect(o.onQueued).to.equal(false);
    expect(o.offSettled(true)).to.equal(null);
  });

  it("OFF tapped idle: shows OFF at once even though the saved config says on", () => {
    const o = new OldLive();
    o.stepOff(false);
    expect(oldLiveOn(o, request, true)).to.equal(false);
    expect(oldLiveBusy(o, request)).to.equal(true);
  });

  it("the refs and the state flags are never apart (so one value can stand for both)", () => {
    const o = new OldLive();
    for (const act of [
      () => o.stepOn(true),
      () => o.tap(false, true),
      () => o.saveAwaited(),
      () => o.onSettled(),
      () => o.stepOff(true),
      () => o.tap(true, false),
      () => o.offSettled(true),
      () => o.finished(),
    ]) {
      act();
      expect(o.offQueuedRef).to.equal(o.offQueued);
      expect(o.onQueuedRef).to.equal(o.onQueued);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------
// The reducer is proven equal to the oracle on every reachable event sequence.
// ---------------------------------------------------------------------------------------------------------

/** The oracle's flags in the reducer's vocabulary. */
function project(o: OldLive): LiveToggleState {
  return {
    running: o.inFlight,
    onWaitsForSave: o.onWait,
    offWanted: o.offQueued,
    offAfterSave: o.offAfterSave,
    onQueued: o.onQueued,
  };
}

const REQUESTS: readonly RequestView[] = [
  { isPending: false, variables: undefined },
  { isPending: true, variables: undefined },
  { isPending: true, variables: { config: { enabled: true } } },
  { isPending: true, variables: { config: { enabled: false } } },
  { isPending: false, variables: { config: { enabled: true } } }, // a settled request keeps its variables
];

/** The wiring's mapping of the request to the reducer's inputs. */
const pendingEnabled = (r: RequestView): boolean | null => (r.isPending && r.variables ? r.variables.config.enabled : null);
const isTurningOn = (r: RequestView): boolean => r.isPending && r.variables?.config.enabled === true;

/** A cheap assertion for the hot loop (chai is too slow for millions of checks); `message` is built only on failure. */
function check(condition: boolean, message: () => string): void {
  if (!condition) {
    throw new Error(message());
  }
}

/** Every read the render makes, on the oracle and on the reducer's state, must agree. */
function expectSameReads(o: OldLive, state: LiveToggleState, trail: string): void {
  for (const request of REQUESTS) {
    for (const savedEnabled of [false, true]) {
      check(liveBusy(state, request.isPending) === oldLiveBusy(o, request), () => `liveBusy after ${trail}`);
      check(liveShownOn(state, pendingEnabled(request), savedEnabled) === oldLiveOn(o, request, savedEnabled), () => `liveShownOn after ${trail}`);
    }
    const turningOn = isTurningOn(request);
    check((liveToggleLine(state, turningOn) ?? FALLS_THROUGH) === oldLineText(o, turningOn), () => `liveToggleLine after ${trail}`);
  }
}

function sameState(a: LiveToggleState, b: LiveToggleState): boolean {
  return (
    a.running === b.running && a.onWaitsForSave === b.onWaitsForSave && a.offWanted === b.offWanted && a.offAfterSave === b.offAfterSave && a.onQueued === b.onQueued
  );
}

/** One thing the component can do next, on the oracle and as the reducer event(s) it maps to. */
interface Move {
  readonly label: string;
  /** Applies it to the oracle; returns the oracle's `next` when the move settles a step. */
  readonly old: (o: OldLive) => Step | null | undefined;
  readonly event: LiveToggleEvent;
  /** The `settled` argument of queuedLiveStep, when the move settles a step. */
  readonly settled?: LiveStep;
}

const BOOLS = [false, true] as const;

const tapMoves: Move[] = BOOLS.flatMap((enabled) =>
  BOOLS.map((saving): Move => ({
    label: `tap ${enabled ? "ON" : "OFF"}${saving ? " (saving)" : ""}`,
    old: (o) => void o.tap(enabled, saving),
    event: { type: "tap", enabled, saving },
  })),
);
const stepMoves = (step: Step): Move[] =>
  BOOLS.map((saving): Move => ({
    label: `step ${step}${saving ? " (saving)" : ""}`,
    old: (o) => void (step === "on" ? o.stepOn(saving) : o.stepOff(saving)),
    event: { type: "step", step, saving },
  }));
const finishedMove: Move = { label: "finished", old: (o) => void o.finished(), event: { type: "finished" } };
const saveAwaitedMove: Move = { label: "save-awaited", old: (o) => void o.saveAwaited(), event: { type: "save-awaited" } };
const onSettledMove: Move = { label: "on-settled", old: (o) => o.onSettled(), event: { type: "on-settled" }, settled: "on" };
const offSettledMoves: Move[] = BOOLS.map((ok): Move => ({
  label: `off-settled (${ok ? "ok" : "failed"})`,
  old: (o) => o.offSettled(ok),
  event: { type: "off-settled" },
  settled: "off",
}));

/**
 * The component's control flow as a grammar (what can follow what, in the order the code runs):
 *   idle                      -> step on / step off                      (the first tap of setLive)
 *   ON, before the save wait  -> taps | save-awaited | finished           (finished = turnOn threw)
 *   ON, save over             -> taps | on-settled | finished
 *   ON settled                -> step off (an OFF is queued) | finished   (no tap: no await in between)
 *   OFF running               -> taps | off-settled (ok / failed) | finished
 *   OFF settled               -> step on (queued ON) | finished           (no tap: no await in between)
 * `finished` is also allowed mid-step: the `finally` runs whatever threw.
 */
type Phase = "idle" | "on-before-save" | "on-after-save" | "on-settled" | "off-running" | "off-settled";

function movesFrom(phase: Phase, next: Step | null): { move: Move; to: Phase }[] {
  const to = (moves: Move[], phase2: Phase): { move: Move; to: Phase }[] => moves.map((move) => ({ move, to: phase2 }));
  switch (phase) {
    case "idle":
      return [...to(stepMoves("on"), "on-before-save"), ...to(stepMoves("off"), "off-running")];
    case "on-before-save":
      return [...to(tapMoves, "on-before-save"), ...to([saveAwaitedMove], "on-after-save"), ...to([finishedMove], "idle")];
    case "on-after-save":
      return [...to(tapMoves, "on-after-save"), ...to([onSettledMove], "on-settled"), ...to([finishedMove], "idle")];
    case "on-settled":
      return next === "off" ? to(stepMoves("off"), "off-running") : to([finishedMove], "idle");
    case "off-running":
      return [...to(tapMoves, "off-running"), ...to(offSettledMoves, "off-settled"), ...to([finishedMove], "idle")];
    case "off-settled":
      return next === "on" ? to(stepMoves("on"), "on-before-save") : to([finishedMove], "idle");
  }
}

describe("live toggle: the reducer equals the oracle on every reachable sequence", () => {
  const MAX_LENGTH = 8;
  let sequences = 0;
  let events = 0;

  function explore(o: OldLive, state: LiveToggleState, phase: Phase, next: Step | null, trail: string[]): void {
    if (trail.length >= MAX_LENGTH) {
      return;
    }
    for (const { move, to } of movesFrom(phase, next)) {
      const o2 = o.clone();
      const path = [...trail, move.label];
      const where = (): string => path.join(" > ");
      // What runs next is read on the state as it is when the step settles, before the settle event.
      const expectedNext = move.settled ? queuedLiveStep(state, move.settled) : undefined;
      const oldNext = move.old(o2);
      if (move.settled) {
        check(expectedNext === oldNext, () => `queuedLiveStep after ${where()}: ${String(expectedNext)} vs ${String(oldNext)}`);
      }
      const state2 = reduceLiveToggle(state, move.event);
      check(sameState(state2, project(o2)), () => `state after ${where()}: ${JSON.stringify(state2)} vs ${JSON.stringify(project(o2))}`);
      expectSameReads(o2, state2, where());
      // The gate: true for the whole sequence (the one moment it is not is the synchronous gap after off-settled).
      if (to !== "off-settled") {
        check((state2.running !== null) === o2.busy, () => `gate after ${where()}`);
      }
      // Two refs and two state flags were one value each.
      check(o2.offQueuedRef === o2.offQueued && o2.onQueuedRef === o2.onQueued, () => `refs and state apart after ${where()}`);
      sequences += 1;
      events += 1;
      explore(o2, state2, to, move.settled ? (oldNext ?? null) : null, path);
    }
  }

  it(`every event sequence up to ${MAX_LENGTH} events: same flags, same reads, same next step, same gate`, function () {
    this.timeout(60_000);
    explore(new OldLive(), LIVE_IDLE, "idle", null, []);
    // A guard against a grammar that stops exploring (the numbers are those of this grammar at this depth).
    expect(sequences).to.be.greaterThan(10_000);
    expect(events).to.equal(sequences);
  });

  it("the reducer never mutates the state it is given", () => {
    const state: LiveToggleState = Object.freeze({ running: "on", onWaitsForSave: true, offWanted: false, offAfterSave: false, onQueued: false });
    const after = reduceLiveToggle(state, { type: "tap", enabled: false, saving: true });
    expect(after).to.not.equal(state);
    expect(state).to.deep.equal({ running: "on", onWaitsForSave: true, offWanted: false, offAfterSave: false, onQueued: false });
  });
});

// ---------------------------------------------------------------------------------------------------------
// Named scenarios, driven like setLive drives them.
// ---------------------------------------------------------------------------------------------------------

/** Runs events through the reducer; returns the state after each. */
function run(...events: LiveToggleEvent[]): LiveToggleState[] {
  const states: LiveToggleState[] = [];
  let state = LIVE_IDLE;
  for (const event of events) {
    state = reduceLiveToggle(state, event);
    states.push(state);
  }
  return states;
}
const stepOf = (which: LiveStep, saving = false): LiveToggleEvent => ({ type: "step", step: which, saving });
const tap = (enabled: boolean, saving = false): LiveToggleEvent => ({ type: "tap", enabled, saving });
const last = (states: LiveToggleState[]): LiveToggleState => states[states.length - 1] as LiveToggleState;

describe("live toggle: scenarios", () => {
  it("ON tapped idle: the gate is up and the display is not busy (the dialog is open), nothing queued", () => {
    const state = last(run(stepOf("on")));
    expect(state.running).to.equal("on");
    expect(liveBusy(state, false)).to.equal(false);
    expect(liveToggleLine(state, false)).to.equal(null);
    expect(liveShownOn(state, null, false)).to.equal(false); // until the request is out: what the server has
    expect(queuedLiveStep(state, "on")).to.equal(null);
  });

  it("ON tapped during a save: shows ON, busy, 'on after the save'; the save ending lifts that", () => {
    const [started, awaited] = run(stepOf("on", true), { type: "save-awaited" });
    expect(liveShownOn(started as LiveToggleState, null, false)).to.equal(true);
    expect(liveBusy(started as LiveToggleState, false)).to.equal(true);
    expect(liveToggleLine(started as LiveToggleState, false)).to.equal("Turning live sync on after the save…");
    expect(liveBusy(awaited as LiveToggleState, false)).to.equal(false);
    expect(liveToggleLine(awaited as LiveToggleState, false)).to.equal(null);
  });

  it("OFF tapped during an ON: shows OFF at once, runs OFF next", () => {
    const state = last(run(stepOf("on"), tap(false)));
    expect(liveShownOn(state, null, true)).to.equal(false);
    expect(liveToggleLine(state, false)).to.equal("Turning live sync off…");
    expect(queuedLiveStep(state, "on")).to.equal("off");
  });

  it("OFF tapped during an ON that waits for a save: 'off after the save' (queued behind that ON)", () => {
    const state = last(run(stepOf("on", true), tap(false, true)));
    expect(liveToggleLine(state, false)).to.equal("Turning live sync off after the save…");
    expect(liveShownOn(state, null, true)).to.equal(false);
  });

  it("OFF then ON during an ON: nothing queued (the last tap wins)", () => {
    const state = last(run(stepOf("on"), tap(false), tap(true)));
    expect(state.offWanted).to.equal(false);
    expect(queuedLiveStep(state, "on")).to.equal(null);
  });

  it("OFF, ON, OFF during an ON: ends OFF", () => {
    const state = last(run(stepOf("on"), tap(false), tap(true), tap(false)));
    expect(queuedLiveStep(state, "on")).to.equal("off");
  });

  it("ON tapped during an OFF: 'off, then on again'; the ON runs once the OFF is over, succeeded or failed", () => {
    const state = last(run(stepOf("off"), tap(true)));
    expect(liveToggleLine(state, false)).to.equal("Turning live sync off, then on again…");
    expect(liveShownOn(state, null, false)).to.equal(true);
    expect(queuedLiveStep(state, "off")).to.equal("on");
  });

  it("ON then OFF during an OFF: nothing queued", () => {
    const state = last(run(stepOf("off"), tap(true), tap(false)));
    expect(state.onQueued).to.equal(false);
    expect(queuedLiveStep(state, "off")).to.equal(null);
    expect(liveToggleLine(state, false)).to.equal("Turning live sync off…");
  });

  it("OFF tapped idle: shows OFF at once even though the saved config says on; never waits for a validation", () => {
    const state = last(run(stepOf("off")));
    expect(state).to.deep.equal({ running: "off", onWaitsForSave: false, offWanted: true, offAfterSave: false, onQueued: false });
    expect(liveShownOn(state, null, true)).to.equal(false);
    expect(liveBusy(state, false)).to.equal(true);
  });

  it("OFF tapped idle during a save: sent at once, never 'after the save'", () => {
    const state = last(run(stepOf("off", true)));
    expect(state.offAfterSave).to.equal(false);
    expect(liveToggleLine(state, false)).to.equal("Turning live sync off…");
  });

  it("a queued ON runs after the OFF, then the sequence ends idle", () => {
    const states = run(stepOf("off"), tap(true), { type: "off-settled" }, stepOf("on"), { type: "save-awaited" }, { type: "on-settled" }, { type: "finished" });
    expect(states[2]).to.deep.equal({ ...LIVE_IDLE });
    expect(states[3]?.running).to.equal("on");
    expect(last(states)).to.equal(LIVE_IDLE);
  });

  it("the gate stays up across a whole sequence, including the dialog (display not busy)", () => {
    const states = run(stepOf("on"), { type: "save-awaited" });
    for (const state of states) {
      expect(state.running).to.equal("on");
    }
    expect(liveBusy(last(states), false)).to.equal(false);
    expect(liveBusy(last(states), true)).to.equal(true); // the request itself in flight
  });

  it("finished from every one of the 48 states gives LIVE_IDLE", () => {
    let count = 0;
    for (const running of [null, "on", "off"] as const) {
      for (const onWaitsForSave of BOOLS) {
        for (const offWanted of BOOLS) {
          for (const offAfterSave of BOOLS) {
            for (const onQueued of BOOLS) {
              count += 1;
              expect(reduceLiveToggle({ running, onWaitsForSave, offWanted, offAfterSave, onQueued }, { type: "finished" })).to.equal(LIVE_IDLE);
            }
          }
        }
      }
    }
    expect(count).to.equal(48);
    expect(Object.isFrozen(LIVE_IDLE)).to.equal(true);
  });
});

describe("live toggle: precedence of what the switch shows and says", () => {
  const base = LIVE_IDLE;
  it("liveShownOn: queued ON > wanted OFF > ON waiting for a save > request in flight > saved", () => {
    const all = { ...base, onQueued: true, offWanted: true, onWaitsForSave: true };
    expect(liveShownOn(all, false, false)).to.equal(true);
    expect(liveShownOn({ ...all, onQueued: false }, true, true)).to.equal(false);
    expect(liveShownOn({ ...all, onQueued: false, offWanted: false }, false, false)).to.equal(true);
    expect(liveShownOn(base, true, false)).to.equal(true);
    expect(liveShownOn(base, false, true)).to.equal(false);
    expect(liveShownOn(base, null, true)).to.equal(true);
    expect(liveShownOn(base, null, false)).to.equal(false);
  });

  it("liveToggleLine: queued ON > wanted OFF (after the save or not) > ON after the save > turning on > nothing", () => {
    const all = { ...base, onQueued: true, offWanted: true, offAfterSave: true, onWaitsForSave: true };
    expect(liveToggleLine(all, true)).to.equal("Turning live sync off, then on again…");
    expect(liveToggleLine({ ...all, onQueued: false }, true)).to.equal("Turning live sync off after the save…");
    expect(liveToggleLine({ ...all, onQueued: false, offAfterSave: false }, true)).to.equal("Turning live sync off…");
    expect(liveToggleLine({ ...all, onQueued: false, offWanted: false }, true)).to.equal("Turning live sync on after the save…");
    expect(liveToggleLine(base, true)).to.equal("Turning live sync on…");
    expect(liveToggleLine(base, false)).to.equal(null);
  });

  it("liveBusy: any queued thing or a request in flight", () => {
    expect(liveBusy(base, false)).to.equal(false);
    expect(liveBusy(base, true)).to.equal(true);
    for (const key of ["offWanted", "onWaitsForSave", "onQueued"] as const) {
      expect(liveBusy({ ...base, [key]: true }, false), key).to.equal(true);
    }
    // offAfterSave alone, or the running step alone, is not "busy" for the display
    expect(liveBusy({ ...base, offAfterSave: true }, false)).to.equal(false);
    expect(liveBusy({ ...base, running: "on" }, false)).to.equal(false);
  });
});
