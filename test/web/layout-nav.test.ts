// The header's menu marks the page shown, and nothing on a page that does not exist under it
// (/wing/sync/extra is the app's "Page not found", not the Wing page).

import { expect } from "chai";
import { loadDashboard, renderDashboard } from "./render-dashboard.js";

describe("Layout menu", () => {
  let Layout: unknown;
  before(async () => {
    ({ Layout } = await loadDashboard<{ Layout: unknown }>("components/Layout.js"));
  });

  const active = async (url: string): Promise<string[]> => {
    const html = await renderDashboard(Layout, { children: null }, [], url);
    return [...html.matchAll(/class="layout__nav-link layout__nav-link--active"[^>]*>([^<]+)</g)].map((m) => m[1] ?? "");
  };

  it("marks the page shown, and none under an address that is no page", async () => {
    expect(await active("/wing?tab=sync")).to.deep.equal(["Wing"]);
    expect(await active("/tools")).to.deep.equal(["Tools"]);
    expect(await active("/wing/sync/extra")).to.deep.equal([]);
    expect(await active("/tools/x")).to.deep.equal([]);
  });
});
