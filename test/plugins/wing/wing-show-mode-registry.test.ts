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
  type ConfigGateId,
  type ConfigGateSources,
  type ConfigPatchChange,
  type GateReason,
  type ShowModeClearance,
} from "../../../src/plugins/wing/wing-show-mode.js";
import { reason } from "./gate-reasons.js";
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
  it("holds the sync gate, then the bridge routing gate, then the bridge rights gate, then the web origins gate, frozen", () => {
    expect(CONFIG_GATES.map((gate) => gate.id)).to.deep.equal(["sync", "bridge-routing", "bridge-rights", "bridge-origins"]);
    expect(Object.isFrozen(CONFIG_GATES)).to.equal(true);
    for (const gate of CONFIG_GATES) {
      expect(Object.isFrozen(gate), gate.id).to.equal(true);
    }
  });

  it("each gate reads console A's address and its own sections (inputs, by value): a setting it does not read leaves them as they are", () => {
    const base = config({ sync: SYNC_ON, bridgeEnabled: true, bridgeProfiles: [MON_B] });
    const inputs = (c: WingConfig) => CONFIG_GATES.map((gate) => gate.inputs(c));
    expect(inputs(structuredClone(base)), "by value").to.deep.equal(inputs(base));
    for (const unread of [{ boxMap: { A: [] } }, { bridgeName: "FOH" }, { oscMirrorPort: 9000 }, { host: " 10.0.0.1 " }]) {
      expect(inputs({ ...base, ...unread }), JSON.stringify(unread)).to.deep.equal(inputs(base));
    }
    const read: [ConfigGateId, Partial<WingConfig>][] = [
      ["sync", { host: "10.0.0.9" }],
      ["sync", { oscPort: 2224 }],
      ["sync", { sync: { ...SYNC_ON, syncAll: true } }],
      ["bridge-routing", { host: "10.0.0.9" }],
      ["bridge-rights", { bridgeSafes: { ...base.bridgeSafes, ch: [1] } }],
      ["bridge-routing", { bridgeEnabled: false }],
      ["bridge-routing", { bridgeDefaultConsole: "B" }],
      ["bridge-routing", { bridgeProfiles: [{ ...MON_B, match: { ip: "10.0.0.70" } }] }],
      ["bridge-routing", { sync: { ...SYNC_ON, peerHost: "10.0.0.3" } }],
      ["bridge-routing", { bridgeOsc: false }],
      ["bridge-rights", { bridgeEnabled: false }],
      ["bridge-rights", { bridgeSafesMode: "whitelist" }],
      ["bridge-rights", { bridgeSafesScope: "full" }],
      ["bridge-rights", { bridgeProtectGlobal: false }],
      ["bridge-rights", { bridgeProfiles: [{ ...MON_B, mode: "allow" }] }],
      ["bridge-rights", { bridgeProfiles: [{ ...MON_B, safes: { ...base.bridgeSafes, ch: [1] } }] }],
    ];
    // Said nothing of while no native app is served.
    expect(CONFIG_GATES.at(-1)!.inputs({ ...base, bridgeAllowedOrigins: ["https://desk"] })).to.deep.equal(CONFIG_GATES.at(-1)!.inputs(base));
    const native = { ...base, bridgeNative: true };
    expect(CONFIG_GATES.at(-1)!.inputs({ ...native, bridgeAllowedOrigins: ["https://desk"] })).to.not.deep.equal(CONFIG_GATES.at(-1)!.inputs(native));
    for (const [id, change] of read) {
      const gate = CONFIG_GATES.find((g) => g.id === id)!;
      expect(gate.inputs({ ...base, ...change }), `${id} ${JSON.stringify(change)}`).to.not.deep.equal(gate.inputs(base));
    }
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
      for (const value of lookAlikes) {
        expect(isShowModeClearance(value), String(value)).to.equal(false);
      }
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

    it("confirm: true, a save landing first that leaves what every gate reads as it was (the box map): it passes, nothing evaluated again", () => {
      const change = bothGatesFind();
      const clearance = issue(change, true);
      const { sources, reads } = counted();
      expect(() => apply({ ...change.previous, boxMap: { A: [] } }, change.patch, clearance, sources)).to.not.throw();
      expect(reads()).to.equal(0);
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

    // A save landing first under a confirmed console B move (sync on, a device routed to B): the move
    // then finds the same reasons, word for word (or fewer), which no longer stand for what the
    // operator confirmed.
    const KEYS_B = BridgeProfileSchema.parse({ id: "keys", name: "Keys", match: { ip: "10.0.0.8" }, mode: "safes", console: "B" });
    const MEANWHILE: { what: string; landed: (previous: WingConfig) => WingConfig; reasons?: string[] }[] = [
      { what: "console A's host replaced", landed: (c) => ({ ...c, host: "10.0.0.9" }), reasons: [SYNC_REASON, BRIDGE_REASON] },
      { what: "console A's port changed", landed: (c) => ({ ...c, oscPort: 2224 }), reasons: [SYNC_REASON, BRIDGE_REASON] },
      { what: "a strip added to sync", landed: (c) => ({ ...c, sync: { ...SYNC_ON, strips: [...SYNC_ON.strips, { kind: "ch", a: 2, direction: "inherit", scopes: "inherit" }] } }), reasons: [SYNC_REASON, BRIDGE_REASON] },
      { what: "the default console moved to B (more devices behind console B)", landed: (c) => ({ ...c, bridgeDefaultConsole: "B" }), reasons: [SYNC_REASON, BRIDGE_REASON] },
      { what: "another profile on console B", landed: (c) => ({ ...c, bridgeProfiles: [MON_B, KEYS_B] }), reasons: [SYNC_REASON, BRIDGE_REASON] },
      { what: "the bridge turned off (it moves fewer devices now, still not what was confirmed)", landed: (c) => ({ ...c, bridgeEnabled: false }), reasons: [SYNC_REASON] },
      {
        // The same config after it as confirmed, from another one: the devices move from another console B.
        what: "console B moved elsewhere (the patch sets it to where it was confirmed to go)",
        landed: (c) => ({ ...c, sync: { ...SYNC_ON, peerHost: "10.0.0.9" } }),
        reasons: ["peer changed (10.0.0.9:2223 -> 10.0.0.3:2223)", "console B moved (10.0.0.9 -> 10.0.0.3) while devices are routed to it"],
      },
      { what: "a profile's rights", landed: (c) => ({ ...c, bridgeProfiles: [{ ...MON_B, mode: "allow" }] }), reasons: [SYNC_REASON, BRIDGE_REASON] },
      { what: "a strip made safe", landed: (c) => ({ ...c, bridgeSafes: { ...c.bridgeSafes, ch: [1, 2] } }), reasons: [SYNC_REASON, BRIDGE_REASON] },
      // Passes: what every gate reads is as it was.
      { what: "the box map", landed: (c) => ({ ...c, boxMap: { A: [] } }) },
      { what: "the bridge's name", landed: (c) => ({ ...c, bridgeName: "FOH" }) },
      { what: "the OSC mirror", landed: (c) => ({ ...c, oscMirrorEnabled: true, oscMirrorHost: "10.0.0.50", oscMirrorPort: 9000 }) },
      // Passes: no gate applies with show mode off before and after.
      { what: "show mode turned off", landed: (c) => ({ ...c, showMode: false }) },
    ];
    for (const { what, landed, reasons } of MEANWHILE) {
      it(`confirm: true, then ${what} landing first: ${reasons ? "another change for the gates, refused with the reasons it has now (WingConfigChangedMeanwhileError)" : "passes, nothing read"}`, () => {
        const change = bothGatesFind();
        const clearance = issue(change, true);
        const { sources, reads } = counted();
        const err = reasons ? thrownBy(() => apply(landed(change.previous), change.patch, clearance, sources)) : undefined;
        if (reasons) {
          expect(err).to.be.instanceOf(WingConfigChangedMeanwhileError);
          expect((err as WingConfigChangedMeanwhileError).reasons).to.deep.equal(reasons);
        } else {
          expect(() => apply(landed(change.previous), change.patch, clearance, sources)).to.not.throw();
          expect(reads()).to.equal(0);
        }
      });
    }

    it("confirm: true given while show mode was off (nothing checked), then show mode turned on landing first: refused with the reasons it has now (WingConfigChangedMeanwhileError)", () => {
      const { previous, patch } = bothGatesFind();
      const off = { ...previous, showMode: false };
      const clearance = issue({ previous: off, patch }, true);
      const err = thrownBy(() => apply({ ...off, showMode: true }, patch, clearance, counted().sources));
      expect(err).to.be.instanceOf(WingConfigChangedMeanwhileError);
      expect((err as WingConfigChangedMeanwhileError).reasons).to.deep.equal([SYNC_REASON, BRIDGE_REASON]);
    });

    it("confirm: true, console A replaced while sync was off (not gated) under a confirmed sync ON: the same reasons, refused (WingConfigChangedMeanwhileError)", () => {
      const previous = config({ sync: { ...SYNC_ON, enabled: false } });
      const clearance = issue({ previous, patch: { sync: SYNC_ON } }, true);
      const err = thrownBy(() => apply({ ...previous, host: "10.0.0.9" }, { sync: SYNC_ON }, clearance, counted().sources));
      expect(err).to.be.instanceOf(WingConfigChangedMeanwhileError);
      expect((err as WingConfigChangedMeanwhileError).reasons).to.deep.equal(["turns sync on", "ch 1 starts syncing to ch 1"]);
    });

    it("confirm: true, handed over with another patch that finds the same reasons (sync on with another peer and direction): refused (WingConfigChangedMeanwhileError)", () => {
      const previous = config({ sync: { ...SYNC_ON, enabled: false } });
      const clearance = issue({ previous, patch: { sync: SYNC_ON } }, true);
      const other = { sync: { ...SYNC_ON, peerHost: "10.0.0.3", direction: "both" as const } };
      const err = thrownBy(() => apply(previous, other, clearance, counted().sources));
      expect(err).to.be.instanceOf(WingConfigChangedMeanwhileError);
      expect((err as WingConfigChangedMeanwhileError).reasons).to.deep.equal(["turns sync on", "ch 1 starts syncing to ch 1"]);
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

  it("keeps the two refusals apart: confirmable (403, send again with confirm) and generic-route (403 without reasons), siblings under WingValueError", () => {
    const confirmable = [new WingSyncConfirmRequiredError(["r"]), new WingConfigChangedMeanwhileError(["r"])];
    const generic = [new WingSyncShowModeGateError([reason("r")]), new WingBridgeShowModeGateError([reason("r")])];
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

describe("show mode: console A replaced under sync", () => {
  const syncGate = CONFIG_GATES.find((gate) => gate.id === "sync")!;
  const found = (next: Partial<WingConfig>): GateReason[] => syncGate.reasons({ previous: config({ sync: SYNC_ON }), next: config({ sync: SYNC_ON, ...next }) }, untouchable);
  const reasons = (next: Partial<WingConfig>): string[] => found(next).map((r) => r.text);

  it("counts a change of console A's OSC port, as it reads it, like a change of its host", () => {
    expect(reasons({ oscPort: 2224 })).to.deep.equal(["console A OSC port changed (2223 -> 2224)"]);
    expect(reasons({ host: "10.0.0.9" })).to.deep.equal(["console A host changed"]);
    expect(reasons({ host: "10.0.0.9", oscPort: 2224 })).to.deep.equal(["console A host changed"]);
    expect(reasons({ host: " 10.0.0.1 " })).to.deep.equal([]);
  });

  it("refuses a port-only change on the generic route with the turn-sync-off advice", () => {
    const err = new WingSyncShowModeGateError(found({ oscPort: 2224 }));
    expect(err.message).to.match(/Turn sync off .* before changing console A's address\.$/);
  });
});
