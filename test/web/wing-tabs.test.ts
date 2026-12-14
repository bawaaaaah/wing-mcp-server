import { expect } from "chai";
import { WING_TAB_IDS, isWingTab, wingTabRedirect } from "../../web/src/pages/wing-tabs.js";

describe("wing tab addresses", () => {
  it("sends /wing/<tab> to the query form for every tab", () => {
    for (const id of WING_TAB_IDS) expect(wingTabRedirect(id)).to.equal(`/wing?tab=${id}`);
  });

  it("sends an unknown or missing tab to the page itself", () => {
    expect(wingTabRedirect("nope")).to.equal("/wing");
    expect(wingTabRedirect("Sync")).to.equal("/wing");
    expect(wingTabRedirect("sync&x=1")).to.equal("/wing");
    expect(wingTabRedirect(undefined)).to.equal("/wing");
    expect(isWingTab("constructor")).to.equal(false);
  });
});
