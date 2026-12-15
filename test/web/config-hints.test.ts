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

describe("Config tab draft", () => {
  it("is pending only while the edits differ from the saved config", async () => {
    const { configDraftPending } = await loadDashboard<{ configDraftPending: (draft: Record<string, unknown> | null, saved: unknown) => boolean }>("pages/WingPage.js");
    const saved = { host: "10.0.0.1", showMode: false, bridgeSafes: { ch: [1] } };
    expect(configDraftPending(null, saved)).to.equal(false);
    expect(configDraftPending({ ...saved }, saved)).to.equal(false);
    expect(configDraftPending({ ...saved, showMode: true }, saved), "a toggle").to.equal(true);
    expect(configDraftPending({ ...saved, bridgeSafes: { ch: [1, 2] } }, saved)).to.equal(true);
    expect(configDraftPending({ ...saved, showMode: true }, undefined), "saved config not loaded").to.equal(false);
  });
});
