import { expect } from "chai";
import { TimerSet } from "../../src/core/timer-set.js";
import { WingBridgeOsc } from "../../src/plugins/wing/wing-bridge-osc.js";
import { routedTo } from "../../src/plugins/wing/wing-bridge-route.js";

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("TimerSet", () => {
  it("runs a timeout once and lets go of it before its callback runs", async () => {
    const timers = new TimerSet();
    let sizeInside = -1;
    let runs = 0;
    const timer = timers.timeout(() => {
      runs++;
      sizeInside = timers.size;
    }, 5);
    expect(timers.has(timer)).to.equal(true);
    await delay(30);
    expect(runs).to.equal(1);
    expect(sizeInside).to.equal(0);
    expect(timers.has(timer)).to.equal(false);
  });

  it("runs an interval until it is cleared", async () => {
    const timers = new TimerSet();
    let runs = 0;
    const timer = timers.interval(() => runs++, 5);
    await delay(40);
    expect(runs).to.be.at.least(2);
    expect(timers.size).to.equal(1);
    timers.clear(timer);
    const after = runs;
    await delay(30);
    expect(runs).to.equal(after);
    expect(timers.size).to.equal(0);
  });

  it("clearAll stops every pending timer, and the set can be used again", async () => {
    const timers = new TimerSet();
    let runs = 0;
    timers.timeout(() => runs++, 5);
    timers.interval(() => runs++, 5);
    expect(timers.size).to.equal(2);
    timers.clearAll();
    expect(timers.size).to.equal(0);
    await delay(30);
    expect(runs).to.equal(0);
    timers.timeout(() => runs++, 1);
    await delay(20);
    expect(runs).to.equal(1);
  });

  it("clear ignores null, undefined and a timer already gone or not its own", () => {
    const timers = new TimerSet();
    const other = setTimeout(() => {}, 1_000);
    try {
      expect(() => timers.clear(null)).to.not.throw();
      expect(() => timers.clear(undefined)).to.not.throw();
      expect(() => timers.clear(other)).to.not.throw();
      expect(timers.has(null)).to.equal(false);
    } finally {
      clearTimeout(other);
    }
  });

  it("unrefs every timer: a pending one never keeps the process alive", () => {
    const timers = new TimerSet();
    const once = timers.timeout(() => {}, 1_000);
    const every = timers.interval(() => {}, 1_000);
    expect(once.hasRef()).to.equal(false);
    expect(every.hasRef()).to.equal(false);
    timers.clearAll();
  });
});

describe("TimerSet held by `using`", () => {
  it("clears its timers when the block ends", () => {
    let held: TimerSet;
    {
      using timers = new TimerSet();
      timers.timeout(() => {}, 1_000);
      timers.interval(() => {}, 1_000);
      expect(timers.size).to.equal(2);
      held = timers;
    }
    expect(held.size).to.equal(0);
  });
});

describe("TimerSet owners: nothing pending once stopped", () => {
  it("the OSC bridge's close() clears its sweep (and any snap-back or hold)", async () => {
    const bridge = new WingBridgeOsc({
      port: 0,
      bindAddress: "127.0.0.1",
      consoleHost: "127.0.0.1",
      consolePort: 1,
      routeFor: () => routedTo("A"),
      getPolicy: () => ({ profile: null, empty: true, refusalFor: () => null, allowsUnmapped: true, walkPatterns: () => [] }) as never,
    });
    await bridge.start();
    try {
      const timers = (bridge as unknown as { timers: TimerSet }).timers;
      expect(timers.size, "the idle sweep").to.equal(1);
      await bridge.close();
      expect(timers.size).to.equal(0);
    } finally {
      await bridge.close();
    }
  });
});
