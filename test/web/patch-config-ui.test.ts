// UI review at 5d5afe7: the Patch and Config tabs (U1-U8), as the operator meets them.

import { expect } from "chai";
import fs from "node:fs";
import { configFieldsChanged, configSaveFieldProblems } from "../../web/src/pages/config-edits.js";
import { boxMapChanges } from "../../web/src/pages/patch-draft.js";
import { boxNameProblems, movedFirstPort, portNoteAfter } from "../../web/src/pages/patch-rows.js";
import { loadDashboard, renderDashboard } from "./render-dashboard.js";

const row = (id: number, device: string) => ({ id, group: "A", first: 1, last: 8, device, model: "", via: "", feedFirst: 33, feedLast: 48, feedGroup: "", feedTouched: false, outOffset: 0 as const, splitter: false, inPdf: true });
const css = fs.readFileSync(new URL("../../web/src/styles.css", import.meta.url), "utf8");

/** The body of the first @media block whose condition contains `condition` and whose body contains `marker`. */
function mediaBlock(condition: string, marker: string): string {
  let from = 0;
  for (;;) {
    const at = css.indexOf("@media", from);
    if (at === -1) {
      return "";
    }
    const open = css.indexOf("{", at);
    let depth = 1;
    let i = open + 1;
    while (depth > 0 && i < css.length) {
      if (css[i] === "{") {
        depth++;
      } else if (css[i] === "}") {
        depth--;
      }
      i++;
    }
    if (css.slice(at, open).includes(condition) && css.slice(open + 1, i - 1).includes(marker)) {
      return css.slice(open + 1, i - 1);
    }
    from = i;
  }
}

