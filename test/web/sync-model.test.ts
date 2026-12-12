import { expect } from "chai";
import type { WingSyncConfig, WingSyncStripStatus } from "../../web/src/api/sync-types.js";
import {
  addStrip,
  applyDirection,
  compareTotals,
  directionArrow,
  edgeArrow,
  formatDiffValue,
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
});
