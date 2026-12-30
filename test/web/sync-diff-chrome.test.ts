// A failed strip's count in the Sync now dialog, in a real Chrome: it had the class of an error and the
// grey of the others (`.sync-diff__count`, later in the sheet, won over `.error`).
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
});
