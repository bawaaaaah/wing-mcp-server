// Show mode's rights gate, by effective rights: what each device (connected, or that no profile names) may
// write before and after a save, the global safes and its profile together. Profiles used to be compared by
// id and judged with the global safes to come: a profile deleted, renumbered, reordered or pointed at
// another device took rights away without a question, and one that recognises nobody asked.

import { expect } from "chai";
import type { ClientIdentity } from "../../../src/plugins/wing/wing-bridge-identity.js";
import { configureBridge, setBridgeProfiles } from "../../../src/plugins/wing/wing-bridge.js";
import { profileMacProblems } from "../../../src/plugins/wing/wing-bridge-settings.js";
import { bridgeConfigDefaults, BridgeProfileSchema, WingSyncConfigSchema, WingSyncStripSchema, type BridgeProfile, type BridgeSafes, type WingConfig } from "../../../src/plugins/wing/wing-config.js";
import type { WingPluginContext } from "../../../src/plugins/wing/wing-plugin.js";
import {
  assertConfigChangeAllowed,
  bridgeRightsChangesNeedingConfirm,
  changeAsks,
  clearConfigChange,
  CONFIG_GATES,
  lastActiveRoutingFor,
  WingBridgeRightsShowModeGateError,
  WingConfigChangedMeanwhileError,
  WingMoreThanConfirmedError,
  type BridgeRoutingGateOptions,
} from "../../../src/plugins/wing/wing-show-mode.js";
import { statusOf } from "../../../src/plugins/wing/wing-error-status.js";
import { WingConfirmRequiredError } from "../../../src/plugins/wing/wing-errors.js";
import { someoneLoses } from "./rights-oracle.js";

const NONE: BridgeSafes = { ch: [], aux: [], bus: [], main: [], mtx: [], dca: [] };
const strips = (some: Partial<BridgeSafes>): BridgeSafes => ({ ...NONE, ...some });
const profile = (over: Record<string, unknown>): BridgeProfile => BridgeProfileSchema.parse({ id: "p", name: "P", mode: "safes", ...over });
const config = (over: Partial<WingConfig> = {}): WingConfig => ({
  host: "10.0.0.1", oscPort: 2223, discoveryPort: 2222, meterTcpPort: 2222, meterUdpPort: 14135,
  warmCacheOnConnect: false, oscMirrorEnabled: false, oscMirrorHost: "", oscMirrorPort: 0,
  showMode: true, boxMap: {}, ...bridgeConfigDefaults(), bridgeEnabled: true, ...over,
});
const tablet = (n: number, over: Partial<ClientIdentity> = {}): ClientIdentity => ({ ip: `10.0.0.${n}`, mac: `02:00:00:00:00:${n}`, model: "SM-X700", ...over });
const asked = (was: WingConfig, patch: Partial<WingConfig>, connected: readonly ClientIdentity[] = []): string[] =>
  bridgeRightsChangesNeedingConfirm(was, { ...was, ...patch }, () => connected).map((reason) => reason.text);

const BUS3 = { mode: "allow", allow: { bus: [3] } };
const OWN = profile({ id: "own", name: "Own", match: { ip: "10.0.0.21" }, ...BUS3, scope: "full", applyGlobal: false });
const SYNC_B = WingSyncConfigSchema.parse({ enabled: false, peerHost: "10.0.0.2", strips: [] });
const WHITELIST = { bridgeSafesMode: "whitelist" as const };

