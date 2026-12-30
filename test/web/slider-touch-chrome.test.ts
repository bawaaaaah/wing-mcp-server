// The dashboard's sliders under a finger, in a real Chrome with touch: on a phone or an iPad the mixer is
// a column of faders, and a swipe to scroll it that began on one moved that fader (the page did not
// scroll, `touch-action: none`), live on the console. A finger along the slider, or a tap, still moves it.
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
import { createRoot } from "react-dom/client";
import { FaderControl, SliderControl } from "./components/SliderControl";
window.sent = [];
function Strip({ index }) {
  const [db, setDb] = useState(-10);
  const [pan, setPan] = useState(0);
  return (<div id={"strip-" + index}>
    <FaderControl label="Level" value={db} onChange={(v) => { window.sent.push(v); setDb(v); }} />
    <SliderControl label="Pan" value={pan} min={-100} max={100} step={1} onChange={(v) => { window.sent.push(v); setPan(v); }} />
  </div>);
}
createRoot(document.getElementById("root")).render(<>{Array.from({ length: 40 }, (_, i) => <Strip key={i} index={i} />)}</>);
`;
/** A browser that sets the value where the finger lands (Chrome waits to know the direction). */
const LANDS = `document.addEventListener("touchstart", (e) => {
  const input = e.target;
  if (input.type !== "range") { return; }
  const box = input.getBoundingClientRect();
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, String(Number(input.min) + (e.touches[0].clientX - box.x) / box.width * (input.max - input.min)));
  input.dispatchEvent(new Event("input", { bubbles: true }));
}, { passive: true });`;

interface Cdp {
  send(method: string, params: object): Promise<unknown>;
}
type TouchPage = PageLike & { context(): { newCDPSession(page: PageLike): Promise<Cdp> } };
type TouchBrowser = { newPage(options: { viewport: { width: number; height: number }; hasTouch: boolean; isMobile: boolean }): Promise<TouchPage> };
type Point = { x: number; y: number };

describe("a slider under a finger, in Chrome with touch (SliderControl.tsx)", function () {
  this.timeout(60_000);
  let browser: BrowserLike | null = null;
  let script = "";
  let page: TouchPage;
  let cdp: Cdp;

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

  async function open(lands: boolean, tall = true): Promise<void> {
    page = await (browser as unknown as TouchBrowser).newPage({ viewport: { width: 390, height: tall ? 800 : 20_000 }, hasTouch: true, isMobile: true });
    await page.setContent(`<!doctype html><html><head><meta name="viewport" content="width=device-width"><style>${css}</style></head><body><div id="root"></div><script>${lands ? LANDS : ""}</script><script>${script}</script></body></html>`);
    await frames(page);
    cdp = await page.context().newCDPSession(page);
  }
  /** A point of strip 5's `nth` slider, `at` (0 to 1) along it. */
  const point = (nth: number, at: number) =>
    page.evaluate<Point>(`(() => { const r = document.querySelectorAll("#strip-5 input")[${nth}].getBoundingClientRect(); return { x: r.x + r.width * ${at}, y: r.y + r.height / 2 }; })()`);
  const touch = (type: "touchStart" | "touchMove" | "touchEnd", touchPoints: Point[]) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints });
  async function swipe(from: Point, by: Point): Promise<void> {
    await touch("touchStart", [from]);
    for (let step = 1; step <= 10; step++) {
      await touch("touchMove", [{ x: from.x + (by.x * step) / 10, y: from.y + (by.y * step) / 10 }]);
      await frames(page);
    }
    await touch("touchEnd", []);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const state = () => page.evaluate<{ sent: number[]; scrolled: number; values: string[] }>(`({ sent: window.sent, scrolled: Math.round(scrollY), values: [...document.querySelectorAll("#strip-5 input")].map((e) => e.value) })`);

  for (const lands of [false, true]) {
    const how = lands ? " (a browser that sets the value where the finger lands)" : "";

    it(`a swipe up from a fader or a pan scrolls the page: the value kept, nothing sent${how}`, async () => {
      for (const nth of [0, 1]) {
        await open(lands);
        const before = await state();
        // Not quite straight, as a thumb goes.
        await swipe(await point(nth, 0.8), { x: 15, y: -200 });
        const after = await state();
        expect(after.scrolled, "scrolled").to.be.greaterThan(100);
        expect(after.sent, "sent").to.deep.equal([]);
        expect(after.values).to.deep.equal(before.values);
        // The next touch is a new one.
        await swipe(await point(nth, 0.5), { x: 80, y: 0 });
        expect((await state()).sent).to.not.be.empty;
        await page.close();
      }
    });

    it(`the same where the page has nothing to scroll${how}`, async () => {
      await open(lands, false);
      const before = await state();
      await swipe(await point(0, 0.8), { x: 5, y: -100 });
      expect(await state()).to.deep.equal(before);
    });

    it(`a finger along it moves it, the page staying where it is${how}`, async () => {
      await open(lands);
      await swipe(await point(0, 0.5), { x: 90, y: 12 });
      const { sent, scrolled, values } = await state();
      expect(scrolled).to.equal(0);
      expect(sent.length, "as it goes").to.be.greaterThan(3);
      expect(sent.at(-1)).to.be.greaterThan(0);
      expect(Number(values[0])).to.be.greaterThan(700);
    });

    // Review: a finger whose pointerup never came left the slider deaf to the next one, a tap or a slide.
    it(`a finger that left without a word does not keep the slider from the next one${how}`, async () => {
      for (const lost of ["pointerup", "pointerup, its capture lost"]) {
        await open(lands);
        await page.evaluate<void>(`(() => {
          window.mute = true;
          for (const type of ["pointerup", "pointercancel"${lost === "pointerup" ? ', "lostpointercapture"' : ""}]) {
            document.addEventListener(type, (e) => { if (window.mute) { e.stopImmediatePropagation(); } }, true);
          }
        })()`);
        // Stuck as it began to be a slide, or before it was anything.
        await touch("touchStart", [await point(1, 0.5)]);
        await touch("touchEnd", []);
        await frames(page);
        await page.evaluate<void>("window.mute = false; window.sent = [];");
        await swipe(await point(1, 0.5), { x: 60, y: 0 });
        const { sent } = await state();
        expect(sent.length, `${lost}: as it goes`).to.be.greaterThan(3);
        expect(sent.at(-1)).to.be.greaterThan(10);
        await swipe(await point(1, 0.8), { x: 5, y: -150 });
        expect((await state()).sent, "and a scroll still sends nothing").to.deep.equal(sent);
        await page.close();
      }
    });

    // Review: the capture lost alone (a dialog opened under the finger) was taken for a tap, and what the finger had set sent.
    it(`a finger whose capture is lost before it was told what it wants sends nothing${how}`, async () => {
      await open(lands);
      await page.evaluate<void>(`document.addEventListener("pointerup", (e) => e.stopImmediatePropagation(), true)`);
      const before = await state();
      await touch("touchStart", [await point(0, 0.9)]);
      await touch("touchEnd", []);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(await state()).to.deep.equal(before);
    });

    it(`a tap on the track puts it there${how}`, async () => {
      await open(lands);
      const at = await point(0, 0.75);
      await touch("touchStart", [at]);
      expect((await state()).sent, "not before the finger lifts").to.deep.equal([]);
      await touch("touchEnd", []);
      await page.waitForFunction("window.sent.length > 0", undefined, { timeout: 3000 });
      expect(Number((await state()).values[0])).to.be.within(720, 780);
    });
  }
});