describe("Patch tab (UI review)", () => {
  // U1: First port 1 -> 17 on an 8-channel box gave "A 17-17".
  it("moving a box's first port keeps its channels; past the group's last port it ends there, and says so", () => {
    expect(movedFirstPort({ group: "A", first: 1, last: 8 }, 17, 48)).to.deep.equal({ first: 17, last: 24, note: null });
    expect(movedFirstPort({ group: "A", first: 9, last: 24 }, 1, 48)).to.deep.equal({ first: 1, last: 16, note: null });
    const late = movedFirstPort({ group: "A", first: 1, last: 8 }, 45, 48);
    expect([late.first, late.last]).to.deep.equal([41, 48]);
    expect(late.note).to.equal("8 channels from port 45 would go past port 48, the last of A: the box starts at 41 (A 41-48).");
    expect(movedFirstPort({ group: "LCL", first: 1, last: 32 }, 3, 24)).to.deep.equal({ first: 1, last: 24, note: "24 channels from port 3 would go past port 24, the last of LCL: the box starts at 1 (LCL 1-24)." });
  });

  // U2: the 409 note said only "changed elsewhere": "Use the new values" was a blind choice.
  it("the conflict note says, box by box, what is there now, what it was, and what yours have", () => {
    const base = { A: [{ range: [1, 8], device: "DL16" }, { range: [9, 16], device: "SD8" }] };
    const now = { A: [{ range: [1, 16], device: "DL16", model: "Midas DL16" }, { range: [9, 16], device: "SD8" }], B: [{ range: [1, 8], device: "DL8" }] };
    const mine = { A: [{ range: [17, 24], device: "DL16" }] };
    expect(boxMapChanges(base, now, mine)).to.deep.equal({
      lines: ["DL16: now A 1-16, Midas DL16 (it was A 1-8); yours: A 17-24", "DL8: now B 1-8 (new); yours: not in your boxes"],
      more: 0,
    });
    expect(boxMapChanges(now, base, mine).lines).to.include("DL8: removed (it was B 1-8); yours: not in your boxes");
    const many = { A: Array.from({ length: 10 }, (_, i) => ({ range: [i + 1, i + 1], device: `D${i}` })) };
    expect(boxMapChanges({}, many, {}, 8)).to.deep.include({ more: 2 });
    expect(boxMapChanges({ A: "broken" }, base, mine).lines).to.have.length(2);
  });

  // Review of 5d5afe7..6e471ee: boxMapChanges followed a box by its name alone. Two groups
  // holding a box of the same name mixed them up; boxes that only changed order made a note with no
  // list; a box renamed elsewhere was "removed" and "new", yours "not in your boxes".
  it("the conflict note follows a box within its group, by name, or by its ports when renamed", () => {
    const twice = { A: [{ range: [1, 8], device: "DL16" }], B: [{ range: [1, 8], device: "DL16" }] };
    const bMoved = { A: [{ range: [1, 8], device: "DL16" }], B: [{ range: [1, 16], device: "DL16" }] };
    expect(boxMapChanges(twice, bMoved, twice).lines).to.deep.equal(["DL16: now B 1-16 (it was B 1-8); yours: B 1-8"]);
    const order = { A: [{ range: [1, 8], device: "X" }, { range: [9, 16], device: "Y" }] };
    const swapped = { A: [{ range: [9, 16], device: "Y" }, { range: [1, 8], device: "X" }] };
    expect(boxMapChanges(order, swapped, order).lines).to.deep.equal(["The same boxes in another order: now Y, X (it was X, Y)."]);
    const sd8 = { A: [{ range: [9, 16], device: "SD8" }] };
    const renamed = { A: [{ range: [9, 16], device: "Stage left" }] };
    // Only renamed: said once (UI review of c543a94..d110e4e: "now A 9-16 (it was A 9-16); yours: A 9-16").
    expect(boxMapChanges(sd8, renamed, sd8).lines).to.deep.equal(["SD8 renamed “Stage left” (A 9-16); yours: as it was"]);
    expect(boxMapChanges(sd8, renamed, { A: [{ range: [9, 12], device: "SD8" }] }).lines, "yours changed: said").to.deep.equal(["SD8 renamed “Stage left” (A 9-16); yours: A 9-12"]);
    // Renamed in your rows too: still found, by its ports.
    expect(boxMapChanges(sd8, { A: [{ range: [9, 16], device: "SD8", model: "Behringer SD8" }] }, { A: [{ range: [9, 16], device: "Mine" }] }).lines).to.deep.equal([
      "SD8: now A 9-16, Behringer SD8 (it was A 9-16); yours: “Mine”, A 9-16",
    ]);
  });

  // Review of d110e4e..e389a7d: two boxes renamed in place, one taking the other's old name
  // ("DL16" -> "Stage" on A 1-8, "Stage" -> "FOH" on A 9-16), read as "Stage" moved, "DL16" removed
  // and "FOH" new. When both sides of a pairing by name are renames on the same ports (the name left
  // by one box and the one taken by the other are on no box of the other map), the boxes are followed
  // by their ports: two renames.
  it("two boxes renamed in place, one to the other's old name: two renames, not a move, a removal and a new box", () => {
    const base = { A: [{ range: [1, 8], device: "DL16" }, { range: [9, 16], device: "Stage" }] };
    const now = { A: [{ range: [1, 8], device: "Stage" }, { range: [9, 16], device: "FOH" }] };
    expect(boxMapChanges(base, now, base).lines).to.deep.equal(["DL16 renamed “Stage” (A 1-8); yours: as it was", "Stage renamed “FOH” (A 9-16); yours: as it was"]);
    // Only one side a rename ("Stage" moved onto ports left free, nothing new on its own): still a move.
    const moved = { A: [{ range: [1, 8], device: "Stage" }] };
    expect(boxMapChanges(base, moved, base).lines).to.deep.equal(["Stage: now A 1-8 (it was A 9-16); yours: A 9-16", "DL16: removed (it was A 1-8); yours: A 1-8"]);
  });

  // Review of 6e471ee..c543a94: a box was followed within its group only. Moved to another group
  // in your rows while changed elsewhere, it read "not in your boxes"; moved elsewhere, it read as one
  // box removed and another new. And "yours" did not say a box renamed in your rows.
  it("follows a box moved to another group by its name, and says a rename in your rows", () => {
    const base = { A: [{ range: [1, 8], device: "DL16" }] };
    const changedOnA = { A: [{ range: [9, 16], device: "DL16" }] };
    expect(boxMapChanges(base, changedOnA, { B: [{ range: [1, 8], device: "DL16" }] }).lines).to.deep.equal(["DL16: now A 9-16 (it was A 1-8); yours: B 1-8"]);
    expect(boxMapChanges(base, { B: [{ range: [1, 8], device: "DL16" }] }, base).lines, "moved elsewhere: one box").to.deep.equal(["DL16: now B 1-8 (it was A 1-8); yours: A 1-8"]);
    const p16 = { A: [{ range: [1, 8], device: "Mixer P16" }] };
    expect(boxMapChanges(p16, { A: [{ range: [9, 16], device: "Mixer P16" }] }, { A: [{ range: [1, 8], device: "Mixer P16 bis" }] }).lines).to.deep.equal([
      "Mixer P16: now A 9-16 (it was A 1-8); yours: “Mixer P16 bis”, A 1-8",
    ]);
    // The same name twice in the other groups: two boxes, neither followed.
    const two = { B: [{ range: [1, 8], device: "DL16" }], C: [{ range: [1, 8], device: "DL16" }] };
    expect(boxMapChanges(base, two, base).lines).to.have.length(3);
  });

  it("a first port moved: \"1 channel\", not \"1 channels\"", () => {
    // One port: "A 48", not "A 48-48" (UI review of c543a94..d110e4e).
    expect(movedFirstPort({ group: "A", first: 5, last: 5 }, 99, 48).note).to.equal("1 channel from port 99 would go past port 48, the last of A: the box starts at 48 (A 48).");
  });

  it("a one-port box is said \"A 48\" in the conflict note too", () => {
    expect(boxMapChanges({ A: [{ range: [48, 48], device: "Talkback" }] }, { A: [{ range: [47, 47], device: "Talkback" }] }, {}).lines).to.deep.equal([
      "Talkback: now A 47 (it was A 48); yours: not in your boxes",
    ]);
  });

  // UI review of c543a94..d110e4e: the same-ports pass came before the same-name-in-another-group pass,
  // so a box moved to another group while another box took its ports read "renamed" plus a new box.
  // Decided: the name first (how the operator knows a box; the ports it left are free for another).
  it("a box moved to another group while another takes its ports: followed by its name, the other new", () => {
    const base = { A: [{ range: [1, 8], device: "DL16" }] };
    const now = { A: [{ range: [1, 8], device: "Stage" }], B: [{ range: [1, 8], device: "DL16" }] };
    expect(boxMapChanges(base, now, base).lines).to.deep.equal(["DL16: now B 1-8 (it was A 1-8); yours: A 1-8", "Stage: now A 1-8 (new); yours: not in your boxes"]);
  });

  // UI review: the note a first port moved left under its row stayed once the range was decided otherwise.
  it("the first-port note goes with a change of the row's channels, group, model or host; a rename keeps it", () => {
    const note = { id: 1, text: "8 channels from port 45…" };
    expect(portNoteAfter(note, 1, { last: 4 })).to.equal(null);
    expect(portNoteAfter(note, 1, { group: "B" })).to.equal(null);
    expect(portNoteAfter(note, 1, { model: "Midas DL16" })).to.equal(null);
    expect(portNoteAfter(note, 1, { via: "HUB" })).to.equal(null);
    expect(portNoteAfter(note, 1, { first: 41, last: 48 }, true), "the change that made it").to.equal(note);
    expect(portNoteAfter(note, 1, { device: "Stage left" })).to.equal(note);
    // A rename that makes it another model (no model typed: its name decides): its range is decided again.
    expect(portNoteAfter(note, 1, { device: "DL32 rack" }, false, true)).to.equal(null);
    expect(portNoteAfter(note, 2, { last: 4 }), "another row").to.equal(note);
  });

  // U3: "A box has no name" stayed while a name was typed, Save boxes held until the field was left.
  it("reads the name being typed: no 'no name' once one is typed, a clash as it is typed", () => {
    const rows = [row(1, ""), row(2, "DL16")];
    expect(boxNameProblems(rows).map((p) => p.text)).to.deep.equal(["A box has no name: give it one."]);
    expect(boxNameProblems(rows, { id: 1, text: "Stage left" })).to.deep.equal([]);
    expect(boxNameProblems(rows, { id: 1, text: " DL16 " }).map((p) => p.id)).to.deep.equal([1, 2]);
    expect(boxNameProblems([row(1, "SD8")], { id: 1, text: "  " }).map((p) => p.text)).to.deep.equal(["A box has no name: give it one."]);
  });
});

