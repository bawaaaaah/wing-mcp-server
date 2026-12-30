// The long press that opens a strip's menu on iOS (web/src/components/long-press.ts), as a state
// machine: what opens the menu, what ends the press, and the tap stopped after it.

import { expect } from "chai";
import { loadDashboard } from "./render-dashboard.js";

type State = { phase: string };
type Event = { type: string; pointerId?: number; x?: number; y?: number; starts?: boolean; second?: boolean; last?: boolean };
type Step = (state: State, event: Event) => { state: State; open?: true; stopTap?: true };

describe("long press (holdStep)", () => {
  let holdStep: Step;
  let IDLE: State;
  before(async () => {
    ({ holdStep, IDLE } = await loadDashboard<{ holdStep: Step; IDLE: State }>("components/long-press.js"));
  });

  const down: Event = { type: "down", pointerId: 1, x: 100, y: 100, starts: true };
  const elapsed: Event = { type: "elapsed" };
  const touchend: Event = { type: "touchend", last: true };
  const second: Event = { type: "down", pointerId: 2, x: 300, y: 300, starts: false, second: true };
  /** The events in order: how many times the menu opened, whether a tap was stopped, and the last phase. */
  function run(...events: Event[]): { opened: number; stopped: boolean; phase: string } {
    let state = IDLE;
    let opened = 0;
    let stopped = false;
    for (const event of events) {
      const step = holdStep(state, event);
      state = step.state;
      opened += step.open ? 1 : 0;
      stopped ||= step.stopTap === true;
    }
    return { opened, stopped, phase: state.phase };
  }

  it("held long enough: opens once, and the tap of the finger lifting off is stopped", () => {
    expect(run(down, elapsed)).to.deep.equal({ opened: 1, stopped: false, phase: "held" });
    expect(run(down, elapsed, elapsed, { type: "up", pointerId: 1 }, touchend)).to.deep.equal({ opened: 1, stopped: true, phase: "idle" });
  });

  it("a tap: nothing opens, and it goes through", () => {
    expect(run(down, { type: "up", pointerId: 1 }, touchend, elapsed)).to.deep.equal({ opened: 0, stopped: false, phase: "idle" });
  });

  it("8 px of tremble is still a press, more is not; another finger's moves do not count", () => {
    expect(run(down, { type: "move", pointerId: 1, x: 108, y: 100 }, elapsed).opened).to.equal(1);
    expect(run(down, { type: "move", pointerId: 1, x: 106, y: 106 }, elapsed).opened, "8.5 px").to.equal(0);
    expect(run(down, { type: "move", pointerId: 2, x: 300, y: 300 }, elapsed).opened).to.equal(1);
  });

  it("a scroll, the browser taking the touch over, or a second finger ends the press", () => {
    expect(run(down, { type: "scroll" }, elapsed).opened).to.equal(0);
    expect(run(down, { type: "cancel" }, elapsed).opened).to.equal(0);
    expect(run(down, { ...down, pointerId: 2, starts: false }, elapsed).opened).to.equal(0);
  });

  it("a second finger while the menu is held open changes nothing: the first one's tap is still stopped", () => {
    expect(run(down, elapsed, second)).to.deep.equal({ opened: 1, stopped: false, phase: "held" });
    expect(run(down, elapsed, second, { type: "up", pointerId: 1 }, { type: "touchend", last: false })).to.deep.equal({ opened: 1, stopped: true, phase: "idle" });
    // The second one lifts first, or the browser takes it over.
    for (const gone of [[{ type: "up", pointerId: 2 }, { type: "touchend", last: false }], [{ type: "cancel", pointerId: 2 }]] as Event[][]) {
      expect(run(down, elapsed, second, ...gone).phase).to.equal("held");
      expect(run(down, elapsed, second, ...gone, { type: "up", pointerId: 1 })).to.include({ phase: "lifted" });
    }
  });

  it("a stylus that sends no touch events: the click at its lift is stopped, or the press settles without one", () => {
    const lifted: Event[] = [down, elapsed, { type: "up", pointerId: 1 }];
    expect(run(...lifted, { type: "click" })).to.deep.equal({ opened: 1, stopped: true, phase: "idle" });
    expect(run(...lifted, { type: "settled" })).to.deep.equal({ opened: 1, stopped: false, phase: "idle" });
    expect(run(...lifted, { type: "settled" }, { type: "click" }).stopped, "a click of its own, later").to.equal(false);
    expect(run(down, { type: "up", pointerId: 1 }, { type: "click" }).stopped, "a tap").to.equal(false);
  });

  it("where a press does not start (a fader, a button, a mouse), no menu", () => {
    expect(run({ ...down, starts: false }, elapsed)).to.deep.equal({ opened: 0, stopped: false, phase: "idle" });
  });

  it("the browser's own contextmenu: opens on a right-click; once only when both come (Android)", () => {
    expect(run({ type: "contextmenu" })).to.deep.equal({ opened: 1, stopped: false, phase: "idle" });
    expect(run(down, { type: "contextmenu" }, elapsed).opened, "the browser first").to.equal(1);
    expect(run(down, elapsed, { type: "contextmenu" }).opened, "the timer first").to.equal(1);
    // The finger up, its touch end never come (the row drawn again under it): the Menu key opens it again.
    expect(run(down, elapsed, { type: "up", pointerId: 1 }, { type: "contextmenu" }).opened, "the finger up").to.equal(2);
    expect(run(down, elapsed, { type: "cancel" }, { type: "contextmenu" }).opened, "the touch cancelled").to.equal(2);
    // A press the touch end of which never came does not keep the next right-click from opening.
    expect(run(down, elapsed, { ...down, starts: false }, { type: "contextmenu" }).opened).to.equal(2);
  });
});
