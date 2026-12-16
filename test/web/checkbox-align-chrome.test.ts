// A checkbox field's box and its text on one line, on a touch screen, in a real Chrome (final UI
// review at 4345fe8, Bridge tab on a portrait tablet): the label grew to 44px and centred its text
// while the box kept to the top, the text some 10px lower than the box.
//
// Skipped, saying why, when no Chromium can be started (chrome.ts); REQUIRE_CHROME=1 fails instead.

import { expect } from "chai";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromeOrSkip, type BrowserLike, type PageLike } from "./chrome.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const css = fs.readFileSync(path.join(here, "../../web/src/styles.css"), "utf8");

type TouchBrowser = { newPage(options: { viewport: { width: number; height: number }; hasTouch: boolean; isMobile: boolean }): Promise<PageLike> };

describe("a checkbox field on a touch screen, in Chrome (styles.css)", function () {
  this.timeout(60_000);
  let browser: BrowserLike | null = null;

  before(async function () {
    browser = await chromeOrSkip(this);
  });
  after(async () => {
    await browser?.close();
  });

  it("the box and its text's first line share their middle (within 3px), as with a mouse", async () => {
    const page = await (browser as unknown as TouchBrowser).newPage({ viewport: { width: 820, height: 1180 }, hasTouch: true, isMobile: true });
    try {
      await page.setContent(`<!doctype html><html><head><style>${css}</style></head><body><main><div class="bridge-tab"><section class="card">
        <label class="json-schema-form__field json-schema-form__field--checkbox" id="field"><input type="checkbox" checked /><span>Also lock scene recall and console config while anything is safe</span></label>
      </section></div></main></body></html>`);
      const offset = await page.evaluate<number>(`(() => {
        const label = document.getElementById("field");
        const box = label.querySelector("input").getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(label.querySelector("span"));
        const line = range.getClientRects()[0];
        return Math.abs(box.top + box.height / 2 - (line.top + line.height / 2));
      })()`);
      expect(await page.evaluate<boolean>("matchMedia('(pointer: coarse)').matches"), "a touch screen").to.equal(true);
      expect(offset).to.be.lessThan(3);
    } finally {
      await page.close();
    }
  });
});