describe("Config tab (UI review)", () => {
  const FIELDS = ["host", "meterUdpPort", "oscPort"];
  const label = (key: string) => ({ host: "Console IP address", meterUdpPort: "Meter UDP port" })[key] ?? key;
  const refused = { state: "error" as const, conflict: false, httpStatus: 422, message: "meterUdpPort: meterUdpPort must be between 1 and 65535; host: not a host name" };

  // U4: correcting one field cleared every field's refusal (and aria-invalid), the others still wrong.
  it("a corrected setting's refusal goes; the others' stay, under their fields and in the bar", () => {
    expect(configFieldsChanged({ host: "bad host", meterUdpPort: 70000 }, { host: "bad host", meterUdpPort: 14135 }, FIELDS)).to.deep.equal(["meterUdpPort"]);
    const left = configSaveFieldProblems(refused, 0, FIELDS, label, new Set(["meterUdpPort"]));
    expect(left).to.deep.include({ text: "Console IP address: Not a host name", byField: { host: "Not a host name" } });
    expect(configSaveFieldProblems(refused, 0, FIELDS, label, new Set(["meterUdpPort", "host"]))).to.equal(null);
    expect(Object.keys(configSaveFieldProblems(refused, 0, FIELDS, label)?.byField ?? {})).to.deep.equal(["meterUdpPort", "host"]);
  });

  // U5: "Empty: the default, 0." for the mirror port, where 0 is no port.
  it("says what an empty Mirror port is: none, not 'the default, 0'", async () => {
    const { CONFIG_HINTS } = await loadDashboard<{ CONFIG_HINTS: Record<string, object> }>("pages/WingPage.js");
    const { JsonSchemaForm } = await loadDashboard<{ JsonSchemaForm: unknown }>("components/JsonSchemaForm.js");
    const html = await renderDashboard(JsonSchemaForm, {
      schema: { properties: { oscMirrorEnabled: { type: "boolean" }, oscMirrorPort: { type: "integer", default: 0 } } },
      hints: CONFIG_HINTS,
      value: { oscMirrorEnabled: true },
      onSubmit: () => undefined,
    });
    expect(html).to.match(/-oscMirrorPort-help">Empty: none\.<\/small>/);
    expect(html).to.not.match(/the default, 0/);
  });

  // U6: a form's checkbox was its 17px box alone to tap.
  it("a form's checkbox sits in a label of its own, 44px to tap on a touch screen", async () => {
    const { JsonSchemaForm } = await loadDashboard<{ JsonSchemaForm: unknown }>("components/JsonSchemaForm.js");
    const html = await renderDashboard(JsonSchemaForm, { schema: { properties: { strict: { type: "boolean" } } }, value: {}, onSubmit: () => undefined });
    expect(html).to.match(/<label class="json-schema-form__check-hit"><input id="([^"]+)-strict"[^>]*type="checkbox"[^>]*\/><\/label>/);
    // Still named by its text label alone.
    expect(html).to.match(/<label for="[^"]+-strict" class="json-schema-form__label">Strict<\/label>/);
    expect(mediaBlock("pointer: coarse", ".json-schema-form__check-hit")).to.match(/\.json-schema-form__check-hit \{[^}]*min-width: 44px;/);
  });

  // U7: on a phone the sticky bar took 138px with a 409 ("Not saved: changed elsewhere meanwhile." then
  // the link on a line of its own).
  it("on a phone, the bar says a conflict in one short line", async () => {
    expect(mediaBlock("max-width: 600px", ".config-actions__long")).to.match(/\.config-actions__long \{\s*display: none;/);
    // The bar as drawn for a 409 whose conflict the note lists (host edited from "a", "b" in force now).
    const { WingConfigTab } = await loadDashboard<{ WingConfigTab: unknown }>("pages/WingPage.js");
    const held = { draft: { host: { value: "c", base: "a" } }, dirty: true, status: { state: "error", conflict: true, httpStatus: 409, message: "changed elsewhere" }, save: () => undefined, dismiss: () => undefined };
    const html = await renderDashboard(WingConfigTab, { held }, [[["plugin-config", "wing"], { config: { host: "b" }, schema: { type: "object", properties: { host: { type: "string" } } } }]]);
    expect(html).to.match(/Not saved<span class="config-actions__long">: changed elsewhere meanwhile<\/span>\./);
  });
});

// UI review of 5d5afe7..6e471ee: a measurement mic's Delete (and Edit) said only "Delete" to a
// screen reader, the same for every mic of the list.
describe("Measurement mics (UI review)", () => {
  it("each row's buttons name their mic", async () => {
    const { MeasurementMics } = await loadDashboard<{ MeasurementMics: unknown }>("pages/WingMicCalibrations.js");
    const mic = (name: string) => ({ name, serial: "", notes: "", createdAt: "", updatedAt: "", orientations: ["deg0"], ranges: {} });
    const html = await renderDashboard(MeasurementMics, { onSaved: () => undefined, onDeleted: () => undefined }, [[["wing-mic-calibrations"], [mic("ECM8000"), mic("Beta 58")]]]);
    expect(html).to.match(/aria-label="Delete the mic ECM8000"[^>]*>Delete<\/button>/);
    expect(html).to.match(/aria-label="Delete the mic Beta 58"[^>]*>Delete<\/button>/);
    expect(html).to.match(/aria-label="Edit the mic Beta 58"[^>]*>Edit<\/button>/);
  });
});

// UI review of 5d5afe7..6e471ee: "Saved the 1 boxes", "replaced by these 1 boxes".
describe("Box counts (UI review)", () => {
  it("one box is said in the singular, none as none", async () => {
    const { boxCount } = await loadDashboard<{ boxCount: (n: number, d: "the" | "these") => string }>("pages/patch-rows.js");
    expect(boxCount(1, "the")).to.equal("the box");
    expect(boxCount(1, "these")).to.equal("this box");
    expect(boxCount(3, "the")).to.equal("the 3 boxes");
    expect(boxCount(3, "these")).to.equal("these 3 boxes");
    expect(boxCount(0, "these")).to.equal("no box");
  });
});

// U8: three questions were still the browser's window.confirm (no action named, no danger style).
describe("Confirmations (UI review)", () => {
  it("none is window.confirm any more", () => {
    const files = ["components/OAuthClientsCard.tsx", "pages/ToolsPage.tsx", "pages/WingMicCalibrations.tsx", "components/ConfirmDialog.tsx"];
    for (const file of files) {
      const source = fs.readFileSync(new URL(`../../web/src/${file}`, import.meta.url), "utf8");
      expect(source.replace(/\/\/.*|\/\*[\s\S]*?\*\/|^\s*\*.*$/gm, ""), file).to.not.match(/window\.confirm\(/);
    }
  });

  it("outside a ConfirmProvider, a question is answered no (logged), never by window.confirm", async () => {
    const { useConfirm } = await loadDashboard<{ useConfirm: () => (o: { title: string }) => Promise<boolean> }>("components/ConfirmDialog.js");
    let asked: ((o: { title: string }) => Promise<boolean>) | null = null;
    const Probe = () => {
      asked = useConfirm();
      return null;
    };
    await renderDashboard(Probe, {});
    const host = globalThis as { window?: { confirm?: () => boolean } };
    const hadWindow = "window" in host;
    let browserAsked = 0;
    host.window = { confirm: () => (browserAsked++, true) };
    const error = console.error;
    const logged: unknown[] = [];
    console.error = (...args: unknown[]) => void logged.push(args);
    try {
      expect(await (asked as unknown as (o: { title: string }) => Promise<boolean>)({ title: "Delete?" })).to.equal(false);
    } finally {
      console.error = error;
      if (!hadWindow) {
        delete host.window;
      }
    }
    expect(browserAsked).to.equal(0);
    expect(logged).to.have.length(1);
  });
});
