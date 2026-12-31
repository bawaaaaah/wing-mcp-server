// The Config tab's help texts: none says a feature that ships is "not available" or "not used yet".

import { expect } from "chai";

type JsonSchemaFieldHints = Record<string, { label?: string; help?: string } | undefined>;
import { WingBridge } from "../../src/plugins/wing/wing-bridge.js";
import { WingConfigSchema, wingConfigJsonSchema } from "../../src/plugins/wing/wing-config.js";
import { WingStateCache } from "../../src/plugins/wing/wing-state-cache.js";
import { loadDashboard, renderDashboard } from "./render-dashboard.js";

describe("Config tab hints", () => {
  it("say nothing stale about the bridge's native apps and discovery", async () => {
    const { CONFIG_HINTS } = await loadDashboard<{ CONFIG_HINTS: JsonSchemaFieldHints }>("pages/WingPage.js");
    for (const [field, hint] of Object.entries(CONFIG_HINTS)) {
      expect(`${hint?.label ?? ""} ${hint?.help ?? ""}`, field).to.not.match(/not (available|used) yet/i);
    }
    expect(CONFIG_HINTS.bridgeNativePort?.help).to.match(/2222/);
  });

  // UI review: "Bridge safes mode: blacklist / whitelist", "scope: mix / full", "Bridge table…", where the
  // Bridge tab says it in words.
  it("the marked strips' settings are in the Bridge tab's words, every value of each", async () => {
    const [{ CONFIG_HINTS }, { WingBridgeTab }, { JsonSchemaForm }] = await Promise.all([
      loadDashboard<{ CONFIG_HINTS: JsonSchemaFieldHints }>("pages/WingPage.js"),
      loadDashboard<{ WingBridgeTab: unknown }>("pages/WingBridgeTab.js"),
      loadDashboard<{ JsonSchemaForm: unknown }>("components/JsonSchemaForm.js"),
    ]);
    const config = WingConfigSchema.parse({ host: "10.0.0.1", bridgeEnabled: true });
    const options = (html: string, value: string): string[] => [...html.matchAll(new RegExp(`<option value="${value}"[^>]*>([^<]*)</option>`, "g"))].map((m) => m[1] ?? "");
    const form = await renderDashboard(JsonSchemaForm, { schema: wingConfigJsonSchema(), value: config, hints: CONFIG_HINTS, onSubmit: () => undefined }, []);
    const bridge = new WingBridge(new WingStateCache()).getStatus();
    const tab = await renderDashboard(WingBridgeTab, {}, [[["wing-bridge"], { ...bridge, enabled: true, safesMode: "whitelist" }]]);
    for (const value of ["blacklist", "whitelist", "mix", "full"]) {
      expect(options(form, value), value).to.have.length(1).and.deep.equal(options(tab, value));
    }
    expect(form).to.include("Devices no profile matches").and.not.match(/>(?:blacklist|whitelist|mix|full)<|Bridge table|Bridge safes/);
  });

  it("what the only strips writable give is said under the choice, for the one selected, in both tabs", async () => {
    const [{ CONFIG_HINTS }, { WingBridgeTab }, { JsonSchemaForm }] = await Promise.all([
      loadDashboard<{ CONFIG_HINTS: JsonSchemaFieldHints }>("pages/WingPage.js"),
      loadDashboard<{ WingBridgeTab: unknown }>("pages/WingBridgeTab.js"),
      loadDashboard<{ JsonSchemaForm: unknown }>("components/JsonSchemaForm.js"),
    ]);
    const bridge = new WingBridge(new WingStateCache()).getStatus();
    const SAYS = { mix: /A channel, aux or DCA: fader, mute and pan only\./, full: /All of the strip: EQ, dynamics/ };
    for (const scope of ["mix", "full"] as const) {
      const config = WingConfigSchema.parse({ host: "10.0.0.1", bridgeEnabled: true, bridgeSafesScope: scope });
      const form = await renderDashboard(JsonSchemaForm, { schema: wingConfigJsonSchema(), value: config, hints: CONFIG_HINTS, onSubmit: () => undefined }, []);
      const tab = await renderDashboard(WingBridgeTab, {}, [[["wing-bridge"], { ...bridge, enabled: true, safesMode: "whitelist", safesScope: scope }]]);
      for (const html of [form, tab]) {
        expect(html, scope).to.match(SAYS[scope]).and.not.match(SAYS[scope === "mix" ? "full" : "mix"]);
        // Review: said of "Everything" alone, where it reads as something the other one gives.
        expect(html, scope).to.match(/Which FX is inserted, and the FX.s model, stay the engineer.s\./);
      }
    }
  });
});
