import { expect } from "chai";
import { WingBridge, bridgeSettingsFromConfig } from "../../../src/plugins/wing/wing-bridge.js";
import { WingConfigSchema } from "../../../src/plugins/wing/wing-config.js";
import { tidyWarning } from "../../../web/src/pages/bridge-tables.js";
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
const FAILS_OPEN = /"Musician" only lets its devices change what it lists, but nothing is safe for the other devices/;

describe("bridge status warnings: allow profiles next to an open global policy", () => {
  it("warns when an allow profile coexists with no global safe (unrecognised devices may change everything)", async () => {
    const warnings = await warningsFor({ bridgeProfiles: [musician] });
    expect(warnings.join("\n")).to.match(FAILS_OPEN);
    expect(warnings.join("\n")).to.match(/the only ones writable, or mark strips safe/).and.not.match(/bridgeSafesMode/);
  });

  // Review of dc1689b: "profile X only let their devices…", put right by the page alone, not for an MCP client.
  it("speaks of one profile in the singular, of several in the plural, to its last words; the page only capitalises it", async () => {
    const [one] = await warningsFor({ bridgeProfiles: [musician] });
    expect(one).to.match(/^profile "Musician" only lets its devices change what it lists, .*: a device the profile does not recognise \(.* and key the profile on IP and MAC\.$/);
    const [two] = await warningsFor({ bridgeProfiles: [musician, { ...musician, id: "keys", name: "Keys", match: { ip: "10.0.0.22" } }] });
    expect(two).to.match(/^profiles "Musician", "Keys" only let their devices change what they list, .*: a device none of them recognises \(.* and key the profiles on IP and MAC\.$/);
    for (const said of [one, two]) {
      expect(tidyWarning(said!)).to.equal(`P${said!.slice(1)}`);
    }
  });

  it("does not warn once something is restricted globally, or with no allow profile", async () => {
    expect((await warningsFor({ bridgeProfiles: [musician], bridgeSafes: { ch: [1] } })).join("\n")).to.not.match(FAILS_OPEN);
    expect((await warningsFor({ bridgeProfiles: [musician], bridgeSafesMode: "whitelist" })).join("\n")).to.not.match(FAILS_OPEN);
    expect(await warningsFor({ bridgeProfiles: [{ ...musician, mode: "safes", safes: { ch: [2] } }] })).to.deep.equal([]);
    expect(await warningsFor({})).to.deep.equal([]);
  });
});
