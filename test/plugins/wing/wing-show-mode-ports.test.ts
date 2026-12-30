// Show mode and console ports (security review, item 11): what each gate does when console A's OSC
// port (oscPort) or the consoles' native port (meterTcpPort: console A's, and console B's, which the
// WING serves at the same port) changes in a save, by what runs live. A port that moves a running
// sync or bridged devices is a move of that console; one that nothing live uses is not gated.
// Driven through assertConfigChangeAllowed without a clearance (the generic config route's gate: the
// first gate that finds something refuses with its own error), and through each gate's inputs.

import { expect } from "chai";
import { BridgeProfileSchema, bridgeConfigDefaults, WingSyncConfigSchema, type WingConfig } from "../../../src/plugins/wing/wing-config.js";
import { LISTENER_KINDS, listenerKey, listenerRuns } from "../../../src/plugins/wing/wing-bridge-listeners.js";
import { bridgeSettingsFromConfig } from "../../../src/plugins/wing/wing-bridge-settings.js";
import {
  assertConfigChangeAllowed,
  CONFIG_GATES,
  lastActiveRoutingFor,
  WingBridgeShowModeGateError,
  WingSyncShowModeGateError,
  type ConfigGateSources,
} from "../../../src/plugins/wing/wing-show-mode.js";
import { portReason, reason } from "./gate-reasons.js";

const SYNC_ON = WingSyncConfigSchema.parse({ enabled: true, peerHost: "10.0.0.2", strips: [{ kind: "ch", a: 1 }] });
const SYNC_OFF = WingSyncConfigSchema.parse({ enabled: false, peerHost: "10.0.0.2", strips: [{ kind: "ch", a: 1 }] });
const MON_B = BridgeProfileSchema.parse({ id: "mon", name: "Monitors", match: { ip: "10.0.0.7" }, mode: "safes", console: "B" });

function config(over: Partial<WingConfig> = {}): WingConfig {
  return {
    host: "10.0.0.1", oscPort: 2223, discoveryPort: 2222, meterTcpPort: 2222, meterUdpPort: 14135,
    warmCacheOnConnect: false, oscMirrorEnabled: false, oscMirrorHost: "", oscMirrorPort: 0,
    showMode: true, boxMap: {}, ...bridgeConfigDefaults(), ...over,
  };
}

const sources: ConfigGateSources = { bridgeRouting: () => ({ lastActive: null, movedClients: () => [] }) };

/** What the generic route's gate does with `port` changed over `base`: "saved", or the refusal's class and reasons. */
function outcome(base: WingConfig, port: Partial<WingConfig>): "saved" | { gate: string; reasons: string[] } {
  try {
    assertConfigChangeAllowed({ previous: base, next: { ...base, ...port } }, sources);
    return "saved";
  } catch (err) {
    if (err instanceof WingSyncShowModeGateError) {
      return { gate: "sync", reasons: err.reasons };
    }
    if (err instanceof WingBridgeShowModeGateError) {
      return { gate: "bridge", reasons: err.reasons };
    }
    throw err;
  }
}

type Live = { name: string; over: Partial<WingConfig> };
const LIVE: Live[] = [
  { name: "nothing live (sync off, bridge off)", over: { sync: SYNC_OFF } },
  { name: "sync on", over: { sync: SYNC_ON } },
  { name: "bridge on (OSC only), devices on A", over: { sync: SYNC_OFF, bridgeEnabled: true } },
  { name: "bridge on with native, devices on A", over: { sync: SYNC_OFF, bridgeEnabled: true, bridgeNative: true } },
  { name: "bridge on (OSC only), devices on B only", over: { sync: SYNC_OFF, bridgeEnabled: true, bridgeDefaultConsole: "B" } },
  { name: "bridge on with native, devices on B only", over: { sync: SYNC_OFF, bridgeEnabled: true, bridgeNative: true, bridgeDefaultConsole: "B" } },
  { name: "bridge on with native, devices on A and B", over: { sync: SYNC_OFF, bridgeEnabled: true, bridgeNative: true, bridgeProfiles: [MON_B] } },
];

