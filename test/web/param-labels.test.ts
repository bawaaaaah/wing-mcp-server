// A parameter panel's labels: capitalised words beside "Color" and "Icon", never a bare console key
// for the strip keys every panel shows (an attached source's name and mute).

import { expect } from "chai";
import { loadDashboard } from "./render-dashboard.js";

describe("parameter labels", () => {
  let paramLabel: (key: string) => string;

  before(async () => {
    ({ paramLabel } = await loadDashboard<{ paramLabel: typeof paramLabel }>("components/ParamPanel.js"));
  });

  it("reads an attached source's name and mute as words", () => {
    expect(paramLabel("name")).to.equal("Name");
    expect(paramLabel("mute")).to.equal("Mute");
  });

  it("keeps the labels it had, and an unknown key as itself", () => {
    expect(paramLabel("thr")).to.equal("Threshold");
    expect(paramLabel("2g")).to.equal("Band 2 gain");
    expect(paramLabel("xyz")).to.equal("xyz");
  });
});
