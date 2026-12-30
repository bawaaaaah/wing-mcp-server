// What the Sync tab says once Sync now was answered: a run the console refused, in part or whole, read
// "Sync done", its button "Applied", and the bar "Sync applied".

import { expect } from "chai";
import { WingSyncConfigSchema } from "../../src/plugins/wing/wing-config.js";
import { WingSyncEngine } from "../../src/plugins/wing/wing-sync.js";
import { mountPage, type FakeElement } from "./mount-dashboard.js";
import { loadDashboard } from "./render-dashboard.js";

describe("Sync now's outcome, in its dialog and the bar (mounted)", function () {
  this.timeout(10000);
  const change = [{ key: "fdr", current: -10, next: -5 }];
  const strip = (a: number, status: string, changed: object[] = [], more: object = {}) => ({ kind: "ch", a, b: a, edge: "A->B", scopes: [], status, changed, ...more });
  const LOST = { error: "console B did not answer" };
  const CASES = [
    { what: "all written", strips: [strip(1, "OK", change), strip(2, "OK", change)], title: "Sync done", button: "Applied", notice: "Sync applied. Run Compare to check the result.", said: ["2 of 2 strips."] },
    { what: "one refused", strips: [strip(1, "OK", change), strip(2, "VALUE ERROR")], title: "Sync done, with failures", button: "Applied in part", notice: "Some strips were not written, or not confirmed: run Compare.", said: ["1 of 2 strips — some strips failed.", "refused"] },
    // Review: "Nothing written", when the console says a refused write may be made in part.
    { what: "all refused", strips: [strip(1, "VALUE ERROR", [], { refused: ["fdr"] }), strip(2, "VALUE ERROR")], title: "Nothing confirmed written", button: "Not confirmed", notice: "Some strips were not written, or not confirmed: run Compare.", said: ["refused", "0 of 2 strips — all strips failed.", "Console B refused it: one of the values is not one it takes"] },
    { what: "none answered", strips: [strip(1, "ERROR", [], LOST), strip(2, "ERROR", [], LOST)], title: "Nothing confirmed written", button: "Not confirmed", notice: "Some strips were not written, or not confirmed: run Compare.", said: ["all strips failed.", "not confirmed"] },
    // Review: "Console B refused it: ERROR."
    { what: "one refused in part, then not answered", strips: [strip(1, "OK", change), strip(2, "ERROR", change, { ...LOST, refused: ["mute"] })], title: "Sync done, with failures", button: "Applied in part", notice: "Some strips were not written, or not confirmed: run Compare.", said: ["1 written, not all", "Console B also refused some settings. Not written, or only in part: Mute."] },
    // Review: "Written: 2 values on 2 of 2 strips — all strips failed", and "of 1 strips — it failed".
    { what: "all written in part", strips: [strip(1, "VALUE ERROR", change), strip(2, "ERROR", change, LOST)], title: "Sync done, with failures", button: "Applied in part", notice: "Some strips were not written, or not confirmed: run Compare.", said: ["2 values on 2 of 2 strips — no strip fully written."] },
    { what: "the only one written in part", strips: [strip(1, "VALUE ERROR", change)], title: "Sync done, with failures", button: "Applied in part", notice: "Some strips were not written, or not confirmed: run Compare.", said: ["1 value on 1 of 1 strip — not all written."] },
    { what: "the only one refused", strips: [strip(1, "VALUE ERROR")], title: "Nothing confirmed written", button: "Not confirmed", notice: "Some strips were not written, or not confirmed: run Compare.", said: ["0 values on 0 of 1 strip — it failed."] },
  ];

  for (const { what, strips, title, button, notice, said } of CASES) {
    it(what, async () => {
      const { WingSyncTab } = await loadDashboard<{ WingSyncTab: unknown }>("pages/WingSyncTab.js");
      const config = WingSyncConfigSchema.parse({ peerHost: "10.0.0.2", enabled: true, strips: [{ kind: "ch", a: 1 }, { kind: "ch", a: 2 }] });
      const engine = new WingSyncEngine();
      engine.configure(config);
      const read = await engine.status();
      const status = { ...read, consoleAttached: true, peerAttached: true, peer: { ...read.peer, state: "connected", lastActivityAt: new Date().toISOString(), error: null } };
      engine.stop();
      const preview = { ok: true, dryRun: true, totalChanged: 2, strips: [strip(1, "DRY RUN", change), strip(2, "DRY RUN", change)] };
      const done = { ok: strips.every((s) => s.status === "OK"), dryRun: false, totalChanged: strips.reduce((n, s) => n + s.changed.length, 0), strips };
      const m = await mountPage(WingSyncTab, {}, {
        seed: [[["wing-sync"], { config, status }]],
        answer: (path, init) => {
          if (path.endsWith("/sync/now")) {
            return (init.body as { dryRun?: boolean }).dryRun ? preview : done;
          }
          return path.includes("/sync") ? { config, status } : undefined;
        },
      });
      const press = (label: string): Promise<void> => m.click(m.doc.body.querySelectorAll("button").find((b) => b.textContent?.startsWith(label)) as FakeElement, 50);
      try {
        await press("Sync now");
        await press("Apply 2 changes");
        const dialog = m.doc.body.querySelector("dialog");
        expect(dialog?.querySelector("h2")?.textContent).to.equal(title);
        expect(dialog?.querySelectorAll("button").at(-1)?.textContent).to.equal(button);
        for (const text of said) {
          expect(dialog?.textContent).to.include(text);
        }
        expect(dialog?.textContent).to.not.match(/refused it: ERROR|Nothing written|failed Open/);
        // A Close in the half second after the answer is a double tap's.
        await m.act(() => new Promise((resolve) => setTimeout(resolve, 550)));
        await press("Close");
        expect(m.doc.body.querySelector("dialog")?.textContent ?? "", "closed (the tab's own dialog, empty, is left)").to.equal("");
        expect(m.container.textContent).to.include(notice);
      } finally {
        await m.unmount();
      }
    });
  }
});