const OSC_A_SYNC = "console A OSC port changed (2223 -> 2224)";
const OSC_A_BRIDGE = "console A moved (10.0.0.1:2223 -> 10.0.0.1:2224) while devices are routed to it";
const OSC_A_LISTENER = "console A moved (10.0.0.1:2223 -> 10.0.0.1:2224) while the bridge runs with its address (OSC bridge): connected devices are cut off";
const NATIVE_A = "console A moved (10.0.0.1 native port 2222 -> 2300) while devices are routed to it";
const NATIVE_B = "console B moved (10.0.0.2 native port 2222 -> 2300) while devices are routed to it";
/** The native bridge turned back on at a port other than the one it last ran with (nativePort undefined before). */
const NATIVE_A_ON = "console A moved (10.0.0.1 native port 2222 -> 2300: native bridge turned back on at another port) while devices are routed to it";
const NATIVE_B_ON = "console B moved (10.0.0.2 native port 2222 -> 2300: native bridge turned back on at another port) while devices are routed to it";

/** Expected, per live state: [oscPort 2223 -> 2224, meterTcpPort 2222 -> 2300]. */
const DISCOVERY = "console A moved (10.0.0.1 discovery port 2222 -> 2300) while tablets find the bridge through it";
const DISCOVERY_ON = "console A moved (10.0.0.1 discovery port 2222 -> 2300: discovery turned back on at another port) while tablets find the bridge through it";
const EXPECTED: Record<string, [ReturnType<typeof outcome>, ReturnType<typeof outcome>]> = {
  "nothing live (sync off, bridge off)": ["saved", "saved"],
  "sync on": [{ gate: "sync", reasons: [OSC_A_SYNC] }, "saved"],
  "bridge on (OSC only), devices on A": [{ gate: "bridge", reasons: [OSC_A_BRIDGE] }, "saved"],
  "bridge on with native, devices on A": [{ gate: "bridge", reasons: [OSC_A_BRIDGE] }, { gate: "bridge", reasons: [NATIVE_A] }],
  // No device on A, but the OSC listener restarts: its key holds A's address.
  "bridge on (OSC only), devices on B only": [{ gate: "bridge", reasons: [OSC_A_LISTENER] }, "saved"],
  "bridge on with native, devices on B only": [{ gate: "bridge", reasons: [OSC_A_LISTENER] }, { gate: "bridge", reasons: [NATIVE_B] }],
  "bridge on with native, devices on A and B": [{ gate: "bridge", reasons: [OSC_A_BRIDGE] }, { gate: "bridge", reasons: [NATIVE_A, NATIVE_B] }],
};

