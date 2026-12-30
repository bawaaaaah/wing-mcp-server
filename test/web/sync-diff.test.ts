// The Sync now preview in words: it listed the console's own keys and values ("fdr", "-oo", mute "1"),
// under a column called "Key".

import { expect } from "chai";
import { parseFlatAssignmentString } from "../../src/plugins/wing/wing-value-codec.js";
import { REAL_CHANNEL_DUMP } from "../plugins/wing/wing-channel-dump.fixture.js";
import { mountPage } from "./mount-dashboard.js";
import { loadDashboard } from "./render-dashboard.js";

describe("the Sync now preview's lines", () => {
  let diffKeyLabel: (key: string) => string;
  let diffValueText: (key: string, value: number | string | null) => string;
  let refusalText: (target: string | null, status: string | null, refused?: readonly string[]) => string;
  before(async () => {
    ({ diffKeyLabel, diffValueText, refusalText } = await loadDashboard<{ diffKeyLabel: typeof diffKeyLabel; diffValueText: typeof diffValueText; refusalText: typeof refusalText }>("pages/sync-diff.js"));
  });

  it("names a setting as the other pages do, its block first; one not known by its key", () => {
    for (const [key, label] of [
      ["fdr", "Fader"], ["mute", "Mute"], ["pan", "Pan"], ["name", "Name"], ["col", "Color"], ["send.3.lvl", "Send 3: level"], ["send.MX2.on", "Send to matrix 2: on"],
      ["main.1.lvl", "Main 1: level"], ["eq.2g", "EQ band 2 gain"], ["eq.lf", "EQ low freq"], ["eq.on", "EQ on"], ["eq.1q", "EQ band 1 Q"], ["dyn.thr", "Dynamics threshold"], ["gatesc.src", "Gate sidechain source"], ["dynsc.src", "Dynamics sidechain source"],
      ["gate.rel", "Gate release"], ["in.set.trim", "Input trim"], ["flt.lcf", "Low cut freq"], ["xyz", "xyz"],
      ["flt.hc", "High cut on"], ["flt.mdl", "Filter model"], ["in.set.inv", "Input polarity invert"], ["in.set.dlyon", "Input delay on"], ["in.conn.grp", "Source group"],
      ["preins.on", "Pre-insert on"], ["preins.ins", "Pre-insert effect"], ["postins.mode", "Post-insert mode"],
    ]) {
      expect(diffKeyLabel(key as string), key).to.equal(label);
    }
  });

  it("has words for every filter, input, source and insert setting a channel holds", () => {
    const dump = parseFlatAssignmentString(REAL_CHANNEL_DUMP);
    const keys = Object.keys(dump).filter((key) => /^(flt|in|preins|postins)\./.test(key));
    expect(keys.length).to.be.at.least(25);
    const labels = keys.map(diffKeyLabel);
    // A last part that is no word, left as it is ("Filter lcf", "Input dlyon").
    expect(keys.filter((key, i) => labels[i]?.endsWith(` ${key.split(".").at(-1)}`) && !/\.(on|trim|tilt|mode)$/.test(key))).to.deep.equal([]);
    expect(new Set(labels).size, "each its own").to.equal(labels.length);
  });

  it("says a level in dB, its bottom -∞, a switch On or Off, a pan L or R, a colour by its name; the rest as it is", () => {
    for (const [key, value, text] of [
      ["fdr", "-oo", "-∞ dB"], ["fdr", -144, "-∞ dB"], ["send.1.lvl", -3.14159, "-3.1 dB"], ["fdr", null, "—"], ["mute", 1, "On"], ["eq.on", 0, "Off"], ["flt.lc", 1, "On"], ["in.set.inv", 0, "Off"], ["pan", -20, "L20"],
      ["pan", 0, "C"], ["col", 9, "Red"], ["col", 99, "99"], ["eq.2g", 2.456, "2.46"], ["name", "", "(empty)"], ["name", "Vox", "Vox"], ["send.1.plink", 2, "2"],
    ] as const) {
      expect(diffValueText(key, value), `${key} ${String(value)}`).to.equal(text);
    }
  });

  it("a strip the console refused is a failure: said not written, open, with the console's answer; one skipped is not", async () => {
    const { SyncPreviewDialog } = await loadDashboard<{ SyncPreviewDialog: unknown }>("pages/SyncPreviewDialog.js");
    const change = [{ key: "fdr", current: -10, next: -5 }];
    const strip = (a: number, status: string, more: object = {}) => ({ kind: "ch", a, b: a, edge: "A->B", scopes: [], status, changed: [], ...more });
    const preview = { ok: true, dryRun: true, totalChanged: 1, strips: [strip(1, "DRY RUN", { changed: change })] };
    // More than six strips: only a failed one opens by itself.
    const done = {
      ok: false, dryRun: false, totalChanged: 2,
      strips: [
        strip(1, "VALUE ERROR"), strip(2, "NODE NOT FOUND", { changed: change, refused: ["eq.on", "gatesc.src"] }), strip(3, "ERROR", { error: "sync stopped" }), strip(4, "SKIPPED", { edge: null, error: "this strip only syncs B->A" }),
        strip(5, "OK", { changed: change }), strip(6, "OK"), strip(7, "OK"),
      ],
    };
    const m = await mountPage(SyncPreviewDialog, { request: {}, onClose: () => undefined }, {
      answer: (path, init) => (path.endsWith("/sync/now") ? ((init.body as { dryRun?: boolean }).dryRun ? preview : done) : undefined),
    });
    try {
      await m.act(() => new Promise((resolve) => setTimeout(resolve, 30)));
      const apply = m.doc.body.querySelectorAll("button").find((b) => b.textContent === "Apply 1 change");
      await m.click(apply as never, 50);
      const rows = m.doc.body.querySelectorAll("details").map((d) => {
        const count = d.querySelector(".sync-diff__count");
        return [count?.textContent, (count?.getAttribute("class") ?? "").includes("error"), d.getAttribute("open") !== null, d.querySelector("p")?.textContent ?? null];
      });
      expect(rows[0]).to.deep.equal(["refused", true, true, "Console B refused it: one of the values is not one it takes (VALUE ERROR)."]);
      expect(rows[1]).to.deep.equal(["1 written, not all", true, true, "Console B refused it: it does not have one of these settings (NODE NOT FOUND). Not written, or only in part: EQ on, Gate sidechain source."]);
      expect(rows[2]?.slice(0, 3)).to.deep.equal(["not confirmed", true, true]);
      expect(rows[3]).to.deep.equal(["skipped", false, false, "Skipped: this strip only syncs B → A"]);
      expect(rows[4]).to.deep.equal(["1 written", false, false, null]);
      expect(rows[5]).to.deep.equal(["identical", false, false, null]);
    } finally {
      await m.unmount();
    }
  });

  it("a refusal names the first settings and counts the rest; one of another kind as the console says it", () => {
    // Review: "refused it: ERROR", the status of the write that was not answered, not of the refusal.
    expect(refusalText("B", null, ["fdr", "mute"])).to.equal("Console B also refused some settings. Not written, or only in part: Fader, Mute.");
    expect(refusalText("A", "STACK EMPTY", ["fdr"])).to.equal("Console A refused it: STACK EMPTY. Not written, or only in part: Fader.");
    expect(refusalText("B", "VALUE ERROR", ["fdr", "mute", "pan", "wid", "col", "icon", "led", "name"])).to.match(/: Fader, Mute, Pan, Width, Color, Icon and 2 more\.$/);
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
