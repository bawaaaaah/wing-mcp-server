import { expect } from "chai";
import { WING_TAB_IDS, WING_TAB_LABELS, WING_TABS, canonicalWingSearch, isWingTab, wingTabFromAddress, wingTabRedirect } from "../../web/src/pages/wing-tabs.js";
import { loadDashboard, renderDashboard } from "./render-dashboard.js";

describe("wing tab addresses", () => {
  it("sends /wing/<tab> to the query form for every tab but the default one", () => {
    for (const id of WING_TAB_IDS) {
      expect(wingTabRedirect(id)).to.equal(id === "mixer" ? "/wing" : `/wing?tab=${id}`);
    }
  });

  it("sends an unknown or missing tab to the page itself", () => {
    expect(wingTabRedirect("nope")).to.equal("/wing");
    expect(wingTabRedirect("//evil.com"), "/wing/%2F%2Fevil.com: an unknown tab, never an address elsewhere").to.equal("/wing");
    expect(wingTabRedirect("sync&x=1")).to.equal("/wing");
    expect(wingTabRedirect(undefined)).to.equal("/wing");
    expect(isWingTab("constructor")).to.equal(false);
    expect(wingTabFromAddress("constructor")).to.equal(null);
    expect(wingTabFromAddress("__proto__")).to.equal(null);
  });

  it("reads a tab in any case: /wing/Sync is the sync tab", () => {
    expect(wingTabRedirect("Sync")).to.equal("/wing?tab=sync");
    expect(wingTabRedirect("AUTOEQ")).to.equal("/wing?tab=autoeq");
    expect(wingTabFromAddress("Bridge")).to.equal("bridge");
  });

  it("keeps the rest of the query string through the redirect", () => {
    expect(wingTabRedirect("mixer", "?section=eq&strip=ch3")).to.equal("/wing?section=eq&strip=ch3");
    expect(wingTabRedirect("sync", "?x=1")).to.equal("/wing?x=1&tab=sync");
    // the path's tab wins over a ?tab= the address also carries
    expect(wingTabRedirect("sync", "?tab=bridge")).to.equal("/wing?tab=sync");
    expect(wingTabRedirect("nope", "?tab=bridge&x=1")).to.equal("/wing?x=1");
  });

  it("writes ?tab= as the page does: lower case, left out for the mixer or a tab that is no tab", () => {
    expect(canonicalWingSearch("")).to.equal("");
    expect(canonicalWingSearch("?tab=sync")).to.equal("?tab=sync");
    expect(canonicalWingSearch("?tab=Sync")).to.equal("?tab=sync");
    expect(canonicalWingSearch("?tab=nope&section=eq")).to.equal("?section=eq");
    expect(canonicalWingSearch("?tab=mixer")).to.equal("");
    // already canonical: unchanged, so the page does not rewrite its own address in a loop
    for (const search of ["?tab=sync&x=1", "?section=eq&strip=ch3"]) {
      expect(canonicalWingSearch(search)).to.equal(search);
    }
  });

  it("keeps the tab ids and their labels in one list, in display order", () => {
    expect(WING_TAB_IDS[0]).to.equal("mixer");
    expect(WING_TABS.map(([id]) => id)).to.deep.equal([...WING_TAB_IDS]);
    expect(WING_TABS.map(([, label]) => label)).to.deep.equal(WING_TAB_IDS.map((id) => WING_TAB_LABELS[id]));
    expect(WING_TAB_LABELS.autoeq).to.equal("Auto EQ");
  });
});

describe("page titles", () => {
  let pageTitle: (pathname: string, search?: string) => string;

  before(async () => {
    ({ pageTitle } = await loadDashboard<{ pageTitle: typeof pageTitle }>("components/Layout.js"));
  });

  it("names the page with or without a trailing slash", () => {
    expect(pageTitle("/wing")).to.equal("Mixer · Wing · Wing MCP");
    expect(pageTitle("/wing/")).to.equal("Mixer · Wing · Wing MCP");
    expect(pageTitle("/")).to.equal("Overview · Wing MCP");
    expect(pageTitle("/nope")).to.equal("Page not found · Wing MCP");
    expect(pageTitle("/wing/sync/extra")).to.equal("Page not found · Wing MCP");
  });

  it("names the Wing tab shown too", () => {
    expect(pageTitle("/wing", "?tab=sync")).to.equal("Sync · Wing · Wing MCP");
    expect(pageTitle("/wing", "?tab=Bridge&x=1")).to.equal("Bridge · Wing · Wing MCP");
    expect(pageTitle("/wing", ""), "the mixer, the default tab").to.equal("Mixer · Wing · Wing MCP");
    expect(pageTitle("/wing", "?tab=nope")).to.equal("Mixer · Wing · Wing MCP");
    // /wing/sync redirects to /wing?tab=sync: the Wing page's title meanwhile, not "not found".
    expect(pageTitle("/wing/sync")).to.equal("Wing · Wing MCP");
    expect(pageTitle("/tools", "?tab=sync")).to.equal("Tools · Wing MCP");
  });

  it("the 404 page has a level-1 heading", async () => {
    const { NotFound } = await loadDashboard<{ NotFound: unknown }>("App.js");
    const html = await renderDashboard(NotFound, {});
    expect(html).to.match(/<h1[^>]*>Page not found<\/h1>/);
  });
});
