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

  it("marks the tabs holding a draft, and only them, saying it in words to a screen reader", () => {
    expect(wingTabsShown(new Set())).to.deep.equal(WING_TABS);
    const shown = wingTabsShown(new Set(["sync"]));
    expect(shown.find(([id]) => id === "sync")).to.deep.equal(["sync", `Sync${UNSAVED_MARK}`, "Sync, unsaved changes"]);
    expect(shown.filter(([id]) => id !== "sync")).to.deep.equal(WING_TABS.filter(([id]) => id !== "sync"));
    const both = wingTabsShown(new Set(["sync", "config"]));
    expect(both.find(([id]) => id === "config")).to.deep.equal(["config", `Config${UNSAVED_MARK}`, "Config, unsaved changes"]);
  });

  it("names the marked tab in words in the strip (aria-label)", async () => {
    const { TabList } = await loadDashboard<{ TabList: unknown }>("components/TabList.js");
    const html = await renderDashboard(TabList, { tabs: wingTabsShown(new Set(["sync"])), value: "mixer", onChange: () => undefined, label: "Wing sections" });
    expect(html).to.match(/aria-label="Sync, unsaved changes"[^>]*>Sync •</);
    expect(html).to.not.match(/aria-label="Mixer/);
  });

  it("offers Stay and Leave in the leave dialog", async () => {
    const { LEAVE_DIALOG_LABELS } = await loadDashboard<{ LEAVE_DIALOG_LABELS: object }>("components/LeaveGuard.js");
    expect(LEAVE_DIALOG_LABELS).to.deep.equal({ confirmLabel: "Leave", cancelLabel: "Stay" });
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
