// Show mode's gate on bridgeAllowedOrigins: emptied, or shortened under a device connected from an origin it
// lists, it was saved without a word, and the app refused at its next connection.

import { expect } from "chai";
import { bridgeConfigDefaults, type WingConfig } from "../../../src/plugins/wing/wing-config.js";
import { WingConfirmRequiredError } from "../../../src/plugins/wing/wing-errors.js";
import {
  assertConfigChangeAllowed,
  changeAsks,
  clearConfigChange,
  WingBridgeOriginsShowModeGateError,
  type ConfigGateSources,
} from "../../../src/plugins/wing/wing-show-mode.js";

const IPAD = "https://ipad.local";
const DESK = "http://desk:8080";
const config = (over: Partial<WingConfig> = {}): WingConfig => ({
  host: "10.0.0.1", oscPort: 2223, discoveryPort: 2222, meterTcpPort: 2222, meterUdpPort: 14135,
  warmCacheOnConnect: false, oscMirrorEnabled: false, oscMirrorHost: "", oscMirrorPort: 0,
  showMode: true, boxMap: {}, ...bridgeConfigDefaults(), bridgeEnabled: true, bridgeNative: true, bridgeAllowedOrigins: [IPAD, DESK], ...over,
});
const sources = (...origins: string[]): ConfigGateSources => ({ bridgeRouting: () => ({ origins: () => origins }) });
const refuse = (texts: string[]): WingConfirmRequiredError => new WingConfirmRequiredError(texts.join("; "), texts);
function thrownBy(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  return null;
}

const TAIL = "an app that opens from there will be refused when it reconnects";
const emptied = (names: string): string => `no web page's address will be allowed on the native bridge any more (${names}): ${TAIL}`;

describe("show mode's web origins gate (bridgeAllowedOrigins)", () => {
  const CASES: { what: string; was?: Partial<WingConfig>; next: Partial<WingConfig>; connected?: string[]; reasons: string[] }[] = [
    { what: "emptied, nobody connected", next: { bridgeAllowedOrigins: [] }, reasons: [emptied(`${IPAD}, ${DESK}`)] },
    { what: "emptied, two connected from one", next: { bridgeAllowedOrigins: [] }, connected: ["https://iPad.local:443", IPAD], reasons: [`${emptied(`${IPAD}, ${DESK}`)} (2 connected apps now)`] },
    { what: "shortened, nobody connected from it", next: { bridgeAllowedOrigins: [IPAD] }, connected: [IPAD, "http://localhost", "file://"], reasons: [] },
    { what: "shortened under one", next: { bridgeAllowedOrigins: [DESK] }, connected: [IPAD], reasons: [`${IPAD} will no longer be allowed on the native bridge: ${TAIL} (1 connected app now)`] },
    { what: "replaced under one", next: { bridgeAllowedOrigins: ["https://other"] }, connected: [DESK], reasons: [`${DESK} will no longer be allowed on the native bridge: ${TAIL} (1 connected app now)`] },
    { what: "null, a sandboxed page's", was: { bridgeAllowedOrigins: ["null"] }, next: { bridgeAllowedOrigins: [DESK] }, connected: ["null"], reasons: [`null will no longer be allowed on the native bridge: ${TAIL} (1 connected app now)`] },
    { what: "written another way", next: { bridgeAllowedOrigins: ["HTTPS://ipad.local:443/", DESK] }, connected: [IPAD], reasons: [] },
    { what: "emptied of WING-Q's own, let in anyway", was: { bridgeAllowedOrigins: ["http://localhost"] }, next: { bridgeAllowedOrigins: [] }, connected: ["http://localhost"], reasons: [] },
    { what: "one connected from an origin already gone", was: { bridgeAllowedOrigins: [DESK] }, next: { bridgeAllowedOrigins: ["https://other"] }, connected: [IPAD], reasons: [] },
    { what: "added", next: { bridgeAllowedOrigins: [IPAD, DESK, "https://other"] }, connected: [IPAD], reasons: [] },
    { what: "native apps not served", was: { bridgeNative: false }, next: { bridgeAllowedOrigins: [] }, reasons: [] },
    { what: "the bridge off", was: { bridgeEnabled: false }, next: { bridgeAllowedOrigins: [] }, reasons: [] },
  ];
  for (const { what, was, next, connected = [], reasons } of CASES) {
    it(what, () => {
      const previous = config(was);
      expect(changeAsks({ previous, patch: next }, sources(...connected)).reasons).to.deep.equal(reasons);
      const change = { previous, next: { ...previous, ...next } };
      const err = thrownBy(() => assertConfigChangeAllowed(change, sources(...connected)));
      if (reasons.length === 0) {
        expect(err).to.equal(null);
      } else {
        expect(err).to.be.instanceOf(WingBridgeOriginsShowModeGateError);
        expect((err as WingBridgeOriginsShowModeGateError).reasons).to.deep.equal(reasons);
      }
      const off = { previous: { ...previous, showMode: false }, next: { ...change.next, showMode: false } };
      expect(() => assertConfigChangeAllowed(off, sources(...connected)), "show mode off").to.not.throw();
    });
  }

  it("a yes is to the origins and the devices it was told: more of either is asked again", () => {
    const previous = config();
    const patch = { bridgeAllowedOrigins: [] };
    const { told } = changeAsks({ previous, patch }, sources(IPAD));
    const clear = (from: WingConfig, ...origins: string[]): unknown => thrownBy(() => clearConfigChange({ previous: from, patch }, sources(...origins), { confirm: true, confirmedAsks: told, refuse }));
    expect(clear(previous, IPAD)).to.equal(null);
    expect(clear(previous)).to.equal(null);
    expect(clear(previous, IPAD, DESK)).to.be.instanceOf(WingConfirmRequiredError);
    expect(clear(config({ bridgeAllowedOrigins: [IPAD, DESK, "https://other"] }), IPAD)).to.be.instanceOf(WingConfirmRequiredError);
  });

  it("one connected between the check and the save: asked", () => {
    const previous = config();
    const patch = { bridgeAllowedOrigins: [DESK] };
    const clearance = clearConfigChange({ previous, patch }, sources(), { confirm: undefined, refuse });
    expect(thrownBy(() => assertConfigChangeAllowed({ previous, next: { ...previous, ...patch } }, sources(IPAD), { clearance, patch }))).to.be.instanceOf(WingConfirmRequiredError);
  });
});
