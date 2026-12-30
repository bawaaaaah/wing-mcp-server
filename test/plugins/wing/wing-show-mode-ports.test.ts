// Show mode and console ports (security review, item 11): what each gate does when console A's OSC
// port (oscPort) or the consoles' native port (meterTcpPort: console A's, and console B's, which the
// WING serves at the same port) changes in a save, by what runs live. A port that moves a running
// sync or bridged devices is a move of that console; one that nothing live uses is not gated.
// Driven through assertConfigChangeAllowed without a clearance (the generic config route's gate: the
// first gate that finds something refuses with its own error), and through each gate's inputs.

import { expect } from "chai";
import { BridgeProfileSchema, bridgeConfigDefaults, WingSyncConfigSchema, type BridgeProfile, type WingConfig } from "../../../src/plugins/wing/wing-config.js";
import { LISTENER_KINDS, listenerKey, listenerRuns, type ListenerKind } from "../../../src/plugins/wing/wing-bridge-listeners.js";
import { buildClientPolicy, buildGlobalPolicy, type ClientPolicy } from "../../../src/plugins/wing/wing-bridge-safes.js";
import { bridgeSettingsFromConfig, type BridgeSettings } from "../../../src/plugins/wing/wing-bridge-settings.js";
import {
  assertConfigChangeAllowed,
  clearConfigChange,
  CONFIG_GATES,
  lastActiveRoutingFor,
  parseRoutingView,
  WingBridgeRightsShowModeGateError,
  WingBridgeShowModeGateError,
  WingSyncShowModeGateError,
  type ConnectedDevices,
  type BridgeRoutingView,
} from "../../../src/plugins/wing/wing-show-mode.js";
import { portReason, reason } from "./gate-reasons.js";

const SYNC_ON = WingSyncConfigSchema.parse({ enabled: true, peerHost: "10.0.0.2", strips: [{ kind: "ch", a: 1 }] });
const SYNC_OFF = WingSyncConfigSchema.parse({ enabled: false, peerHost: "10.0.0.2", strips: [{ kind: "ch", a: 1 }] });
const MON_A = BridgeProfileSchema.parse({ id: "foh", name: "FOH", match: { ip: "10.0.0.8" }, mode: "safes", console: "A" });
const MON_B = BridgeProfileSchema.parse({ id: "mon", name: "Monitors", match: { ip: "10.0.0.7" }, mode: "safes", console: "B" });

const NOBODY: ConnectedDevices = { osc: 0, native: 0 };
const BOTH: ConnectedDevices = { osc: 2, native: 1 };
const NO_STRIP = { ch: [], aux: [], bus: [], main: [], mtx: [], dca: [] };

function config(over: Partial<WingConfig> = {}): WingConfig {
  return {
    host: "10.0.0.1", oscPort: 2223, discoveryPort: 2222, meterTcpPort: 2222, meterUdpPort: 14135,
    warmCacheOnConnect: false, oscMirrorEnabled: false, oscMirrorHost: "", oscMirrorPort: 0,
    showMode: true, boxMap: {}, ...bridgeConfigDefaults(), ...over,
  };
}

/**
 * What the generic route's gate does with `port` changed over `base`: "saved", or the refusal's class and
 * reasons. `lastActive`, `devices`: the last routing and the devices connected now, as the running bridge says them.
 */
