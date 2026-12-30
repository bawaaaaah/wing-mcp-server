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
  const strip = (a: number, status: string, changed: object[] = []) => ({ kind: "ch", a, b: a, edge: "A->B", scopes: [], status, changed });
  const CASES = [
    { what: "all written", strips: [strip(1, "OK", change), strip(2, "OK", change)], title: "Sync done", button: "Applied", notice: "Sync applied. Run Compare to check the result." },
    { what: "one refused", strips: [strip(1, "OK", change), strip(2, "VALUE ERROR")], title: "Sync done, with failures", button: "Applied in part", notice: "Some strips were not written: run Compare." },
    { what: "all refused", strips: [strip(1, "VALUE ERROR"), strip(2, "VALUE ERROR")], title: "Nothing written", button: "Not applied", notice: "Some strips were not written: run Compare." },
  ];

  for (const { what, strips, title, button, notice } of CASES) {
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
