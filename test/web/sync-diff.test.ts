// The Sync now preview in words: it listed the console's own keys and values ("fdr", "-oo", mute "1"),
// under a column called "Key".

import { expect } from "chai";
import { mountPage } from "./mount-dashboard.js";
import { loadDashboard } from "./render-dashboard.js";

describe("the Sync now preview's lines", () => {
  let diffKeyLabel: (key: string) => string;
  let diffValueText: (key: string, value: number | string | null) => string;
  before(async () => {
    ({ diffKeyLabel, diffValueText } = await loadDashboard<{ diffKeyLabel: typeof diffKeyLabel; diffValueText: typeof diffValueText }>("pages/sync-diff.js"));
  });

  it("names a setting as the other pages do, its block first; one not known by its key", () => {
    for (const [key, label] of [
      ["fdr", "Fader"], ["mute", "Mute"], ["pan", "Pan"], ["name", "Name"], ["col", "Color"], ["send.3.lvl", "Send 3: level"], ["send.MX2.on", "Send to matrix 2: on"],
      ["main.1.lvl", "Main 1: level"], ["eq.2g", "EQ band 2 gain"], ["eq.lf", "EQ low freq"], ["eq.on", "EQ on"], ["eq.1q", "EQ band 1 Q"], ["dyn.thr", "Dynamics threshold"],
      ["gate.rel", "Gate release"], ["in.set.trim", "Input trim"], ["flt.lcf", "Filter lcf"], ["xyz", "xyz"],
    ]) {
      expect(diffKeyLabel(key as string), key).to.equal(label);
    }
  });

  it("says a level in dB, its bottom -∞, a switch On or Off, a pan L or R, a colour by its name; the rest as it is", () => {
    for (const [key, value, text] of [
      ["fdr", "-oo", "-∞ dB"], ["fdr", -144, "-∞ dB"], ["send.1.lvl", -3.14159, "-3.1 dB"], ["fdr", null, "—"], ["mute", 1, "On"], ["eq.on", 0, "Off"], ["pan", -20, "L20"],
      ["pan", 0, "C"], ["col", 9, "Red"], ["col", 99, "99"], ["eq.2g", 2.456, "2.46"], ["name", "", "(empty)"], ["name", "Vox", "Vox"], ["send.1.plink", 2, "2"],
    ] as const) {
      expect(diffValueText(key, value), `${key} ${String(value)}`).to.equal(text);
    }
  });

  it("the dialog shows them, the console's own key as the tooltip", async () => {
    const { SyncPreviewDialog } = await loadDashboard<{ SyncPreviewDialog: unknown }>("pages/SyncPreviewDialog.js");
    const report = {
      ok: true, dryRun: true, totalChanged: 2,
      strips: [{ kind: "ch", a: 1, b: 1, edge: "A->B", status: "OK", changed: [{ key: "fdr", current: "-oo", next: -5 }, { key: "mute", current: 1, next: 0 }] }],
    };
    const m = await mountPage(SyncPreviewDialog, { request: {}, onClose: () => undefined }, { answer: (path) => (path.endsWith("/sync/now") ? report : undefined) });
    try {
      await m.act(() => new Promise((resolve) => setTimeout(resolve, 30)));
      const table = m.doc.body.querySelector("table");
      expect(table?.querySelectorAll("tr").map((row) => row.querySelectorAll("th, td").map((cell) => cell.textContent))).to.deep.equal([
        ["Setting", "B now", "B after"],
        ["Fader", "-∞ dB", "-5.0 dB"],
        ["Mute", "On", "Off"],
      ]);
      expect(table?.querySelectorAll("th").map((cell) => cell.getAttribute("title"))).to.include("fdr");
    } finally {
      await m.unmount();
    }
  });
});