describe("show mode and console ports (oscPort, meterTcpPort)", () => {
  for (const live of LIVE) {
    const [osc, native] = EXPECTED[live.name]!;
    it(`${live.name}: oscPort -> ${JSON.stringify(osc)}; meterTcpPort -> ${JSON.stringify(native)}`, () => {
      const base = config(live.over);
      expect(outcome(base, { oscPort: 2224 }), "oscPort").to.deep.equal(osc);
      expect(outcome(base, { meterTcpPort: 2300 }), "meterTcpPort").to.deep.equal(native);
      // Show mode off: never refused.
      const off = { ...base, showMode: false };
      expect(outcome(off, { oscPort: 2224, showMode: false })).to.equal("saved");
      expect(outcome(off, { meterTcpPort: 2300, showMode: false })).to.equal("saved");
    });
  }

  // The gate says in its own words what the keys hold: a setting added to a key without it fails here.
  it("whatever changes the key of a running listener is asked, and nothing else in the bridge's own settings", () => {
    const CHANGES: Partial<WingConfig>[] = [
      { host: "10.0.0.9" }, { host: "" }, { oscPort: 2224 }, { discoveryPort: 2300 }, { meterTcpPort: 2300 }, { bridgeOscPort: 2300 }, { bridgeNativePort: 2300 },
      { bridgeBindAddress: "10.0.0.5" }, { bridgeName: "FOH" }, { bridgeAdvertiseHost: "10.0.0.5" }, { bridgeSerialMode: "real" },
      { bridgeProtectGlobal: false }, { bridgeSafesMode: "whitelist" }, { bridgeSafesScope: "full" }, { bridgeAllowedOrigins: ["http://desk"] },
      { bridgeOsc: false }, { bridgeNative: false }, { bridgeDiscovery: false }, { bridgeEnabled: false },
    ];
    const STATES: Partial<WingConfig>[] = [{}, { bridgeNative: true }, { bridgeNative: true, bridgeDiscovery: true }, { bridgeNative: true, bridgeDiscovery: true, bridgeOsc: false }];
    for (const state of STATES) {
      for (const bridgeDefaultConsole of ["A", "B"] as const) {
        const base = config({ sync: SYNC_OFF, bridgeEnabled: true, bridgeDefaultConsole, ...state });
        for (const change of CHANGES) {
          const next = { ...base, ...change };
          const [was, now] = [bridgeSettingsFromConfig(base), bridgeSettingsFromConfig(next)];
          const turnedOff = Object.values(change).includes(false);
          const restarted = !turnedOff && LISTENER_KINDS.some((kind) => listenerRuns(kind, was) && listenerKey(kind, was) !== listenerKey(kind, now));
          // Console A moved is asked with devices routed to it whether or not its listeners hold that address.
          const routed = bridgeDefaultConsole === "A" && ("host" in change || "oscPort" in change);
          expect(outcome(base, change) !== "saved", JSON.stringify({ state, bridgeDefaultConsole, change })).to.equal(restarted || routed);
        }
      }
    }
  });

  it("the bridge gate reads console A's OSC port, and the native port while the native bridge is on (inputs)", () => {
    const bridgeGate = CONFIG_GATES.find((gate) => gate.id === "bridge-routing")!;
    const syncGate = CONFIG_GATES.find((gate) => gate.id === "sync")!;
    const nativeOn = config({ bridgeEnabled: true, bridgeNative: true, bridgeProfiles: [MON_B], sync: SYNC_ON });
    expect(bridgeGate.inputs({ ...nativeOn, oscPort: 2224 })).to.not.deep.equal(bridgeGate.inputs(nativeOn));
    expect(bridgeGate.inputs({ ...nativeOn, meterTcpPort: 2300 })).to.not.deep.equal(bridgeGate.inputs(nativeOn));
    // Native off: the native port moves nobody, so the gate does not read it.
    const nativeOff = { ...nativeOn, bridgeNative: false };
    expect(bridgeGate.inputs({ ...nativeOff, meterTcpPort: 2300 })).to.deep.equal(bridgeGate.inputs(nativeOff));
    // Sync is OSC only: the native port is not its input.
    expect(syncGate.inputs({ ...nativeOn, meterTcpPort: 2300 })).to.deep.equal(syncGate.inputs(nativeOn));
    expect(syncGate.inputs({ ...nativeOn, oscPort: 2224 })).to.not.deep.equal(syncGate.inputs(nativeOn));
  });
  describe("the native bridge turned off, its port changed, turned back on (as the bridge off -> ports -> on)", () => {
    /** Each save in turn, as the plugin records them (bridgeLastActiveRouting); the outcome of each. */
    function saves(start: WingConfig, steps: Partial<WingConfig>[]): ReturnType<typeof outcome>[] {
      let current: WingConfig = { ...start, bridgeLastActiveRouting: lastActiveRoutingFor(null, start) };
      return steps.map((step) => {
        const result = outcome(current, step);
        const next = { ...current, ...step };
        // Show mode off for the record: the save goes through, as an operator turning it off would.
        current = { ...next, bridgeLastActiveRouting: lastActiveRoutingFor(current, next) };
        return result;
      });
    }
    const MATRIX: { name: string; over: Partial<WingConfig>; on: ReturnType<typeof outcome> }[] = [
      { name: "devices on A", over: { sync: SYNC_OFF, bridgeEnabled: true, bridgeNative: true }, on: { gate: "bridge", reasons: [NATIVE_A_ON] } },
      { name: "devices on B only", over: { sync: SYNC_OFF, bridgeEnabled: true, bridgeNative: true, bridgeDefaultConsole: "B" }, on: { gate: "bridge", reasons: [NATIVE_B_ON] } },
      { name: "devices on A and B", over: { sync: SYNC_OFF, bridgeEnabled: true, bridgeNative: true, bridgeProfiles: [MON_B] }, on: { gate: "bridge", reasons: [NATIVE_A_ON, NATIVE_B_ON] } },
    ];
    for (const { name, over, on } of MATRIX) {
      it(`${name}: native back on at another port needs confirm; at the same port it does not`, () => {
        const base = config(over);
        expect(saves(base, [{ bridgeNative: false }, { meterTcpPort: 2300 }, { bridgeNative: true }])).to.deep.equal(["saved", "saved", on]);
        expect(saves(base, [{ bridgeNative: false }, { meterTcpPort: 2300 }, { meterTcpPort: 2222 }, { bridgeNative: true }])).to.deep.equal(["saved", "saved", "saved", "saved"]);
        // Also with the bridge turned off in between (record kept while off).
        expect(saves(base, [{ bridgeNative: false }, { bridgeEnabled: false }, { meterTcpPort: 2300 }, { bridgeEnabled: true }, { bridgeNative: true }]).at(-1)).to.deep.equal(on);
      });
    }

    it("a record without the port (an older server, or native never on) compares nothing", () => {
      const base = config({ sync: SYNC_OFF, bridgeEnabled: true, bridgeNative: false });
      expect(saves(base, [{ meterTcpPort: 2300 }, { bridgeNative: true }])).to.deep.equal(["saved", "saved"]);
    });
  });

  it("a native port change refused on the generic route says how to make it (the bridge tools cannot), not to use them", () => {
    expect(new WingBridgeShowModeGateError([portReason("native", NATIVE_A), portReason("native", NATIVE_B)]).message).to.equal(
      `Show mode is on and the consoles' native port is changing while bridged tablets are routed to them (${NATIVE_A}; ${NATIVE_B}). ` +
        "Turn show mode off or the bridge off to change it, then turn it back on.",
    );
    // The native bridge turned back on at a moved port: turning the bridge off and on would be refused
    // again (a routing other than the one it last ran with), so the advice is the Bridge tab's confirm.
    expect(new WingBridgeShowModeGateError([portReason("native", NATIVE_A_ON, true), portReason("native", NATIVE_B_ON, true)]).message).to.equal(
      `Show mode is on and the native bridge is being turned back on at another port than the one bridged tablets last used (${NATIVE_A_ON}; ${NATIVE_B_ON}). ` +
        "Turn it on through the Bridge tab or the wing_bridge_* tools with confirm: true, not the plugin config.",
    );
    // Console A's address moving as well: console A's own text.
    expect(new WingBridgeShowModeGateError([reason(OSC_A_BRIDGE, "console-a"), portReason("native", NATIVE_B)]).message).to.match(/^Show mode is on and console A's address is changing/);
    // Turned on in the same save: the Bridge tab confirms it.
    expect(new WingBridgeShowModeGateError([reason("bridge turned on with a routing other than the one it last ran with", "bridge-on"), portReason("native", NATIVE_A)]).message).to.match(
      /wing_bridge_\* tools with confirm: true/,
    );
  });

  // The port the bridge asks console A who it is (discoveryPort): moved live, tablets no longer find the
  // bridge. It had no gate, unlike the two above.
  describe("console A's discovery port", () => {
    const NATIVE_ON: Partial<WingConfig> = { sync: SYNC_OFF, bridgeEnabled: true, bridgeNative: true };
    const ROWS: { name: string; over: Partial<WingConfig>; expected: ReturnType<typeof outcome> }[] = [
      { name: "bridge off", over: { sync: SYNC_ON }, expected: "saved" },
      { name: "OSC bridge only", over: { sync: SYNC_OFF, bridgeEnabled: true }, expected: "saved" },
      { name: "native bridge, discovery not answered", over: { ...NATIVE_ON, bridgeDiscovery: false }, expected: "saved" },
      { name: "native bridge answering discovery, devices on A", over: { ...NATIVE_ON, bridgeDiscovery: true }, expected: { gate: "bridge", reasons: [DISCOVERY] } },
      // It answers as console A whichever console its tablets end up on.
      { name: "native bridge answering discovery, devices on B only", over: { ...NATIVE_ON, bridgeDiscovery: true, bridgeDefaultConsole: "B" }, expected: { gate: "bridge", reasons: [DISCOVERY] } },
    ];
    for (const { name, over, expected } of ROWS) {
      it(`${name}: ${JSON.stringify(expected)}`, () => {
        const base = config(over);
        expect(outcome(base, { discoveryPort: 2300 })).to.deep.equal(expected);
        expect(outcome({ ...base, showMode: false }, { discoveryPort: 2300 })).to.equal("saved");
      });
    }

    it("console A's host changed while the bridge answers discovery in its name, every device on B: asked, alone or with the port", () => {
      const base = config({ ...NATIVE_ON, bridgeDiscovery: true, bridgeDefaultConsole: "B" });
      const moved = { gate: "bridge", reasons: ["console A moved (10.0.0.1 -> 10.0.0.9) while tablets find the bridge through it"] };
      expect(outcome(base, { host: "10.0.0.9" })).to.deep.equal(moved);
      expect(outcome(base, { host: "10.0.0.9", discoveryPort: 2300 })).to.deep.equal(moved);
      expect(outcome({ ...base, bridgeDiscovery: false }, { host: "10.0.0.9" })).to.deep.equal({
        gate: "bridge",
        reasons: ["console A moved (10.0.0.1 -> 10.0.0.9) while the bridge runs with its address (OSC bridge, native bridge): connected devices are cut off"],
      });
      expect(outcome({ ...base, bridgeNative: false, bridgeOsc: false }, { host: "10.0.0.9" })).to.equal("saved");
      // With devices on A, its move under them is what is said (once).
      expect(outcome({ ...base, bridgeDefaultConsole: "A" }, { host: "10.0.0.9" })).to.deep.equal({
        gate: "bridge",
        reasons: ["console A moved (10.0.0.1 -> 10.0.0.9) while devices are routed to it"],
      });
    });

    it("moved while discovery (or the native bridge) is off, then turned back on: asked then; back at the same port it is not", () => {
      for (const part of ["bridgeDiscovery", "bridgeNative"] as const) {
        const ran = config({ ...NATIVE_ON, bridgeDiscovery: true });
        const off = { ...ran, [part]: false };
        off.bridgeLastActiveRouting = lastActiveRoutingFor(ran, off);
        const moved = { ...off, discoveryPort: 2300 };
        moved.bridgeLastActiveRouting = lastActiveRoutingFor(off, moved);
        expect(outcome(off, { discoveryPort: 2300 }), part).to.equal("saved");
        expect(outcome(moved, { [part]: true }), part).to.deep.equal({ gate: "bridge", reasons: [DISCOVERY_ON] });
        expect(outcome(off, { [part]: true }), part).to.equal("saved");
      }
    });

    it("the gate reads it only while it is used (inputs), and the generic route says how to make the change", () => {
      const gate = CONFIG_GATES.find((g) => g.id === "bridge-routing")!;
      const on = config({ ...NATIVE_ON, bridgeDiscovery: true });
      expect(gate.inputs({ ...on, discoveryPort: 2300 })).to.not.deep.equal(gate.inputs(on));
      const off = { ...on, bridgeDiscovery: false };
      expect(gate.inputs({ ...off, discoveryPort: 2300 })).to.deep.equal(gate.inputs(off));
      expect(new WingBridgeShowModeGateError([portReason("discovery", DISCOVERY_ON, true)]).message).to.match(/^Show mode is on and the bridge's discovery is being turned back on .*Turn it on through the Bridge tab/);
      // With the native port moved too, that is the one named, every reason listed.
      expect(new WingBridgeShowModeGateError([portReason("native", NATIVE_A), portReason("discovery", DISCOVERY)]).message).to.match(/^Show mode is on and the consoles' native port is changing .*discovery port 2222 -> 2300/);
    });
  });
});