function outcome(base: WingConfig, port: Partial<WingConfig>, lastActive: BridgeRoutingView | null = null, devices: ConnectedDevices = NOBODY): "saved" | { gate: string; reasons: string[] } {
  try {
    assertConfigChangeAllowed({ previous: base, next: { ...base, ...port } }, { bridgeRouting: () => ({ lastActive, movedClients: () => [], connected: () => devices }) });
    return "saved";
  } catch (err) {
    if (err instanceof WingSyncShowModeGateError) {
      return { gate: "sync", reasons: err.reasons };
    }
    if (err instanceof WingBridgeRightsShowModeGateError) {
      return { gate: "rights", reasons: err.reasons };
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
const DISCOVERY = "console A's discovery port changed (2222 -> 2300): tablets no longer find the bridge in their list unless the console answers there, but connected ones stay connected";
const DISCOVERY_ON = "console A's discovery port changed (2222 -> 2300) since discovery last ran: tablets no longer find the bridge in their list unless the console answers there, but connected ones stay connected";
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
  // A listener's key is compared with the one it runs with or, off, last ran with, so a change split over
  // several saves (off, changed, on again) is asked as the one that makes it at once.
  describe("whatever changes the key of a listener that runs, or ran, is asked, over any sequence of saves", () => {
    const consoleAOf = (saved: WingConfig): string => `${saved.host}:${saved.oscPort}`;
    const routingOf = (saved: WingConfig): string => JSON.stringify([saved.bridgeDefaultConsole, saved.bridgeProfiles.map((p) => [p.id, p.match, p.console])]);
    const routes = (saved: WingConfig, to: "A" | "B"): boolean => saved.bridgeDefaultConsole === to || saved.bridgeProfiles.some((p) => p.console === to);

    /** What a bridged app writes: strips marked and not, what only their owner may set, sends into them, scenes. */
    const WRITES = ["/ch/1/fdr", "/ch/1/eq/1g", "/ch/2/fdr", "/bus/3/fdr", "/bus/3/eq/1g", "/bus/3/preins/ins", "/bus/3/send/5/lvl", "/bus/3/send/4/lvl", "/bus/4/send/3/lvl", "/bus/4/fdr", "/ch/1/send/3/lvl", "/ch/1/send/4/lvl", "/$ctl/lib/$action", "/cfg/mon/1/lvl"];
    /**
     * Read from the policies the bridge enforces, not from the settings: something an app could write under `was`
     * is refused under `next`, the strips marked being those of `next` (marking one is not asked, but unmarking
     * the last of the only writable ones). The scene lock, asked even while nothing is safe, is the setting
     * itself, where it locks anything. A profile's devices are compared with what that profile gave them, and
     * those no other profile recognises with what they had: a profile added for some devices is not asked.
     */
    function restricted(was: WingConfig, next: WingConfig): boolean {
      const allows = (policy: ClientPolicy) => WRITES.map((path) => policy.refusalFor(path) === null);
      const loses = (before: ClientPolicy, after: ClientPolicy): boolean => {
        const left = allows(after);
        return allows(before).some((allowed, i) => allowed && !left[i]);
      };
      const global = (mode: WingConfig, protectGlobal: boolean) =>
        buildGlobalPolicy(next.bridgeSafes, () => undefined, { protectGlobal, mode: mode.bridgeSafesMode, scope: mode.bridgeSafesScope });
      const now = global(next, next.bridgeProtectGlobal);
      const under = (profile: BridgeProfile | null | undefined): ClientPolicy =>
        profile ? buildClientPolicy(profile, now, () => undefined, { protectGlobal: next.bridgeProtectGlobal }) : now;
      const everyone = (saved: WingConfig) => saved.bridgeProfiles.find((p) => Object.keys(p.match).length === 0);
      const [defaultWas, defaultNow] = [everyone(was), everyone(next)];
      const marked = (saved: WingConfig): boolean => Object.values(saved.bridgeSafes).some((strips) => strips.length > 0);
      const onlyMarked = (saved: WingConfig): boolean => saved.bridgeSafesMode === "whitelist";
      return (
        loses(global(was, false), global(next, false)) ||
        (onlyMarked(was) && onlyMarked(next) && marked(was) && !marked(next)) ||
        (!onlyMarked(was) && !onlyMarked(next) && !was.bridgeProtectGlobal && next.bridgeProtectGlobal) ||
        (defaultNow !== undefined && defaultNow.id !== defaultWas?.id && loses(under(defaultWas), under(defaultNow))) ||
        next.bridgeProfiles.some((p) => {
          const old = was.bridgeProfiles.find(({ id }) => id === p.id);
          return old !== undefined && loses(under(old), under(p));
        })
      );
    }

    /**
     * Makes each save in turn (one asked is confirmed), checking after each that it was asked when it had to
     * be, and only then: a listener's key is compared whole (discovery's with the native port it announces)
     * with the settings it last ran with. Two exceptions:
     * - a setting two keys hold (the interface, OSC's and native's; the native port, native's and discovery's)
     *   changed under one listener is asked once, for both;
     * - the OSC bridge running without console A's address served console B's apps only: given its first one,
     *   it cuts off those, if any, and nobody when it was off.
     * Asked too: the bridge, or a part of it, turned off under `devices` connected to it; and what bridged
     * apps may change restricted, live or since the bridge last ran.
     */
    function checkSaves(start: WingConfig, steps: readonly Partial<WingConfig>[], devices: ConnectedDevices = NOBODY): number {
      const save = (previous: WingConfig | null, next: WingConfig, confirmed = false): WingConfig => {
        const record = JSON.parse(JSON.stringify(lastActiveRoutingFor(previous, next, { confirmed }))) as Record<string, unknown>;
        return { ...next, bridgeLastActiveRouting: record };
      };
      const runs = (kind: ListenerKind, saved: WingConfig): boolean => listenerRuns(kind, bridgeSettingsFromConfig(saved));
      const ranWith = new Map<ListenerKind, BridgeSettings>();
      let lastOn = start;
      /** The last save with a listener running: where devices went. */
      let lastServed: WingConfig | undefined;
      const run = (saved: WingConfig): void => {
        const now = bridgeSettingsFromConfig(saved);
        const running = LISTENER_KINDS.filter((kind) => runs(kind, saved));
        for (const [shared, holders] of [["bindAddress", ["osc", "native"]], ["nativePort", ["native", "discovery"]]] as const) {
          for (const from of holders.filter((kind) => running.includes(kind)).flatMap((kind) => ranWith.get(kind)?.[shared] ?? [])) {
            for (const [kind, last] of ranWith) {
              if ((holders as readonly ListenerKind[]).includes(kind) && last[shared] === from) {
                ranWith.set(kind, { ...last, [shared]: now[shared] });
              }
            }
          }
        }
        for (const kind of running) {
          ranWith.set(kind, now);
        }
        lastOn = saved.bridgeEnabled ? saved : lastOn;
        lastServed = running.length > 0 ? saved : lastServed;
      };
      let current = save(null, start);
      run(current);
      let asked = 0;
      for (const [i, step] of steps.entries()) {
        const next = { ...current, ...step };
        const changed = LISTENER_KINDS.some((kind) => {
          const was = ranWith.get(kind);
          // On, or stopped by console A's address cleared alone.
          if (!was || !(runs(kind, next) || (runs(kind, current) && runs(kind, { ...next, host: current.host })))) {
            return false;
          }
          const now = bridgeSettingsFromConfig(next);
          const nobody = kind === "osc" && was.consoleHost === "" && !(runs(kind, current) && routes(current, "B"));
          return listenerKey(kind, nobody ? { ...was, consoleHost: now.consoleHost, consoleOscPort: now.consoleOscPort } : was) !== listenerKey(kind, { ...now, native: was.native });
        });
        // Asked whether or not a listener holds it: console A moved with devices routed to it, and a device
        // that may go to another console. Nobody is on console A while no listener is on.
        const served = current.bridgeEnabled ? current : { ...next, host: lastOn.host };
        const moved = LISTENER_KINDS.some((kind) => runs(kind, served)) && lastOn.host !== "" && consoleAOf(next) !== consoleAOf(lastOn) && routes(lastOn, "A") && routes(next, "A");
        // Compared with the last save a listener ran in, once one runs again.
        const from = lastServed && (LISTENER_KINDS.some((kind) => runs(kind, next)) || (current.bridgeEnabled && LISTENER_KINDS.some((kind) => runs(kind, current)))) ? lastServed : null;
        const peerOf = (saved: WingConfig): string => saved.sync?.peerHost ?? "";
        const rerouted =
          from !== null &&
          ((routingOf(next) !== routingOf(from) && (routes(from, "B") || routes(next, "B"))) || (peerOf(from) !== "" && peerOf(from) !== peerOf(next) && routes(from, "B") && routes(next, "B")));
        const stopped = (kind: ListenerKind): boolean => runs(kind, current) && !runs(kind, { ...next, host: current.host });
        const cutOff = (stopped("osc") && devices.osc > 0) || ((stopped("native") || stopped("discovery")) && devices.native > 0);
        const refused = outcome(current, step, parseRoutingView(current.bridgeLastActiveRouting), devices) !== "saved";
        expect(refused, JSON.stringify({ osc: start.bridgeOsc, native: start.bridgeNative, discovery: start.bridgeDiscovery, console: start.bridgeDefaultConsole, steps: steps.slice(0, i + 1) })).to.equal(
          next.bridgeEnabled ? changed || moved || rerouted || cutOff || restricted(lastOn, next) : current.bridgeEnabled && devices.osc + devices.native > 0,
        );
        asked += refused ? 1 : 0;
        current = save(current, next, refused);
        run(current);
      }
      return asked;
    }

    const PARTS: Partial<WingConfig>[] = [{}, { bridgeNative: true }, { bridgeNative: true, bridgeDiscovery: true }, { bridgeNative: true, bridgeDiscovery: true, bridgeOsc: false }];
    const NO_B = WingSyncConfigSchema.parse({ enabled: false, peerHost: "", strips: [] });
    const ROUTES: Partial<WingConfig>[] = [
      { sync: SYNC_OFF, bridgeDefaultConsole: "A" },
      { sync: SYNC_OFF, bridgeDefaultConsole: "B" },
      // Every device on console B, which has no address (cleared from the Sync tab).
      { sync: NO_B, bridgeDefaultConsole: "B" },
    ];
    const STARTS = PARTS.flatMap((parts) => ROUTES.map((route) => config({ bridgeEnabled: true, bridgeDiscovery: false, ...parts, ...route })));
    /** Settings in a listener's key, then some in none. */
    const KEY_SETTINGS: Partial<WingConfig>[] = [
      { host: "10.0.0.9" }, { oscPort: 2224 }, { discoveryPort: 2300 }, { meterTcpPort: 2300 }, { bridgeOscPort: 9000 }, { bridgeNativePort: 9001 },
      { bridgeBindAddress: "10.0.0.5" }, { bridgeName: "FOH" }, { bridgeAdvertiseHost: "10.9.9.9" }, { bridgeSerialMode: "real" },
    ];
    const OTHER_SETTINGS: Partial<WingConfig>[] = [{ bridgeProtectGlobal: false }, { bridgeSafesMode: "whitelist" }, { bridgeSafesScope: "full" }, { bridgeAllowedOrigins: ["http://desk"] }];
    const SWITCHES = ["bridgeEnabled", "bridgeOsc", "bridgeNative", "bridgeDiscovery"] as const;

    /** What bridged apps may change. */
    const RIGHTS: Partial<WingConfig>[] = [
      { bridgeSafesMode: "whitelist" }, { bridgeSafesMode: "blacklist" }, { bridgeSafesScope: "full" }, { bridgeSafesScope: "mix" },
      { bridgeProtectGlobal: false }, { bridgeProtectGlobal: true }, { bridgeSafes: { ...NO_STRIP, ch: [1] } }, { bridgeSafes: { ...NO_STRIP, bus: [3] } }, { bridgeSafes: NO_STRIP },
    ];
    /** The rights of one profile, for one device and for every other one. */
    const PROFILE_RIGHTS: BridgeProfile[] = [
      { mode: "safes" as const }, { mode: "safes" as const, safes: { bus: [3] } },
      ...(["mix", "full"] as const).flatMap((scope) => [true, false].map((applyGlobal) => ({ mode: "allow" as const, scope, applyGlobal, allow: { bus: [3] } }))),
      { mode: "allow" as const, allow: { bus: [4] } },
    ].flatMap((rights) => [{ id: "keys", name: "Keys", match: { ip: "10.0.0.8" } }, { id: "all", name: "Everyone", match: {} }].map((who) => BridgeProfileSchema.parse({ ...who, ...rights })));

    it("a profile's rights: every pair of states under each global list, live, or with the bridge off in between", () => {
      let asked = 0;
      for (const global of [{}, { bridgeSafes: { ...NO_STRIP, bus: [3] } }, { bridgeSafes: { ...NO_STRIP, bus: [3] }, bridgeSafesMode: "whitelist" as const }]) {
        for (const from of [[], ...PROFILE_RIGHTS.map((p) => [p])]) {
          const start = config({ sync: SYNC_OFF, bridgeEnabled: true, ...global, bridgeProfiles: from });
          for (const to of [[], ...PROFILE_RIGHTS.map((p) => [p])]) {
            const live = checkSaves(start, [{ bridgeProfiles: to }]);
            expect(checkSaves(start, [{ bridgeEnabled: false }, { bridgeProfiles: to }, { bridgeEnabled: true }]), "asked once, turned back on").to.equal(live);
            expect(checkSaves(start, [{ bridgeEnabled: false }, { bridgeProfiles: to }, { bridgeProfiles: from }, { bridgeEnabled: true }])).to.equal(0);
            asked += live;
          }
        }
      }
      expect(asked).to.be.greaterThan(50).and.lessThan(400);
    });

    it("the rights of bridged apps: every pair of states, live, or with the bridge off in between (in one save with it or the next)", () => {
      const states = (["blacklist", "whitelist"] as const).flatMap((bridgeSafesMode) =>
        (["mix", "full"] as const).flatMap((bridgeSafesScope) =>
          [true, false].flatMap((bridgeProtectGlobal) => [NO_STRIP, { ...NO_STRIP, ch: [1] }].map((bridgeSafes) => ({ bridgeSafesMode, bridgeSafesScope, bridgeProtectGlobal, bridgeSafes }))),
        ),
      );
      let asked = 0;
      for (const from of states) {
        const start = config({ sync: SYNC_OFF, bridgeEnabled: true, ...from });
        for (const to of states) {
          asked += checkSaves(start, [to]);
          expect(checkSaves(start, [{ bridgeEnabled: false }, to, { bridgeEnabled: true }]), "asked once, turned back on").to.equal(checkSaves(start, [to]));
          expect(checkSaves(start, [{ bridgeEnabled: false, ...to }, { bridgeEnabled: true }])).to.equal(checkSaves(start, [to]));
          // Put back before it is on again: nothing changed for anyone.
          expect(checkSaves(start, [{ bridgeEnabled: false }, to, from, { bridgeEnabled: true }])).to.equal(0);
        }
      }
      expect(asked).to.be.greaterThan(50).and.lessThan(200);
    });

    it("a part turned off, with devices on it or not, then changed and turned back on", () => {
      const start = STARTS.find((each) => each.bridgeOsc && each.bridgeDiscovery)!;
      for (const [part, change] of [["bridgeOsc", { bridgeOscPort: 9000 }], ["bridgeNative", { bridgeNativePort: 9001 }], ["bridgeDiscovery", { bridgeName: "X" }]] as const) {
        expect(checkSaves(start, [{ [part]: false }, { [part]: true }], NOBODY), `${part}, nobody`).to.equal(0);
        expect(checkSaves(start, [{ [part]: false }, { [part]: true }], BOTH), `${part}, connected`).to.equal(1);
        // The two questions stay apart: the devices cut off, then what they will not find again.
        expect(checkSaves(start, [{ [part]: false }, change, { [part]: true }], BOTH), `${part} changed`).to.equal(2);
        expect(checkSaves(start, [{ bridgeEnabled: false, [part]: false }], BOTH), "with the whole bridge").to.equal(1);
        expect(checkSaves(start, [{ bridgeEnabled: false, [part]: false }], NOBODY), "with the whole bridge, nobody").to.equal(0);
      }
    });

    it("one setting, live or while the bridge or a part of it is off (in one save with it or the next)", () => {
      let asked = 0;
      for (const start of STARTS) {
        for (const change of [...KEY_SETTINGS, ...OTHER_SETTINGS]) {
          asked += checkSaves(start, [change]);
          for (const part of SWITCHES.filter((key) => start[key])) {
            asked += checkSaves(start, [{ [part]: false }, change, { [part]: true }]);
            asked += checkSaves(start, [{ [part]: false, ...change }, { [part]: true }]);
            asked += checkSaves(start, [{ [part]: false }, { ...change, [part]: true }]);
            // The bridge off and on in between: the part's own last settings are still known.
            asked += checkSaves(start, [{ [part]: false }, { bridgeEnabled: false }, change, { bridgeEnabled: true }, { [part]: true }]);
          }
        }
      }
      expect(asked).to.be.greaterThan(500);
    });

    it("the reviews' sequences: several settings changed while a part is off", () => {
      const all = STARTS.find((start) => start.bridgeOsc && start.bridgeDiscovery)!;
      const SEQUENCES: Partial<WingConfig>[][] = [
        [{ bridgeOsc: false, bridgeOscPort: 9000 }, { bridgeOsc: true }],
        [{ bridgeNative: false, bridgeNativePort: 9001 }, { bridgeNative: true }],
        [{ bridgeDiscovery: false, bridgeName: "X", bridgeAdvertiseHost: "10.9.9.9" }, { bridgeDiscovery: true }],
        [{ bridgeEnabled: false, bridgeBindAddress: "10.0.0.5", bridgeNativePort: 9001, bridgeName: "X" }, { bridgeEnabled: true }],
      ];
      for (const steps of SEQUENCES) {
        expect(checkSaves(all, steps), JSON.stringify(steps)).to.equal(1);
      }
    });

    it("random saves of several settings and switches at once, one after another", () => {
      // mulberry32 from a fixed seed: the same walks every run, no two alike (a generator whose product
      // passes 2^53 falls into a short cycle: 1500 walks, 492 of them distinct).
      let seed = 22;
      /* eslint-disable no-bitwise -- the generator is made of them */
      const pick = (n: number): number => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
      };
      /* eslint-enable no-bitwise */
      const pool: Partial<WingConfig>[] = [
        ...KEY_SETTINGS, ...OTHER_SETTINGS, ...RIGHTS,
        { host: "10.0.0.1" }, { oscPort: 2223 }, { discoveryPort: 2222 }, { meterTcpPort: 2222 }, { bridgeBindAddress: "" }, { bridgeName: "" },
        { host: "" }, { bridgeProfiles: [MON_B] }, { bridgeProfiles: [MON_A] }, { bridgeProfiles: [] },
        ...PROFILE_RIGHTS.map((p) => ({ bridgeProfiles: [p] })), { sync: { ...SYNC_OFF, peerHost: "10.0.0.3" } }, { sync: SYNC_OFF },
        ...SWITCHES.flatMap((key) => [{ [key]: true }, { [key]: true }, { [key]: false }]),
      ];
      let asked = 0;
      const walks = new Set<string>();
      for (let walk = 0; walk < 1500; walk += 1) {
        const steps = Array.from({ length: 8 }, () => Object.assign({}, ...Array.from({ length: 1 + pick(3) }, () => pool[pick(pool.length)])) as Partial<WingConfig>);
        const start = pick(STARTS.length);
        walks.add(JSON.stringify([start, steps]));
        asked += checkSaves(STARTS[start]!, steps, walk % 2 === 0 ? NOBODY : BOTH);
      }
      expect(walks.size, "distinct walks").to.equal(1500);
      expect(asked).to.be.greaterThan(1000);
    });

    it("the native port changed while discovery is off is asked under the native bridge's words, and not again when discovery is back on", () => {
      const start = STARTS.find((each) => each.bridgeDiscovery)!;
      for (const steps of [[{ bridgeDiscovery: false }, { bridgeNativePort: 9001 }, { bridgeDiscovery: true }], [{ bridgeNative: false }, { bridgeNativePort: 9001 }, { bridgeDiscovery: false, bridgeNative: true }, { bridgeDiscovery: true }]]) {
        expect(checkSaves(start, steps), JSON.stringify(steps)).to.equal(1);
      }
      expect(outcome(start, { bridgeNativePort: 9001 })).to.deep.equal({ gate: "bridge", reasons: [`the native bridge's port changed (${start.bridgeNativePort} -> 9001): its tablets are cut off`] });
    });

    // Review of 32931d1: asked, the interface confirmed under the OSC bridge was asked again of the native
    // bridge turned back on (on the whole-config PUT, a refusal that cannot be confirmed).
    it("the interface changed under one listener is not asked again when the other is turned back on; what was not asked still is", () => {
      const start = config({ sync: SYNC_OFF, bridgeEnabled: true, bridgeNative: true });
      const bind = { bridgeBindAddress: "10.0.0.5" };
      expect(checkSaves(start, [{ bridgeNative: false }, bind, { bridgeNative: true }])).to.equal(1);
      expect(checkSaves(start, [{ bridgeOsc: false }, bind, { bridgeOsc: true }])).to.equal(1);
      // Both off when it changed: asked of the first one back on, for both.
      expect(checkSaves(start, [{ bridgeOsc: false, bridgeNative: false }, bind, { bridgeOsc: true }, { bridgeNative: true }])).to.equal(1);
      // Its own port, changed at the same time, was asked of nobody.
      expect(checkSaves(start, [{ bridgeNative: false }, { ...bind, bridgeNativePort: 9001 }, { bridgeNative: true }])).to.equal(2);
      // Never on another interface than the one it is back on: nothing to ask, whatever the other did meanwhile.
      expect(checkSaves(start, [{ bridgeNative: false }, bind, { bridgeBindAddress: "" }, { bridgeNative: true }])).to.equal(2);
    });
  });

  // Review of dc1689b: with show mode off, nobody was asked about the interface the native tablets had been
  // moved from under the OSC bridge; turned back on in show mode, the native bridge asked nothing.
  it("the interface changed under one listener with show mode off: the other one keeps the one it last ran on, and is asked about when it is back on", () => {
    const bind = { bridgeBindAddress: "10.0.0.5" };
    const INTERFACE = { gate: "bridge", reasons: ["the bridge's interface changed (all -> 10.0.0.5) since it last ran: apps set to the old one no longer reach it"] };
    const saved = (previous: WingConfig, patch: Partial<WingConfig>, confirmed = false): WingConfig => {
      const next = { ...previous, ...patch };
      return { ...next, bridgeLastActiveRouting: lastActiveRoutingFor(previous, next, { confirmed }) };
    };
    for (const part of ["bridgeNative", "bridgeOsc"] as const) {
      const off = saved(config({ sync: SYNC_OFF, bridgeEnabled: true, bridgeNative: true }), { [part]: false });
      expect(outcome(saved(off, bind), { [part]: true }), `${part}, nobody asked`).to.deep.equal(INTERFACE);
      expect(outcome(saved(off, bind, true), { [part]: true }), `${part}, confirmed`).to.equal("saved");
      // Its first activation: it has no devices of its own, whatever the interface was.
      const never = saved(config({ sync: SYNC_OFF, bridgeEnabled: false }), { bridgeEnabled: true, bridgeNative: part === "bridgeOsc", bridgeOsc: part === "bridgeNative" });
      expect(outcome(saved(never, bind), { [part]: true }), `${part}, never on`).to.equal("saved");
    }
  });

  it("a save counts as confirmed only when show mode applied: with it off, confirm: true answered no question", () => {
    const base = config({ sync: SYNC_OFF, bridgeEnabled: true });
    const patch = { bridgeBindAddress: "10.0.0.5" };
    const sources = { bridgeRouting: () => ({}) };
    const refuse = (texts: string[]): never => {
      throw new Error(texts.join());
    };
    for (const [showMode, confirm, expected] of [[true, true, true], [false, true, false], [false, false, false]] as const) {
      const previous = { ...base, showMode };
      const clearance = clearConfigChange({ previous, patch }, sources, { confirm, refuse });
      expect(assertConfigChangeAllowed({ previous, next: { ...previous, ...patch } }, sources, { clearance, patch })).to.equal(expected);
    }
  });

  // Review of dc1689b: refused "while devices are routed to it", though nothing listened.
  it("the bridge on with its OSC and native parts both off: console A moves without a question; the part turned back on asks", () => {
    const ran = config({ sync: SYNC_OFF, bridgeEnabled: true, bridgeNative: true });
    const idle: WingConfig = { ...ran, bridgeOsc: false, bridgeNative: false };
    idle.bridgeLastActiveRouting = lastActiveRoutingFor(ran, idle);
    for (const [move, change] of [[{ host: "10.0.0.9" }, "10.0.0.1 -> 10.0.0.9"], [{ oscPort: 2224 }, "10.0.0.1:2223 -> 10.0.0.1:2224"]] as const) {
      expect(outcome(idle, move), JSON.stringify(move)).to.equal("saved");
      const moved = { ...idle, ...move };
      moved.bridgeLastActiveRouting = lastActiveRoutingFor(idle, moved);
      const asked = { gate: "bridge", reasons: [`console A moved (${change}) since the bridge last ran with its address (OSC bridge, turned back on)`] };
      expect(outcome(moved, { bridgeOsc: true }), JSON.stringify(move)).to.deep.equal(asked);
      expect(outcome(idle, { ...move, bridgeOsc: true }), "both at once").to.deep.equal(asked);
      // The whole bridge turned on with nothing in it: nobody either.
      const off: WingConfig = { ...ran, bridgeEnabled: false, ...move, bridgeOsc: false, bridgeNative: false };
      off.bridgeLastActiveRouting = lastActiveRoutingFor(ran, off);
      expect(outcome(off, { bridgeEnabled: true }, parseRoutingView(off.bridgeLastActiveRouting)), "the bridge on, its parts off").to.equal("saved");
    }
  });

  it("a listener that is on and could not listen: asked, its apps lost to it, not cut off; one that listens beside it cuts its own off", () => {
    const base = config({ sync: SYNC_OFF, bridgeEnabled: true, bridgeNative: true, bridgeOscPort: 9100, bridgeNativePort: 9101, bridgeDefaultConsole: "B" });
    const says = (patch: Partial<WingConfig>, notListening: readonly ListenerKind[]) =>
      CONFIG_GATES.find(({ id }) => id === "bridge-routing")!.reasons({ previous: base, next: { ...base, ...patch } }, { bridgeRouting: () => ({ notListening: () => notListening }) }).map(({ text }) => text);
    const LOST = "apps set to the old one no longer reach it";
    expect(says({ bridgeOscPort: 9000 }, ["osc"])).to.deep.equal([`the OSC bridge's port changed (9100 -> 9000): ${LOST}`]);
    expect(says({ bridgeNativePort: 9001 }, ["osc"])).to.deep.equal(["the native bridge's port changed (9101 -> 9001): its tablets are cut off"]);
    expect(says({ bridgeBindAddress: "10.0.0.5" }, ["osc"])).to.deep.equal(["the bridge's interface changed (all -> 10.0.0.5): connected devices are cut off"]);
    expect(says({ bridgeBindAddress: "10.0.0.5" }, ["osc", "native"])).to.deep.equal([`the bridge's interface changed (all -> 10.0.0.5): ${LOST}`]);
    expect(says({ oscPort: 2224 }, ["osc"])).to.deep.equal(["console A moved (10.0.0.1:2223 -> 10.0.0.1:2224) while the bridge runs with its address (OSC bridge)"]);
  });

  // Review of dc1689b: the refusal sent to the Bridge tab for settings it shows without editing.
  it("refused on the whole-config route, a change is sent to the tab that makes it: the Config tab for what the Bridge tab does not edit", () => {
    const base = config({ sync: SYNC_OFF, bridgeEnabled: true, bridgeNative: true, bridgeDiscovery: true });
    const advice = (patch: Partial<WingConfig>, from: WingConfig = base): string => {
      try {
        assertConfigChangeAllowed({ previous: from, next: { ...from, ...patch } }, { bridgeRouting: () => ({ connected: () => BOTH }) });
      } catch (err) {
        return /\)\. (.*)$/.exec((err as Error).message)?.[1] ?? "";
      }
      return "saved";
    };
    const CONFIG_TAB = "Change it through the Config tab or the wing_bridge_* tools with confirm: true, not a PUT of the whole plugin config.";
    for (const patch of [{ bridgeBindAddress: "10.0.0.5" }, { bridgeAdvertiseHost: "10.9.9.9" }, { bridgeSerialMode: "real" as const }, { bridgeOsc: false }]) {
      expect(advice(patch), JSON.stringify(patch)).to.equal(CONFIG_TAB);
    }
    for (const patch of [{ bridgeOscPort: 9000 }, { bridgeNativePort: 9001 }, { bridgeName: "X" }, { bridgeDiscovery: false }]) {
      expect(advice(patch), JSON.stringify(patch)).to.equal("Change it through the Bridge tab or the wing_bridge_* tools with confirm: true, not the plugin config.");
    }
    expect(advice({ bridgeName: "X", bridgeBindAddress: "10.0.0.5" })).to.equal("Change it through the Bridge and Config tabs or the wing_bridge_* tools with confirm: true, not a PUT of the whole plugin config.");
    // Changed while they were off: turning them on is all there is to do, the native bridge in the Bridge tab.
    const off: WingConfig = { ...base, bridgeNative: false, bridgeOsc: false, bridgeBindAddress: "10.0.0.5" };
    off.bridgeLastActiveRouting = lastActiveRoutingFor(base, off);
    expect(advice({ bridgeNative: true }, off)).to.match(/through the Bridge tab or/);
    expect(advice({ bridgeOsc: true }, off)).to.equal(CONFIG_TAB);
  });

  it("every device on console B, which has no address: the native port moved is asked, the native bridge restarting", () => {
    const base = config({ bridgeEnabled: true, bridgeNative: true, bridgeDefaultConsole: "B" });
    expect(outcome(base, { meterTcpPort: 2300 })).to.deep.equal({
      gate: "bridge",
      reasons: ["console A moved (10.0.0.1 native port 2222 -> 2300) while the bridge runs with it (native bridge)"],
    });
    // Without console A's address no native bridge runs: nothing restarts.
    expect(outcome({ ...base, host: "" }, { meterTcpPort: 2300 })).to.equal("saved");
  });

  it("a part's settings changed while it is off read as such when it is turned back on, and nothing else is said", () => {
    const ran = config({ sync: SYNC_OFF, bridgeEnabled: true, bridgeNative: true, bridgeDiscovery: true });
    const turnedOff = (patch: Partial<WingConfig>): WingConfig => {
      const next = { ...ran, ...patch };
      return { ...next, bridgeLastActiveRouting: lastActiveRoutingFor(ran, next) };
    };
    expect(outcome(turnedOff({ bridgeOsc: false, bridgeOscPort: 9000 }), { bridgeOsc: true })).to.deep.equal({
      gate: "bridge",
      reasons: [`the OSC bridge's port changed (${ran.bridgeOscPort} -> 9000) since it last ran: apps set to the old one no longer reach it`],
    });
    expect(outcome(turnedOff({ bridgeDiscovery: false, bridgeName: "X", bridgeAdvertiseHost: "10.9.9.9" }), { bridgeDiscovery: true })).to.deep.equal({
      gate: "bridge",
      reasons: [
        "the bridge's name changed (default -> X) since it last ran: tablets find it under another name",
        "the bridge's advertised address changed (automatic -> 10.9.9.9) since it last ran: tablets find it at another address",
      ],
    });
    // The whole bridge: its routing is the one it last ran with, so that is not what is said.
    const off = turnedOff({ bridgeEnabled: false, bridgeBindAddress: "10.0.0.5" });
    expect(outcome(off, { bridgeEnabled: true }, parseRoutingView(off.bridgeLastActiveRouting))).to.deep.equal({
      gate: "bridge",
      reasons: ["the bridge's interface changed (all -> 10.0.0.5) since it last ran: apps set to the old one no longer reach it"],
    });
  });

  it("a part that never ran is not \"turned back on\": the OSC bridge turned on for the first time after console A moved", () => {
    const nativeOnly = config({ sync: SYNC_OFF, bridgeEnabled: true, bridgeOsc: false, bridgeNative: true, bridgeDefaultConsole: "B" });
    const off = { ...nativeOnly, bridgeEnabled: false, bridgeNative: false };
    off.bridgeLastActiveRouting = lastActiveRoutingFor(nativeOnly, off);
    const moved = { ...off, host: "10.0.0.9" };
    moved.bridgeLastActiveRouting = lastActiveRoutingFor(off, moved);
    const lastActive = { ...parseRoutingView(moved.bridgeLastActiveRouting)!, host: moved.host };
    expect(outcome(moved, { bridgeEnabled: true, bridgeOsc: true }, lastActive), "only the OSC bridge, which never ran").to.equal("saved");
    expect(outcome(moved, { bridgeEnabled: true, bridgeOsc: true, bridgeNative: true }, lastActive), "the native bridge ran, the OSC bridge did not").to.deep.equal({
      gate: "bridge",
      reasons: [
        "bridge turned on with a routing other than the one it last ran with",
        "console A moved (10.0.0.1 -> 10.0.0.9) since the bridge last ran with its address (native bridge, turned back on)",
      ],
    });
  });

  it("console A given its first address: asked only while apps on console B are connected to the OSC bridge it restarts", () => {
    for (const bridgeDefaultConsole of ["A", "B"] as const) {
      const ran = config({ sync: SYNC_OFF, host: "", bridgeEnabled: true, bridgeDefaultConsole });
      const live = outcome(ran, { host: "10.0.0.1" });
      expect(live, `live, devices on ${bridgeDefaultConsole}`).to.deep.equal(
        bridgeDefaultConsole === "A"
          ? "saved"
          : { gate: "bridge", reasons: ["console A moved (none -> 10.0.0.1) while the bridge runs with its address (OSC bridge): connected devices are cut off"] },
      );
      for (const part of ["bridgeOsc", "bridgeEnabled"] as const) {
        const off = { ...ran, [part]: false, host: "10.0.0.1" };
        off.bridgeLastActiveRouting = lastActiveRoutingFor(ran, off);
        expect(outcome(off, { [part]: true }, parseRoutingView(off.bridgeLastActiveRouting)), `${part} back on, devices on ${bridgeDefaultConsole}`).to.equal("saved");
      }
    }
  });

  it("a record saved by an older server says nothing of the rights: turning the bridge on is not asked about them; unreadable, neither", () => {
    const ran = config({ sync: SYNC_OFF, bridgeEnabled: true });
    const off = { ...ran, bridgeEnabled: false, bridgeSafesMode: "whitelist" as const };
    const record = JSON.parse(JSON.stringify(lastActiveRoutingFor(ran, off))) as Record<string, unknown>;
    const on = (bridgeLastActiveRouting: Record<string, unknown>) => outcome({ ...off, bridgeLastActiveRouting }, { bridgeEnabled: true }, parseRoutingView(bridgeLastActiveRouting));
    expect(on(record)).to.deep.equal({ gate: "rights", reasons: ["only marked strips will be writable, and none is marked: everything will become read-only for bridged apps"] });
    const older = Object.fromEntries(Object.entries(record).filter(([part]) => part !== "lastRights"));
    expect(on(older)).to.equal("saved");
    expect(on({ ...record, lastRights: { safesMode: "?" } })).to.equal("saved");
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
      expect(new WingBridgeShowModeGateError([portReason("native", NATIVE_A), portReason("discovery", DISCOVERY)]).message).to.match(/^Show mode is on and the consoles' native port is changing .*discovery port changed \(2222 -> 2300\)/);
    });
  });
});
