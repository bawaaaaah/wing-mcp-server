// The Sync tab rendered from the server's own sync status (no DOM, no effects; see render-dashboard.ts).

import { expect } from "chai";
import { defaultSyncConfig, WingSyncConfigSchema, type WingSyncConfig } from "../../src/plugins/wing/wing-config.js";
import { WingSyncEngine } from "../../src/plugins/wing/wing-sync.js";
import { loadDashboard, renderDashboard } from "./render-dashboard.js";

interface Holder {
  edits: WingSyncConfig | null;
  setEdits: () => void;
  editsFrom: WingSyncConfig | null;
  setEditsFrom: () => void;
}

describe("Sync tab: the edits it is handed", () => {
  let WingSyncTab: unknown;

  before(async () => {
    ({ WingSyncTab } = await loadDashboard<{ WingSyncTab: unknown }>("pages/WingSyncTab.js"));
  });

  it("shows the edits the Wing page holds (kept across a tab switch), not the saved settings", async () => {
    const saved = WingSyncConfigSchema.parse({ peerHost: "10.0.0.2" });
    const engine = new WingSyncEngine();
    engine.configure(saved);
    const overview = { config: saved, status: await engine.status() };
    const held: Holder = { edits: { ...defaultSyncConfig(), peerHost: "10.0.0.77" }, setEdits: () => undefined, editsFrom: saved, setEditsFrom: () => undefined };
    const html = await renderDashboard(WingSyncTab, { held }, [[["wing-sync"], overview]]);
    expect(html).to.include('value="10.0.0.77"');
    expect(html).to.not.include('value="10.0.0.2"');
  });
});
