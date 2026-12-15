// The Sync now dialog sends confirm: true with every apply, so show mode never stops it: it must say
// so while show mode is on, and say nothing about it otherwise.

import { expect } from "chai";
import { loadDashboard, renderDashboard } from "./render-dashboard.js";

describe("SyncPreviewDialog and show mode", () => {
  let SyncPreviewDialog: unknown;

  before(async () => {
    ({ SyncPreviewDialog } = await loadDashboard<{ SyncPreviewDialog: unknown }>("pages/SyncPreviewDialog.js"));
  });

  const render = (showMode: boolean | undefined) =>
    renderDashboard(SyncPreviewDialog, { request: {}, onClose: () => undefined }, showMode === undefined ? [] : [[["plugin-config", "wing"], { config: { showMode }, schema: {} }]]);

  it("says show mode is on and that Apply is the confirmation", async () => {
    const html = await render(true);
    expect(html).to.include("Show mode is on.");
    expect(html).to.include("Apply is your confirmation");
  });

  it("says nothing of show mode when it is off or not loaded yet", async () => {
    expect(await render(false)).to.not.include("Show mode");
    expect(await render(undefined)).to.not.include("Show mode");
  });
});
