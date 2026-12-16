// WingPlugin.stop() clears every timer of its own TimerSet (timers.clearAll), not only the ones it
// knows by name: nothing the plugin armed outlives the shutdown.

import { expect } from "chai";
import type { TimerSet } from "../../../src/core/timer-set.js";
import { EventBus } from "../../../src/core/event-bus.js";
import { WingPlugin } from "../../../src/plugins/wing/wing-plugin.js";

describe("WingPlugin.stop(): its timers cleared in one call", () => {
  it("leaves no timer of its TimerSet pending, one it does not name included", async () => {
    let stored: unknown = { host: "", warmCacheOnConnect: false };
    const plugin = new WingPlugin({ get: () => stored, set: async (c: unknown) => void (stored = c) }, new EventBus());
    await plugin.start();
    const timers = (plugin as unknown as { timers: TimerSet }).timers;
    let fired = false;
    timers.timeout(() => (fired = true), 50);
    timers.interval(() => (fired = true), 50);
    expect(timers.size).to.be.at.least(2);
    await plugin.stop();
    expect(timers.size).to.equal(0);
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(fired).to.equal(false);
  });

  it("leaves none pending in console B's link nor in either console side of the bridge", async () => {
    let stored: unknown = { host: "", warmCacheOnConnect: false };
    const plugin = new WingPlugin({ get: () => stored, set: async (c: unknown) => void (stored = c) }, new EventBus());
    await plugin.start();
    const internals = plugin as unknown as { peer: { timers: TimerSet }; bridge: { sides: Record<"A" | "B", { timers: TimerSet }> } };
    const sets = [internals.peer.timers, internals.bridge.sides.A.timers, internals.bridge.sides.B.timers];
    let fired = false;
    for (const set of sets) {
      set.timeout(() => (fired = true), 50);
      set.interval(() => (fired = true), 50);
    }
    await plugin.stop();
    expect(sets.map((set) => set.size)).to.deep.equal([0, 0, 0]);
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(fired).to.equal(false);
  });
});
