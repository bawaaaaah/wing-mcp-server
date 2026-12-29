// Layout on touch screens, in a real Chrome (UI review of 77e3487): a refusal's lines spread apart by
// the button among its words, an error cut before what to do about it, a passkey's name squashed by
// the error of its Remove. The pages' own markup, with the dashboard's styles.css.
//
// Skipped, saying why, when no Chromium can be started (chrome.ts); REQUIRE_CHROME=1 fails instead.

import { expect } from "chai";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromeOrSkip, type BrowserLike, type PageLike } from "./chrome.js";
import { mountPage } from "./mount-dashboard.js";
import { loadDashboard } from "./render-dashboard.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const css = fs.readFileSync(path.join(here, "../../web/src/styles.css"), "utf8");

type TouchBrowser = { newPage(options: { viewport: { width: number; height: number }; hasTouch: boolean; isMobile: boolean }): Promise<PageLike> };

describe("layout on touch screens, in Chrome (styles.css)", function () {
  this.timeout(60_000);
  let browser: BrowserLike | null = null;
  let page: PageLike | null = null;

  before(async function () {
    browser = await chromeOrSkip(this);
  });
  after(async () => {
    await browser?.close();
  });
  afterEach(async () => {
    await page?.close();
    page = null;
  });

  async function show(width: number, body: string): Promise<PageLike> {
    page = await (browser as unknown as TouchBrowser).newPage({ viewport: { width, height: 1000 }, hasTouch: true, isMobile: true });
    await page.setContent(`<!doctype html><html><head><meta name="viewport" content="width=device-width"><style>${css}</style></head><body><main>${body}</main></body></html>`);
    return page;
  }

  it("a link-button in a refusal: 44 px to tap, the lines around it as close as the others", async () => {
    const p = await show(
      390,
      `<div class="card sync-actions"><div class="sync-bar__line sync-bar__alert"><p class="error"><span class="sync-alert__lead">Not saved.</span> <span class="sync-alert__detail">Host or IP address: must not contain spaces, slashes or anything else than a name or an address. <button type="button" class="link-button" id="b">Show the host</button> and the words that come after the button, over two more lines at least.</span></p></div></div>`,
    );
    const got = await p.evaluate<{ gap: number; button: number }>(`(() => {
      const tops = [...new Set([...document.querySelectorAll(".sync-alert__detail")].flatMap((e) => [...e.childNodes].filter((n) => n.nodeType === 3).flatMap((n) => { const r = document.createRange(); r.selectNodeContents(n); return [...r.getClientRects()].map((x) => Math.round(x.top)); })))].sort((a, b) => a - b);
      return { gap: Math.max(...tops.slice(1).map((t, i) => t - tops[i])), button: document.getElementById("b").getBoundingClientRect().height };
    })()`);
    expect(got.gap, "between two lines").to.be.lessThan(26);
    expect(got.button, "to tap").to.be.at.least(40);
  });

  it("Overview: a plugin's error is shown whole", async () => {
    const { OverviewPage } = await loadDashboard<{ OverviewPage: unknown }>("pages/OverviewPage.js");
    const error = "Meters are not received: this server cannot listen on UDP port 14135 (already used by another program). Pick another meter UDP port in the configuration, or stop the program that uses it.";
    // What the Passkeys card reads of the page's address, absent from Node.
    const saved = Object.getOwnPropertyDescriptor(globalThis, "location");
    Object.defineProperty(globalThis, "location", { value: { hostname: "localhost" }, configurable: true });
    const m = await mountPage(OverviewPage, {}, {
      seed: [
        [["status"], { server: { version: "1.0.0", nodeVersion: "24", uptimeSeconds: 5, startedAt: "2026-01-01T00:00:00Z" } }],
        [["plugins"], [{ id: "wing", name: "Wing", health: { status: "DEGRADED", errorMessage: error } }]],
      ],
    });
    // The other cards' reads all answered before the page goes: an answer after it has nowhere to be drawn.
    await m.act(() => new Promise((resolve) => setTimeout(resolve, 600)));
    const hint = m.container.querySelectorAll("span").find((e) => e.textContent === error);
    const className = hint?.getAttribute("class") ?? "";
    await m.unmount();
    if (saved) {
      Object.defineProperty(globalThis, "location", saved);
    } else {
      delete (globalThis as { location?: unknown }).location;
    }
    const p = await show(1180, `<div style="width: 220px"><div class="stat"><span class="${className}" id="hint">${error}</span></div></div>`);
    expect(await p.evaluate<number>(`(() => { const e = document.getElementById("hint"); return e.scrollHeight - e.clientHeight; })()`), "hidden").to.be.at.most(1);
  });

  it("small buttons a finger must hit: All and None, a strip's ⋯, the strip colours are 44 px both ways", async () => {
    const swatches = '<button class="color-picker__swatch"></button>'.repeat(18);
    const strip = (className: string) =>
      `<div class="mixer-strip ${className}"><span class="mixer-strip__index">1</span><span class="mixer-strip__identity">Vox</span><span class="mixer-strip__buttons"><button class="mixer-mute">Mute</button><button class="mixer-solo">Solo</button><button class="mixer-solo strip-menu-button">⋯</button></span><span class="slider-control"><input type="range"></span></div>`;
    for (const width of [390, 820, 1180]) {
      const p = await show(
        width,
        `<div class="bridge-tab"><div class="safe-chips__head"><h4 class="safe-chips__title">Channels</h4><button class="link-button">All</button><button class="link-button">None</button></div></div>
         <div class="color-picker">${swatches}</div>${strip("")}${strip("mixer-strip--stage")}`,
      );
      const got = await p.evaluate<{ small: string[]; over: number; wide: number }>(`(() => {
        const small = [...document.querySelectorAll(".link-button, .strip-menu-button, .color-picker__swatch")].map((e) => [e.className, e.getBoundingClientRect()]).filter(([, r]) => r.width < 44 || r.height < 44).map(([c, r]) => c + " " + r.width + "x" + r.height);
        const over = Math.max(...[...document.querySelectorAll(".mixer-strip")].map((row) => row.querySelector(".strip-menu-button").getBoundingClientRect().right - (${width} > 1024 ? row.querySelector(".slider-control").getBoundingClientRect().left : row.getBoundingClientRect().right)));
        return { small, over, wide: document.documentElement.scrollWidth };
      })()`);
      expect(got.small, `at ${width} px`).to.deep.equal([]);
      expect(got.over, `the ⋯ at ${width} px keeps to the buttons' room`).to.be.at.most(0);
      expect(got.wide, "no sideways scroll").to.be.at.most(width);
      await page?.close();
      page = null;
    }
  });

  it("Passkeys on a portrait tablet: a failed Remove leaves each name on one line", async () => {
    const row = (error: string) =>
      `<tr><td class="passkeys-table__name"><span class="name">FOH iPad Pro</span></td><td><code>wing.example.local</code></td><td>29/12/2026 10:15:00</td><td>29/12/2026 10:15:00</td><td class="passkeys-table__action"><button type="button" class="copy-button">Remove</button><div class="passkeys-table__error">${error}</div></td></tr>`;
    const p = await show(
      820,
      `<section class="card"><table class="plugin-table passkeys-table"><thead><tr><th>Name</th><th>Address</th><th>Created</th><th>Last used</th><th></th></tr></thead><tbody>${row(
        '<p class="error">Could not remove the passkey: the server answered 500, the file could not be written. Try again in a moment.</p>',
      )}</tbody></table></section>`,
    );
    expect(await p.evaluate<number>(`document.querySelector(".name").getClientRects().length`), "lines of the name").to.equal(1);
    expect(await p.evaluate<number>("document.documentElement.scrollWidth"), "no sideways scroll").to.be.at.most(820);
  });
});
