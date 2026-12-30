// The Wing page keeps its place, in a real Chrome: the first edit marks its tab ("Config •"), the save
// unmarks it, and each scrolled the page back up to the tabs, the control under the finger gone (UI
// review: 1464 px -> 92 px on a phone; on the Patch tab the tap on "Save boxes" then missed it).
//
// Skipped, saying why, when no Chromium can be started (chrome.ts); REQUIRE_CHROME=1 fails instead.

import { expect } from "chai";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WingBridge } from "../../src/plugins/wing/wing-bridge.js";
import { WingConfigSchema, WingSyncConfigSchema, wingConfigJsonSchema } from "../../src/plugins/wing/wing-config.js";
import { WingStateCache } from "../../src/plugins/wing/wing-state-cache.js";
import { WingSyncEngine } from "../../src/plugins/wing/wing-sync.js";
import { bundle, chromeOrSkip, frames, type BrowserLike, type PageLike } from "./chrome.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const css = fs.readFileSync(path.join(here, "../../web/src/styles.css"), "utf8");

const ENTRY = `
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ConfirmProvider } from "./components/ConfirmDialog";
import { WingPage } from "./pages/WingPage";
window.start = ({ tab, config, schema, bridge, sync }) => {
  window.sent = [];
  const answer = (path, method, body) => {
    if (path.endsWith("/wing/config")) {
      if (method === "PATCH") {
        for (const edit of body.edits) {
          config = { ...config, [edit.path[0]]: edit.value };
        }
        return { config };
      }
      return { config, schema };
    }
    if (path.endsWith("/sync/config")) {
      sync = { ...sync, config: { ...sync.config, ...body, enabled: sync.config.enabled } };
      return { config: sync.config };
    }
    if (path.endsWith("/sync")) return sync;
    if (path.endsWith("/bridge")) {
      if (method === "POST") {
        bridge = { ...bridge, ...(body.safesMode ? { safesMode: body.safesMode } : {}), ...(body.protectGlobal !== undefined ? { protectGlobal: body.protectGlobal } : {}) };
      }
      return bridge;
    }
    if (path.endsWith("/boxmap/models")) return { models: [] };
    return null;
  };
  window.fetch = async (path, init = {}) => {
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(init.body) : undefined;
    const said = answer(String(path).split("?")[0], method, body);
    if (method !== "GET") window.sent.push(path);
    return new Response(JSON.stringify(said ?? { error: "not found" }), { status: said ? 200 : 404, headers: { "Content-Type": "application/json" } });
  };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(["plugin-config", "wing"], { config, schema });
  createRoot(document.getElementById("root")).render(<QueryClientProvider client={client}><MemoryRouter initialEntries={["/wing?tab=" + tab]}><ConfirmProvider><main className="layout__content"><WingPage /></main></ConfirmProvider></MemoryRouter></QueryClientProvider>);
};
`;

const SIZES = [
  [360, 780],
  [390, 844],
  [430, 932],
  [820, 1180],
  [1180, 820],
  [1440, 900],
] as const;

type AnyPage = PageLike & {
  on(event: "console", handler: (message: { type(): string; text(): string }) => void): void;
  touchscreen: { tap(x: number, y: number): Promise<void> };
  mouse: { click(x: number, y: number): Promise<void> };
  keyboard: { press(key: string): Promise<void>; type(text: string): Promise<void> };
};
type AnyBrowser = { newPage(options: { viewport: { width: number; height: number }; hasTouch: boolean; isMobile: boolean }): Promise<AnyPage> };

