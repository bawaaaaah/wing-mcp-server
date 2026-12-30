import { expect } from "chai";
import { WingBridge, bridgeSettingsFromConfig } from "../../../src/plugins/wing/wing-bridge.js";
import { WingConfigSchema } from "../../../src/plugins/wing/wing-config.js";
import { WingStateCache } from "../../../src/plugins/wing/wing-state-cache.js";

/** The bridge's status warnings for a config (the bridge left off: nothing listens). */
async function warningsFor(config: Record<string, unknown>): Promise<string[]> {
  const bridge = new WingBridge(new WingStateCache());
  try {
    await bridge.configure(bridgeSettingsFromConfig(WingConfigSchema.parse({ host: "10.0.0.1", ...config })));
    return bridge.getStatus().warnings;
  } finally {
    await bridge.close();
  }
}

const musician = {
  id: "mus",
  name: "Musician",
  match: { ip: "10.0.0.21" },
  mode: "allow",
  scope: "mix",
  allow: { ch: [], aux: [], bus: [3], main: [], mtx: [], dca: [] },
  applyGlobal: false,
};
const FAILS_OPEN = /"Musician" only let their devices change what they list, but nothing is safe for the other devices/;

describe("bridge status warnings: allow profiles next to an open global policy", () => {
  it("warns when an allow profile coexists with no global safe (unrecognised devices may change everything)", async () => {
    const warnings = await warningsFor({ bridgeProfiles: [musician] });
    expect(warnings.join("\n")).to.match(FAILS_OPEN);
    expect(warnings.join("\n")).to.match(/the only ones writable, or mark strips safe/).and.not.match(/bridgeSafesMode/);
  });

  it("does not warn once something is restricted globally, or with no allow profile", async () => {
    expect((await warningsFor({ bridgeProfiles: [musician], bridgeSafes: { ch: [1] } })).join("\n")).to.not.match(FAILS_OPEN);
    expect((await warningsFor({ bridgeProfiles: [musician], bridgeSafesMode: "whitelist" })).join("\n")).to.not.match(FAILS_OPEN);
    expect(await warningsFor({ bridgeProfiles: [{ ...musician, mode: "safes", safes: { ch: [2] } }] })).to.deep.equal([]);
    expect(await warningsFor({})).to.deep.equal([]);
  });
});
