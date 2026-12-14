// Show mode's gate registry (wing-show-mode.ts) on its own: the gates and their order, the clearance
// (only clearConfigChange() makes one, nothing else passes for one), the two ways of refusing, and
// that a gate which cannot find anything reads nothing. The paths built on it are pinned end to end
// by wing-show-mode-matrix.test.ts.

import { expect } from "chai";
import { BridgeProfileSchema, bridgeConfigDefaults, WingSyncConfigSchema, type WingConfig } from "../../../src/plugins/wing/wing-config.js";
import { WingConfirmRequiredError, WingShowModeGateError, WingValueError } from "../../../src/plugins/wing/wing-errors.js";
import {
  assertConfigChangeAllowed,
  clearConfigChange,
  CONFIG_GATES,
  isShowModeClearance,
  showModeApplies,
  WingBridgeShowModeGateError,
  WingSyncShowModeGateError,
  type ConfigChange,
  type ConfigGateId,
  type ConfigGateSources,
} from "../../../src/plugins/wing/wing-show-mode.js";
import { WingSyncConfirmRequiredError } from "../../../src/plugins/wing/wing-sync-ops.js";

const SYNC_ON = WingSyncConfigSchema.parse({ enabled: true, peerHost: "10.0.0.2", strips: [{ kind: "ch", a: 1 }] });
const MON_B = BridgeProfileSchema.parse({ id: "mon", name: "Monitors", match: { ip: "10.0.0.7" }, mode: "safes", console: "B" });

function config(over: Partial<WingConfig> = {}): WingConfig {
  return {
    host: "10.0.0.1", oscPort: 2223, discoveryPort: 2222, meterTcpPort: 2222, meterUdpPort: 14135,
    warmCacheOnConnect: false, oscMirrorEnabled: false, oscMirrorHost: "", oscMirrorPort: 0,
    showMode: true, boxMap: {}, ...bridgeConfigDefaults(), ...over,
  };
}

/** Show mode on, sync on, a device routed to console B; `next` moves console B: one reason from each gate. */
function bothGatesFind(): ConfigChange {
  const previous = config({ sync: SYNC_ON, bridgeEnabled: true, bridgeProfiles: [MON_B] });
  return { previous, next: { ...previous, sync: { ...SYNC_ON, peerHost: "10.0.0.3" } } };
}
const SYNC_REASON = "peer changed (10.0.0.2:2223 -> 10.0.0.3:2223)";
const BRIDGE_REASON = "console B moved (10.0.0.2 -> 10.0.0.3) while devices are routed to it";

/** Sources that fail the row when a gate reads the running bridge. */
const untouchable: ConfigGateSources = {
  bridgeRouting: () => {
    throw new Error("the running bridge was read");
  },
};

function counted(): { sources: ConfigGateSources; reads: () => number } {
  let reads = 0;
  return {
    sources: {
      bridgeRouting: () => {
        reads += 1;
        return { lastActive: null, movedClients: () => [] };
      },
    },
    reads: () => reads,
  };
}

const confirmRefusal = (reasons: string[]) => new WingSyncConfirmRequiredError(reasons);

function thrownBy(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error("nothing was thrown");
}

