// The Config tab's help texts: none says a feature that ships is "not available" or "not used yet".

import { expect } from "chai";

type JsonSchemaFieldHints = Record<string, { label?: string; help?: string } | undefined>;
import { loadDashboard } from "./render-dashboard.js";

describe("Config tab hints", () => {
  it("say nothing stale about the bridge's native apps and discovery", async () => {
    const { CONFIG_HINTS } = await loadDashboard<{ CONFIG_HINTS: JsonSchemaFieldHints }>("pages/WingPage.js");
    for (const [field, hint] of Object.entries(CONFIG_HINTS)) {
      expect(`${hint?.label ?? ""} ${hint?.help ?? ""}`, field).to.not.match(/not (available|used) yet/i);
    }
    expect(CONFIG_HINTS.bridgeNativePort?.help).to.match(/2222/);
  });
});
