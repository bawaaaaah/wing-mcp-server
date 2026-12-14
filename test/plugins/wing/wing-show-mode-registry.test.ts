// Show mode's gate registry (wing-show-mode.ts) on its own: the gates and their order, the clearance
// (only clearConfigChange() makes one, nothing else passes for one, it clears its patch over the
// config it was issued for, once), the ways of refusing, and that a gate which cannot find anything
// reads nothing. The paths built on it are pinned end to end by wing-show-mode-matrix.test.ts, the
// races on a real plugin by wing-show-mode-race.test.ts.

import { expect } from "chai";
import { BridgeProfileSchema, bridgeConfigDefaults, WingSyncConfigSchema, type WingConfig, type WingSyncConfig } from "../../../src/plugins/wing/wing-config.js";
import { WingConfirmRequiredError, WingShowModeGateError, WingValueError } from "../../../src/plugins/wing/wing-errors.js";
import {
  assertConfigChangeAllowed,
  clearConfigChange,
  CONFIG_GATES,
  isShowModeClearance,
  showModeApplies,
  WingBridgeShowModeGateError,
  WingConfigChangedMeanwhileError,
  WingSyncShowModeGateError,
  type ConfigChange,
  type ConfigGateSources,
  type ConfigPatchChange,
  type ShowModeClearance,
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

/** Show mode on, sync on, a device routed to console B; the patch moves console B: one reason from each gate. */
function bothGatesFind(): ConfigPatchChange {
  return { previous: config({ sync: SYNC_ON, bridgeEnabled: true, bridgeProfiles: [MON_B] }), patch: { sync: { ...SYNC_ON, peerHost: "10.0.0.3" } } };
}

/** The patch laid over the config in force, as the plugin applies it. */
function applied({ previous, patch }: ConfigPatchChange): ConfigChange {
  return { previous, next: { ...previous, ...patch } };
}

/** The same change with show mode off before and after. */
function showOff({ previous, patch }: ConfigPatchChange): ConfigPatchChange {
  return { previous: { ...previous, showMode: false }, patch: { ...patch, showMode: false } };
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
      const clearance = clearConfigChange(showOff(bothGatesFind()), untouchable, { confirm: undefined, refuse: confirmRefusal });
      expect(clearance.confirmed).to.equal(false);
      expect(isShowModeClearance(clearance)).to.equal(true);
    });

    it("show mode turned on by the patch itself: the gates run", () => {
      const { previous, patch } = bothGatesFind();
      const turningOn = { previous: { ...previous, showMode: false }, patch: { ...patch, showMode: true } };
      expect(thrownBy(() => clearConfigChange(turningOn, counted().sources, { confirm: undefined, refuse: confirmRefusal }))).to.be.instanceOf(WingSyncConfirmRequiredError);
    });

    it("clears a change that finds nothing, after evaluating every gate", () => {
      const previous = config({ sync: SYNC_ON, bridgeEnabled: true, bridgeProfiles: [MON_B] });
      const { sources, reads } = counted();
      const clearance = clearConfigChange({ previous, patch: { bridgeName: "FOH" } }, sources, { confirm: undefined, refuse: confirmRefusal });
      expect(clearance.confirmed).to.equal(false);
      expect(reads()).to.equal(1);
    });
  });

  describe("the clearance", () => {
    it("is frozen, a new one each time, and only the issued object passes for one", () => {
      const change = { previous: config(), patch: {} };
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
      const err = thrownBy(() => assertConfigChangeAllowed(applied(bothGatesFind()), untouchable));
      expect(err).to.be.instanceOf(WingSyncShowModeGateError);
      expect((err as WingSyncShowModeGateError).reasons).to.deep.equal([SYNC_REASON]);
    });

    it("refuses with the bridge gate's own error when only the bridge gate finds something", () => {
      const previous = config({ sync: SYNC_ON, bridgeEnabled: true });
      const err = thrownBy(() => assertConfigChangeAllowed({ previous, next: { ...previous, bridgeProfiles: [MON_B] } }, counted().sources));
      expect(err).to.be.instanceOf(WingBridgeShowModeGateError);
      expect((err as WingBridgeShowModeGateError).reasons).to.deep.equal(['new profile "Monitors" on console B']);
    });

    it("refuses nothing, and reads nothing, with show mode off before and after", () => {
      expect(() => assertConfigChangeAllowed(applied(showOff(bothGatesFind())), untouchable)).to.not.throw();
    });

    it("reads nothing from the running bridge while the bridge stays off", () => {
      const previous = config({ sync: SYNC_ON, bridgeProfiles: [MON_B] });
      expect(() => assertConfigChangeAllowed({ previous, next: { ...previous, bridgeDefaultConsole: "B" } }, untouchable)).to.not.throw();
    });
  });

  describe("assertConfigChangeAllowed with a clearance: its patch over the config it was issued for, once", () => {
    const issue = (change: ConfigPatchChange, confirm: boolean | undefined, sources: ConfigGateSources = untouchable) =>
      clearConfigChange(change, sources, { confirm, refuse: confirmRefusal });
    /** The plugin's check: `patch` laid over `previous`, the config in force when the save applies. */
    const apply = (previous: WingConfig, patch: Partial<WingConfig>, clearance: ShowModeClearance, sources: ConfigGateSources = untouchable) =>
      assertConfigChangeAllowed({ previous, next: { ...previous, ...patch } }, sources, { clearance, patch });

    it("passes exactly that patch over exactly that config, compared by value, without evaluating a gate", () => {
      for (const [change, confirm] of [[bothGatesFind(), true], [showOff(bothGatesFind()), undefined]] as const) {
        const clearance = issue(change, confirm);
        // The plugin holds the config in force and the patch as other objects than the path's.
        expect(() => apply(structuredClone(change.previous), structuredClone(change.patch), clearance)).to.not.throw();
      }
    });

    it("serves one save: spent, it is no clearance any more, even for its own change (the generic route's refusal)", () => {
      const change = bothGatesFind();
      const clearance = issue(change, true);
      apply(change.previous, change.patch, clearance);
      expect(isShowModeClearance(clearance)).to.equal(false);
      const err = thrownBy(() => apply(change.previous, change.patch, clearance));
      expect(err).to.be.instanceOf(WingSyncShowModeGateError);
      expect((err as WingSyncShowModeGateError).reasons).to.deep.equal([SYNC_REASON]);
    });

    it("clears what was checked, copied when it was issued: the caller's objects changed afterwards are another change", () => {
      // Inside the patch: sync turned on in the very section that was cleared off.
      const previous = config({ sync: { ...SYNC_ON, enabled: false, strips: [] } });
      const sync: WingSyncConfig = { ...SYNC_ON, enabled: false, strips: [] };
      const clearance = issue({ previous, patch: { sync } }, undefined, counted().sources);
      sync.enabled = true;
      sync.strips = SYNC_ON.strips;
      const err = thrownBy(() => apply(previous, { sync }, clearance, counted().sources));
      expect(err).to.be.instanceOf(WingSyncConfirmRequiredError);
      expect((err as WingSyncConfirmRequiredError).reasons).to.deep.equal(["turns sync on", "ch 1 starts syncing to ch 1"]);
      // The patch itself: a field added to the object that was cleared.
      const routed = config({ sync: SYNC_ON, bridgeEnabled: true, bridgeProfiles: [MON_B] });
      const patch: Partial<WingConfig> = { bridgeName: "FOH" };
      const renamed = issue({ previous: routed, patch }, undefined, counted().sources);
      patch.bridgeDefaultConsole = "B";
      const moved = thrownBy(() => apply(routed, patch, renamed, counted().sources));
      expect(moved).to.be.instanceOf(WingSyncConfirmRequiredError);
      expect((moved as WingSyncConfirmRequiredError).reasons).to.deep.equal(["default console A -> B"]);
      // The config it was issued for, changed in place: the bridge turned on under a default console
      // confirmed while it was off, which moved nobody then.
      const bridgeOff = config({ sync: SYNC_ON, bridgeProfiles: [MON_B] });
      const confirmed = issue({ previous: bridgeOff, patch: { bridgeDefaultConsole: "B" } }, true);
      bridgeOff.bridgeEnabled = true;
      const widened = thrownBy(() => apply(bridgeOff, { bridgeDefaultConsole: "B" }, confirmed, counted().sources));
      expect(widened).to.be.instanceOf(WingConfigChangedMeanwhileError);
      expect((widened as WingConfigChangedMeanwhileError).reasons).to.deep.equal(["default console A -> B"]);
    });

    it("show mode turned on by a save landing after the check: every gate on the change applied, refused with the path's own error", () => {
      const change = showOff(bothGatesFind());
      const clearance = issue(change, undefined);
      const { sources, reads } = counted();
      const err = thrownBy(() => apply({ ...change.previous, showMode: true }, bothGatesFind().patch, clearance, sources));
      expect(err).to.be.instanceOf(WingSyncConfirmRequiredError);
      expect((err as WingSyncConfirmRequiredError).reasons).to.deep.equal([SYNC_REASON, BRIDGE_REASON]);
      expect(reads()).to.equal(1);
    });

    it("handed over with another patch than the one checked: every gate on the change applied, refused with the path's own error", () => {
      const change = bothGatesFind();
      const clearance = issue({ previous: change.previous, patch: { bridgeName: "FOH" } }, undefined, counted().sources);
      const err = thrownBy(() => apply(change.previous, change.patch, clearance, counted().sources));
      expect(err).to.be.instanceOf(WingSyncConfirmRequiredError);
      expect((err as WingSyncConfirmRequiredError).reasons).to.deep.equal([SYNC_REASON, BRIDGE_REASON]);
    });

    it("confirm: true, a save landing first, the same reasons: they were confirmed, it passes", () => {
      const change = bothGatesFind();
      const clearance = issue(change, true);
      // An unrelated save landed first (the box map): the patch finds what it found before.
      const { sources, reads } = counted();
      expect(() => apply({ ...change.previous, boxMap: { A: [] } }, change.patch, clearance, sources)).to.not.throw();
      expect(reads(), "the change applied, then the change confirmed").to.equal(2);
    });

    it("confirm: true, a save landing first that makes it do more: refused with every reason it has now (WingConfigChangedMeanwhileError)", () => {
      const change = bothGatesFind();
      const clearance = issue(change, true);
      // Sync turned off meanwhile: the confirmed peer move now turns sync back on.
      const syncOff = { ...change.previous, sync: { ...SYNC_ON, enabled: false } };
      const err = thrownBy(() => apply(syncOff, change.patch, clearance, counted().sources));
      expect(err).to.be.instanceOf(WingConfigChangedMeanwhileError);
      expect((err as WingConfigChangedMeanwhileError).reasons).to.deep.equal(["turns sync on", "ch 1 starts syncing to ch 1", BRIDGE_REASON]);
    });

    it("another change that finds nothing passes; with show mode off before and after, nothing is read", () => {
      const previous = config({ sync: SYNC_ON, bridgeEnabled: true, bridgeProfiles: [MON_B] });
      const rename = { bridgeName: "FOH" };
      const { sources, reads } = counted();
      expect(() => apply({ ...previous, boxMap: { A: [] } }, rename, issue({ previous, patch: rename }, undefined, counted().sources), sources)).to.not.throw();
      expect(reads()).to.equal(1);
      const quiet = { ...previous, showMode: false, boxMap: { A: [] } };
      expect(() => apply(quiet, rename, issue({ previous, patch: rename }, undefined, counted().sources))).to.not.throw();
    });

    it("a look-alike is no clearance: the generic route's refusal, first gate only", () => {
      const change = bothGatesFind();
      const err = thrownBy(() => apply(change.previous, change.patch, Object.freeze({ confirmed: true }) as unknown as ShowModeClearance));
      expect(err).to.be.instanceOf(WingSyncShowModeGateError);
      expect((err as WingSyncShowModeGateError).reasons).to.deep.equal([SYNC_REASON]);
    });
  });

  it("keeps the two refusals apart: confirmable (403, send again with confirm) and generic-route (400), siblings under WingValueError", () => {
    const confirmable = [new WingSyncConfirmRequiredError(["r"]), new WingConfigChangedMeanwhileError(["r"])];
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
