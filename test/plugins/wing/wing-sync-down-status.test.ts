// The sync status says which console sync takes as down (heartbeats missed in a row), so the Sync tab
// can name it: console A's outage was not visible in the status at all.

import { expect } from "chai";
import { SYNC_HEARTBEAT_FAILURES_FOR_DOWN, WingSyncEngine } from "../../../src/plugins/wing/wing-sync.js";

describe("sync status: a console taken as down", () => {
  for (const side of ["A", "B"] as const) {
    it(`console ${side}: down after the misses that make it down, up again at its first answer`, async () => {
      const engine = new WingSyncEngine();
      expect((await engine.status()).consoles[side].down).to.equal(false);
      for (let i = 1; i < SYNC_HEARTBEAT_FAILURES_FOR_DOWN; i++) {
        engine.noteHeartbeat(side, false, "timeout");
      }
      expect((await engine.status()).consoles[side].down, "one miss short").to.equal(false);
      engine.noteHeartbeat(side, false, "timeout");
      const status = await engine.status();
      expect(status.consoles[side].down).to.equal(true);
      expect(status.consoles[side === "A" ? "B" : "A"].down).to.equal(false);
      engine.noteHeartbeat(side, true);
      expect((await engine.status()).consoles[side].down).to.equal(false);
    });
  }
});
