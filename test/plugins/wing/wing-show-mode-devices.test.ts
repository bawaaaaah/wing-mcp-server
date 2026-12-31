// How many connected devices a change says it cuts off (`devices`), against an oracle written from what
// becomes of each device: one rule, whatever other profiles do. A device whose connection is cut counts,
// one that then reconnects to the other console as one that does not come back.

import { expect } from "chai";
import type { ClientIdentity } from "../../../src/plugins/wing/wing-bridge-identity.js";
import { bridgeConfigDefaults, BridgeProfileSchema, type BridgeConsole, type BridgeProfile, type WingConfig, WingSyncConfigSchema } from "../../../src/plugins/wing/wing-config.js";
import { changeAsks, type BridgeRoutingGateOptions } from "../../../src/plugins/wing/wing-show-mode.js";

type Device = ClientIdentity & { ip: string; listener: "osc" | "native" };

const SYNC = WingSyncConfigSchema.parse({ enabled: false, peerHost: "10.0.0.2", strips: [] });
const config = (over: Partial<WingConfig> = {}): WingConfig => ({
  host: "10.0.0.1", oscPort: 2223, discoveryPort: 2222, meterTcpPort: 2222, meterUdpPort: 14135,
  warmCacheOnConnect: false, oscMirrorEnabled: false, oscMirrorHost: "", oscMirrorPort: 0,
  showMode: false, boxMap: {}, ...bridgeConfigDefaults(), bridgeEnabled: true, bridgeNative: true, sync: SYNC, ...over,
});
/** A profile for one address: no two tie, so where a device goes is plain. */
const profileOf = (n: number, console: BridgeConsole): BridgeProfile => BridgeProfileSchema.parse({ id: `p${n}`, name: `P${n}`, mode: "safes", match: { ip: `10.0.1.${n}` }, console });
const device = (n: number, listener: Device["listener"]): Device => ({ ip: `10.0.1.${n}`, mac: null, model: null, listener });
const consoleOf = (at: WingConfig, { ip }: Device): BridgeConsole => at.bridgeProfiles.find(({ match }) => match.ip === ip)?.console ?? at.bridgeDefaultConsole;

/** The running bridge with `devices` on it, as WingBridge.routingGate says it. */
const gateOf = (devices: readonly Device[]): BridgeRoutingGateOptions => ({
  connected: () => ({ osc: devices.filter(({ listener }) => listener === "osc").length, native: devices.filter(({ listener }) => listener === "native").length }),
  identities: () => devices,
  movedClients: (before, after) => {
    const on = (view: typeof before, { ip }: Device): BridgeConsole => view.profiles.find(({ match }) => match.ip === ip)?.console ?? view.defaultConsole;
    return devices.filter((each) => on(before, each) !== on(after, each)).map((each) => `${each.ip}: ${on(before, each)} -> ${on(after, each)}`);
  },
});
const asks = (previous: WingConfig, patch: Partial<WingConfig>, gate: BridgeRoutingGateOptions) => changeAsks({ previous, patch }, { bridgeRouting: () => gate });

/** Whether the change cuts `each` off: its listener stops or starts again, or its console is another one, or elsewhere. */
function isCut(each: Device, was: WingConfig, now: WingConfig): boolean {
  const osc = each.listener === "osc";
  const listener = (at: WingConfig): string =>
    at.bridgeEnabled && at.host !== "" && (osc ? at.bridgeOsc : at.bridgeNative) ? [at.host, osc ? at.oscPort : at.meterTcpPort, osc ? at.bridgeOscPort : at.bridgeNativePort, at.bridgeBindAddress || "0.0.0.0"].join(" ") : "off";
  const console = (at: WingConfig): string => {
    const id = consoleOf(at, each);
    return id === "A" ? "A" : ["B", at.sync?.peerHost, osc ? at.sync?.peerOscPort : ""].join(" ");
  };
  return listener(was) !== listener(now) || console(was) !== console(now);
}