describe("show mode's rights gate: what each device may write, before and after", () => {
  const T21 = [tablet(21)];
  const CASES: { what: string; was: Partial<WingConfig>; patch: Partial<WingConfig>; connected?: ClientIdentity[]; reasons: string[] }[] = [
    // Rights lost that were not asked.
    {
      what: "a profile that gave its tablet more than the global safes deleted",
      was: { bridgeSafes: strips({ bus: [3] }), bridgeProfiles: [OWN] }, patch: { bridgeProfiles: [] }, connected: T21,
      reasons: ['profile "Own" will no longer apply to 1 connected app: the global strips alone will apply to it, and more of the console will become read-only for it'],
    },
    { what: "the same, its tablet not connected", was: { bridgeSafes: strips({ bus: [3] }), bridgeProfiles: [OWN] }, patch: { bridgeProfiles: [] }, connected: [tablet(22)], reasons: [] },
    {
      what: "a restricting profile pointed at the tablet connected (.22 -> .21)",
      was: { bridgeProfiles: [profile({ match: { ip: "10.0.0.22" }, ...BUS3 })] }, patch: { bridgeProfiles: [profile({ match: { ip: "10.0.0.21" }, ...BUS3 })] }, connected: T21,
      reasons: ['profile "P" will apply to 1 connected app: it will only be able to change the strips it lists'],
    },
    {
      // The oracle's: the FX of a strip the global list gives stays writable under extra safe strips.
      what: "the FX inserted in bus 3 is all a tablet could still set",
      was: { ...WHITELIST, bridgeSafes: strips({ bus: [3] }), bridgeProfiles: [profile({ match: { ip: "10.0.0.21" }, safes: { bus: [3] } })] },
      patch: { bridgeProfiles: [profile({ match: { ip: "10.0.0.21" }, mode: "allow", allow: { main: [1] }, applyGlobal: false })] }, connected: T21,
      reasons: ['profile "P" will let its devices change less: they will only be able to change the strips it lists (1 connected app now)'],
    },
    {
      what: "a new profile on a model, two of them connected",
      was: {}, patch: { bridgeProfiles: [profile({ match: { model: "ipad" }, ...BUS3 })] }, connected: [tablet(21, { model: "iPad" }), tablet(22, { model: "iPad" }), tablet(23)],
      reasons: ['profile "P" will apply to 2 connected apps: they will only be able to change the strips it lists'],
    },
    {
      what: "the profile of a tablet replaced by a stricter one under another id",
      was: { bridgeProfiles: [profile({ id: "a", match: { ip: "10.0.0.21" }, ...BUS3, scope: "full" })] }, patch: { bridgeProfiles: [profile({ id: "b", name: "B", match: { ip: "10.0.0.21" }, ...BUS3 })] }, connected: T21,
      reasons: ['profile "B" will apply to 1 connected app: more of the console will become read-only for it'],
    },
    {
      what: "two profiles as specific as each other reordered",
      was: { bridgeProfiles: [profile({ match: { ip: "10.0.0.21" } }), profile({ id: "q", name: "Q", match: { model: "SM-X700" }, ...BUS3 })] },
      patch: { bridgeProfiles: [profile({ id: "q", name: "Q", match: { model: "SM-X700" }, ...BUS3 }), profile({ match: { ip: "10.0.0.21" } })] }, connected: T21,
      reasons: ['profile "Q" will apply to 1 connected app: it will only be able to change the strips it lists'],
    },
    {
      what: "the default profile replaced by a stricter one under another id",
      was: { bridgeProfiles: [profile({ id: "a", ...BUS3, scope: "full" })] }, patch: { bridgeProfiles: [profile({ id: "b", name: "B", ...BUS3 })] },
      reasons: ['profile "B" will apply to every device no other profile recognises: more of the console will become read-only for them'],
    },
    {
      what: "the default profile, which gave more than the global safes, deleted, a tablet on it",
      was: { bridgeSafes: strips({ bus: [3] }), bridgeProfiles: [profile({ ...BUS3, applyGlobal: false })] }, patch: { bridgeProfiles: [] }, connected: T21,
      reasons: ['profile "P" will no longer apply to every device no other profile recognises: the global strips alone will apply to them, and more of the console will become read-only for them (1 connected app now)'],
    },
    {
      what: "the only writable strip swapped for another",
      was: { ...WHITELIST, bridgeSafes: strips({ ch: [1] }) }, patch: { bridgeSafes: strips({ dca: [8] }) },
      reasons: ["ch 1 will no longer be marked, and only marked strips are writable: it will become read-only for bridged apps"],
    },
    {
      what: "eight writable strips cut down to one, two apps connected",
      was: { ...WHITELIST, bridgeSafes: strips({ ch: [1, 2, 3, 4, 5, 6, 7, 8] }) }, patch: { bridgeSafes: strips({ ch: [1] }) }, connected: [tablet(21), tablet(22)],
      reasons: ["7 strips will no longer be marked, and only marked strips are writable: they will become read-only for bridged apps (2 connected apps now)"],
    },
    {
      what: "a profile named after a MAC while the MAC of a connected app is not known",
      was: {}, patch: { bridgeProfiles: [profile({ match: { mac: "02:00:00:00:00:21" }, ...BUS3 })] }, connected: [tablet(21, { mac: null }), tablet(22)],
      reasons: ['profile "P" names a MAC address, and that of 1 connected app is not known yet: if it is that one, it will only be able to change the strips it lists'],
    },
    // Judged with the global safes of each side, not of the one to come.
    {
      what: "the global strips applied again to a profile, one of its own marked in the same save: marking alone would not have reached it",
      was: { bridgeProfiles: [OWN] }, patch: { bridgeSafes: strips({ bus: [3] }), bridgeProfiles: [{ ...OWN, applyGlobal: true }] },
      reasons: ['profile "Own" will let its devices change less: more of the console will become read-only for them'],
    },
    {
      what: "a mode taking what a new default profile gives back",
      was: { bridgeSafesMode: "whitelist", bridgeSafes: strips({ bus: [3] }) }, patch: { bridgeSafesMode: "blacklist", bridgeProfiles: [profile({ ...BUS3, applyGlobal: false })] }, reasons: [],
    },
    // Asked, and nobody lost anything.
    {
      what: "a default profile behind another one: it recognises nobody",
      was: { bridgeProfiles: [profile({ id: "first", name: "First" }), profile({})] }, patch: { bridgeProfiles: [profile({ id: "first", name: "First" }), profile({ ...BUS3 })] }, connected: T21, reasons: [],
    },
    { what: "only the marked strips writable, every device on a list of its own", was: { bridgeProfiles: [profile({ ...BUS3, applyGlobal: false })] }, patch: { ...WHITELIST }, connected: T21, reasons: [] },
    {
      what: "the same, but for the tablet of a profile that follows them: not said of every app",
      was: { bridgeProfiles: [profile({ ...BUS3, applyGlobal: false }), profile({ id: "q", name: "Q", match: { ip: "10.0.0.22" } })] }, patch: { ...WHITELIST },
      reasons: ["only marked strips will be writable, and none is marked: everything will become read-only for the apps the global strips apply to"],
    },
    { what: "scenes locked, every device on a list of its own (they never had them)", was: { bridgeProtectGlobal: false, bridgeProfiles: [profile(BUS3)] }, patch: { bridgeProtectGlobal: true }, reasons: [] },
    // Marking safe strips is what both lists are for.
    { what: "a strip made safe for everyone", was: {}, patch: { bridgeSafes: strips({ ch: [1] }) }, connected: T21, reasons: [] },
    { what: "a strip made safe for one profile", was: { bridgeProfiles: [profile({ match: { ip: "10.0.0.21" } })] }, patch: { bridgeProfiles: [profile({ match: { ip: "10.0.0.21" }, safes: { ch: [1] } })] }, connected: T21, reasons: [] },
    {
      what: "a new profile of safe strips over a connected tablet: not a list extended",
      was: {}, patch: { bridgeProfiles: [profile({ match: { ip: "10.0.0.21" }, safes: { ch: [1] } })] }, connected: T21,
      reasons: ['profile "P" will apply to 1 connected app: more of the console will become read-only for it'],
    },
    // A MAC that is none, saved before it was refused, was taken for that of every device whose MAC is not known.
    { what: 'a profile on the MAC "zz"', was: {}, patch: { bridgeProfiles: [profile({ match: { mac: "zz" }, ...BUS3 })] }, connected: [tablet(21, { mac: null })], reasons: [] },
    // The operator's decision: a profile's own devices, connected or not (the next one to connect finds itself locked out).
    {
      what: "a profile restricted, its tablet not connected",
      was: { bridgeProfiles: [profile({ match: { ip: "10.0.0.21" } })] }, patch: { bridgeProfiles: [profile({ match: { ip: "10.0.0.21" }, ...BUS3 })] },
      reasons: ['profile "P" will let its devices change less: they will only be able to change the strips it lists'],
    },
  ];
  for (const { what, was, patch, connected, reasons } of CASES) {
    it(`${what}: ${reasons.length > 0 ? "asked" : "not asked"}`, () => {
      expect(asked(config(was), patch, connected)).to.deep.equal(reasons);
      expect(asked(config({ ...was, bridgeEnabled: false }), patch, connected), "the bridge off").to.deep.equal([]);
    });
  }

  it("the whole console marked, forty profiles, sixty-four apps connected: judged in no time a save would notice", () => {
    const all = (n: number): number[] => Array.from({ length: n }, (_, i) => i + 1);
    const every = strips({ ch: all(40), aux: all(8), bus: all(16), main: all(4), mtx: all(8), dca: all(16) });
    const profiles = all(40).map((n) => profile({ id: `p${n}`, name: `P${n}`, match: { ip: `10.0.0.${n}` }, mode: "allow", scope: "full", allow: every }));
    const start = performance.now();
    expect(asked(config({ bridgeSafes: every, bridgeProfiles: profiles }), { bridgeProfiles: profiles.map((p) => ({ ...p, scope: "mix" })), bridgeSafesMode: "whitelist" }, all(64).map((n) => tablet(n)))).to.not.deep.equal([]);
    expect(performance.now() - start).to.be.lessThan(5000);
  });

  describe("any two states: asked if and only if a device loses something", () => {
    // mulberry32 from a fixed seed: the same states every run.
    let seed = 29;
    /* eslint-disable no-bitwise -- the generator is made of them */
    const pick = (n: number): number => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
    };
    /* eslint-enable no-bitwise */
    const one = <T>(...of: readonly T[]): T => of[pick(of.length)] as T;
    const LISTS = [NONE, strips({ ch: [1] }), strips({ ch: [1, 2] }), strips({ bus: [3] }), strips({ bus: [3, 4] }), strips({ dca: [8] }), strips({ main: [1], mtx: [1] })];
    const MATCHES = [{}, { ip: "10.0.0.21" }, { ip: "10.0.0.22" }, { model: "iPad" }, { mac: "02:00:00:00:00:21" }, { ip: "10.0.0.21", model: "iPad" }];
    const anyProfile = (id: string): BridgeProfile =>
      profile({ id, name: id, match: one(...MATCHES), mode: one("allow", "safes"), scope: one("mix", "full"), applyGlobal: one(true, false), allow: one(...LISTS), safes: one(...LISTS) });
    const anyState = (): Partial<WingConfig> => ({
      bridgeSafesMode: one("blacklist", "blacklist", "whitelist"), bridgeSafesScope: one("mix", "full"), bridgeProtectGlobal: one(true, false), bridgeSafes: one(...LISTS),
      bridgeProfiles: ["a", "b", "c"].slice(0, pick(4)).map(anyProfile),
    });
    /** Some of what an operator changes: a setting, or the profiles' list, one of them, its id, its criteria, the order. */
    const anyChange = (c: WingConfig): Partial<WingConfig> => {
      const { bridgeProfiles: list } = c;
      const at = pick(Math.max(1, list.length));
      const edit = (change: (p: BridgeProfile) => BridgeProfile[]): BridgeProfile[] => list.flatMap((p, i) => (i === at ? change(p) : [p]));
      const { bridgeProfiles, ...settings } = anyState();
      return one<() => Partial<WingConfig>>(
        () => ({ bridgeProfiles }), () => settings, () => ({ bridgeSafes: one(...LISTS) }), () => ({ ...settings, bridgeProfiles }),
        () => ({ bridgeProfiles: edit(() => []) }),
        () => ({ bridgeProfiles: edit((p) => [{ ...p, id: "z", name: "z" }]) }),
        () => ({ bridgeProfiles: edit((p) => [{ ...p, match: one(...MATCHES) }]) }),
        () => ({ bridgeProfiles: edit((p) => [{ ...anyProfile(p.id), match: p.match }]) }),
        () => ({ bridgeProfiles: [...list].reverse() }),
        () => ({ bridgeProfiles: [...list, anyProfile("n")] }),
      )();
    };
    const DEVICES = [tablet(21, { model: "iPad" }), tablet(21), tablet(22, { model: "iPad" }), tablet(23), tablet(24, { model: null })];

    it("live, with any devices connected", () => {
      const count = { asked: 0, free: 0 };
      for (let i = 0; i < 4000; i += 1) {
        const was = config(anyState());
        const next = { ...was, ...anyChange(was) };
        const connected = DEVICES.filter(() => pick(2) === 0);
        const reasons = asked(was, next, connected);
        expect(reasons.length > 0, JSON.stringify({ was, next, connected, reasons })).to.equal(someoneLoses(was, next, connected));
        count[reasons.length > 0 ? "asked" : "free"] += 1;
      }
      expect(Math.min(count.asked, count.free), "both answers seen").to.be.greaterThan(800);
    });

    it("the bridge off in between: turning it back on asks what the change made live, nobody connected, would have", () => {
      for (let i = 0; i < 1000; i += 1) {
        const was = config(anyState());
        const next = { ...was, ...anyChange(was) };
        const save = (previous: WingConfig, to: WingConfig): WingConfig => {
          const record = JSON.parse(JSON.stringify(lastActiveRoutingFor(previous, to))) as Record<string, unknown>;
          return { ...to, bridgeLastActiveRouting: record };
        };
        const off = save(was, { ...was, bridgeEnabled: false });
        const changed = save(off, { ...off, ...next, bridgeEnabled: false, bridgeLastActiveRouting: off.bridgeLastActiveRouting });
        expect(asked(changed, { bridgeEnabled: true }), JSON.stringify({ was, next })).to.deep.equal(asked(was, next));
      }
    });
  });

  describe("on the paths that save", () => {
    const refuse = (texts: string[]): WingConfirmRequiredError => new WingConfirmRequiredError("asked", texts);
    const sources = (gate: BridgeRoutingGateOptions) => ({ bridgeRouting: () => gate });
    const thrownBy = (run: () => unknown): unknown => {
      try {
        run();
      } catch (err) {
        return err;
      }
      return null;
    };

    // Who is connected is read again as it applies: with the config it was cleared for, nothing else would be.
    it("a tablet the change restricts connecting between the check and the save: asked, not cut down unasked", () => {
      const previous = config();
      const patch = { bridgeProfiles: [profile({ match: { ip: "10.0.0.21" }, ...BUS3 })] };
      const clearance = clearConfigChange({ previous, patch }, sources({}), { confirm: undefined, refuse });
      const err = thrownBy(() => assertConfigChangeAllowed({ previous, next: { ...previous, ...patch } }, sources({ identities: () => T21 }), { clearance, patch }));
      expect((err as WingConfirmRequiredError).reasons).to.deep.equal(['profile "P" will apply to 1 connected app: it will only be able to change the strips it lists']);
    });

    it("the whole-config PUT refuses it (no confirm there)", () => {
      const previous = config();
      const next = { ...previous, bridgeProfiles: [profile({ match: { ip: "10.0.0.21" }, ...BUS3 })] };
      expect(thrownBy(() => assertConfigChangeAllowed({ previous, next }, sources({ identities: () => T21 })))).to.be.instanceOf(WingBridgeRightsShowModeGateError);
    });

    // The gate reads the strips marked for everyone; it did not say so, and the confirmation of one change passed for another.
    it("confirmed, the global strips applied again to a profile, one of its own marked meanwhile: asked again", () => {
      const previous = config({ bridgeProfiles: [OWN] });
      const patch = { bridgeProfiles: [{ ...OWN, applyGlobal: true }] };
      const clearance = clearConfigChange({ previous, patch }, sources({}), { confirm: true, refuse });
      const marked = { ...previous, bridgeSafes: strips({ bus: [3] }) };
      const err = thrownBy(() => assertConfigChangeAllowed({ previous: marked, next: { ...marked, ...patch } }, sources({}), { clearance, patch }));
      expect(err).to.be.instanceOf(WingConfigChangedMeanwhileError);
      expect(statusOf(err)).to.deep.include({ status: 403, code: "changed_meanwhile" });
      const gate = CONFIG_GATES.find(({ id }) => id === "bridge-rights");
      expect(gate?.inputs(marked)).to.not.deep.equal(gate?.inputs(previous));
    });

    describe("confirmed for what a dry run said it does (confirmedAsks)", () => {
      const LIMIT = { bridgeProfiles: [profile({ match: { model: "SM-X700" }, ...BUS3 })] };
      type Now = { previous: WingConfig; patch: Partial<WingConfig>; connected?: ClientIdentity[]; moved?: string[]; tablets?: number };
      const at = ({ connected = [], moved = [], tablets = 0 }: Omit<Now, "previous" | "patch">) =>
        sources({ identities: () => connected, movedClients: () => moved, connected: () => ({ osc: 0, native: tablets }) });
      /** What the server answers a yes to what `before` was said to do, given to what `now` does. */
      const again = (before: Now, now: Partial<Now>): WingConfirmRequiredError | undefined => {
        const { told } = changeAsks(before, at(before));
        const then = { ...before, ...now };
        return thrownBy(() => clearConfigChange(then, at(then), { confirm: true, confirmedAsks: told, refuse })) as WingConfirmRequiredError | undefined;
      };

      it("a second tablet it restricts connecting meanwhile is asked about; the same ones, or one gone, are not", () => {
        const before = { previous: config(), patch: LIMIT, connected: [tablet(21)] };
        expect(again(before, {})).to.equal(null);
        expect(again(before, { connected: [] })).to.equal(null);
        const more = again(before, { connected: [tablet(21), tablet(22)] });
        expect(more).to.be.instanceOf(WingMoreThanConfirmedError);
        expect(statusOf(more)).to.deep.include({ status: 403, code: "more_than_confirmed" });
        expect(more?.message, "the path's own words kept").to.match(/^This change does more than what was confirmed .*: it needs a new confirmation\. asked Send this answer's told as confirmedAsks with it\.$/);
        expect(statusOf(refuse([])), "a first question has none").to.not.have.property("code");
        expect(more?.reasons).to.deep.equal(['profile "P" will apply to 2 connected apps: they will only be able to change the strips it lists']);
        // Its own `told` is what the next yes covers.
        const connected = [tablet(21), tablet(22)];
        expect(thrownBy(() => clearConfigChange(before, at({ connected }), { confirm: true, confirmedAsks: more?.told, refuse }))).to.equal(null);
      });

      it("a tablet connecting while it waits for its turn in the queue is asked about too", () => {
        const previous = config();
        const { told } = changeAsks({ previous, patch: LIMIT }, at({ connected: [tablet(21)] }));
        const clearance = clearConfigChange({ previous, patch: LIMIT }, at({ connected: [tablet(21)] }), { confirm: true, confirmedAsks: told, refuse });
        const change = { previous, next: { ...previous, ...LIMIT } };
        expect(thrownBy(() => assertConfigChangeAllowed(change, at({ connected: [tablet(21), tablet(22)] }), { clearance, patch: LIMIT }))).to.be.instanceOf(WingMoreThanConfirmedError);
      });

      it("the same words for another loss: another client's edit of the profile meanwhile is asked about", () => {
        const drums = (over: Record<string, unknown>) => ({ bridgeProfiles: [profile({ match: { ip: "10.0.0.21" }, mode: "allow", ...over })] });
        const before = { previous: config(drums({ allow: { bus: [3, 4] } })), patch: drums({ allow: { bus: [3] } }) };
        const wider = { previous: config(drums({ allow: { bus: [3, 4], ch: [1, 2] } })) };
        const [words, now] = [changeAsks(before, at({})), changeAsks({ ...before, ...wider }, at({}))];
        expect(now.reasons).to.deep.equal(words.reasons);
        expect(again(before, wider)).to.be.instanceOf(WingMoreThanConfirmedError);
        expect(again(before, wider)?.code, "the same words").to.equal("other_state");
        // Undone meanwhile by the other client: nothing left to ask.
        expect(again(before, { previous: config(drums({ allow: { bus: [3] } })) })).to.equal(null);
      });

      it("a device that moves with it since is asked about, one more connection from one that did too, one fewer not", () => {
        const on = (console: "A" | "B") => ({ bridgeProfiles: [profile({ match: { ip: "10.0.0.21" }, console })] });
        const [one, two] = ["10.0.0.21: A -> B", "10.0.0.22: A -> B"];
        const before = { previous: config({ sync: SYNC_B, ...on("A") }), patch: on("B"), moved: [one, two] };
        expect(changeAsks(before, at(before)).moving).to.deep.equal({ A: 0, B: 2 });
        expect(again(before, {})).to.equal(null);
        expect(again(before, { moved: [two] })).to.equal(null);
        expect(again(before, { moved: [one, two, one] })?.reasons).to.include("connected now and moving: 10.0.0.21: A -> B, 10.0.0.22: A -> B");
        const third = again(before, { moved: [one, two, "10.0.0.23: A -> B"] });
        expect(third).to.be.instanceOf(WingMoreThanConfirmedError);
        // How many now, for the question asked again, and no word of settings nobody changed.
        expect(third?.moving).to.deep.equal({ A: 0, B: 3 });
        expect(third?.message).to.include("does more than what was confirmed").and.not.include("settings");
        // Said by the gates that refuse, once.
        expect(third?.asking({ told: [] }).told).to.have.length.above(0);
        expect(changeAsks({ ...before, patch: on("A") }, at({})), "nothing moves").to.not.have.property("moving");
      });

      // Review: `told` was these reasons' words, which stand for another change as well.
      describe("the same words for another change, or for more connected devices", () => {
        const P = (id: string, over: Record<string, unknown>) => profile({ id, name: "Drums", ...over });
        const on = (...bridgeProfiles: BridgeProfile[]): Partial<WingConfig> => ({ bridgeProfiles });
        const [B1, B9] = [WingSyncConfigSchema.parse({ ...SYNC_B, peerOscPort: 2300 }), WingSyncConfigSchema.parse({ ...SYNC_B, peerHost: "10.0.0.9" })];
        const oscB = tablet(21);
        const CH1 = WingSyncStripSchema.parse({ kind: "ch", a: 1 });
        const [D, E1, E2] = [P("d", { match: { ip: "10.0.0.7" }, console: "B" }), P("e", { name: "Keys", match: { model: "SM-X700" }, console: "B" }), P("f", { name: "Bass", match: { model: "SM-X700" } })];
        const CHANGES: { what: string; was: Partial<WingConfig>; patch: Partial<WingConfig>; meanwhile: Partial<Omit<Now, "previous">> & { was?: Partial<WingConfig> } }[] = [
          {
            what: "a profile pointed at .9 instead of .7, at .50 by then",
            was: { sync: SYNC_B, ...on(P("d", { match: { ip: "10.0.0.7" }, console: "B" })) }, patch: on(P("d", { match: { ip: "10.0.0.9" }, console: "B" })),
            meanwhile: { was: on(P("d", { match: { ip: "10.0.0.50" }, console: "B" })) },
          },
          {
            what: "a profile sent to B, another one of the same name by then",
            was: { sync: SYNC_B, ...on(P("d", { match: { ip: "10.0.0.7" } }), P("e", { match: { ip: "10.0.0.8" } })) },
            patch: on(P("d", { match: { ip: "10.0.0.7" }, console: "B" }), P("e", { match: { ip: "10.0.0.8" } })),
            meanwhile: { patch: on(P("d", { match: { ip: "10.0.0.7" } }), P("e", { match: { ip: "10.0.0.8" }, console: "B" })) },
          },
          {
            what: "the default console, a profile that kept its device on A gone by then",
            was: { sync: SYNC_B, ...on(P("d", { match: { ip: "10.0.0.7" } })) }, patch: { bridgeDefaultConsole: "B" }, meanwhile: { was: on() },
          },
          // The words name a console by its letter: where it is by then is another change.
          { what: "the default console sent to B, console B at another address by then", was: { sync: SYNC_B }, patch: { bridgeDefaultConsole: "B" }, meanwhile: { was: { sync: B9 } } },
          { what: "the default console sent to B, console B at another OSC port by then", was: { sync: SYNC_B }, patch: { bridgeDefaultConsole: "B" }, meanwhile: { was: { sync: B1 } } },
          { what: "the default console back on A, console A at another address by then", was: { sync: SYNC_B, bridgeDefaultConsole: "B" }, patch: { bridgeDefaultConsole: "A" }, meanwhile: { was: { host: "10.0.0.5" } } },
          { what: "a profile sent to B, console B at another address by then", was: { sync: SYNC_B, ...on(P("d", { match: { ip: "10.0.0.7" } })) }, patch: on(D), meanwhile: { was: { sync: B9 } } },
          { what: "the default console sent to B, the native port both serve tablets at another by then", was: { sync: SYNC_B, bridgeNative: true }, patch: { bridgeDefaultConsole: "B" }, meanwhile: { was: { meterTcpPort: 2300 } } },
          {
            what: "a strip that starts syncing, toward another console B by then",
            was: { sync: { ...SYNC_B, enabled: true } }, patch: { sync: { ...SYNC_B, enabled: true, strips: [CH1] } },
            meanwhile: { was: { sync: { ...B9, enabled: true } }, patch: { sync: { ...B9, enabled: true, strips: [CH1] } } },
          },
          { what: "sync's direction, console A at another address by then", was: { sync: { ...SYNC_B, enabled: true } }, patch: { sync: { ...SYNC_B, enabled: true, direction: "toMaster" } }, meanwhile: { was: { host: "10.0.0.5" } } },
          { what: "the default console, one more device moving with it", was: { sync: SYNC_B }, patch: { bridgeDefaultConsole: "B" }, meanwhile: { moved: ["10.0.0.21: A -> B"] } },
          { what: "console B moved, one more device on it", was: { sync: SYNC_B, bridgeDefaultConsole: "B" }, patch: { sync: B9 }, meanwhile: { connected: [oscB, tablet(22)] } },
          { what: "console B moved, from another port than it was at", was: { sync: SYNC_B, bridgeDefaultConsole: "B" }, patch: { sync: B9 }, meanwhile: { was: { sync: B1 } } },
          { what: "console B moved, a profile sent to it by then, its device not connected", was: { sync: SYNC_B, bridgeDefaultConsole: "B" }, patch: { sync: B9 }, meanwhile: { was: on(P("d", { match: { ip: "10.0.0.7" }, console: "B" })) } },
          // Nobody connected goes elsewhere for it, but the devices another client moved meanwhile do.
          {
            what: "a new profile sent to B, the default console A instead of B by then",
            was: { sync: SYNC_B, bridgeDefaultConsole: "B" }, patch: on(P("d", { match: { ip: "10.0.0.7" }, console: "B" })), meanwhile: { was: { bridgeDefaultConsole: "A" } },
          },
          {
            what: "a profile on B removed, two others in another order by then",
            was: { sync: SYNC_B, ...on(D, E1, E2) }, patch: on(E1, E2), meanwhile: { was: on(D, E2, E1), patch: on(E2, E1) },
          },
          { what: "a profile on B removed, another one gone by then", was: { sync: SYNC_B, ...on(D, E1, E2) }, patch: on(E1, E2), meanwhile: { was: on(D, E1), patch: on(E1) } },
          { what: "the consoles' native port, a profile added by then", was: { sync: SYNC_B, bridgeNative: true }, patch: { meterTcpPort: 2300 }, meanwhile: { was: on(D) } },
          { what: "the consoles' native port with everyone on B, a profile added by then", was: { sync: SYNC_B, bridgeNative: true, bridgeDefaultConsole: "B" }, patch: { meterTcpPort: 2300 }, meanwhile: { was: on(P("a", { match: { ip: "10.0.0.7" } })) } },
          { what: "the bridge's OSC port, the default console B by then", was: { sync: SYNC_B }, patch: { bridgeOscPort: 3223 }, meanwhile: { was: { bridgeDefaultConsole: "B" } } },
          { what: "console A moved, one more tablet on the bridge", was: { bridgeNative: true }, patch: { host: "10.0.0.5" }, meanwhile: { tablets: 1 } },
          { what: "the native port, one more tablet on it", was: { bridgeNative: true }, patch: { bridgeNativePort: 3222 }, meanwhile: { tablets: 1 } },
          { what: "sync turned on, toward another console B", was: { sync: SYNC_B }, patch: { sync: { ...SYNC_B, enabled: true } }, meanwhile: { patch: { sync: { ...B9, enabled: true } } } },
        ];
        for (const { what, was, patch, meanwhile } of CHANGES) {
          it(what, () => {
            const before: Now = { previous: config(was), patch, connected: [oscB] };
            const { was: since, ...now } = meanwhile;
            const then = { ...now, previous: config({ ...was, ...since }) };
            const words = changeAsks(before, at(before)).reasons;
            expect(words, "asked about").to.not.deep.equal([]);
            expect(again(before, {}), "as told").to.equal(null);
            const second = again(before, then);
            expect(second).to.be.instanceOf(WingMoreThanConfirmedError);
            // Why it is asked again: it does more, or reads the same from another state.
            const alsoOther = changeAsks({ ...before, ...then }, at({ ...before, ...then })).reasons.some((reason) => !words.includes(reason));
            const more = alsoOther || [now.moved, now.connected, now.tablets].some((given) => given !== undefined);
            expect(second?.code).to.equal(more ? "more_than_confirmed" : "other_state");
            expect(second?.message).to.include(more ? "does more than what was confirmed" : "reads as what was confirmed");
            // Its own `told` is what the next yes covers.
            const at2 = { ...before, ...then };
            expect(thrownBy(() => clearConfigChange(at2, at(at2), { confirm: true, confirmedAsks: second?.told, refuse }))).to.equal(null);
            // Fewer connected by then is nothing new.
            expect(again(at2, { connected: [], moved: [], tablets: 0 })).to.equal(null);
          });
        }

        it("another client's save that sends nobody elsewhere: no second question", () => {
          const X = P("d", { match: { ip: "10.0.0.7" } });
          const before: Now = { previous: config({ sync: SYNC_B, ...on(X, E1) }), patch: on(D, E1) };
          // A name, the bridge's or a profile's, the same MAC-less match typed otherwise: the routing is the one told of.
          const renamed = { ...E1, name: "Synths", match: { model: "sm-x700" } };
          expect(again(before, { previous: { ...before.previous, bridgeName: "FOH", ...on(X, renamed) }, patch: on(D, renamed) })).to.equal(null);
          // A console moved while nobody goes there, before or after: every device goes where it was said to.
          const [ownWay, limited] = [P("d", { match: { ip: "10.0.0.7" }, console: "B" }), P("d", { match: { ip: "10.0.0.8" }, console: "B" })];
          const everyoneOnB: Now = { previous: config({ sync: SYNC_B, bridgeDefaultConsole: "B", ...on(ownWay) }), patch: on(limited) };
          expect(changeAsks(everyoneOnB, at({})).reasons).to.have.length(1);
          expect(again(everyoneOnB, { previous: { ...everyoneOnB.previous, host: "10.0.0.5" } }), "console A, which nobody uses").to.equal(null);
          // What only changes how tablets find the bridge is the same wherever they go.
          const found: Now = { previous: config({ sync: SYNC_B, bridgeNative: true, bridgeDiscovery: true }), patch: { discoveryPort: 2333, bridgeName: "FOH" }, tablets: 1 };
          expect(changeAsks(found, at(found)).reasons).to.have.length(2);
          expect(again(found, { previous: { ...found.previous, ...on(D) }, tablets: 3 })).to.equal(null);
        });
      });

      it("tablets on the native apps turned off: more than told is asked, fewer is not", () => {
        const before = { previous: config({ bridgeNative: true }), patch: { bridgeNative: false }, tablets: 2 };
        expect(again(before, { tablets: 1 })).to.equal(null);
        expect(again(before, { tablets: 3 })?.reasons).to.deep.equal(["native apps will no longer be served: 3 connected tablets will be disconnected"]);
      });

      it("with show mode off by then, or nothing said of what was told, the yes stands", () => {
        const before = { previous: config(), patch: LIMIT, connected: [tablet(21)] };
        expect(again(before, { previous: config({ showMode: false }), connected: [tablet(21), tablet(22)] })).to.equal(null);
        expect(thrownBy(() => clearConfigChange(before, at({ connected: [tablet(21), tablet(22)] }), { confirm: true, refuse }))).to.equal(null);
      });
    });

    describe("confirmed for a number of devices (confirmedDevices)", () => {
      const bridge = (devices: { osc: number; native: number }, start: WingConfig = config({ bridgeNative: true, bridgeDiscovery: true })) => {
        let saved = start;
        const ctx = {
          getConfig: () => saved,
          updateConfig: async (patch: Partial<WingConfig>) => (saved = { ...saved, ...patch }),
          bridge: { getStatus: () => ({}), routingGate: () => ({ connected: () => devices }) },
        } as unknown as WingPluginContext;
        return { ctx, saved: () => saved, start };
      };
      const refusal = async (run: Promise<unknown>): Promise<WingConfirmRequiredError | null> =>
        run.then(() => null, (err: unknown) => {
          expect(err).to.be.instanceOf(WingConfirmRequiredError);
          return err as WingConfirmRequiredError;
        });

      it("the refusal says how many; one more by the time it is confirmed is asked again, no more or fewer is not", async () => {
        const two = bridge({ osc: 1, native: 1 });
        expect((await refusal(configureBridge(two.ctx, { enabled: false })))?.devices).to.equal(2);
        const more = await refusal(configureBridge(two.ctx, { enabled: false, confirm: true, confirmedDevices: 1 }));
        expect(more?.reasons).to.deep.equal(["the bridge will be turned off: 1 connected OSC app and 1 connected tablet will be disconnected", "1 connected device more than when this was confirmed"]);
        expect(more?.devices).to.equal(2);
        expect(more?.code).to.equal("more_than_confirmed");
        expect(two.saved(), "nothing saved").to.equal(two.start);
        for (const confirmedDevices of [2, 3, undefined]) {
          const { ctx, saved } = bridge({ osc: 1, native: 1 });
          expect(await refusal(configureBridge(ctx, { enabled: false, confirm: true, confirmedDevices }))).to.equal(null);
          expect(saved().bridgeEnabled).to.equal(false);
        }
      });

      it("counts the devices of the listener it moves or stops, no other", async () => {
        for (const [change, cut] of [[{ nativePort: 9001 }, 4], [{ oscPort: 9000 }, 3], [{ native: false }, 4], [{ osc: false }, 3]] as const) {
          const what = JSON.stringify(change);
          expect(await refusal(configureBridge(bridge({ osc: 3, native: 4 }).ctx, { ...change, confirm: true, confirmedDevices: cut })), what).to.equal(null);
          expect((await refusal(configureBridge(bridge({ osc: 3, native: 4 }).ctx, { ...change, confirm: true, confirmedDevices: cut - 1 })))?.devices, what).to.equal(cut);
        }
        // Discovery holds no connection: what it announces, or it turned off, cuts nobody off.
        for (const change of [{ discovery: false }, { name: "FOH" }, { defaultConsole: "B" as const }]) {
          const question = await refusal(configureBridge(bridge({ osc: 3, native: 4 }, config({ bridgeNative: true, bridgeDiscovery: true, sync: SYNC_B })).ctx, change));
          expect(question?.reasons, JSON.stringify(change)).to.not.be.empty;
          expect(question?.devices, JSON.stringify(change)).to.equal(undefined);
          expect(await refusal(configureBridge(bridge({ osc: 3, native: 4 }, config({ bridgeNative: true, bridgeDiscovery: true, sync: SYNC_B })).ctx, { ...change, confirm: true, confirmedDevices: 0 }))).to.equal(null);
        }
      });

      // A question asked with nobody connected lost its number (0 dropped): the yes then cut off whoever connected meanwhile.
      it("asked with nobody connected: 0, and three tablets connecting before the yes are asked about", async () => {
        const devices = { osc: 0, native: 0 };
        const { ctx, saved, start } = bridge(devices);
        const question = await refusal(configureBridge(ctx, { nativePort: 9001 }));
        expect(question?.devices).to.equal(0);
        expect(question?.message).to.include("send confirmedDevices: 0");
        devices.native = 3;
        const again = await refusal(configureBridge(ctx, { nativePort: 9001, confirm: true, confirmedDevices: 0 }));
        expect(again?.devices).to.equal(3);
        expect(again?.reasons).to.include("3 connected devices more than when this was confirmed");
        // A tool's caller reads the message alone.
        expect(again?.message).to.include("3 connected devices are cut off: send confirmedDevices: 3");
        expect(saved(), "nothing saved").to.equal(start);
        expect(await refusal(configureBridge(ctx, { nativePort: 9001, confirm: true, confirmedDevices: 3 }))).to.equal(null);
      });

      it("console A's OSC port counts the OSC apps only, its native port the tablets only, its host both", () => {
        for (const [patch, cut] of [[{ oscPort: 2224 }, 3], [{ meterTcpPort: 2300 }, 4], [{ host: "10.0.0.9" }, 7]] as const) {
          const at = sources({ connected: () => ({ osc: 3, native: 4 }) });
          const question = thrownBy(() => clearConfigChange({ previous: config({ bridgeNative: true }), patch }, at, { confirm: undefined, refuse: (reasons, _typed, devices) => new WingConfirmRequiredError("question", reasons, devices) }));
          expect((question as WingConfirmRequiredError).devices, JSON.stringify(patch)).to.equal(cut);
        }
      });

      // Review: the larger of the two was said, 2, and a tablet more on console B then went uncounted.
      it("a listener restarting and console B moving at once: each device once, whichever of them cuts it off", () => {
        const onB = profile({ id: "mon", name: "Mon", match: { model: "iPad" }, console: "B" });
        const previous = config({ bridgeNative: true, showMode: false, sync: SYNC_B, bridgeProfiles: [onB] });
        const moved = { ...SYNC_B, peerHost: "10.0.0.7" };
        const at = (onA: number, tabletsOnB: number, appsOnB = 0): ReturnType<typeof sources> =>
          sources({
            connected: () => ({ osc: onA + appsOnB, native: tabletsOnB }),
            identities: () => [
              ...Array.from({ length: onA }, (_, i) => ({ ...tablet(21 + i), listener: "osc" as const })),
              ...Array.from({ length: appsOnB }, (_, i) => ({ ...tablet(31 + i, { model: "iPad" }), listener: "osc" as const })),
              ...Array.from({ length: tabletsOnB }, (_, i) => ({ ...tablet(41 + i, { model: "iPad" }), listener: "native" as const })),
            ],
          });
        const patch = { bridgeOscPort: previous.bridgeOscPort + 1, sync: moved };
        expect(changeAsks({ previous, patch }, at(2, 1)).devices).to.equal(3);
        expect(changeAsks({ previous, patch }, at(2, 1, 1)).devices, "an OSC app on console B, once").to.equal(4);
        expect(changeAsks({ previous, patch: { sync: moved } }, at(2, 1, 1)).devices, "console B alone").to.equal(2);
        expect(changeAsks({ previous, patch: { sync: { ...SYNC_B, peerOscPort: 2300 } } }, at(2, 1, 1)).devices, "its OSC port alone").to.equal(1);
        expect(changeAsks({ previous, patch: { bridgeEnabled: false } }, at(2, 1, 1)).devices, "all of it off").to.equal(4);
        // A tablet that connects on console B before the yes.
        const again = thrownBy(() => clearConfigChange({ previous, patch }, at(2, 2), { confirm: true, confirmedDevices: 3, refuse }));
        expect(statusOf(again)).to.deep.include({ status: 403, code: "more_than_confirmed", showMode: false, devices: 4 });
        expect(() => clearConfigChange({ previous, patch }, at(2, 1), { confirm: true, confirmedDevices: 3, refuse })).to.not.throw();
      });

      it("connected between the check and the save: asked again; with show mode off too, for the devices alone", () => {
        const previous = config({ bridgeNative: true });
        const patch = { bridgeEnabled: false };
        const at = (native: number) => sources({ connected: () => ({ osc: 0, native }) });
        const clearance = clearConfigChange({ previous, patch }, at(1), { confirm: true, confirmedDevices: 1, refuse });
        expect(thrownBy(() => assertConfigChangeAllowed({ previous, next: { ...previous, ...patch } }, at(2), { clearance, patch }))).to.be.instanceOf(WingConfirmRequiredError);
        const off = { ...previous, showMode: false };
        // Review: show mode off, it was cut off without having been counted.
        for (const more of [
          thrownBy(() => clearConfigChange({ previous: off, patch }, at(2), { confirm: true, confirmedDevices: 1, refuse })),
          // What it was told is not compared, show mode off: not said to be either.
          thrownBy(() => clearConfigChange({ previous: off, patch }, at(2), { confirm: true, confirmedDevices: 1, confirmedAsks: [], refuse })),
          thrownBy(() => assertConfigChangeAllowed({ previous: off, next: { ...off, ...patch } }, at(2), { clearance: clearConfigChange({ previous: off, patch }, at(1), { confirm: true, confirmedDevices: 1, refuse }), patch })),
        ]) {
          expect(more).to.be.instanceOf(WingConfirmRequiredError);
          expect((more as Error).message).to.match(/^This change does more than what was confirmed \(to more connected devices\): /).and.not.include("Show mode");
          expect(statusOf(more)).to.deep.include({ status: 403, code: "more_than_confirmed", showMode: false, devices: 2 });
        }
        // Nothing else asks: nobody more, no number said, no confirm, or no device involved.
        for (const how of [{ confirm: true, confirmedDevices: 2 }, { confirm: true }, {}, { confirm: true, confirmedAsks: [] }]) {
          expect(() => clearConfigChange({ previous: off, patch }, at(2), { ...how, refuse }), JSON.stringify(how)).to.not.throw();
        }
        expect(() => clearConfigChange({ previous: off, patch }, at(0), { confirm: true, confirmedDevices: 0, refuse })).to.not.throw();
        expect(() => clearConfigChange({ previous: off, patch: { bridgeName: "Other" } }, at(2), { confirm: true, confirmedDevices: 0, refuse })).to.not.throw();
      });
    });

    it("a MAC that is none is refused, before show mode asks anything; one saved before stays", async () => {
      const stored = profile({ id: "old", name: "Old", match: { mac: "zz" } });
      let saved = config({ bridgeProfiles: [stored] });
      const ctx = {
        getConfig: () => saved,
        updateConfig: async (patch: Partial<WingConfig> | ((now: WingConfig) => Partial<WingConfig>)) => (saved = { ...saved, ...(typeof patch === "function" ? patch(saved) : patch) }),
        bridge: { getStatus: () => ({}), routingGate: () => ({}) },
      } as unknown as WingPluginContext;
      const err = thrownBy(() => void setBridgeProfiles(ctx, "upsert", [profile({ name: "Drums", match: { mac: "d2:e2:2d:b9:f4" } })]));
      expect((err as Error).message).to.include('"Drums": "d2:e2:2d:b9:f4" is not a MAC address');
      await setBridgeProfiles(ctx, "upsert", [{ ...stored, name: "Renamed" }, profile({ match: { mac: "D2-E2-2D-B9-F4-86" } })]);
      expect(saved.bridgeProfiles.map(({ name }) => name)).to.deep.equal(["Renamed", "P"]);
      // The whole-config route's check, and a name's length in words.
      expect(profileMacProblems([stored, profile({ match: { mac: "zz" } })], [stored]).map(({ field }) => field)).to.deep.equal(["bridgeProfiles.1.match.mac"]);
      expect(BridgeProfileSchema.safeParse({ ...stored, name: "x".repeat(41) }).error?.issues[0]?.message).to.equal("at most 40 characters");
    });
  });
});