describe("show mode gate registry", () => {
  it("holds the sync gate, then the bridge routing gate, frozen", () => {
    expect(CONFIG_GATES.map((gate) => gate.id)).to.deep.equal(["sync", "bridge-routing"]);
    expect(Object.isFrozen(CONFIG_GATES)).to.equal(true);
    for (const gate of CONFIG_GATES) expect(Object.isFrozen(gate), gate.id).to.equal(true);
  });

  it("show mode applies when it is on before or after the change", () => {
    const on = config({ showMode: true });
    const off = config({ showMode: false });
    expect(showModeApplies({ previous: off, next: on })).to.equal(true);
    expect(showModeApplies({ previous: on, next: off })).to.equal(true);
    expect(showModeApplies({ previous: null, next: on })).to.equal(true);
    expect(showModeApplies({ previous: off, next: off })).to.equal(false);
    expect(showModeApplies({ previous: null, next: off })).to.equal(false);
  });

  describe("clearConfigChange (the confirmable paths)", () => {
    it("refuses once, through the path's own error, with every gate's reasons in registry order", () => {
      const { sources, reads } = counted();
      const err = thrownBy(() => clearConfigChange(bothGatesFind(), sources, { confirm: undefined, refuse: confirmRefusal }));
      expect(err).to.be.instanceOf(WingSyncConfirmRequiredError);
      expect((err as WingSyncConfirmRequiredError).reasons).to.deep.equal([SYNC_REASON, BRIDGE_REASON]);
      expect(reads(), "the running bridge, read once").to.equal(1);
    });

    it("takes only confirm: true; a confirmed change evaluates nothing", () => {
      for (const confirm of [false, undefined, "true" as unknown as boolean]) {
        expect(thrownBy(() => clearConfigChange(bothGatesFind(), counted().sources, { confirm, refuse: confirmRefusal })), String(confirm)).to.be.instanceOf(WingSyncConfirmRequiredError);
      }
      const clearance = clearConfigChange(bothGatesFind(), untouchable, { confirm: true, refuse: confirmRefusal });
      expect(clearance.confirmed).to.equal(true);
      expect(isShowModeClearance(clearance)).to.equal(true);
    });

    it("with show mode off before and after, clears the change without evaluating a gate", () => {
      const { previous, next } = bothGatesFind();
      const change = { previous: { ...previous!, showMode: false }, next: { ...next, showMode: false } };
      const clearance = clearConfigChange(change, untouchable, { confirm: undefined, refuse: confirmRefusal });
      expect(clearance.confirmed).to.equal(false);
      expect(isShowModeClearance(clearance)).to.equal(true);
    });

    it("clears a change that finds nothing, after evaluating every gate", () => {
      const previous = config({ sync: SYNC_ON, bridgeEnabled: true, bridgeProfiles: [MON_B] });
      const { sources, reads } = counted();
      const clearance = clearConfigChange({ previous, next: { ...previous, bridgeName: "FOH" } }, sources, { confirm: undefined, refuse: confirmRefusal });
      expect(clearance.confirmed).to.equal(false);
      expect(reads()).to.equal(1);
    });
  });

  describe("the clearance", () => {
    it("is frozen, a new one each time, and only the issued object passes for one", () => {
      const change = { previous: config(), next: config() };
      const clearance = clearConfigChange(change, untouchable, { confirm: undefined, refuse: confirmRefusal });
      const other = clearConfigChange(change, untouchable, { confirm: undefined, refuse: confirmRefusal });
      expect(Object.isFrozen(clearance)).to.equal(true);
      expect(other).to.not.equal(clearance);
      expect(isShowModeClearance(clearance)).to.equal(true);
      expect(isShowModeClearance(other)).to.equal(true);
      const lookAlikes: unknown[] = [
        { confirmed: false },
        Object.freeze({ confirmed: true }),
        { ...clearance },
        Object.create(clearance),
        structuredClone(clearance),
        null,
        undefined,
        "clearance",
        1,
      ];
      for (const value of lookAlikes) expect(isShowModeClearance(value), String(value)).to.equal(false);
    });
  });

  describe("assertConfigChangeAllowed (the generic route: no confirm)", () => {
    it("refuses with the first gate that finds something, its own generic-route error, without evaluating the next", () => {
      const err = thrownBy(() => assertConfigChangeAllowed(bothGatesFind(), untouchable));
      expect(err).to.be.instanceOf(WingSyncShowModeGateError);
      expect((err as WingSyncShowModeGateError).reasons).to.deep.equal([SYNC_REASON]);
    });

    it("skips the gates the caller already applied", () => {
      const { sources, reads } = counted();
      const err = thrownBy(() => assertConfigChangeAllowed(bothGatesFind(), sources, new Set<ConfigGateId>(["sync"])));
      expect(err).to.be.instanceOf(WingBridgeShowModeGateError);
      expect((err as WingBridgeShowModeGateError).reasons).to.deep.equal([BRIDGE_REASON]);
      expect(reads()).to.equal(1);
      expect(() => assertConfigChangeAllowed(bothGatesFind(), untouchable, new Set<ConfigGateId>(["sync", "bridge-routing"]))).to.not.throw();
    });

    it("refuses nothing, and reads nothing, with show mode off before and after", () => {
      const { previous, next } = bothGatesFind();
      expect(() => assertConfigChangeAllowed({ previous: { ...previous!, showMode: false }, next: { ...next, showMode: false } }, untouchable)).to.not.throw();
    });

    it("reads nothing from the running bridge while the bridge stays off", () => {
      const previous = config({ sync: SYNC_ON, bridgeProfiles: [MON_B] });
      expect(() => assertConfigChangeAllowed({ previous, next: { ...previous, bridgeDefaultConsole: "B" } }, untouchable)).to.not.throw();
    });
  });

  it("keeps the two refusals apart: confirmable (403, send again with confirm) and generic-route (400), siblings under WingValueError", () => {
    const confirmable = [new WingSyncConfirmRequiredError(["r"])];
    const generic = [new WingSyncShowModeGateError(["r"]), new WingBridgeShowModeGateError(["r"])];
    for (const err of confirmable) {
      expect(err).to.be.instanceOf(WingConfirmRequiredError).and.instanceOf(WingValueError).and.not.instanceOf(WingShowModeGateError);
    }
    for (const err of generic) {
      expect(err).to.be.instanceOf(WingShowModeGateError).and.instanceOf(WingValueError).and.not.instanceOf(WingConfirmRequiredError);
      expect(err.reasons).to.deep.equal(["r"]);
    }
    expect(generic.map((err) => err.name)).to.deep.equal(["WingSyncShowModeGateError", "WingBridgeShowModeGateError"]);
  });
});
