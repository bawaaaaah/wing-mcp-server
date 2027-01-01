// Layout on touch screens, in a real Chrome (UI review of 77e3487): a refusal's lines spread apart by
// the button among its words, an error cut before what to do about it, a passkey's name squashed by
// the error of its Remove. The pages' own markup, with the dashboard's styles.css.
//
// Skipped, saying why, when no Chromium can be started (chrome.ts); REQUIRE_CHROME=1 fails instead.

import { expect } from "chai";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WingBridge } from "../../src/plugins/wing/wing-bridge.js";
import { WingStateCache } from "../../src/plugins/wing/wing-state-cache.js";
import { bundle, chromeOrSkip, frames, servePage, type BrowserLike, type PageLike } from "./chrome.js";
import { mountPage } from "./mount-dashboard.js";
import { loadDashboard, renderDashboard } from "./render-dashboard.js";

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

  async function show(width: number, body: string, height = 1000): Promise<PageLike> {
    page = await (browser as unknown as TouchBrowser).newPage({ viewport: { width, height }, hasTouch: true, isMobile: true });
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

  // UI review: "Waiting for your confirmation…" twice at 360px, the sentence on two lines and the button on its own.
  it("Config at 360px: while the question is open, the bar is as low as with nothing to save", async () => {
    const bar = (line: string, label: string) => `<div class="layout"><div class="layout__content"><div class="card config-actions" id="config-actions"><div class="config-actions__line"><p>${line}</p></div><div class="config-actions__row"><button type="button" class="button--primary config-actions__save">${label}</button><button type="button">Discard</button></div></div></div></div>`;
    const height = (p: PageLike) => p.evaluate<{ bar: number; button: number; scrolls: boolean }>(`(() => ({ bar: document.querySelector(".config-actions").getBoundingClientRect().height, button: document.querySelector("button").getBoundingClientRect().height, scrolls: document.documentElement.scrollWidth > innerWidth }))()`);
    const idle = await height(await show(360, bar("No unsaved changes.", "Save")));
    await page?.close();
    const asking = await height(await show(360, bar("Waiting for your confirmation…", "Waiting…")));
    expect(asking).to.deep.equal(idle);
    expect(asking.scrolls).to.equal(false);
    await page?.close();
    expect((await height(await show(360, bar("Waiting for your confirmation…", "Waiting for your confirmation…")))).bar, "the label it had").to.be.greaterThan(idle.bar);
  });

  it("a device's move: its name's end and \"A → B\" on one line, at 390px and 360px", async () => {
    const { showModeReasonsShown } = await import("../../web/src/pages/show-mode-confirm.js");
    for (const width of [360, 390]) {
      const devices = Array.from({ length: 6 }, (_, i) => `192.168.100.${i + 20}${i % 2 ? " (SM-X700)" : ""}: A -> B`).join(", ");
      const [reason] = showModeReasonsShown([`connected now and moving: ${devices}`]);
      const p = await show(width, `<dialog class="confirm-dialog" open><div class="confirm-dialog__body"><ul><li id="r">${reason}</li></ul></div></dialog>`);
      const parted = await p.evaluate<number>(`(() => {
        const node = document.getElementById("r").firstChild;
        const top = (i) => { const r = document.createRange(); r.setStart(node, i); r.setEnd(node, i + 1); return Math.round(r.getBoundingClientRect().top); };
        const moves = [...node.data.matchAll(/:\\u00a0A\\u00a0→\\u00a0B/g)];
        return moves.filter((m) => top(m.index) !== top(m.index + m[0].length - 1)).length + (moves.length === 6 ? 0 : 100);
      })()`);
      expect(parted, `${width}px`).to.equal(0);
      await page?.close();
      page = null;
    }
  });

  it("Config: several settings refused, the bar lists their names on a phone or a tablet, why under each field; one, or a wider screen, says it all", async () => {
    const one = (id: string) => `<span class="config-refusals__one"><button type="button" class="link-button">${id}</button><span class="config-refusals__why">: ${"The console runs on this machine and already uses this port. ".repeat(2)}</span></span>`;
    const bar = (many: boolean) =>
      `<div class="card config-actions"><div class="config-actions__line"><p class="error"><span class="config-refusals${many ? " config-refusals--many" : ""}">Not saved: ${many ? [one("Console IP address"), one("OSC port"), one("Meter UDP port")].join(" ") : one("OSC port")}</span></p></div></div>`;
    const why = `[...document.querySelectorAll(".config-refusals__why")].map((e) => e.getClientRects().length > 0)`;
    const p = await show(390, bar(true));
    expect(await p.evaluate(why)).to.deep.equal([false, false, false]);
    expect(await p.evaluate<number>(`document.querySelector("p").getBoundingClientRect().height`), "two rows of 44 px at most").to.be.at.most(92);
    await p.close();
    const single = await show(390, bar(false));
    expect(await single.evaluate(why)).to.deep.equal([true]);
    await single.close();
    const tablet = await show(1180, bar(true));
    expect(await tablet.evaluate(why)).to.deep.equal([false, false, false]);
    await tablet.close();
    expect(await (await show(1440, bar(true))).evaluate(why)).to.deep.equal([true, true, true]);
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

  // UI review of 344a933: the count and description 8 px left of the name, and a gap under the name, whose
  // label had grown to 44 px.
  it("Tools: a group's count follows its name, under it, the label still 44 px to tap", async () => {
    const field = (name: string) => `<label class="json-schema-form__field json-schema-form__field--checkbox"><input type="checkbox"><span class="name">${name}</span></label>`;
    for (const width of [390, 820]) {
      const p = await show(
        width,
        `<ul class="tool-group-list"><li class="tool-group-list__item"><div class="tool-group-list__row">${field("Mutes")}<span class="tool-group-list__meta">3/3 tools</span><button type="button" class="tool-group-list__expand">Hide tools</button></div><p class="tool-group-list__description">Mute groups</p></li></ul>`,
      );
      const got = await p.evaluate<{ gap: number; count: number; description: number; label: number }>(`(() => {
        const text = (selector) => { const r = document.createRange(); r.selectNodeContents(document.querySelector(selector)); return r.getBoundingClientRect(); };
        const name = text(".name"), count = text(".tool-group-list__meta"), description = text(".tool-group-list__description");
        return { gap: count.top - name.bottom, count: Math.abs(count.left - name.left), description: Math.abs(description.left - name.left), label: document.querySelector("label").getBoundingClientRect().height };
      })()`);
      expect(got.gap, `${width}: the gap under the name`).to.be.within(-1, 8);
      expect(got.count, `${width}: the count's offset`).to.be.at.most(1);
      expect(got.description, `${width}: the description's offset`).to.be.at.most(1);
      expect(got.label, `${width}: to tap`).to.be.at.least(44);
      await p.close();
    }
  });

  // UI review: a 560 px table in a 298 px frame, cut right after "Recognised by": it looked whole, and the
  // rights, Edit and Delete were past the edge.
  it("Bridge: a device profile's rights, Edit and Delete are on the screen of a phone, a tablet or a narrow window, without scrolling sideways", async () => {
    const { WingBridgeTab } = await loadDashboard<{ WingBridgeTab: unknown }>("pages/WingBridgeTab.js");
    const status = new WingBridge(new WingStateCache()).getStatus();
    const none = status.safes;
    const profiles = [
      { id: "drums", name: "Drummer's tablet", match: { mac: "d2:e2:2d:b9:f4:86", ip: "192.168.20.20", model: "Galaxy Tab S9 Ultra 5G (SM-X916B) Enterprise Edition" }, mode: "allow", scope: "mix", applyGlobal: false, allow: { ...none, bus: [3, 4] }, safes: none, console: "B" },
      { id: "keys", name: "Keys", match: { model: "iPad" }, mode: "safes", scope: "mix", applyGlobal: true, allow: none, safes: { ...none, ch: [1, 2, 3] }, console: "A" },
    ];
    const html = await renderDashboard(WingBridgeTab, {}, [[["wing-bridge"], { ...status, enabled: true, profiles }]]);
    for (const width of [360, 390, 820, 901, 1000, 1130, 1180, 1201, 1280]) {
      const p = await show(width, html);
      const got = await p.evaluate<{ outside: string[]; hidden: number; seen: number; short: number }>(`(() => {
        const table = document.querySelector(".profile-actions").closest("table"), frame = table.closest(".table-scroll").getBoundingClientRect();
        const parts = [...table.querySelectorAll("tbody td, tbody button")];
        const out = (e) => { const r = e.getBoundingClientRect(); return r.width === 0 || r.left < frame.left - 1 || r.right > Math.min(frame.right, innerWidth) + 1; };
        const buttons = [...table.querySelectorAll("tbody button")];
        return { outside: parts.filter(out).map((e) => e.textContent), hidden: table.closest(".table-scroll").scrollWidth - table.closest(".table-scroll").clientWidth, seen: buttons.length, short: Math.min(...buttons.map((e) => e.getBoundingClientRect().height)) };
      })()`);
      expect(got.outside, `${width}: past the edge`).to.deep.equal([]);
      expect(got.hidden, `${width}: scrolled sideways`).to.be.at.most(1);
      expect(got.seen).to.equal(4);
      expect(got.short, `${width}: to tap`).to.be.at.least(44);
      await p.close();
    }
  });

  // UI review: a long path pushed the reason past the edge of an iPad held upright.
  it("Bridge: a blocked write's reason is on the screen of a tablet or a narrow window beside a long path and an IPv6 address", async () => {
    const { WingBridgeTab } = await loadDashboard<{ WingBridgeTab: unknown }>("pages/WingBridgeTab.js");
    const longPath = "/$ctl/lib/$actionidx/a/very/long/path/to/break/somewhere";
    expect(longPath).to.have.length(56);
    const recentBlocks = [
      { at: "2026-01-01T20:15:41.000Z", client: "[fe80::1c2b:3aff:fe4d:5e6f%eth0]:50412", console: "B", path: "/ch/12/fdr", reason: "global safes: channel 12" },
      { at: "2026-01-01T20:15:42.000Z", client: "[2001:0db8:85a3:0000:0000:8a2e:0370:7334]:50412", console: "B", path: longPath, reason: "now routed to console A: disconnected so it reconnects there" },
      { at: "2026-01-01T20:15:43.000Z", client: "192.168.100.120:50412", console: "A", path: "/ch/12/fdr", reason: "global safes: channel 12" },
    ];
    const html = await renderDashboard(WingBridgeTab, {}, [[["wing-bridge"], { ...new WingBridge(new WingStateCache()).getStatus(), enabled: true, recentBlocks }]]);
    for (const width of [481, 560, 640, 641, 692, 720, 721, 820, 980, 1180]) {
      const p = await show(width, html);
      const got = await p.evaluate<{ scrolls: number; outside: string[]; short: number; stacked: boolean; app: number }>(`(() => {
        const table = document.querySelector(".blocks-table"), frame = table.parentElement;
        const edge = Math.min(frame.getBoundingClientRect().right, innerWidth) + 1;
        return {
          scrolls: frame.scrollWidth - frame.clientWidth,
          outside: [...table.querySelectorAll("td, code")].filter((e) => e.getBoundingClientRect().right > edge).map((e) => e.textContent),
          short: [...table.querySelectorAll("tbody code")].at(-1).getClientRects().length,
          stacked: getComputedStyle(table.querySelector("tbody tr")).display === "grid",
          // The lines the IPv4 address itself takes, its port with it as the bridge says it.
          app: (() => { const range = document.createRange(); range.selectNodeContents(table.querySelector("tbody tr:last-child .blocks-table__app")); return new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size; })(),
        };
      })()`);
      expect(got, `${width}px`).to.deep.equal({ scrolls: 0, outside: [], short: 1, stacked: width <= 720, app: 1 });
      await p.close();
    }
  });

  // UI review: "192.168.100.121:504" over "12", the path and the reason taking what the address needed.
  it("Bridge: a blocked write's IPv4 address stays on one line beside a long path and a long reason", async () => {
    const { WingBridgeTab } = await loadDashboard<{ WingBridgeTab: unknown }>("pages/WingBridgeTab.js");
    const recentBlocks = [{ at: "2026-01-01T20:15:42.000Z", client: "192.168.100.121:50412", console: "B", path: "/$ctl/lib/$actionidx/a/path/to/brea", reason: "now routed to console A: disconnected so it reconnects there" }];
    const html = await renderDashboard(WingBridgeTab, {}, [[["wing-bridge"], { ...new WingBridge(new WingStateCache()).getStatus(), enabled: true, recentBlocks }]]);
    for (const width of [721, 768, 820, 1180]) {
      const p = await show(width, html);
      const got = await p.evaluate(`(() => {
        const table = document.querySelector(".blocks-table"), frame = table.parentElement, range = document.createRange();
        range.selectNodeContents(table.querySelector("tbody .blocks-table__app"));
        return { scrolls: frame.scrollWidth - frame.clientWidth, address: new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size };
      })()`);
      expect(got, `${width}px`).to.deep.equal({ scrolls: 0, address: 1 });
      await p.close();
    }
  });

  // UI review: "…/$sta" over "te", "8:15:40" over "PM", an address's port cut in two, a reason of one long word past the edge.
  it("Bridge: a blocked write's path is cut after a slash, its time and its app's port never, a reason of one long word anywhere", async () => {
    const { WingBridgeTab } = await loadDashboard<{ WingBridgeTab: unknown }>("pages/WingBridgeTab.js");
    const at = "2026-01-01T20:15:42.000Z";
    const reason = "now routed to console A: disconnected so it reconnects there";
    const recentBlocks = [
      { at, client: "192.168.100.121:50412", console: "B", path: "/$ctl/lib/$actionidx/a/path/to/$state", reason },
      { at, client: "[2001:db8:85a3:8d3:1319:8a2e:370:7348]:50412", console: "B", path: "/$ctl/lib/$actionidx/a/very/long/path/to/break/somewhere", reason },
      { at, client: "192.168.100.122:50412", console: "A", path: "/$ctl/lib/$actionidx/a/path/to/$state", reason: `refused:${"x".repeat(112)}` },
    ];
    const html = await renderDashboard(WingBridgeTab, {}, [[["wing-bridge"], { ...new WingBridge(new WingStateCache()).getStatus(), enabled: true, recentBlocks }]]);
    for (const width of [390, 721, 740, 768, 820, 900, 1024, 1180, 1280]) {
      const p = await show(width, html);
      const got = await p.evaluate<{ scrolls: number; page: number; paths: string[]; times: number[]; ports: number[]; addresses: number[] }>(`(() => {
        const table = document.querySelector(".blocks-table"), frame = table.parentElement;
        // The text of each line of an element, as it is laid out.
        const linesOf = (element) => {
          const lines = new Map(), walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
          for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            for (let i = 0; i < node.length; i += 1) {
              const range = document.createRange();
              range.setStart(node, i);
              range.setEnd(node, i + 1);
              const top = Math.round(range.getBoundingClientRect().top);
              lines.set(top, (lines.get(top) ?? "") + node.data[i]);
            }
          }
          return [...lines.values()];
        };
        const each = (css) => [...table.querySelectorAll(css)].map(linesOf);
        document.querySelectorAll("tbody td:first-child").forEach((td) => (td.textContent = "8:15:40 PM"));
        return {
          scrolls: frame.scrollWidth - frame.clientWidth,
          page: document.documentElement.scrollWidth - innerWidth,
          paths: each("tbody code").flatMap((lines) => lines.slice(0, -1)),
          times: each("tbody td:first-child").map((lines) => lines.length),
          ports: each("tbody .blocks-table__port").map((lines) => lines.length),
          addresses: each("tbody .blocks-table__app").map((lines) => lines.length).filter((_, i) => i !== 1),
        };
      })()`);
      expect({ ...got, paths: got.paths.filter((line) => !line.endsWith("/")) }, `${width}px`).to.deep.equal({ scrolls: 0, page: 0, paths: [], times: [1, 1, 1], ports: [1, 1, 1], addresses: [1, 1] });
      await p.close();
    }
  });

  // UI review: "Mix: its own bus (not its sends out), le…" cut at 360 and 390 px, for the choice that says what a tablet may do.
  // And "the only ones writable (everythi…" for what the list is; the last column of the blocked writes off the screen, the others' rows tall.
  it("Bridge and Config on a phone: what the only strips writable give is read whole in its select, what it means under it", async () => {
    const BLOCKS = [
      { at: "2026-01-01T20:15:42.000Z", client: "WING Co-Pilot (192.168.100.120)", console: "B", path: "/ch/12/peq/1g", reason: "global safes: channel 12" },
      { at: "2026-01-01T20:15:43.000Z", client: "192.168.100.121:50412", path: "/$ctl/lib/$actionidx/a/very/long/path/to/break/somewhere", reason: "now routed to console A: disconnected so it reconnects there" },
    ];
    const status = { ...new WingBridge(new WingStateCache()).getStatus(), enabled: true, safesMode: "whitelist", recentBlocks: BLOCKS };
    const script = await bundle({
      contents: `
        import { createRoot } from "react-dom/client";
        import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
        import { MemoryRouter } from "react-router-dom";
        import { ConfirmProvider } from "./components/ConfirmDialog.js";
        import { JsonSchemaForm } from "./components/JsonSchemaForm.js";
        import { WingBridgeTab } from "./pages/WingBridgeTab.js";
        import { CONFIG_HINTS } from "./pages/WingPage.js";
        window.fetch = () => new Promise(() => undefined);
        const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
        client.setQueryData(["wing-bridge"], ${JSON.stringify(status)});
        const schema = { properties: { bridgeSafesMode: { type: "string", enum: ["blacklist", "whitelist"] }, bridgeSafesScope: { type: "string", enum: ["mix", "full"] } } };
        const hints = { bridgeSafesMode: { ...CONFIG_HINTS.bridgeSafesMode, shownWith: undefined }, bridgeSafesScope: { ...CONFIG_HINTS.bridgeSafesScope, shownWith: undefined } };
        createRoot(document.getElementById("root")).render(
          <QueryClientProvider client={client}><MemoryRouter><ConfirmProvider>
            <WingBridgeTab />
            <div className="card"><JsonSchemaForm schema={schema} value={{ bridgeSafesMode: "whitelist", bridgeSafesScope: "mix" }} hints={hints} onSubmit={() => undefined} /></div>
          </ConfirmProvider></MemoryRouter></QueryClientProvider>,
        );`,
    });
    for (const width of [360, 390]) {
      const p = await show(width, `<div class="layout"><div class="layout__content" id="root"></div></div>`);
      await p.evaluate(`{ const s = document.createElement("script"); s.textContent = ${JSON.stringify(script)}; document.body.append(s); }`);
      const newProfile = `[...document.querySelectorAll("button")].find((b) => b.textContent === "New profile")`;
      await p.waitForFunction(`${newProfile} !== undefined`);
      await p.evaluate(`${newProfile}.click()`);
      await p.waitForFunction(`document.querySelector(".profile-editor") !== null`);
      await p.evaluate(`{ const rights = [...document.querySelectorAll(".profile-editor select")].find((s) => s.options[0].value === "allow"); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(rights, "allow"); rights.dispatchEvent(new Event("change", { bubbles: true })); }`);
      await p.waitForFunction(`[...document.querySelectorAll("select")].filter((s) => s.querySelector("option[value=mix]")).length === 3`);
      const cut = await p.evaluate<{ list: boolean; text: string; spare: number; help: number }[]>(`[...document.querySelectorAll("select")].filter((s) => s.querySelector("option[value=mix], option[value=whitelist]")).flatMap((select) => {
        const style = getComputedStyle(select), context = document.createElement("canvas").getContext("2d");
        context.font = style.fontWeight + " " + style.fontSize + " " + style.fontFamily;
        // What is left of the box for the text: the arrow takes some 20 px of it.
        const room = select.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - 20;
        return [...select.options].filter((o) => !o.disabled).map((o) => ({ list: select.value === "whitelist", text: o.text, spare: room - context.measureText(o.text).width, help: document.getElementById(select.getAttribute("aria-describedby")).textContent.length }));
      })`);
      expect(cut.filter(({ list }) => list).map(({ text }) => text), `${width}px`).to.deep.equal([1, 2].flatMap(() => ["protected", "the only ones writable"]));
      expect(cut.filter(({ list }) => !list).map(({ text }) => text), `${width}px`).to.deep.equal([1, 2, 3].flatMap(() => ["Mix (levels, own bus)", "Everything"]));
      for (const { list, text, spare, help } of cut) {
        expect(spare, `${width}px: "${text}"`).to.be.at.least(0);
        expect(help, "what it means").to.be.greaterThan(list ? 20 : 100);
      }
      const gap = `(() => { const help = document.getElementById("profile-scope-help"); return help.nextElementSibling.getBoundingClientRect().top - help.getBoundingClientRect().bottom; })()`;
      expect(await p.evaluate<number>(gap), "between the scope's help and the checkbox").to.be.at.least(8);
      const blocks = await p.evaluate<{ scrolls: number; off: number; rows: number[]; said: string }>(`(() => {
        const table = document.querySelector(".blocks-table"), box = table.parentElement;
        return {
          scrolls: box.scrollWidth - box.clientWidth,
          off: [...table.querySelectorAll("td")].filter((td) => td.getBoundingClientRect().right > innerWidth || td.scrollWidth > td.clientWidth).length,
          rows: [...table.querySelectorAll("tbody tr")].map((tr) => tr.getBoundingClientRect().height),
          said: table.querySelector("tbody tr td:last-child").innerText,
        };
      })()`);
      expect({ ...blocks, rows: blocks.rows.length }, `${width}px`).to.deep.equal({ scrolls: 0, off: 0, rows: 2, said: "Reason: global safes: channel 12" });
      const tree = await (p as unknown as { locator(css: string): { ariaSnapshot(): Promise<string> } }).locator(".blocks-table").ariaSnapshot();
      for (const line of ['columnheader "Time"', 'columnheader "Reason"', 'cell "/ch/12/peq/1g"', 'cell "global safes: channel 12"', 'cell "now routed to Console A: disconnected so it reconnects there"']) {
        expect(tree, `${width}px: read as a table`).to.include(line);
      }
      const under = `(() => { const box = (e) => e.getBoundingClientRect(); return ["bridge-list-help", "bridge-scope-help"].map((id) => { const select = document.querySelector("[aria-describedby=" + id + "]"); return Math.round(box(document.getElementById(id)).top - box(select).bottom); }); })()`;
      expect(await p.evaluate<number[]>(under), `${width}px: what each list means, right under it`).to.satisfy((gaps: number[]) => gaps.length === 2 && gaps.every((px) => px >= 0 && px <= 12));
      for (const wide of [660, 1180]) {
        await p.setViewportSize({ width: wide, height: 900 });
        const lists = `(() => { const box = document.querySelector(".bridge-list-choices"), edge = box.getBoundingClientRect().right, [a, b] = [...box.querySelectorAll("select")].map((e) => e.getBoundingClientRect()); return { row: a.top === b.top && a.right < b.left, near: b.left - a.right <= 24, out: Math.max(0, ...[...box.children].map((e) => Math.round(e.getBoundingClientRect().right - edge))) }; })()`;
        expect(await p.evaluate(lists), `${wide}px: side by side, in the card`).to.deep.equal({ row: true, near: true, out: 0 });
      }
      await p.setViewportSize({ width, height: 900 });
      expect(Math.max(...blocks.rows), "a row's height").to.be.at.most(125);
      expect(await p.evaluate<number>("document.documentElement.scrollWidth - innerWidth"), `${width}px: scrolled sideways`).to.be.at.most(0);
      await p.close();
    }
  });

  // UI review: "drawImage… width or height of 0" in the console, the tab drawn before it had a width.
  it("Meters: drawn while the grid has no width, no error; the meters come with the width", async () => {
    const script = await bundle({
      contents: `import { createRoot } from "react-dom/client";
import { MeterGrid } from "./components/MeterGrid";
import { PaintSignal } from "./components/paint-signal";
window.failed = [];
window.addEventListener("error", (e) => failed.push(e.message));
const store = { entries: new Map([["channel:1", { label: "Kick", db: -6 }]]), layoutVersion: 1, signal: new PaintSignal() };
createRoot(document.getElementById("root")).render(<MeterGrid store={store} />);`,
    });
    const p = await show(390, `<div id="root" style="width: 0; overflow: hidden"></div>`);
    await p.evaluate(script);
    await frames(p, 6);
    expect(await p.evaluate("[failed, document.querySelector('canvas').width]")).to.deep.equal([[], 0]);
    await p.evaluate(`document.getElementById("root").style.width = "300px"`);
    await frames(p, 6);
    const drawn = `(() => { const c = document.querySelector("canvas"); return c.width > 0 && c.getContext("2d").getImageData(0, 0, c.width, c.height).data.some((v) => v > 0); })()`;
    expect(await p.evaluate("failed")).to.deep.equal([]);
    expect(await p.evaluate(drawn), "drawn").to.equal(true);
  });

  // UI review: 153 px down at 360 px, the title hidden: the strip of clients, under the fold, brought the page to it.
  it("Connect opens at its top on a phone, the selected client in view in its strip", async () => {
    const script = await bundle({
      contents: `import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ConnectGuidePage } from "./pages/ConnectGuidePage";
window.start = (client) => createRoot(document.getElementById("root")).render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { enabled: false } } })}><MemoryRouter initialEntries={["/connect?client=" + client]}><ConnectGuidePage /></MemoryRouter></QueryClientProvider>);`,
    });
    for (const client of ["claude-code", "raw-http"]) {
      const p = (page = await (browser as unknown as TouchBrowser).newPage({ viewport: { width: 360, height: 640 }, hasTouch: true, isMobile: true }));
      await p.route("http://wing.test/**", (route) =>
        route.fulfill({
          body: `<!doctype html><html><head><meta name="viewport" content="width=device-width"><style>${css}</style></head><body><main class="layout__content"><div id="root"></div></main><script>${script}</script></body></html>`,
          contentType: "text/html",
        }),
      );
      await p.goto("http://wing.test/");
      await p.evaluate(`void start(${JSON.stringify(client)})`);
      await frames(p, 6);
      const got = await p.evaluate<{ y: number; below: boolean; tab: string; inStrip: boolean }>(`(() => {
        const strip = document.querySelector("[role=tablist]"), tab = strip.querySelector("[aria-selected=true]");
        const s = strip.getBoundingClientRect(), t = tab.getBoundingClientRect();
        return { y: scrollY, below: s.bottom > innerHeight, tab: tab.textContent, inStrip: t.left >= s.left && t.right <= s.right };
      })()`);
      expect(got.y, `${client}: scrolled`).to.equal(0);
      expect(got.below, "a strip under the fold, or this checks nothing").to.equal(true);
      expect(got.inStrip, `${got.tab}: in view, sideways`).to.equal(true);
      await p.close();
    }
  });

  // UI review: the pill kept its sentence on one line, and the page scrolled sideways (406 px at 390).
  it("Meters: the pill that says why no meter comes stays within a phone", async () => {
    const { metersOffReason } = await loadDashboard<{ metersOffReason: (health: object) => string | null }>("components/ConsoleOffline.js");
    const reasons = [{ meterListenError: "…" }, { meterStatus: "disconnected" }].map((detail) => metersOffReason({ status: "DEGRADED", detail }));
    for (const width of [360, 390]) {
      for (const text of [...reasons, "No meters: the console is not answering."]) {
        const p = await show(width, `<section class="card"><p class="status-pill status-pill--error"><span class="status-pill__dot"></span><span class="text">${text}</span></p><h2>RTA</h2></section>`);
        const got = await p.evaluate<{ page: number; over: number; dot: number }>(`(() => {
          const pill = document.querySelector(".status-pill").getBoundingClientRect(), text = document.querySelector(".text").getBoundingClientRect();
          return { page: document.documentElement.scrollWidth, over: text.right - pill.right, dot: document.querySelector(".status-pill__dot").getBoundingClientRect().width };
        })()`);
        expect(got.page, `${width}: ${text}`).to.be.at.most(width);
        expect(got.over, `${width}: inside the pill`).to.be.at.most(0);
        expect(got.dot, "the dot not squeezed").to.be.at.least(7);
        await p.close();
      }
    }
  });

  // UI review: the count under a group's name took the taps on the bottom 8 px of its label.
  it("Tools: a tap anywhere on a group's 44 px label ticks it", async () => {
    const p = await show(
      820,
      `<ul class="tool-group-list"><li class="tool-group-list__item"><div class="tool-group-list__row"><label class="json-schema-form__field json-schema-form__field--checkbox"><input type="checkbox"><span class="name">Mutes</span></label><span class="tool-group-list__meta">3/3 tools · 12 KiB of tools</span><button type="button" class="tool-group-list__expand">Hide tools</button></div><p class="tool-group-list__description">Mute groups and all that</p></li></ul>`,
    );
    expect(
      await p.evaluate<number[]>(`(() => {
        const label = document.querySelector("label"), r = label.getBoundingClientRect(), x = r.left + 40, dead = [];
        for (let y = Math.ceil(r.top) + 1; y < r.bottom - 1; y++) if (!label.contains(document.elementFromPoint(x, y))) dead.push(Math.round(y - r.top));
        return dead;
      })()`),
    ).to.deep.equal([]);
  });

  // UI review: the empty label column pushed the text of the Overwrite checkbox under it.
  it("Presets: the Overwrite checkbox and its text share a line on a phone", async () => {
    const { WingPage } = await loadDashboard<{ WingPage: unknown }>("pages/WingPage.js");
    const html = await renderDashboard(WingPage, {}, [], "/wing?tab=presets");
    const field = /<label class="[^"]*">(?:(?!<\/label>).)*Overwrite a preset with the same name<\/span><\/label>/.exec(html)?.[0];
    for (const width of [360, 390]) {
      const p = await show(width, `<section class="card"><div class="param-panel form-stack">${field}</div></section>`);
      const got = await p.evaluate<{ box: number; text: number; gap: number }>(`(() => {
        const box = document.querySelector("input").getBoundingClientRect(), text = document.querySelector("label > span:last-child").getBoundingClientRect();
        return { box: box.top + box.height / 2, text: text.top + text.height / 2, gap: text.left - box.right };
      })()`);
      expect(Math.abs(got.box - got.text), `${width}: on one line`).to.be.lessThan(4);
      expect(got.gap, `${width}: side by side`).to.be.within(0, 16);
      await p.close();
    }
  });

  it("Config: a single refusal's link takes a tap over all its height", async () => {
    for (const width of [390, 820]) {
      const p = await show(
        width,
        `<p style="height: 100px"></p><div class="card config-actions"><div class="config-actions__line"><p class="error"><span class="config-refusals">Not saved: <span class="config-refusals__one"><button type="button" class="link-button">OSC port</button><span class="config-refusals__why">: The console runs on this machine and already uses this port. Pick another one for the bridge, 3223 for example, then save again.</span></span></span></p></div><div class="config-actions__row"><button>Save</button><button>Discard</button></div></div>`,
      );
      expect(
        await p.evaluate<number[]>(`(() => {
          const link = document.querySelector(".link-button"), r = link.getBoundingClientRect(), x = r.left + r.width / 2, dead = [];
          for (let y = Math.ceil(r.top) + 1; y < r.bottom - 1; y++) if (document.elementFromPoint(x, y) !== link) dead.push(Math.round(y - r.top));
          return dead;
        })()`),
        `at ${width}`,
      ).to.deep.equal([]);
      await p.close();
    }
  });

  it("small buttons a finger must hit: All and None, a strip's ⋯, the strip colours are 44 px both ways", async () => {
    const swatches = '<button class="color-picker__swatch"></button>'.repeat(18);
    const strip = (className: string) =>
      `<div class="mixer-strip ${className}"><span class="mixer-strip__index">1</span><span class="mixer-strip__identity">Vox</span><span class="mixer-strip__buttons"><button class="mixer-mute">Mute</button><button class="mixer-solo">Solo</button><button class="mixer-solo strip-menu-button">⋯</button></span><span class="slider-control"><input type="range"></span></div>`;
    for (const width of [390, 820, 1180]) {
      const p = await show(
        width,
        `<div class="bridge-tab"><div class="safe-chips__head"><h3 class="subheading safe-chips__title">Channels</h3><button class="link-button">All</button><button class="link-button">None</button></div></div>
         <div class="color-picker">${swatches}</div>${strip("")}${strip("mixer-strip--stage")}`,
      );
      const got = await p.evaluate<{ small: string[]; over: number; wide: number }>(`(() => {
        const small = [...document.querySelectorAll(".link-button, .mixer-solo, .strip-menu-button, .color-picker__swatch")].map((e) => [e.className, e.getBoundingClientRect()]).filter(([, r]) => r.width < 44 || r.height < 44).map(([c, r]) => c + " " + r.width + "x" + r.height);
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

  // UI review: "margin-left: auto" on each spread Shortcuts and Refresh over a line of their own.
  it("the mixer's toolbar on an iPad: Shortcuts and Refresh side by side, at the end", async () => {
    const tabs = ["Channels", "Aux", "Bus / Main / Matrix", "DCA", "Mute Groups", "Routing", "EQ / Gate / Dyn", "FX", "Fade", "I/O", "Monitor / Solo"];
    for (const solo of ["", `<button type="button" class="solo-indicator">2 soloed · Clear</button>`]) {
      for (const width of [820, 1024, 1180]) {
        const p = await show(
          width,
          `<section class="card"><div class="tabs tabs--sub"><div class="tabs__list">${tabs.map((t) => `<button class="tabs__button">${t}</button>`).join("")}</div><div class="tabs__actions">${solo}<button class="mixer-refresh strip-shortcuts-button">Shortcuts</button><button class="mixer-refresh" id="refresh">Refresh</button></div></div></section>`,
        );
        const got = await p.evaluate<{ gap: number; end: number; level: number }>(`(() => {
          const [a, b, bar] = [document.querySelector(".strip-shortcuts-button"), document.getElementById("refresh"), document.querySelector(".tabs--sub")].map((e) => e.getBoundingClientRect());
          return { gap: b.left - a.right, end: bar.right - b.right, level: Math.abs(a.top - b.top) };
        })()`);
        expect(got.gap, `${width}: between them`).to.be.within(0, 12);
        expect(got.end, `${width}: at the end`).to.be.at.most(1);
        expect(got.level).to.be.at.most(1);
        await p.close();
      }
    }
  });

  // UI review: the frame a sub-tab bar does not draw still rounded what it holds.
  it("the mixer's toolbar wrapped: the corner of Refresh is whole", async () => {
    const tabs = ["Channels", "Aux", "Bus / Main / Matrix", "DCA", "Mute Groups", "Routing", "EQ / Gate / Dyn", "FX", "Fade", "I/O", "Monitor / Solo"];
    const p = await show(
      820,
      `<section class="card"><div class="tabs tabs--sub"><div class="tabs__list">${tabs.map((t) => `<button class="tabs__button">${t}</button>`).join("")}</div><div class="tabs__actions"><button class="mixer-refresh" id="refresh">Refresh</button></div></div></section>`,
    );
    // Within the button's own 6 px corner, outside the 8 px one its bar had: 2.05 px from both edges.
    const got = await p.evaluate<{ wrapped: boolean; hit: string }>(`(() => {
      const r = document.getElementById("refresh").getBoundingClientRect(), first = document.querySelector(".tabs__button").getBoundingClientRect();
      return { wrapped: r.top > first.bottom, hit: document.elementFromPoint(r.right - 2.05, r.bottom - 2.05).id };
    })()`);
    expect(got).to.deep.equal({ wrapped: true, hit: "refresh" });
  });

  // UI review: on a 390 px phone the settings' names, on one line in the console's font, left "900" and "-42" a letter's room.
  it("Sync now's preview on a phone: no number and no word cut in two, nothing past the edge", async () => {
    const values = [
      ["fdr", -42, -5.5], ["dyn.rel", 900, 1250], ["send.MX2.lvl", "-oo", -42], ["dynsc.src", "SELF", "CH.5"], ["in.set.srcauto", 1, 0], ["in.conn.altgrp", "OFF", "CRD"],
      ["name", "Lead vocal", "Backing vocals"], ["flt.hcf", 12000, 900],
    ].map(([key, current, next]) => ({ key, current, next }));
    const report = { ok: true, dryRun: true, totalChanged: values.length, strips: [{ kind: "ch", a: 1, b: 1, edge: "A->B", scopes: [], status: "DRY RUN", changed: values }] };
    const script = await bundle({
      contents: `
        import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
        import { createRoot } from "react-dom/client";
        import { SyncPreviewDialog } from "./pages/SyncPreviewDialog.js";
        const request = {};
        window.fetch = async (url) => new Response(JSON.stringify(String(url).endsWith("/sync/now") ? ${JSON.stringify(report)} : {}), { headers: { "Content-Type": "application/json" } });
        createRoot(document.querySelector("main")).render(<QueryClientProvider client={new QueryClient()}><SyncPreviewDialog request={request} onClose={() => undefined} /></QueryClientProvider>);`,
    });
    page = await servePage(browser as BrowserLike, `<!doctype html><html><head><meta name="viewport" content="width=device-width"><style>${css}</style></head><body><main></main><script>${script}</script></body></html>`);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForFunction(`document.querySelectorAll(".sync-diff__table tbody tr").length === ${values.length}`);
    const got = await page.evaluate<{ cut: string[]; numbers: number; numbersCut: string[]; outside: number }>(`(() => {
      const lines = (node, from, to) => { const r = document.createRange(); r.setStart(node, from); r.setEnd(node, to); return new Set([...r.getClientRects()].map((x) => Math.round(x.top))).size; };
      const cells = [...document.querySelectorAll(".sync-diff__table tbody th, .sync-diff__table tbody td")];
      const cut = cells.flatMap((c) => [...c.firstChild.data.matchAll(/[^\\s-]+/g)].filter((w) => lines(c.firstChild, w.index, w.index + w[0].length) > 1).map((w) => w[0]));
      const numbers = cells.filter((c) => c.tagName === "TD" && /\\d|∞/.test(c.textContent) && !c.textContent.startsWith("CH"));
      const frame = document.querySelector(".sync-dialog__report");
      return { cut, numbers: numbers.length, numbersCut: numbers.filter((c) => lines(c.firstChild, 0, c.firstChild.length) > 1).map((c) => c.textContent), outside: frame.scrollWidth - frame.clientWidth };
    })()`);
    expect(got.cut, "words cut").to.deep.equal([]);
    expect(got.numbers).to.be.at.least(8);
    expect(got.numbersCut, "numbers on two lines").to.deep.equal([]);
    expect(got.outside, "past the edge").to.be.at.most(1);
  });

  // UI review: an invisible character is told as six visible ones, none of them a place to break the line at.
  it("a refusal quoting a long value on a phone: wrapped within its card, a setting's, a checkbox's or a Sync field's", async () => {
    const said = `"10.0.${String.raw`\u200B`.repeat(12)}0.5" has an invisible character in it (U+200B): clear the field.`;
    const { JsonSchemaForm } = await loadDashboard<{ JsonSchemaForm: unknown }>("components/JsonSchemaForm.js");
    const form = await renderDashboard(JsonSchemaForm, {
      schema: { properties: { bridgeBindAddress: { type: "string" }, strict: { type: "boolean" } } },
      value: {},
      onSubmit: () => undefined,
      errors: { bridgeBindAddress: said, strict: said },
    });
    const p = await show(390, [form, `<p class="error">${said}</p>`, `<p class="param-field__error error">${said}</p>`, `<p class="sync-field-error">${said}</p>`, `<p class="card-hint sync-add__error">${said}</p>`].map((html) => `<section class="card">${html}</section>`).join(""));
    const got = await p.evaluate<{ page: number; past: number[] }>(`(() => ({ page: document.documentElement.scrollWidth, past: [...document.querySelectorAll(".card")].map((c) => c.scrollWidth - c.clientWidth) }))()`);
    expect(got).to.deep.equal({ page: 390, past: [0, 0, 0, 0, 0] });
  });

  // UI review: a pasted page quoted in a refusal pushed Save off a phone's screen, the field covered.
  it("Config: however long the message in the bar, Save stays on the screen and most of the page is seen, either way up", async () => {
    for (const [width, screen] of [[390, 844], [844, 390]] as const) {
      const p = await show(
        width,
        `<div style="height: 1500px"></div><div class="card config-actions"><div class="config-actions__line"><p class="error"><span class="config-refusals">Not saved: <span class="config-refusals__one"><button type="button" class="link-button">Bridge interface</button><span class="config-refusals__why">: ${"0123456789".repeat(300)}</span></span></span></p></div><div class="config-actions__row"><button id="save">Save</button><button>Discard</button></div></div>`,
        screen,
      );
      const got = await p.evaluate<{ bar: number; save: number; scrolls: boolean }>(`(() => { const line = document.querySelector(".config-actions__line"); return { bar: document.querySelector(".config-actions").getBoundingClientRect().height / innerHeight, save: document.getElementById("save").getBoundingClientRect().bottom, scrolls: line.scrollHeight > line.clientHeight }; })()`);
      expect(got.bar, `${width} px wide`).to.be.below(0.6);
      expect(got.save).to.be.at.most(screen);
      expect(got.scrolls, "the message is read by scrolling").to.equal(true);
      await p.close();
    }
  });

  // The scrolling room around the message was larger than the bar's padding: what scrolled there painted over its border.
  it("Config: the message scrolls inside the bar's border and off its buttons, its link's ring whole", async () => {
    for (const [width, height] of [[390, 844], [844, 390], [1200, 800]] as const) {
      const p = await show(
        width,
        `<div style="height: 1500px"></div><div class="card config-actions"><div class="config-actions__line"><p class="error"><span class="config-refusals">Not saved: <span class="config-refusals__one"><button type="button" class="link-button">Bridge interface</button><span class="config-refusals__why">: ${"0123456789".repeat(300)}</span></span></span></p></div><div class="config-actions__row"><button id="save">Save</button><button>Discard</button></div></div>`,
        height,
      );
      await p.keyboard.press("Tab");
      const got = await p.evaluate<{ ring: string; inside: boolean; apart: boolean; cut: number }>(`(() => {
        const rect = (selector) => document.querySelector(selector).getBoundingClientRect();
        const bar = rect(".config-actions"), line = rect(".config-actions__line"), link = rect(".link-button"), save = rect("#save"), { outlineStyle, outlineWidth, outlineOffset } = getComputedStyle(document.querySelector(".link-button"));
        const ring = parseFloat(outlineWidth) + parseFloat(outlineOffset);
        return { ring: outlineStyle, inside: line.top >= bar.top + 1 && line.bottom <= bar.bottom - 1, apart: line.bottom <= save.top || line.right <= save.left, cut: line.top - (link.top - ring) };
      })()`);
      expect(got, `${width}x${height}`).to.deep.include({ ring: "solid", inside: true, apart: true });
      expect(got.cut, `${width}x${height}: cut off the ring`).to.be.at.most(0);
      await p.close();
    }
  });

  it("a card's title is an h2 as large as when it was an h3, a heading under it an h3 as large as an h4", async () => {
    const p = await show(820, `<section class="card"><h2>Bridge</h2><h3 class="subheading">Consoles</h3></section><h2>Bare</h2>`);
    const sizes = await p.evaluate<string[]>(`[...document.querySelectorAll("h2, h3")].map((e) => { const s = getComputedStyle(e); const rem = parseFloat(getComputedStyle(document.documentElement).fontSize); return [parseFloat(s.fontSize) / rem, parseFloat(s.marginTop) / parseFloat(s.fontSize), parseFloat(s.marginBottom) / parseFloat(s.fontSize)].map((n) => n.toFixed(2)).join(" "); })`);
    expect(sizes).to.deep.equal(["1.05 0.00 1.00", "1.00 1.33 1.33", "1.05 1.00 1.00"]);
  });
});
