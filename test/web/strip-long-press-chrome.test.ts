// A long press on a mixer strip, in a real Chrome with touch: opens the strip's menu as its "⋯" does.
// iOS sends no `contextmenu`, so on an iPad only "⋯" opened it. That is imitated here by keeping
// Chrome's own (Android's) contextmenu from the page; another case lets it through.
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
import { useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { StripActionsProvider, StripRow, useStripList } from "./pages/StripActions";
window.log = [];
const INDICES = Array.from({ length: 40 }, (_, i) => i + 1);
/** A fader as the dashboard's are: its value the page's own, which the console may move (window.move). */
function Live() {
  const [value, setValue] = useState(300);
  window.move = (next) => flushSync(() => setValue(next));
  return <label><input type="range" id="live" min={0} max={1000} value={value} onChange={(e) => { window.log.push("live " + e.target.value); setValue(Number(e.target.value)); }} /><output id="live-shown">{value}</output></label>;
}
function Strips() {
  const list = useStripList("ch", INDICES);
  return INDICES.map((index) => (
    <StripRow key={index} list={list} className="mixer-strip" controls={{
      strip: { kind: "ch", index }, name: "Vox " + index, col: 1, muted: false, soloed: false, fader: 0,
      toggleMute: () => window.log.push("mute " + index), toggleSolo() {}, setFader() {}, setColor() {}, rename: async () => ({ ok: true }),
    }}>
      {({ name, menuButton }) => (<>
        <span className="mixer-strip__index">{index}</span>
        <span className="mixer-strip__identity" id={"name-" + index}>{name}</span>
        <span className="mixer-strip__buttons"><button id={"mute-" + index} onClick={() => window.log.push("tap " + index)}>Mute</button>{menuButton}</span>
        <input type="range" id={"fader-" + index} min={0} max={1000} defaultValue={475} />
        <input type="range" id={"pan-" + index} min={-100} max={100} defaultValue={0} />
      </>)}
    </StripRow>
  ));
}
createRoot(document.getElementById("root")).render(<MemoryRouter><StripActionsProvider><Live /><Strips /></StripActionsProvider></MemoryRouter>);
`;

interface Cdp {
  send(method: string, params: object): Promise<unknown>;
}
type TouchPage = PageLike & { on(event: "console", handler: (message: { type(): string; text(): string }) => void): void; context(): { newCDPSession(page: PageLike): Promise<Cdp> } };
type TouchBrowser = { newPage(options: { viewport: { width: number; height: number }; hasTouch: boolean; isMobile: boolean }): Promise<TouchPage> };
type Point = { x: number; y: number };

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("a long press on a mixer strip, in Chrome with touch (StripActions.tsx)", function () {
  this.timeout(60_000);
  let browser: BrowserLike | null = null;
  let script = "";
  let page: TouchPage;
  let cdp: Cdp;
  /** What Chrome said against the page: errors, and its own "interventions" (a preventDefault ignored). */
  let said: string[] = [];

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

  /** `ios`: the browser's own contextmenu never reaches the page. */
  async function open(ios: boolean, width = 820, height = 1180): Promise<void> {
    page = await (browser as unknown as TouchBrowser).newPage({ viewport: { width, height }, hasTouch: true, isMobile: true });
    said = [];
    page.on("console", (message) => {
      if (/error|warning/.test(message.type())) {
        said.push(message.text());
      }
    });
    const hide = ios ? `window.addEventListener("contextmenu", (e) => { e.preventDefault(); e.stopImmediatePropagation(); }, true);` : "";
    await page.setContent(`<!doctype html><html><head><meta name="viewport" content="width=device-width"><style>${css}</style></head><body><div id="root"></div><script>${hide}</script><script>${script}</script></body></html>`);
    await frames(page);
    cdp = await page.context().newCDPSession(page);
  }
  const middle = (id: string) => page.evaluate<Point>(`(() => { const r = document.getElementById("${id}").getBoundingClientRect(); return { x: r.x + Math.min(r.width / 2, 20), y: r.y + r.height / 2 }; })()`);
  const touch = (type: "touchStart" | "touchMove" | "touchEnd", points: Point[]) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points });
  const menu = () => page.evaluate<string | null>(`document.querySelector("[role=menu]")?.getAttribute("aria-label") ?? null`);
  const log = () => page.evaluate<string[]>("window.log");

  it("no contextmenu (iOS): held on the name, the menu opens at that strip and stays once the finger lifts", async () => {
    await open(true);
    const at = await middle("name-3");
    await touch("touchStart", [at]);
    await wait(250);
    expect(await menu(), "not yet").to.equal(null);
    await wait(500);
    expect(await menu()).to.equal("Ch 3 actions");
    await touch("touchEnd", []);
    await wait(400);
    expect(await menu(), "still open").to.equal("Ch 3 actions");
    expect(await log(), "nothing picked under the finger").to.deep.equal([]);
    expect(await page.evaluate<string>("String(getSelection())"), "no text selected").to.equal("");
  });

  it("with the browser's contextmenu (Android): the same menu, once", async () => {
    await open(false);
    await touch("touchStart", [await middle("name-3")]);
    await wait(900);
    await touch("touchEnd", []);
    await wait(100);
    expect(await page.evaluate<number>(`document.querySelectorAll("[role=menu]").length`)).to.equal(1);
    expect(await menu()).to.equal("Ch 3 actions");
  });

  it("a second finger down anywhere (another strip, its buttons, its fader) ends the press", async () => {
    await open(true);
    const held = await middle("name-3");
    for (const other of [await middle("name-5"), await middle("mute-5"), await middle("fader-5")]) {
      await touch("touchStart", [held]);
      await wait(100);
      await touch("touchStart", [held, other]);
      await wait(700);
      expect(await menu()).to.equal(null);
      await touch("touchEnd", []);
      await wait(50);
    }
  });

  it("a second finger while the menu is held open: the first one lifting picks nothing under it", async () => {
    await open(true);
    const at = await middle("name-3");
    await touch("touchStart", [at]);
    await wait(700);
    expect(await menu()).to.equal("Ch 3 actions");
    // On the menu itself (elsewhere it closes it, as a tap outside does).
    const other = await page.evaluate<Point>(`(() => { const r = document.querySelector("[role=menu]").getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + 4 }; })()`);
    await page.evaluate(`void window.addEventListener("touchend", (e) => window.log.push("stopped " + e.defaultPrevented))`);
    await touch("touchStart", [at, other]);
    await wait(50);
    await touch("touchEnd", [other]);
    await wait(50);
    expect(await log(), "the first finger's tap stopped").to.deep.equal(["stopped true"]);
    await touch("touchEnd", []);
    await wait(400);
    expect(await menu(), "still open").to.equal("Ch 3 actions");
    expect((await log()).filter((entry) => !entry.startsWith("stopped")), "nothing picked").to.deep.equal([]);
  });

  it("a stylus without touch events: the click at its lift does not pick the first item, a later one does", async () => {
    await open(true);
    const pen = (type: string) =>
      `document.getElementById("name-3").dispatchEvent(new PointerEvent("${type}", { bubbles: true, isPrimary: true, pointerType: "pen", pointerId: 9, clientX: 50, clientY: 50 }))`;
    const click = `document.querySelector("[role=menu] [role^=menuitem]").click()`;
    for (const pause of [0, 400]) {
      await page.evaluate(pen("pointerdown"));
      await wait(600);
      expect(await menu()).to.equal("Ch 3 actions");
      await page.evaluate(`void ${pen("pointerup")}`);
      await wait(pause);
      await page.evaluate(click);
      await frames(page);
      // At once, the lift's own click; later, one of its own (nothing is followed any more).
      expect(await menu(), `${pause} ms after`).to.equal(pause === 0 ? "Ch 3 actions" : null);
      if (pause === 0) {
        await page.evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
        await frames(page);
      }
    }
  });

  for (const [name, ios, after] of [["no contextmenu (iOS), at once", true, 0], ["no contextmenu (iOS), later", true, 600], ["the browser's contextmenu (Android)", false, 0]] as const) {
    it(`the finger drifting once the menu is open leaves it open, the page still: ${name}`, async () => {
      await open(ios);
      const at = await middle("name-6");
      await touch("touchStart", [at]);
      await wait(700 + after);
      expect(await menu()).to.equal("Ch 6 actions");
      for (let i = 1; i <= 8; i++) {
        await touch("touchMove", [{ x: at.x, y: at.y - i * 15 }]);
        await wait(16);
      }
      await touch("touchEnd", []);
      await wait(200);
      expect(await menu(), "still open").to.equal("Ch 6 actions");
      expect(await page.evaluate<number>("scrollY"), "not scrolled").to.equal(0);
      expect(await log(), "nothing picked").to.deep.equal([]);
      expect(said, "said by Chrome").to.deep.equal([]);
    });
  }

  it("a scroll the browser makes of the press all the same: no error, the menu left open until the next gesture", async () => {
    await open(true);
    // The browser that does not let a touch be kept from scrolling (iOS, a listener added once it has begun).
    await page.evaluate(`void window.addEventListener("touchmove", (e) => e.stopImmediatePropagation(), { capture: true })`);
    await touch("touchStart", [await middle("name-6")]);
    await wait(700);
    await page.evaluate("window.scrollTo(0, 60)");
    await frames(page, 3);
    expect(await menu(), "that finger's").to.equal("Ch 6 actions");
    await page.evaluate(`(() => {
      const end = new TouchEvent("touchend", { bubbles: true, cancelable: false });
      document.getElementById("name-6").dispatchEvent(end);
    })()`);
    expect(said).to.deep.equal([]);
    await touch("touchEnd", []);
    await page.evaluate(`void window.dispatchEvent(new WheelEvent("wheel"))`);
    await page.evaluate("window.scrollTo(0, 120)");
    await frames(page, 3);
    expect(await menu(), "the next one's").to.equal(null);
  });

  it("the touch cancelled, or lifted off a row drawn again: the Menu key opens the menu afterwards", async () => {
    await open(false);
    const key = `document.getElementById("name-3").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 50, clientY: 50 }))`;
    const close = `document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`;
    const pointer = (type: string) =>
      `document.getElementById("name-3").dispatchEvent(new PointerEvent("${type}", { bubbles: true, isPrimary: true, pointerType: "touch", pointerId: 7, clientX: 50, clientY: 50 }))`;
    for (const end of [`document.getElementById("name-3").dispatchEvent(new TouchEvent("touchcancel", { bubbles: true }))`, pointer("pointerup")]) {
      await page.evaluate(pointer("pointerdown"));
      await wait(600);
      expect(await menu(), end).to.equal("Ch 3 actions");
      await page.evaluate(end);
      await page.evaluate(close);
      await frames(page);
      expect(await menu(), "closed").to.equal(null);
      await page.evaluate(key);
      await frames(page);
      expect(await menu(), end).to.equal("Ch 3 actions");
      await page.evaluate(close);
      await frames(page);
    }
  });

  it("a scroll starting on a strip scrolls, and opens nothing", async () => {
    await open(true);
    const at = await middle("name-8");
    await touch("touchStart", [at]);
    for (let i = 1; i <= 8; i++) {
      await touch("touchMove", [{ x: at.x, y: at.y - i * 20 }]);
    }
    await wait(700);
    expect(await menu()).to.equal(null);
    await touch("touchEnd", []);
    expect(await page.evaluate<number>("scrollY"), "the page scrolled").to.be.greaterThan(50);
  });

  it("a button is tapped as before; a finger held on it or on the fader opens nothing", async () => {
    await open(true);
    await touch("touchStart", [await middle("mute-2")]);
    await touch("touchEnd", []);
    await wait(400);
    expect(await log()).to.deep.equal(["tap 2"]);
    for (const id of ["mute-2", "fader-2"]) {
      await touch("touchStart", [await middle(id)]);
      await wait(700);
      expect(await menu(), id).to.equal(null);
      await touch("touchEnd", []);
    }
  });

  // UI review: the tap that closes a strip's menu moved the fader it landed on (475 -> 617), a pan, or
  // toggled a Mute.
  const values = () => page.evaluate<string>(`["fader-9", "pan-9"].map((id) => document.getElementById(id).value).join()`);
  const openMenu = async (): Promise<void> => {
    const at = await middle("name-1");
    await touch("touchStart", [at]);
    await wait(650);
    await touch("touchEnd", []);
    await wait(50);
    expect(await menu()).to.equal("Ch 1 actions");
  };
  /** 80% along a slider: far from the value it has. */
  const along = (id: string) => page.evaluate<Point>(`(() => { const r = document.getElementById("${id}").getBoundingClientRect(); return { x: r.x + r.width * 0.8, y: r.y + r.height / 2 }; })()`);

  for (const ios of [true, false]) {
    it(`the tap that closes the menu does nothing else: a fader, a pan, Mute; the next one does (${ios ? "no contextmenu" : "with contextmenu"})`, async () => {
      await open(ios);
      for (const id of ["fader-9", "pan-9", "mute-9"]) {
        const at = id === "mute-9" ? await middle(id) : await along(id);
        await openMenu();
        await touch("touchStart", [at]);
        await touch("touchMove", [{ x: at.x - 12, y: at.y }]);
        await touch("touchEnd", []);
        await wait(50);
        expect(await menu(), `${id}: closed`).to.equal(null);
        expect(await values(), id).to.equal("475,0");
        expect(await log(), id).to.deep.equal([]);
      }
      // A tap right after is the operator's own.
      await touch("touchStart", [await middle("mute-9")]);
      await touch("touchEnd", []);
      await wait(100);
      expect(await log()).to.deep.equal(["tap 9"]);
      await touch("touchStart", [await along("fader-9")]);
      await touch("touchEnd", []);
      await wait(100);
      expect(await values()).to.not.match(/^475,/);
      expect(said, "said by Chrome").to.deep.equal([]);
    });
  }

  it("a second finger on a fader while the first still holds the menu open: closed, the fader not moved", async () => {
    await open(true);
    const held = await middle("name-1");
    for (const id of ["fader-9", "pan-9", "mute-9"]) {
      const at = id === "mute-9" ? await middle(id) : await along(id);
      await touch("touchStart", [held]);
      await wait(650);
      expect(await menu()).to.equal("Ch 1 actions");
      await touch("touchStart", [held, at]);
      await touch("touchMove", [held, { x: at.x - 12, y: at.y }]);
      await touch("touchEnd", [held]);
      await touch("touchEnd", []);
      await wait(400);
      expect(await menu(), id).to.equal(null);
      expect(await values(), id).to.equal("475,0");
      expect(await log(), id).to.deep.equal([]);
    }
  });

  // Review of 32931d1: a touch landing while the page still scrolls cannot be kept from it (not cancelable):
  // the fader under it moved.
  it("a touch that cannot be kept from the page closes the menu and still moves no fader, no pan", async () => {
    await open(true);
    await page.evaluate(`void (() => {
      window.late = false;
      window.addEventListener("touchstart", (e) => window.late && Object.defineProperty(e, "cancelable", { value: false }), { capture: true, passive: false });
      for (const type of ["input", "change"]) document.addEventListener(type, (e) => window.log.push(type + " " + e.target.id));
    })()`);
    for (const id of ["fader-9", "pan-9"]) {
      const at = await along(id);
      await openMenu();
      await page.evaluate("void (window.late = true)");
      await touch("touchStart", [at]);
      await touch("touchMove", [{ x: at.x - 12, y: at.y }]);
      await touch("touchEnd", []);
      await page.evaluate("void (window.late = false)");
      await wait(50);
      expect(await menu(), `${id}: closed`).to.equal(null);
      expect(await values(), id).to.equal("475,0");
      expect(await log(), id).to.deep.equal([]);
    }
    await wait(300);
    await touch("touchStart", [await along("fader-9")]);
    await touch("touchEnd", []);
    await wait(50);
    expect(await values(), "the next one is the operator's").to.not.match(/^475,/);
  });

  // Review of 32931d1: the listeners stayed when no pointerup nor pointercancel came, and ate the next click.
  it("a press whose end never comes: the window left, or the same pointer down again, and the next click works", async () => {
    await open(false);
    const mouse = (page as unknown as { mouse: { click(x: number, y: number, options?: { button: string }): Promise<void> } }).mouse;
    const mute = await middle("mute-9");
    const lost = (pointerId: number) => `void document.getElementById("mute-9").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, isPrimary: true, pointerType: "mouse", pointerId: ${pointerId}, button: 0 }))`;
    // The mouse's own pointer (1), and another, over once the window is left.
    for (const [pointerId, then] of [[1, ""], [77, `void window.dispatchEvent(new FocusEvent("blur"))`]] as const) {
      const at = await middle("name-10");
      await mouse.click(at.x, at.y, { button: "right" });
      await frames(page);
      expect(await menu()).to.equal("Ch 10 actions");
      await page.evaluate("void (window.log = [])");
      await page.evaluate(lost(pointerId));
      await page.evaluate(then || "void 0");
      await frames(page);
      expect(await menu()).to.equal(null);
      await mouse.click(mute.x, mute.y);
      expect(await log(), `pointer ${pointerId}`).to.deep.equal(["tap 9"]);
    }
  });

  // Review of dc1689b: put back at the value it had when the press began, the fader showed that one once
  // the console had moved it meanwhile, the page's own value saying otherwise.
  it("a touch that cannot be kept from a fader the console moves meanwhile: the fader ends where the console put it", async () => {
    await open(true);
    await page.evaluate(`void (() => {
      window.late = false;
      window.addEventListener("touchstart", (e) => window.late && Object.defineProperty(e, "cancelable", { value: false }), { capture: true, passive: false });
    })()`);
    const at = await along("live");
    await openMenu();
    await page.evaluate("void (window.late = true)");
    await touch("touchStart", [at]);
    await touch("touchMove", [{ x: at.x - 12, y: at.y }]);
    await page.evaluate("void window.move(700)");
    await touch("touchMove", [{ x: at.x - 24, y: at.y }]);
    await touch("touchEnd", []);
    await wait(50);
    expect(await page.evaluate<string>(`document.getElementById("live").value + " " + document.getElementById("live-shown").textContent`)).to.equal("700 700");
    expect(await log()).to.deep.equal([]);
  });

  // Review of dc1689b: with a finger still down where it closed the menu, another one's tap on a Mute was lost.
  it("a second finger's tap while the press that closed the menu is still held: does what it does, but on the control held", async () => {
    await open(true);
    for (const [held, tapped, expected] of [["mute-9", "mute-10", ["tap 10"]], ["mute-9", "mute-9", []]] as const) {
      await openMenu();
      await page.evaluate("void (window.log = [])");
      const pointer = (type: string, id: string, pointerId: number, isPrimary: boolean) =>
        `void document.getElementById("${id}").dispatchEvent(new PointerEvent("${type}", { bubbles: true, cancelable: true, isPrimary: ${isPrimary}, pointerType: "touch", pointerId: ${pointerId}, detail: ${type === "click" ? 1 : 0} }))`;
      await page.evaluate(pointer("pointerdown", held, 50, true));
      await frames(page);
      expect(await menu(), "closed").to.equal(null);
      await page.evaluate(pointer("pointerdown", tapped, 51, false));
      await page.evaluate(pointer("pointerup", tapped, 51, false));
      await page.evaluate(pointer("click", tapped, 51, false));
      expect(await log(), `${tapped} while ${held} is held`).to.deep.equal(expected);
      // The one held is still kept from what it is on.
      if (held !== tapped) {
        await page.evaluate(pointer("pointerup", held, 50, true));
        await page.evaluate(pointer("click", held, 50, true));
        expect(await log(), `${held} let go`).to.deep.equal(expected);
      }
      await wait(350);
    }
  });

  // Review of dc1689b: a finger's next touch is another pointer, so the "same pointer down again" never came.
  it("a touch whose end never comes: the next touch, another pointer, is the operator's own", async () => {
    await open(true);
    await openMenu();
    await page.evaluate(`void document.getElementById("mute-9").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, isPrimary: true, pointerType: "touch", pointerId: 9000, button: 0 }))`);
    await frames(page);
    expect(await menu()).to.equal(null);
    await touch("touchStart", [await middle("mute-9")]);
    await touch("touchEnd", []);
    await wait(100);
    expect(await log()).to.deep.equal(["tap 9"]);
  });

  // Review of 32931d1: Ctrl+click asks for a menu on a Mac only; elsewhere it toggled the Mute under it.
  it("Ctrl+click outside the menu is a click where it is one (Windows, Linux): it only closes it; on a Mac it goes on to its menu", async () => {
    for (const mac of [false, true]) {
      await open(false);
      if (mac) {
        await page.evaluate(`void Object.defineProperty(navigator, "userAgent", { value: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)" })`);
      }
      const { mouse, keyboard } = page as unknown as { mouse: { click(x: number, y: number, options?: { button: string }): Promise<void> }; keyboard: { down(key: string): Promise<void>; up(key: string): Promise<void> } };
      const at = await middle("name-10");
      await mouse.click(at.x, at.y, { button: "right" });
      await frames(page);
      expect(await menu()).to.equal("Ch 10 actions");
      const mute = await middle("mute-9");
      await keyboard.down("Control");
      await mouse.click(mute.x, mute.y);
      await keyboard.up("Control");
      await frames(page);
      expect(await menu(), String(mac)).to.equal(null);
      // This Chrome is no Mac's: let through, it is a click there.
      expect(await log(), String(mac)).to.deep.equal(mac ? ["tap 9"] : []);
      if (!mac) {
        await page.close();
      }
    }
  });

  it("the mouse: a click elsewhere only closes the menu, a right-click opens the one there, the next click and the keyboard work", async () => {
    await open(false);
    const mouse = (page as unknown as { mouse: { click(x: number, y: number, options?: { button: string }): Promise<void> } }).mouse;
    const rightClick = async (id: string) => {
      const point = await middle(id);
      await mouse.click(point.x, point.y, { button: "right" });
      await frames(page);
    };
    await rightClick("name-1");
    // Past the first menu, which covers the strips under it.
    await rightClick("name-10");
    expect(await menu()).to.equal("Ch 10 actions");
    for (const id of ["fader-9", "mute-9"]) {
      await rightClick("name-10");
      expect(await menu()).to.equal("Ch 10 actions");
      const at = id === "mute-9" ? await middle(id) : await along(id);
      await mouse.click(at.x, at.y);
      await frames(page);
      expect(await menu(), id).to.equal(null);
      expect(await values(), id).to.equal("475,0");
      expect(await log(), id).to.deep.equal([]);
    }
    await page.focus("#mute-9");
    await page.keyboard.press("Enter");
    expect(await log(), "Enter at once").to.deep.equal(["tap 9"]);
    const mute = await middle("mute-9");
    await mouse.click(mute.x, mute.y);
    expect(await log()).to.deep.equal(["tap 9", "tap 9"]);
  });

  // UI review: pressed on its title, a separator or a row's name, the menu lost the keyboard to the page.
  for (const [width, height] of [[360, 780], [390, 844], [430, 932], [820, 1180], [1180, 820], [1440, 900]] as const) {
    it(`a press on the menu's title or a label (a separator) at ${width}x${height}: Escape and the arrows still work`, async () => {
      await open(false, width, height);
      const at = await middle("name-1");
      const mouse = (page as unknown as { mouse: { click(x: number, y: number, options?: { button: string }): Promise<void> } }).mouse;
      // Chrome gives a finger on a 1 px separator the item next to it: the mouse alone meets one.
      for (const part of [".context-menu__title", ".context-menu__swatches > .context-menu__label", ...(width < 1440 ? [] : [".context-menu__separator"])]) {
        await mouse.click(at.x, at.y, { button: "right" });
        await frames(page);
        const point = await page.evaluate<Point>(`(() => { const r = document.querySelector("${part}").getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
        if (width < 1440) {
          await touch("touchStart", [point]);
          await touch("touchEnd", []);
        } else {
          await mouse.click(point.x, point.y);
        }
        await wait(50);
        expect(await menu(), `${part}: left open`).to.equal("Ch 1 actions");
        await page.keyboard.press("ArrowDown");
        expect(await page.evaluate<boolean>(`document.activeElement === document.querySelector("[role=menu] [data-menu-row]")`), `${part}: the first item`).to.equal(true);
        await mouse.click(point.x, point.y);
        await page.keyboard.press("Escape");
        await frames(page);
        expect(await menu(), `${part}: Escape`).to.equal(null);
        expect(await page.evaluate<boolean>("document.activeElement !== document.body"), "the focus back").to.equal(true);
      }
      expect(await log()).to.deep.equal([]);
    });
  }

  it("the strip's text is not selectable by touch, the rename field's is", async () => {
    await open(true);
    const select = (selector: string) => page.evaluate<string>(`getComputedStyle(document.querySelector("${selector}")).userSelect`);
    expect(await select("#name-1")).to.equal("none");
    expect(await select("#fader-1")).to.equal("text");
  });
});
