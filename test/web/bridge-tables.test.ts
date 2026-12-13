import { expect } from "chai";
import { tableLabel, twoTables } from "../../web/src/pages/bridge-tables.js";

function side(host: string): { configured: boolean; host: string } {
  return { configured: host !== "", host };
}

const profile = (console?: "A" | "B") => ({ id: "p", console });

describe("bridge tables (two consoles)", () => {
  it("names each table with its console's host, and says when B is not set", () => {
    const status = { consoles: { A: side("10.0.0.1"), B: side("") } };
    expect(tableLabel(status, "A")).to.equal("Table A · 10.0.0.1");
    expect(tableLabel(status, "B")).to.equal("Table B · not set (Sync tab, second console)");
    expect(tableLabel({ consoles: { A: side("10.0.0.1"), B: side("10.0.0.2") } }, "B")).to.equal("Table B · 10.0.0.2");
    // A server that predates two-console routing.
    expect(tableLabel({}, "A")).to.equal("Table A");
  });

  it("shows two tables only once B is set or something is routed to it", () => {
    const consoles = { A: side("10.0.0.1"), B: side("") };
    expect(twoTables({ consoles, defaultConsole: "A", profiles: [profile()] })).to.equal(false);
    expect(twoTables({ consoles, defaultConsole: "B", profiles: [] })).to.equal(true);
    expect(twoTables({ consoles, defaultConsole: "A", profiles: [profile("B")] })).to.equal(true);
    expect(twoTables({ consoles: { ...consoles, B: side("10.0.0.2") }, defaultConsole: "A", profiles: [] })).to.equal(true);
    expect(twoTables({ profiles: [] })).to.equal(false);
  });
});