describe("the Wing page keeps its place on an edit and on a save, in Chrome", function () {
  this.timeout(60_000);
  let browser: BrowserLike | null = null;
  let script = "";
  let page: AnyPage | null = null;
  let touch = true;
  let seed: Record<string, unknown>;

  before(async function () {
    browser = await chromeOrSkip(this);
    script = await bundle({ contents: ENTRY });
    const config = WingConfigSchema.parse({ host: "10.0.0.1", boxMap: { A: [{ range: [1, 8], device: "DL16" }, { range: [9, 16], device: "S16" }] }, sync: { peerHost: "10.0.0.2" } });
    const engine = new WingSyncEngine();
    const sync = WingSyncConfigSchema.parse(config.sync);
    engine.configure(sync);
    const bridge = new WingBridge(new WingStateCache()).getStatus();
    seed = { config, schema: wingConfigJsonSchema(), bridge: { ...bridge, enabled: true }, sync: { config: sync, status: await engine.status() } };
  });
  after(async () => {
    await browser?.close();
  });
  afterEach(async () => {
    await page?.close();
    page = null;
  });

  async function open(tab: string, width: number, height: number): Promise<AnyPage> {
    touch = width < 1440;
    const p = await (browser as unknown as AnyBrowser).newPage({ viewport: { width, height }, hasTouch: touch, isMobile: touch });
    page = p;
    await p.route("http://wing.test/**", (route) =>
      route.fulfill({
        body: `<!doctype html><html><head><meta name="viewport" content="width=device-width"><style>${css}</style></head><body><div id="root"></div><script>${script}</script></body></html>`,
        contentType: "text/html",
      }),
    );
    await p.goto("http://wing.test/");
    await p.evaluate(`void start(${JSON.stringify({ ...seed, tab })})`);
    return p;
  }

  /** Presses the middle of what `target` (an expression) gives, where it is: Playwright's own click scrolls first. */
  async function press(p: AnyPage, target: string): Promise<void> {
    const at = await p.evaluate<{ x: number; y: number; hit: boolean }>(`(() => {
      const el = ${target};
      const r = el.getBoundingClientRect();
      const x = r.x + r.width / 2, y = r.y + r.height / 2;
      return { x, y, hit: el.contains(document.elementFromPoint(x, y)) || document.elementFromPoint(x, y)?.contains(el) === true };
    })()`);
    expect(at.hit, `${target} on screen, nothing over it`).to.equal(true);
    await (touch ? p.touchscreen.tap(at.x, at.y) : p.mouse.click(at.x, at.y));
    await frames(p, 4);
  }
  const scrollY = (p: AnyPage) => p.evaluate<number>("Math.round(scrollY)");
  const topOf = (p: AnyPage, target: string) => p.evaluate<number>(`Math.round((${target}).getBoundingClientRect().top)`);
  const marked = (p: AnyPage) => p.evaluate<boolean>(`document.querySelector('[role=tab][aria-selected=true]').textContent.includes("•")`);
  const button = (text: string) => `[...document.querySelectorAll("button")].find((b) => b.textContent === ${JSON.stringify(text)})`;

  const TABS = [
    // The last checkbox of the form.
    { tab: "config", edit: "[...document.querySelectorAll('.json-schema-form input[type=checkbox]')].at(-1)", save: button("Save"), marks: true },
    { tab: "sync", edit: "[...document.querySelectorAll('.sync-fieldset > .sync-chips > .sync-chip')].at(-1)", save: button("Save changes"), marks: true },
    // Marked once the field is left: by the tap on Save itself, which must still land on it.
    { tab: "patch", edit: `document.querySelector('[aria-label="Name of S16"]')`, text: "Left", save: `document.querySelector('[data-focus="save-boxes"]')`, marks: false },
    // Each change is saved as it is made.
    { tab: "bridge", edit: "[...document.querySelectorAll('.bridge-tab input[type=checkbox]:not(:disabled)')].at(-1)", save: null, marks: false },
  ] as const;

  for (const { tab, edit, save, marks, ...rest } of TABS) {
    for (const [width, height] of SIZES) {
      it(`${tab} at ${width}x${height}`, async () => {
        const p = await open(tab, width, height);
        await p.waitForFunction(`!!(${edit})`);
        await frames(p, 4);
        // That very control from now on: an edit may bring others after it.
        await p.evaluate(`void (window.edited = ${edit}).scrollIntoView({ block: "center" })`);
        await frames(p, 4);
        const before = await scrollY(p);
        if (tab !== "bridge") {
          expect(before, "scrolled").to.be.greaterThan(20);
        }
        const top = await topOf(p, "window.edited");
        await press(p, "window.edited");
        if ("text" in rest) {
          await p.keyboard.press("Control+a");
          await p.keyboard.type(rest.text);
          await frames(p, 4);
        }
        expect(await marked(p), "marked as edited").to.equal(marks);
        expect(await scrollY(p), "after the first edit").to.equal(before);
        expect(await topOf(p, "window.edited"), "the control where it was").to.equal(top);
        if (save !== null) {
          await p.evaluate(`void (window.save = ${save}).scrollIntoView({ block: "center" })`);
          await frames(p, 4);
          const atSave = await scrollY(p);
          await press(p, save);
          await p.waitForFunction("window.sent.length > 0", undefined, { timeout: 3000 });
          await p.waitForFunction(`!document.querySelector('[role=tab][aria-selected=true]').textContent.includes("•")`, undefined, { timeout: 3000 });
          await frames(p, 4);
          expect(await scrollY(p), "after the save").to.equal(atSave);
        } else {
          expect(await p.evaluate<number>("window.sent.length"), "saved").to.equal(1);
        }
      });
    }
  }

  /** The selected tab, and the inside of its strip (within its border), on screen. */
  const selected = (p: AnyPage) =>
    p.evaluate<{ id: string; top: number; bottom: number; left: number; right: number; from: number; to: number; hidden: number }>(`(() => {
      const tab = document.querySelector("[id^=wing-tab-][aria-selected=true]");
      const strip = tab.parentElement;
      const r = tab.getBoundingClientRect();
      const from = strip.getBoundingClientRect().left + strip.clientLeft;
      return { id: tab.id, top: r.top, bottom: r.bottom, left: r.left, right: r.right, from, to: from + strip.clientWidth, hidden: strip.scrollWidth - strip.clientWidth };
    })()`);
  /** A tab's focus ring: 2px, 2px away from it. */
  const RING = 4;

  // Onto a page that scrolls too: one that does not brings the tabs back on screen by itself.
  it("a tab picked from the bottom of a page is brought back on screen", async () => {
    const p = await open("sync", 360, 780);
    await p.waitForFunction(`document.querySelector(".sync-fieldset") !== null`);
    await p.evaluate("scrollTo(0, document.body.scrollHeight)");
    await frames(p, 4);
    expect((await selected(p)).bottom, "the tabs scrolled out").to.be.lessThan(0);
    await p.evaluate(`document.querySelector("#wing-tab-config").click()`);
    await frames(p, 4);
    expect(await p.evaluate<number>("document.body.scrollHeight - innerHeight"), "a page that scrolls too").to.be.greaterThan(500);
    const tab = await selected(p);
    expect(tab.id).to.equal("wing-tab-config");
    expect(tab.top).to.be.at.least(0);
    expect(tab.bottom).to.be.at.most(780);
  });

  it("a tab picked that the strip hides is scrolled into it, its focus ring whole", async () => {
    const p = await open("mixer", 360, 780);
    const ids = await p.evaluate<string[]>(`[...document.querySelectorAll("[id^=wing-tab-]")].map((t) => t.id)`);
    for (const id of [...ids, ...ids.toReversed()]) {
      await p.evaluate(`document.getElementById("${id}").click()`);
      await frames(p, 4);
      const tab = await selected(p);
      expect(tab.id).to.equal(id);
      expect(tab.hidden, "the strip scrolls").to.be.greaterThan(20);
      expect(tab.left - RING, id).to.be.at.least(tab.from - 0.5);
      expect(tab.right + RING, id).to.be.at.most(tab.to + 0.5);
    }
  });

  it("the selected tab's label growing past the strip's edge (\"Sync\" -> \"Sync •\") scrolls the strip, not the page", async () => {
    const p = await open("sync", 360, 780);
    const edit = "[...document.querySelectorAll('.sync-fieldset > .sync-chips > .sync-chip')].at(-1)";
    await p.waitForFunction(`!!(${edit})`);
    await p.evaluate(`void (window.edited = ${edit}).scrollIntoView({ block: "center" })`);
    // The strip as it is with the tab at its very edge.
    await p.evaluate(`void (() => {
      const tab = document.getElementById("wing-tab-sync"), strip = tab.parentElement;
      strip.scrollLeft += tab.getBoundingClientRect().right + ${RING} - (strip.getBoundingClientRect().left + strip.clientLeft + strip.clientWidth);
    })()`);
    await frames(p, 4);
    const at = await scrollY(p);
    const before = await selected(p);
    expect(before.right + RING, "at the edge").to.be.closeTo(before.to, 1);
    await press(p, "window.edited");
    expect(await marked(p)).to.equal(true);
    const after = await selected(p);
    expect(after.right - after.left, "a longer label").to.be.greaterThan(before.right - before.left + 3);
    expect(after.right + RING).to.be.at.most(after.to + 0.5);
    expect(await scrollY(p)).to.equal(at);
  });
});
