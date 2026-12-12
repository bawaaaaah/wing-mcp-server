import { expect } from "chai";
import type { WingSyncConfig, WingSyncStripStatus } from "../../web/src/api/sync-types.js";
import {
  activeStripCount,
  addStrip,
  applyDirection,
  compareTotals,
  directionArrow,
  edgeArrow,
  formatDiffValue,
  parseOptionalIndex,
  parseWhole,
  pruneSelection,
  riskySyncChanges,
  showNum,
  removeStrips,
  syncBadge,
  toggleScope,
  updateStrip,
  validateSyncConfig,
} from "../../web/src/pages/sync-model.js";

const CONFIG: WingSyncConfig = {
  enabled: true,
  peerHost: "192.168.1.51",
  peerOscPort: 2223,
  master: "A",
  direction: "toSlave",
  scopes: ["eq", "dyn", "gate", "filters"],
  syncAll: false,
  strips: [],
};

describe("Sync tab model", () => {
  it("names directions after the master", () => {
    expect(directionArrow("toSlave", "A")).to.equal("A → B");
    expect(directionArrow("toSlave", "B")).to.equal("B → A");
    expect(directionArrow("toMaster", "A")).to.equal("B → A");
    expect(directionArrow("both", "B")).to.equal("B ⇄ A");
    expect(directionArrow("off", "A")).to.equal("off");
  });

  it("draws a row's arrow in terms of A and B, falling back to the global direction", () => {
    expect(edgeArrow("toSlave", "A", "both")).to.equal("→");
    expect(edgeArrow("toSlave", "B", "both")).to.equal("←");
    expect(edgeArrow("toMaster", "A", "toSlave")).to.equal("←");
    expect(edgeArrow("inherit", "A", "both")).to.equal("⇄");
    expect(edgeArrow("off", "A", "both")).to.equal("·");
  });

  it("toggles scopes in a stable order", () => {
    expect(toggleScope(["gate", "eq"], "dyn")).to.deep.equal(["eq", "dyn", "gate"]);
    expect(toggleScope(["eq", "dyn"], "eq")).to.deep.equal(["dyn"]);
  });

  it("adds, edits and removes strips without touching others", () => {
    let config = addStrip(CONFIG, "ch", 3);
    config = addStrip(config, "aux", 2);
    expect(addStrip(config, "ch", 3)).to.equal(config); // already listed
    expect(addStrip(config, "ch", 41)).to.equal(config); // out of range
    expect(config.strips.map((s) => `${s.kind}${s.a}`)).to.deep.equal(["ch3", "aux2"]);
    config = updateStrip(config, "ch:3", { b: 7, direction: "both" });
    expect(config.strips[0]).to.include({ b: 7, direction: "both" });
    expect(config.strips[1].direction).to.equal("inherit");
    config = applyDirection(config, new Set(["aux:2"]), "off");
    expect(config.strips[1].direction).to.equal("off");
    config = removeStrips(config, new Set(["ch:3"]));
    expect(config.strips).to.have.length(1);
  });

  it("reports what the server would refuse", () => {
    expect(validateSyncConfig(CONFIG)).to.deep.equal([]);
    expect(validateSyncConfig({ ...CONFIG, peerHost: " " })[0]).to.match(/host is required/);
    expect(validateSyncConfig({ ...CONFIG, enabled: false, peerHost: "" })).to.deep.equal([]);
    expect(validateSyncConfig({ ...CONFIG, peerOscPort: 70000 })[0]).to.match(/port/);
    expect(validateSyncConfig({ ...CONFIG, peerOscPort: Number.NaN })[0]).to.match(/port/);
    const clash = addStrip(addStrip(CONFIG, "ch", 1), "ch", 2);
    const mapped = updateStrip(clash, "ch:2", { b: 1 });
    expect(validateSyncConfig(mapped).join(" ")).to.match(/two rows on console B/);
    expect(validateSyncConfig(updateStrip(clash, "ch:1", { b: 9 }))).to.deep.equal([]);
    expect(validateSyncConfig(updateStrip(addStrip(CONFIG, "main", 1), "main:1", { b: 5 }))[0]).to.match(/1 to 4/);
  });

  const row = { kind: "ch", a: 1, direction: "inherit", scopes: "inherit" } as const;
  const stat = (extra: Partial<WingSyncStripStatus>): WingSyncStripStatus => ({
    kind: "ch", a: 1, b: 1, direction: "toSlave", edges: ["A->B"], scopes: ["eq"], origin: "strip", ...extra,
  });

  it("derives the in-sync badge", () => {
    expect(syncBadge({ ...row, direction: "off" }, stat({}), true).text).to.equal("Off");
    expect(syncBadge({ ...row, enabled: false }, stat({}), true).text).to.equal("Off");
    expect(syncBadge(row, stat({}), false).text).to.equal("Sync off");
    expect(syncBadge(row, undefined, true).text).to.equal("Unsaved");
    expect(syncBadge(row, stat({}), true).text).to.equal("Not compared");
    expect(syncBadge(row, stat({ inSync: 10, outOfSync: 0 }), true)).to.deep.equal({ tone: "ok", text: "In sync" });
    expect(syncBadge(row, stat({ inSync: 8, outOfSync: 2 }), true)).to.deep.equal({ tone: "warn", text: "2 differ" });
    expect(syncBadge(row, stat({ error: "timeout" }), true).tone).to.equal("error");
  });

  it("totals a compare, skipping strips that were not compared", () => {
    expect(compareTotals([stat({ inSync: 8, outOfSync: 2 }), stat({ a: 2, inSync: 5, outOfSync: 0 }), stat({ a: 3, error: "x" })])).to.deep.equal({
      inSync: 13, outOfSync: 2, compared: 2,
    });
  });

  it("formats diff values", () => {
    expect(formatDiffValue(null)).to.equal("—");
    expect(formatDiffValue(-3.14159)).to.equal("-3.14");
    expect(formatDiffValue(4)).to.equal("4");
    expect(formatDiffValue("")).to.equal("(empty)");
  });

  it("applying a direction clears a row's disabled flag", () => {
    const off = { ...CONFIG, strips: [{ ...row, enabled: false as const }, { ...row, a: 2 }] };
    const next = applyDirection(off, new Set(["ch:1"]), "toSlave");
    expect(next.strips[0]).to.include({ direction: "toSlave" });
    expect(next.strips[0].enabled).to.equal(undefined);
    expect(next.strips[1]).to.equal(off.strips[1]);
  });

  it("prunes a selection to the rows that still exist", () => {
    const config = addStrip(CONFIG, "ch", 1);
    const kept = new Set(["ch:1"]);
    expect(pruneSelection(kept, config)).to.equal(kept);
    expect([...pruneSelection(new Set(["ch:1", "ch:9"]), config)]).to.deep.equal(["ch:1"]);
  });

  it("parses typed numbers strictly", () => {
    expect(parseWhole("12")).to.equal(12);
    expect(parseWhole(" 7 ")).to.equal(7);
    for (const bad of ["", "1e3", "-1", "1.5", "abc", "0x10"]) expect(parseWhole(bad)).to.be.NaN;
    expect(parseOptionalIndex("")).to.equal(undefined);
    expect(parseOptionalIndex("  ")).to.equal(undefined);
    expect(parseOptionalIndex("5")).to.equal(5);
    expect(parseOptionalIndex("x")).to.be.NaN;
    expect(showNum(Number.NaN)).to.equal("");
    expect(showNum(undefined)).to.equal("");
    expect(showNum(2223)).to.equal("2223");
  });

  it("counts active strips and words risky edits of a live sync", () => {
    const listed = { ...CONFIG, strips: [{ ...row, direction: "off" as const }, { ...row, a: 2 }, { ...row, kind: "bus" as const, a: 1 }] };
    expect(activeStripCount(listed)).to.equal(2);
    expect(activeStripCount({ ...listed, syncAll: true })).to.equal(40 + 8 - 1 + 1);
    expect(riskySyncChanges(CONFIG, CONFIG)).to.deep.equal([]);
    expect(riskySyncChanges({ ...CONFIG, enabled: false }, { ...CONFIG, master: "B" })).to.deep.equal([]);
    expect(riskySyncChanges(CONFIG, { ...CONFIG, enabled: false, master: "B" })).to.deep.equal([]);
    expect(riskySyncChanges(listed, { ...listed, master: "B" })).to.deep.equal(["Console B becomes master: 2 strips will copy B -> A."]);
    expect(riskySyncChanges(CONFIG, { ...CONFIG, direction: "both" })[0]).to.match(/A <-> B/);
    expect(riskySyncChanges(CONFIG, { ...CONFIG, syncAll: true })[0]).to.match(/Sync all turns on.*48 strips/);
    expect(riskySyncChanges(CONFIG, { ...CONFIG, scopes: ["eq"] })[0]).to.match(/EQ/);
    expect(riskySyncChanges(CONFIG, { ...CONFIG, peerHost: "10.0.0.2" })).to.deep.equal([]);
  });
});
