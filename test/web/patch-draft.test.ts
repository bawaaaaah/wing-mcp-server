// The Patch tab's draft, held outside the tab: the Wing page marks the tab and asks before leaving
// while one is pending, the tab shown or not.

import { expect } from "chai";
import { discardPatchDraft, patchDraft, patchDraftPending, setPatchDraft, subscribePatchDraft } from "../../web/src/pages/patch-draft.js";
import { UNSAVED_MARK, wingTabsShown } from "../../web/src/pages/wing-tabs.js";
import { loadDashboard, renderDashboard } from "./render-dashboard.js";

describe("Patch draft held for the Wing page", () => {
  afterEach(() => discardPatchDraft());

  it("is pending while the tab leaves rows that differ from the saved map, and tells the page", () => {
    let told = 0;
    const unsubscribe = subscribePatchDraft(() => void (told += 1));
    try {
      expect(patchDraftPending()).to.equal(false);
      setPatchDraft([{ id: "a" }]);
      expect(patchDraftPending()).to.equal(true);
      expect(patchDraft<{ id: string }[]>()).to.deep.equal([{ id: "a" }]);
      setPatchDraft([{ id: "b" }]);
      expect(told, "told when it starts, not on every edit").to.equal(1);
      discardPatchDraft();
      expect(patchDraftPending()).to.equal(false);
      expect(told).to.equal(2);
    } finally {
      unsubscribe();
    }
  });

  it("marks the Patch tab in the strip of the Wing page, on another tab too", async () => {
    expect(wingTabsShown(new Set(["patch"])).find(([id]) => id === "patch")).to.deep.equal(["patch", `Patch${UNSAVED_MARK}`, "Patch, unsaved changes"]);
    // Through the dashboard's own module instance (the page's), not this test's.
    const draft = await loadDashboard<{ setPatchDraft: (rows: unknown) => void }>("pages/patch-draft.js");
    draft.setPatchDraft([{ id: "a" }]);
    const { WingPage } = await loadDashboard<{ WingPage: unknown }>("pages/WingPage.js");
    const html = await renderDashboard(WingPage, {}, [], "/wing?tab=sync");
    expect(html).to.match(/aria-label="Patch, unsaved changes"[^>]*>Patch •</);
    draft.setPatchDraft(null);
  });
});
