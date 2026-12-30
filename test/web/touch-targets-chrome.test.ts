// What a finger meets, in a real Chrome with touch and the pages' own components: the links of a
// refused Config save (each must go to its own field), the offline banner after a retry, the Identity
// tab's icon category and icons, the Presets tab's checkbox, the Connect page's code.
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
import { WingConfigTab, WingPage } from "./pages/WingPage";
import { ConnectGuidePage } from "./pages/ConnectGuidePage";
import { ConsoleBanner } from "./components/ConsoleOffline";
import { IconField } from "./components/ParamPanel";
const integer = { type: "integer" };
const config = { host: "bad host!", oscPort: 2223, discoveryPort: 2222, meterTcpPort: 2222, meterUdpPort: 8998, bridgeEnabled: true, bridgeOscPort: 8998 };
const schema = { type: "object", properties: { host: { type: "string" }, oscPort: integer, discoveryPort: integer, meterTcpPort: integer, meterUdpPort: integer, bridgeEnabled: { type: "boolean" }, bridgeOscPort: integer } };
const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
client.setQueryData(["plugin-config", "wing"], { config, schema });
const held = (status) => ({ draft: null, dirty: true, status, save() {}, dismiss() {} });
const root = createRoot(document.getElementById("root"));
const draw = (page, at = "/") => root.render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[at]}><main>{page}</main></MemoryRouter></QueryClientProvider>);
window.showRefusal = (problems) => {
  draw(<WingConfigTab held={held({ state: "idle" })} />);
  requestAnimationFrame(() => draw(<WingConfigTab held={held({ state: "error", conflict: false, httpStatus: 422, message: "", problems })} />));
};
window.showBanner = () => draw(<ConsoleBanner health={{ status: "ERROR", errorMessage: "No OSC activity in the last 15s." }} address="192.168.1.20:2223" onConfigTab={false} onRetry={() => undefined} />);
window.showPresets = () => draw(<WingPage />, "/wing?tab=presets");
window.showConnect = () => draw(<ConnectGuidePage />);
window.showIcon = () => draw(<div className="card"><IconField value={200} onChange={() => undefined} /></div>);
`;

type TouchPage = PageLike & { emulateMedia(options: { colorScheme: "light" | "dark" }): Promise<void>;  touchscreen: { tap(x: number, y: number): Promise<void> } };
type TouchBrowser = { newPage(options: { viewport: { width: number; height: number }; hasTouch: boolean; isMobile: boolean }): Promise<TouchPage> };
interface Rect {
  text: string;
  x: number;
  y: number;
  top: number;
  bottom: number;
  height: number;
  width: number;
}

const SIZES = [[360, 780], [390, 844], [430, 932], [820, 1180], [1180, 820], [1440, 900]] as const;
const HOST = { field: "host", message: "host must not contain spaces, control or non-ASCII characters." };
const BRIDGE = { field: "bridgeOscPort", message: 'The console runs on this machine and already uses port 8998: pick another bridge OSC port (e.g. 3223). (Judged with the console\'s host as currently saved, "127.0.0.1": the new one is refused.)' };
const METER = { field: "meterUdpPort", message: "UDP port 8998 is both the meter port (meterUdpPort) and the discovery port of the console (discoveryPort), so the meters could not be received: pick another port for one of them (e.g. meter port 14135)." };

describe("what a finger meets, in Chrome with touch", function () {
  this.timeout(60_000);
  let browser: BrowserLike | null = null;
  let script = "";
  let page: TouchPage | null = null;

  before(async function () {
    browser = await chromeOrSkip(this);
    script = await bundle({ contents: ENTRY });
  });
  after(async () => {
    await browser?.close();
  });
  afterEach(async () => {
    await page?.close();
    page = null;
  });

  async function open(width: number, height: number, show: string): Promise<TouchPage> {
    await page?.close();
    const opened = await (browser as unknown as TouchBrowser).newPage({ viewport: { width, height }, hasTouch: true, isMobile: true });
    page = opened;
    await opened.route("http://wing.test/**", (route) =>
      route.fulfill({
        body: `<!doctype html><html><head><meta name="viewport" content="width=device-width"><style>${css}</style></head><body><div id="root"></div><script>${script}</script></body></html>`,
        contentType: "text/html",
      }),
    );
    await opened.goto("http://wing.test/");
    await opened.evaluate(show);
    await frames(opened, 4);
    return opened;
  }

  const rects = (p: PageLike, selector: string): Promise<Rect[]> =>
    p.evaluate<Rect[]>(
      `[...document.querySelectorAll(${JSON.stringify(selector)})].map((e) => { const r = e.getBoundingClientRect(); return { text: e.textContent, x: r.x + r.width / 2, y: r.y + r.height / 2, top: r.top, bottom: r.bottom, height: r.height, width: r.width }; })`,
    );

  // "Console IP address" focused the bridge's OSC port at 820 px and the meter port at 390: links 47 px
  // tall on lines 22 px apart, the last one over the others.
  const cases = [
    { width: 820, height: 1180, problems: [HOST, BRIDGE, METER], fields: ["host", "bridgeOscPort", "meterUdpPort"], why: false },
    { width: 390, height: 844, problems: [HOST, BRIDGE, METER], fields: ["host", "bridgeOscPort", "meterUdpPort"], why: false },
    // Two took more of an iPad than three: names only from two on.
    { width: 820, height: 1180, problems: [HOST, METER], fields: ["host", "meterUdpPort"], why: false },
    { width: 1180, height: 820, problems: [HOST, BRIDGE, METER], fields: ["host", "bridgeOscPort", "meterUdpPort"], why: false },
    { width: 390, height: 844, problems: [HOST, METER], fields: ["host", "meterUdpPort"], why: false },
  ];
  for (const { width, height, problems, fields, why } of cases) {
    it(`Config, ${problems.length} settings refused at ${width} px: a tap on each name goes to its own field, 44 px each, none over another`, async () => {
      const p = await open(width, height, `showRefusal(${JSON.stringify(problems)})`);
      const links = await rects(p, ".config-refusals .link-button");
      expect(links).to.have.length(fields.length);
      for (const [i, link] of links.entries()) {
        expect(link.height, link.text).to.be.at.least(44);
        const others = links.filter((_, j) => j !== i);
        expect(others.filter((o) => link.top < o.bottom - 0.5 && o.top < link.bottom - 0.5 && Math.abs(link.x - o.x) < (link.width + o.width) / 2), `over ${link.text}`).to.deep.equal([]);
        // Its whole height, the edges too.
        for (const at of [2, link.height / 2, link.height - 2]) {
          // From the top of the page each time: the bar leaves its edge once the page is scrolled to its end.
          await p.evaluate("(document.activeElement.blur(), scrollTo(0, 0))");
          await frames(p);
          const now = (await rects(p, ".config-refusals .link-button"))[i];
          await p.touchscreen.tap(link.x, (now?.top ?? 0) + at);
          expect(await p.evaluate<string | null>(`document.activeElement.getAttribute("data-field")`), `${link.text} at ${Math.round(at)} px`).to.equal(fields[i]);
        }
      }
      const said = await p.evaluate<string>(`document.querySelector(".config-refusals").innerText`);
      expect(said.includes("pick another port"), "the reasons").to.equal(why);
      expect(said, "a setting by its label").to.not.match(/meterUdpPort|discoveryPort/);
      expect(await p.evaluate<number>(`document.getElementById("config-actions").getBoundingClientRect().height`), "the sticky bar").to.be.lessThan(width === 390 ? 190 : 100);
    });
  }

  // 1180x820: three refusals took 27% of the screen; 820x1180: two took twice the room of three.
  for (const [width, height] of SIZES) {
    it(`Config at ${width}x${height}: the bar never takes more room for fewer refusals, nor a third of the screen for many`, async () => {
      const many = ["host", "oscPort", "discoveryPort", "meterTcpPort", "meterUdpPort", "bridgeOscPort"].map((field) => ({ field, message: `${field} is refused. ${"Pick another one. ".repeat(12)}` }));
      const heights: number[] = [];
      for (const problems of [[HOST, METER], [HOST, BRIDGE, METER], many]) {
        const p = await open(width, height, `showRefusal(${JSON.stringify(problems)})`);
        heights.push(await p.evaluate<number>(`document.getElementById("config-actions").getBoundingClientRect().height`));
        expect(await p.evaluate<boolean>(`document.querySelector(".config-refusals__why").getClientRects().length > 0`), "the reasons").to.equal(width > 1180);
        // The last name can be reached, however many.
        await p.focus(".config-refusals__one:last-child .link-button");
        const seen = await p.evaluate<{ link: number; bar: number }>(`(() => { const bar = document.querySelector(".config-refusals").getBoundingClientRect(); const link = document.activeElement.getBoundingClientRect(); return { link: (link.top + link.bottom) / 2, bar: bar.bottom }; })()`);
        expect(seen.link, "the last name").to.be.lessThan(seen.bar);
      }
      const [two = 0, three = 0, six = 0] = heights;
      expect(two, "two and three").to.be.at.most(three);
      expect(six / height, "six").to.be.lessThan(1 / 3);
    });

    it(`Presets at ${width}x${height}: "Overwrite…" stays beside its checkbox`, async () => {
      const p = await open(width, height, "showPresets()");
      await p.waitForFunction(`document.querySelector(".param-field--check") !== null`);
      // As wide as the text gets with Inter installed, or a larger text size: past one line at 360 px.
      await p.evaluate(`void (document.body.style.letterSpacing = "0.06em")`);
      await frames(p);
      const box = (await rects(p, ".param-field--check input"))[0];
      const text = (await rects(p, ".param-field--check input + span"))[0];
      expect(text?.text).to.match(/^Overwrite/);
      expect(text?.top, "under it").to.be.lessThan(box?.y ?? 0);
      expect(text?.bottom, "above it").to.be.greaterThan(box?.y ?? Infinity);
      expect(await p.evaluate<number>("document.documentElement.scrollWidth"), "no sideways scroll").to.be.at.most(width);
    });

    it(`Identity at ${width}x${height}: each icon is 44 px to tap`, async () => {
      const p = await open(width, height, "showIcon()");
      const icons = await rects(p, ".icon-picker__option");
      expect(icons.length).to.be.greaterThan(5);
      expect(Math.min(...icons.flatMap((icon) => [icon.width, icon.height]))).to.be.at.least(44);
      expect(await p.evaluate<number>("document.documentElement.scrollWidth"), "no sideways scroll").to.be.at.most(width);
    });
  }

  // "claude mcp list": 4.40:1, paled by its sentence's opacity.
  for (const colorScheme of ["light", "dark"] as const) {
    it(`Connect page, ${colorScheme}: the code in a sentence reads at 4.5:1`, async () => {
      const p = await open(390, 844, "showConnect()");
      await p.emulateMedia({ colorScheme });
      await p.waitForFunction(`document.querySelector(".meters-status code") !== null`);
      const ratio = await p.evaluate<number>(`(() => {
        const rgb = (color) => (color.match(/[\\d.]+/g) ?? []).map(Number);
        const over = (top, under, a) => top.slice(0, 3).map((c, i) => c * a + under[i] * (1 - a));
        const light = (c) => c.map((v) => (v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
        return Math.min(...[...document.querySelectorAll(".meters-status code")].map((code) => {
          let opacity = 1;
          for (let e = code; e; e = e.parentElement) opacity *= Number(getComputedStyle(e).opacity);
          const card = rgb(getComputedStyle(code.closest(".card")).backgroundColor);
          const ground = over(rgb(getComputedStyle(code).backgroundColor), card, opacity);
          const [a, b] = [light(over(rgb(getComputedStyle(code).color), card, opacity)), light(ground)];
          return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
        }));
      })()`);
      expect(ratio).to.be.at.least(4.5);
    });
  }

  // "Retry" / "now" once the result was beside it.
  it("the offline banner on a phone: Retry now stays on one line, where it was, with how it ended", async () => {
    const p = await open(390, 844, "showBanner()");
    const before = (await rects(p, ".console-banner button"))[0];
    await p.touchscreen.tap(before?.x ?? 0, before?.y ?? 0);
    await p.waitForFunction(`document.querySelector(".console-banner__result").textContent !== ""`);
    const after = (await rects(p, ".console-banner button"))[0];
    expect(after).to.deep.equal(before);
    expect(await p.evaluate<number>(`(() => { const r = document.createRange(); r.selectNodeContents(document.querySelector(".console-banner button")); return new Set([...r.getClientRects()].map((x) => Math.round(x.top))).size; })()`), "lines").to.equal(1);
    expect(await p.evaluate<number>("document.documentElement.scrollWidth"), "no sideways scroll").to.be.at.most(390);
  });

  // 29 px of select: an arrow and no word.
  it("Identity on a phone: the icon category is wide enough to read", async () => {
    const p = await open(390, 844, "showIcon()");
    const select = (await rects(p, "select"))[0];
    expect(select?.width).to.be.at.least(120);
    expect(select?.height).to.be.at.least(44);
    expect(await p.evaluate<number>("document.documentElement.scrollWidth"), "no sideways scroll").to.be.at.most(390);
  });
});
