// The strip icons' names: the dashboard's list (ParamPanel.tsx) and the MCP server's
// (wing-param-catalog.ts) are kept by hand in two packages; they must match, and be in English like
// the rest of the UI and of the tool docs.

import { expect } from "chai";
import { WING_ICON_CATEGORIES } from "../../src/plugins/wing/wing-param-catalog.js";
import { loadDashboard } from "./render-dashboard.js";

type Categories = readonly { label: string; min: number; max: number; names: readonly string[] }[];

describe("strip icon names", () => {
  let dashboard: Categories;

  before(async () => {
    ({ ICON_CATEGORIES: dashboard } = await loadDashboard<{ ICON_CATEGORIES: Categories }>("components/ParamPanel.js"));
  });

  it("are the same in the dashboard and in the MCP server's catalog", () => {
    expect(JSON.parse(JSON.stringify(dashboard))).to.deep.equal(JSON.parse(JSON.stringify(WING_ICON_CATEGORIES)));
  });

  it("are in English: no French word or accent left from the first transcription", () => {
    const names = WING_ICON_CATEGORIES.flatMap((c) => c.names);
    const french = names.filter((name) => /[àâçéèêëîïôûùüÿœ]|\b(?:Micro|Enceintes?|Guitare|Caisse|Clé|Vide|Casque|Clavier|Ampli|Violon|Batterie)\b/iu.test(name));
    expect(french).to.deep.equal([]);
    for (const c of WING_ICON_CATEGORIES) {
      expect(c.names, c.label).to.have.length(c.max - c.min + 1);
    }
  });
});
