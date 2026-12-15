// A button whose label changes while it works ("Apply" / "Applying…") keeps its width: every label
// is laid out, only the shown one is visible and read out.

import { expect } from "chai";
import { loadDashboard, renderDashboard } from "./render-dashboard.js";

describe("StableLabel", () => {
  let StableLabel: unknown;

  before(async () => {
    ({ StableLabel } = await loadDashboard<{ StableLabel: unknown }>("components/StableLabel.js"));
  });

  it("lays out every label and hides all but the one shown", async () => {
    const html = await renderDashboard(StableLabel, { shown: "Applying…", labels: ["Apply", "Applying…"] });
    expect(html).to.equal(
      '<span class="stable-label"><span class="stable-label__item" aria-hidden="true">Apply</span><span class="stable-label__item">Applying…</span></span>',
    );
  });

  it("shows a label that is not in the list too", async () => {
    const html = await renderDashboard(StableLabel, { shown: "Other", labels: ["Apply"] });
    expect(html).to.include('<span class="stable-label__item">Other</span>');
  });
});
