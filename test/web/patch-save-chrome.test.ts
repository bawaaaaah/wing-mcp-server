// Patch tab, in a real Chrome: a box's name typed, then one tap (or click) on "Save boxes" saves it, at
// every size. The button was disabled until the field was left, so the first tap only left the field;
// then the page jumped up as the field left marked the tab ("Patch •"), and the button with it, between
// the press and its click (UI review).
//
// Skipped, saying why, when no Chromium can be started (chrome.ts); REQUIRE_CHROME=1 fails instead.

import { expect } from "chai";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bundle, chromeOrSkip, frames, type BrowserLike, type PageLike } from "./chrome.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const css = fs.readFileSync(path.join(here, "../../web/src/styles.css"), "utf8");

const ENTRY = `
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ConfirmProvider } from "./components/ConfirmDialog";
import { WingPage } from "./pages/WingPage";
let config = { boxMap: { A: [{ range: [1, 8], device: "DL16" }] }, boxPresets: {} };
window.saves = [];
window.fetch = async (path, init = {}) => {
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  if (String(path).endsWith("/config") && init.method === "PATCH") {
    const { edits } = JSON.parse(init.body);
    window.saves.push(edits[0].value);
    config = { ...config, boxMap: edits[0].value };
    return json({ config });
  }
  return String(path).endsWith("/boxmap/models") ? json({ models: [] }) : json({ error: "not found" }, 404);
};
const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
client.setQueryData(["plugin-config", "wing"], { config });
createRoot(document.getElementById("root")).render(<QueryClientProvider client={client}><MemoryRouter initialEntries={["/wing?tab=patch"]}><ConfirmProvider><main className="layout__content"><WingPage /></main></ConfirmProvider></MemoryRouter></QueryClientProvider>);
`;

type TouchPage = PageLike & { fill(selector: string, text: string): Promise<void>; tap(selector: string, options?: { force: boolean }): Promise<void> };
type TouchBrowser = { newPage(options: { viewport: { width: number; height: number }; hasTouch: boolean; isMobile: boolean }): Promise<TouchPage> };

describe("Patch tab: Save boxes in one tap, in Chrome", function () {
  this.timeout(60_000);
  let browser: BrowserLike | null = null;
  let script = "";
  let page: TouchPage;

  before(async function () {
    browser = await chromeOrSkip(this);
    script = await bundle({ contents: ENTRY });
  });
  after(async () => {
    await browser?.close();
  });
  afterEach(async () => {
    await page?.close();
  });

  const save = '[data-focus="save-boxes"]';
  const disabled = () => page.evaluate<boolean>(`document.querySelector('${save}').disabled`);
  async function open(width = 820, height = 1180): Promise<void> {
    const touch = width < 1440;
    page = await (browser as unknown as TouchBrowser).newPage({ viewport: { width, height }, hasTouch: touch, isMobile: touch });
    await page.setContent(`<!doctype html><html><head><meta name="viewport" content="width=device-width"><style>${css}</style></head><body><div id="root"></div><script>${script}</script></body></html>`);
    await page.waitForFunction(`document.querySelector('[aria-label="Name of DL16"]') !== null`);
    await frames(page, 4);
  }

  for (const [field, text, saved] of [
    ["Name of DL16", "Stage left", { A: [{ range: [1, 8], device: "Stage left" }] }],
    ["Number of channels of DL16", "4", { A: [{ range: [1, 4], device: "DL16" }] }],
    ["First port of DL16", "9", { A: [{ range: [9, 16], device: "DL16" }] }],
  ] as const) {
    const cases = [[360, 780], [390, 844], [430, 932], [820, 1180], [1180, 820], [1440, 900]].map(([width, height]) => ({ width, height, safari: false }));
    // Safari leaves the focus in the field when a button is tapped.
    for (const { width, height, safari } of [...cases, { width: 820, height: 1180, safari: true }]) {
      it(`${field} at ${width}x${height}: one tap saves what is typed${safari ? ", the field keeping the focus (Safari)" : ""}`, async () => {
        await open(width, height);
        expect(await disabled(), "nothing to save").to.equal(true);
        if (safari) {
          await page.evaluate(`void window.addEventListener("mousedown", (e) => e.preventDefault(), true)`);
        }
        await page.fill(`[aria-label="${field}"]`, text);
        expect(await disabled(), "as soon as it is typed").to.equal(false);
        await (width === 1440 ? page.click(save) : page.tap(save));
        await page.waitForFunction("window.saves.length > 0", undefined, { timeout: 3000 });
        expect(await page.evaluate("window.saves")).to.deep.equal([saved]);
      });
    }
  }

  for (const safari of [false, true]) {
    it(`Discard while typing: what is typed goes with the rest, for good${safari ? ", the field keeping the focus (Safari)" : ""}`, async () => {
      await open();
      if (safari) {
        await page.evaluate(`void window.addEventListener("mousedown", (e) => e.preventDefault(), true)`);
      }
      for (const [field, text] of [["Name of DL16", "Stage left"], ["Number of channels of DL16", "4"]] as const) {
        await page.fill(`[aria-label="${field}"]`, text);
        await page.evaluate(`void [...document.querySelectorAll("button")].find((b) => b.textContent === "Discard changes").setAttribute("id", "discard")`);
        await page.tap("#discard");
        await page.waitForFunction(`document.querySelector("dialog[open]") !== null`);
        await page.evaluate(`void [...document.querySelectorAll("dialog button")].find((b) => b.textContent === "Discard").setAttribute("id", "yes")`);
        await page.tap("#yes");
        await page.waitForFunction(`document.querySelector("dialog[open]") === null`);
        await page.evaluate("void document.activeElement.blur()");
        await frames(page, 4);
        expect(await page.evaluate(`["Name", "Number of channels"].map((what) => document.querySelector('[aria-label="' + what + ' of DL16"]')?.value)`), field).to.deep.equal(["DL16", "8"]);
        expect(await disabled(), "nothing left to save").to.equal(true);
      }
    });
  }

  it("a name typed back, or one that cannot be saved: Save boxes stays held", async () => {
    await open();
    await page.fill('[aria-label="Name of DL16"]', "Stage left");
    await page.fill('[aria-label="Name of DL16"]', "DL16");
    expect(await disabled()).to.equal(true);
    await page.fill('[aria-label="Name of DL16"]', "");
    expect(await disabled()).to.equal(true);
  });
});
