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

  it("says why as a code too (peer.failure), gone with the error", async () => {
    const engine = new WingSyncEngine();
    expect((await engine.status()).peer).to.include({ error: null, failure: null });
    engine.setPeerState("error", "connect ECONNREFUSED 10.0.0.2:2223", { code: "ECONNREFUSED" });
    expect((await engine.status()).peer).to.deep.include({ error: "connect ECONNREFUSED 10.0.0.2:2223", failure: { code: "ECONNREFUSED" } });
    engine.setPeerState("connected");
    expect((await engine.status()).peer).to.include({ error: null, failure: null });
    for (let i = 0; i < SYNC_HEARTBEAT_FAILURES_FOR_DOWN; i++) {
      engine.noteHeartbeat("B", false, "timed out", { code: "osc_timeout" });
    }
    expect((await engine.status()).peer).to.deep.include({ state: "error", error: "timed out", failure: { code: "osc_timeout" } });
  });
});
