// A failed strip's count in the Sync now dialog, in a real Chrome: it had the class of an error and the
// grey of the others (`.sync-diff__count`, later in the sheet, won over `.error`). And on a phone, the longest
// line of the dialog: nothing cut off.
//
// Skipped, saying why, when no Chromium can be started (chrome.ts); REQUIRE_CHROME=1 fails instead.

import { expect } from "chai";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromeOrSkip, type BrowserLike, type PageLike } from "./chrome.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const css = fs.readFileSync(path.join(here, "../../web/src/styles.css"), "utf8");

type SchemeBrowser = { newPage(options: { colorScheme: "light" | "dark" }): Promise<PageLike> };

describe("a failed strip's count in the Sync now dialog, in Chrome (styles.css)", function () {
  this.timeout(60_000);
  let browser: BrowserLike | null = null;

  before(async function () {
    browser = await chromeOrSkip(this);
  });
  after(async () => {
    await browser?.close();
  });

  for (const [colorScheme, red] of [["light", "rgb(180, 44, 44)"], ["dark", "rgb(240, 100, 100)"]] as const) {
    it(`is in the colour of an error, ${colorScheme}; the others are not`, async () => {
      const page = await (browser as unknown as SchemeBrowser).newPage({ colorScheme });
      try {
        await page.setContent(`<!doctype html><html><head><style>${css}</style></head><body><ul class="sync-diff"><li><details><summary>
          <span class="sync-diff__count error">not written</span><span class="sync-diff__count">identical</span>
        </summary></details></li></ul></body></html>`);
        const [failed, other] = await page.evaluate<string[]>(`[...document.querySelectorAll(".sync-diff__count")].map((e) => getComputedStyle(e).color)`);
        expect(failed).to.equal(red);
        expect(other).to.not.equal(red);
      } finally {
        await page.close();
      }
    });
  }

  // Review: "20 written, the rest not" was cut off by the dialog's edge.
  for (const width of [360, 390]) {
    it(`at ${width}px, a failed strip's line and what it says: nothing cut off, nothing to scroll sideways`, async () => {
      const page = await (browser as unknown as { newPage(options: object): Promise<PageLike> }).newPage({ viewport: { width, height: 740 } });
      try {
        await page.setContent(`<!doctype html><html><head><meta name="viewport" content="width=device-width"><style>${css}</style></head><body><dialog class="confirm-dialog sync-dialog"><div class="confirm-dialog__body">
          <h2 class="confirm-dialog__title">Nothing confirmed written</h2><div class="sync-dialog__report">
          <p class="sync-dialog__summary">Written: <strong>20</strong> values on 1 of 2 strips<span class="error"> — some strips failed</span>.</p>
          <ul class="sync-diff">${["20 written, not all", "not confirmed", "20 written, the rest not"].map((count) => `<li><details open><summary>
            <span class="sync-diff__name">Channel 40 → 40</span><span class="sync-diff__edge">A → B</span><span class="sync-diff__count error">${count}</span></summary>
            <p class="error">Console B did not answer.</p><p class="error">Console B also refused some settings. Not written, or only in part: Dynamics sidechain source.</p><table class="sync-diff__table"><tr><th scope="row">Fader</th><td>0 dB</td></tr></table></details></li>`).join("")}</ul></div></div></dialog>
          <script>document.querySelector("dialog").showModal()</script></body></html>`);
        const { cut, scrolls, margins } = await page.evaluate<{ cut: string[]; scrolls: string[]; margins: string[] }>(`(() => {
          const box = document.querySelector(".sync-dialog__report").getBoundingClientRect();
          const of = (selector) => [...document.querySelectorAll(selector)];
          return {
            cut: of(".sync-diff span, .sync-diff p").filter((e) => { const r = e.getBoundingClientRect(); return r.right > box.right + 0.5 || r.left < box.left - 0.5 || e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).display !== "inline"; }).map((e) => e.textContent),
            scrolls: of("html, dialog, .confirm-dialog__body, .sync-dialog__report, .sync-diff summary").filter((e) => e.scrollWidth > e.clientWidth).map((e) => e.className || e.tagName),
            margins: [...new Set(of(".sync-diff details > p, .sync-diff__table").map((e) => getComputedStyle(e).margin))],
          };
        })()`);
        expect({ cut, scrolls }).to.deep.equal({ cut: [], scrolls: [] });
        expect(margins, "one margin for every paragraph, the table's").to.have.length(1);
      } finally {
        await page.close();
      }
    });
  }
});
