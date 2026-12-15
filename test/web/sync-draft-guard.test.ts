// The Sync tab's unsaved settings, held by the Wing page: whether a draft is pending, the tab's mark
// while it is, and which navigations the page asks about (another page, not another tab).

import { expect } from "chai";
import { defaultSyncConfig } from "../../src/plugins/wing/wing-config.js";
import type { WingSyncConfig } from "../../web/src/api/sync-types.js";
import { syncDraftPending } from "../../web/src/pages/sync-actions.js";
import { UNSAVED_MARK, WING_TABS, wingTabsShown } from "../../web/src/pages/wing-tabs.js";
import { loadDashboard, renderDashboard } from "./render-dashboard.js";

const saved = { ...defaultSyncConfig(), peerHost: "10.0.0.2" } as WingSyncConfig;

describe("Sync draft held by the Wing page", () => {
  it("is pending only while the edits differ from the saved settings (enabled aside)", () => {
    expect(syncDraftPending(null, saved, null)).to.equal(false);
    expect(syncDraftPending({ ...saved }, saved, saved)).to.equal(false);
    expect(syncDraftPending({ ...saved, enabled: !saved.enabled }, saved, saved), "the Live switch is not a draft").to.equal(false);
    expect(syncDraftPending({ ...saved, peerHost: "10.0.0.3" }, saved, saved)).to.equal(true);
    // Saved settings not in the cache (the page never fetched them): judged on what the edits started from.
    expect(syncDraftPending({ ...saved, peerHost: "10.0.0.3" }, undefined, saved)).to.equal(true);
    expect(syncDraftPending({ ...saved }, undefined, saved)).to.equal(false);
    expect(syncDraftPending({ ...saved }, undefined, null)).to.equal(true);
  });

  it("marks the Sync tab while a draft is pending, and only it", () => {
    expect(wingTabsShown(false)).to.deep.equal(WING_TABS);
    const shown = wingTabsShown(true);
    expect(shown.find(([id]) => id === "sync")?.[1]).to.equal(`Sync${UNSAVED_MARK}`);
    expect(shown.filter(([id]) => id !== "sync")).to.deep.equal(WING_TABS.filter(([id]) => id !== "sync"));
  });

  it("asks before leaving the page, not before another tab of it", async () => {
    const { leavesPage } = await loadDashboard<{ leavesPage: (a: { pathname: string }, b: { pathname: string }) => boolean }>("components/LeaveGuard.js");
    expect(leavesPage({ pathname: "/wing" }, { pathname: "/" })).to.equal(true);
    expect(leavesPage({ pathname: "/wing" }, { pathname: "/tools" })).to.equal(true);
    expect(leavesPage({ pathname: "/wing" }, { pathname: "/wing" }), "?tab= changes").to.equal(false);
  });

  it("renders the Wing page outside a data router (the guard then does nothing)", async () => {
    const { WingPage } = await loadDashboard<{ WingPage: unknown }>("pages/WingPage.js");
    const html = await renderDashboard(WingPage, {}, [], "/wing?tab=sync");
    expect(html).to.include(">Sync<");
  });
});