describe("how many connected devices a change cuts off", () => {
  const [ONE, TWO] = [device(1, "native"), device(2, "native")];

  it("a tablet sent from console B to A as B moves: counted, whether or not another profile keeps devices on B", () => {
    const moved = { ...SYNC, peerHost: "10.0.0.9" };
    const alone = config({ bridgeProfiles: [profileOf(1, "B")] });
    const kept = config({ bridgeProfiles: [profileOf(1, "B"), profileOf(3, "B")] });
    for (const [what, previous, after] of [
      ["alone on B", alone, [profileOf(1, "A")]],
      ["another profile keeps B", kept, [profileOf(1, "A"), profileOf(3, "B")]],
    ] as const) {
      const answer = asks(previous, { bridgeProfiles: [...after], sync: moved }, gateOf([ONE, TWO]));
      expect(answer.devices, what).to.equal(1);
      expect(answer.moving, what).to.deep.equal({ A: 1, B: 0 });
      // B not moving, the same: it is disconnected, to reconnect to A.
      expect(asks(previous, { bridgeProfiles: [...after] }, gateOf([ONE, TWO])).devices, `${what}, B where it was`).to.equal(1);
    }
  });

  it("where devices go changed with nobody concerned: 0, for one connecting meanwhile to be asked about; the name changed: no number", () => {
    const previous = config();
    expect(asks(previous, { bridgeDefaultConsole: "B" }, gateOf([])).devices).to.equal(0);
    expect(asks(previous, { bridgeDefaultConsole: "B" }, gateOf([ONE, TWO])).devices).to.equal(2);
    expect(asks(previous, { bridgeName: "FOH" }, gateOf([ONE, TWO])).devices).to.equal(undefined);
    expect(asks(config({ bridgeEnabled: false }), { bridgeDefaultConsole: "B" }, gateOf([])).devices).to.equal(undefined);
  });

  it("how many are connected not known: those known of on a listener cut, or moving, all the same", () => {
    const previous = config({ bridgeProfiles: [profileOf(1, "B")] });
    const { identities, movedClients } = gateOf([ONE, TWO]);
    const patch = { bridgeNativePort: 2299, sync: { ...SYNC, peerHost: "10.0.0.9" } };
    expect(asks(previous, patch, { identities }).devices, "who, not how many").to.equal(1);
    expect(asks(previous, { bridgeDefaultConsole: "B" }, { movedClients }).devices, "who moves alone").to.equal(1);
  });

  it("is what becomes of each device, for any change", () => {
    // mulberry32 from a fixed seed: the same changes every run.
    let seed = 37;
    /* eslint-disable no-bitwise */
    const random = (): number => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    /* eslint-enable no-bitwise */
    const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)] as T;
    const consoles = ["A", "B"] as const;
    const profiles = (): BridgeProfile[] => [1, 2, 3].filter(() => random() < 0.6).map((n) => profileOf(n, pick(consoles)));
    const EDITS: readonly (() => Partial<WingConfig>)[] = [
      () => ({ bridgeProfiles: profiles() }),
      () => ({ bridgeProfiles: profiles() }),
      () => ({ bridgeDefaultConsole: pick(consoles) }),
      () => ({ sync: { ...SYNC, peerHost: pick(["10.0.0.2", "10.0.0.9"]), peerOscPort: pick([2223, 2300]) } }),
      () => ({ sync: { ...SYNC, peerHost: pick(["10.0.0.2", "10.0.0.9"]) } }),
      () => ({ host: pick(["10.0.0.1", "10.0.0.8"]) }),
      () => ({ oscPort: pick([2223, 2224]) }),
      () => ({ meterTcpPort: pick([2222, 2230]) }),
      () => ({ bridgeOscPort: pick([bridgeConfigDefaults().bridgeOscPort, 2299]) }),
      () => ({ bridgeNativePort: pick([bridgeConfigDefaults().bridgeNativePort, 2298]) }),
      () => ({ bridgeBindAddress: pick(["", "0.0.0.0", "10.0.0.5"]) }),
      () => ({ bridgeOsc: pick([true, false]) }),
      () => ({ bridgeNative: pick([true, false]) }),
      () => ({ bridgeEnabled: false }),
      () => ({ bridgeName: "FOH" }),
    ];
    let [cutSome, movedSome] = [0, 0];
    for (let i = 0; i < 4000; i += 1) {
      const previous = config({ bridgeProfiles: profiles(), bridgeDefaultConsole: pick(consoles) });
      const patch = Object.assign({}, ...[1, 2, 3].slice(0, 1 + Math.floor(random() * 3)).map(() => pick(EDITS)())) as Partial<WingConfig>;
      const devices = [1, 2, 3, 4, 5].filter(() => random() < 0.6).map((n) => device(n, pick(["osc", "native"] as const)));
      const { devices: said, moving } = asks(previous, patch, gateOf(devices));
      const cut = devices.filter((each) => isCut(each, previous, { ...previous, ...patch })).length;
      const what = JSON.stringify({ was: { profiles: previous.bridgeProfiles.map(({ id, console }) => id + console), to: previous.bridgeDefaultConsole }, patch, devices: devices.map(({ ip, listener }) => ip + listener) });
      expect(said ?? 0, what).to.equal(cut);
      expect((moving?.A ?? 0) + (moving?.B ?? 0), what).to.be.at.most(said ?? 0);
      cutSome += cut > 0 ? 1 : 0;
      movedSome += moving ? 1 : 0;
    }
    expect(Math.min(cutSome, movedSome), "the changes are of both kinds").to.be.above(500);
  });
});
