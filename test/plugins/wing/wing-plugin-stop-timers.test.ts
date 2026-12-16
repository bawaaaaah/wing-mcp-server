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
});
