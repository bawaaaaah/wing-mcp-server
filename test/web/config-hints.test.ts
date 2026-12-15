// The Config tab's help texts: none says a feature that ships is "not available" or "not used yet".

import { expect } from "chai";

type JsonSchemaFieldHints = Record<string, { label?: string; help?: string } | undefined>;
import { loadDashboard } from "./render-dashboard.js";
import { configDraftAfterChange, configDraftPending, configFormValue } from "../../web/src/pages/config-edits.js";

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
  const saved = { host: "10.0.0.1", showMode: false, bridgeEnabled: true, sync: { enabled: true, peerHost: "10.0.0.2" }, bridgeSafes: { ch: [1] } };

  it("holds only the edited fields, each with its base", () => {
    expect(configDraftAfterChange(null, saved, { ...saved })).to.equal(null);
    const draft = configDraftAfterChange(null, saved, { ...saved, showMode: true });
    expect(draft).to.deep.equal({ fields: { showMode: true }, base: { showMode: false } });
    expect(configDraftPending(draft)).to.equal(true);
    expect(configDraftAfterChange(null, saved, { ...saved, bridgeSafes: { ch: [1, 2] } })?.fields).to.deep.equal({ bridgeSafes: { ch: [1, 2] } });
  });

  it("typed then erased: not dirty", () => {
    const typed = configDraftAfterChange(null, saved, { ...saved, host: "10.0.0.19" });
    expect(configDraftPending(typed)).to.equal(true);
    const erased = configDraftAfterChange(typed, saved, { ...saved, host: "10.0.0.1" });
    expect(erased).to.equal(null);
    expect(configDraftPending(erased)).to.equal(false);
    // Erased after the tab was left and opened again: the form remounted on the draft, the base is kept.
    const remounted = configFormValue(saved, typed);
    expect(configDraftAfterChange(typed, remounted, { ...remounted, host: "10.0.0.1" })).to.equal(null);
  });

  it("draft Config + sync turned off elsewhere: Save sends no `sync` of its own", () => {
    // The form mounted on `saved`; the host is edited; Sync is turned off on the Sync tab meanwhile.
    const draft = configDraftAfterChange(null, saved, { ...saved, host: "10.0.0.9" });
    const now = { ...saved, sync: { enabled: false, peerHost: "10.0.0.2" }, bridgeEnabled: false, showMode: true };
    // The form still holds its mount-time snapshot of the other fields when it submits.
    const submitted = configDraftAfterChange(draft, saved, { ...configFormValue(saved, draft) });
    expect(submitted?.fields).to.deep.equal({ host: "10.0.0.9" });
    expect(submitted?.fields).to.not.have.property("sync");
    const body = { ...now, ...submitted?.fields };
    expect(body.sync, "the config as it is now").to.deep.equal({ enabled: false, peerHost: "10.0.0.2" });
    expect(body.bridgeEnabled).to.equal(false);
    expect(body.showMode).to.equal(true);
    // The form shows the change made elsewhere, the edit over it.
    expect(configFormValue(now, draft)).to.deep.equal({ ...now, host: "10.0.0.9" });
  });
});
