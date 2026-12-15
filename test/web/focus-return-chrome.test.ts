// Focus after a confirmation, in a real Chrome (Playwright): what the stand-in DOM of
// mount-dashboard.ts can only imitate. The page is a static harness, with the dashboard's own
// focus-return.ts bundled in (esbuild), wired as ConfirmProvider wires it: the control asks, a modal
// <dialog> is answered, close() gives the focus back, rememberFocus runs at the next frame.
//
// Fable reviews and UI review of 6e471ee..c543a94, reproduced in Chrome: close() gives the focus back
// to the control at once (still enabled), so at the frame it is on the control, nobody's "idle" focus:
// rememberFocus stopped there. The control was disabled a moment later (what the answer started), then
// its row removed: the focus fell to <body> (a mic's Delete, an OAuth client's Revoke).
//
// Skipped when no Chromium can be started (none installed for this Playwright). Another build can be
// named with PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH.

import { expect } from "chai";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const load = <T>(...segments: string[]): Promise<T> => import(segments.join("/")) as Promise<T>;

interface PageLike {
  setContent(html: string): Promise<void>;
  focus(selector: string): Promise<void>;
  keyboard: { press(key: string): Promise<void> };
  waitForTimeout(ms: number): Promise<void>;
  evaluate<T>(fn: string): Promise<T>;
}
interface BrowserLike {
  newPage(): Promise<PageLike>;
  close(): Promise<void>;
}
interface Launcher {
  launch(options?: { executablePath?: string }): Promise<BrowserLike>;
}

/** The harness: a section of rows, each with a Delete that asks first, as the dashboard's cards do. */
function harness(script: string): string {
  return `<!doctype html><html><body>
<main id="main" tabindex="-1">
  <section id="mics"><h3>Measurement mics</h3>
    <div class="row" id="row-a"><span>Beta 58</span> <button id="delete-a" type="button">Delete</button></div>
    <div class="row" id="row-b"><span>ECM8000</span> <button id="delete-b" type="button">Delete</button></div>
  </section>
</main>
<dialog id="confirm"><p>Delete the mic?</p><button id="cancel" type="button">Cancel</button> <button id="yes" type="button">Delete</button></dialog>
<script>${script}</script>
<script>
  const dialog = document.getElementById("confirm");
  let back = null;
  let pending = null;
  window.log = [];
  for (const button of document.querySelectorAll("section button")) {
    button.addEventListener("click", () => {
      back = FocusReturn.rememberFocus(document.activeElement, document, {
        idle: (active) => active === null || active === document.body || dialog.contains(active),
      });
      pending = button;
      dialog.showModal();
      document.getElementById("cancel").focus();
    });
  }
  function settle(ok) {
    const button = pending;
    dialog.close();
    const returnFocus = back;
    requestAnimationFrame(() => returnFocus && returnFocus());
    if (!ok) return;
    // What the answer starts: the control disabled a moment later (a mutation's isPending, rendered
    // after the frame), then its row gone once the server answered.
    setTimeout(() => { button.disabled = true; }, 60);
    setTimeout(() => { button.closest(".row").remove(); }, 300);
  }
  document.getElementById("cancel").addEventListener("click", () => settle(false));
  document.getElementById("yes").addEventListener("click", () => settle(true));
</script>
</body></html>`;
}

describe("focus back after a confirmation, in Chrome (focus-return.ts)", function () {
  this.timeout(60_000);
  let browser: BrowserLike | null = null;
  let script = "";

  before(async function () {
    let chromium: Launcher;
    try {
      ({ chromium } = await load<{ chromium: Launcher }>("playwright"));
    } catch {
      this.skip();
      return;
    }
    try {
      browser = await chromium.launch();
    } catch {
      const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
      try {
        browser = executablePath ? await chromium.launch({ executablePath }) : null;
      } catch {
        browser = null;
      }
    }
    if (!browser) {
      this.skip();
      return;
    }
    const esbuild = await load<{ build(options: object): Promise<{ outputFiles: { text: string }[] }> }>("esbuild");
    const built = await esbuild.build({
      entryPoints: [path.join(here, "..", "..", "web", "src", "components", "focus-return.ts")],
      bundle: true,
      format: "iife",
      globalName: "FocusReturn",
      write: false,
      target: "es2022",
    });
    script = (built.outputFiles[0]?.text ?? "").replaceAll("</script", "<\\/script");
  });
  after(async () => {
    await browser?.close();
  });

  async function confirmDelete(): Promise<PageLike> {
    const page = await (browser as BrowserLike).newPage();
    await page.setContent(harness(script));
    await page.focus("#delete-a");
    await page.keyboard.press("Enter");
    await page.focus("#yes");
    await page.keyboard.press("Enter");
    return page;
  }
  const active = (page: PageLike): Promise<string> =>
    page.evaluate<string>("(() => { const a = document.activeElement; return a ? (a.id || a.tagName) : 'null'; })()");

  it("confirm, then the control disabled, then its row removed: the focus is held by the section, never <body>", async () => {
    const page = await confirmDelete();
    await page.waitForTimeout(150);
    expect(await active(page), "the control disabled: held by its section").to.equal("mics");
    await page.waitForTimeout(400);
    expect(await active(page), "its row gone: still the section").to.equal("mics");
    expect(await page.evaluate<string | null>("document.getElementById('mics').getAttribute('aria-label')"), "named for a screen reader").to.equal("Measurement mics");
  });

  it("the section is focusable for that moment only: its tabindex goes once the focus leaves it", async () => {
    const page = await confirmDelete();
    await page.waitForTimeout(550);
    expect(await active(page)).to.equal("mics");
    await page.focus("#delete-b");
    expect(await page.evaluate<boolean>("document.getElementById('mics').hasAttribute('tabindex')")).to.equal(false);
    expect(await page.evaluate<boolean>("document.getElementById('mics').hasAttribute('aria-label')")).to.equal(false);
  });

  it("the window loses the focus while the section holds it (Alt-Tab): the section keeps its tabindex, the focus stays on it", async () => {
    const page = await confirmDelete();
    await page.waitForTimeout(550);
    expect(await active(page)).to.equal("mics");
    // What the browser fires when the window (the tab) loses the focus: a blur on the focused element,
    // which stays the document's activeElement.
    await page.evaluate<void>("document.getElementById('mics').dispatchEvent(new FocusEvent('blur'))");
    expect(await active(page), "still the activeElement").to.equal("mics");
    expect(await page.evaluate<boolean>("document.getElementById('mics').hasAttribute('tabindex')"), "still focusable").to.equal(true);
    // A few frames: Chrome's focus fixup would drop a section no longer focusable on <body>.
    await page.waitForTimeout(100);
    expect(await active(page), "not dropped on <body>").to.equal("mics");
    await page.focus("#delete-b");
    expect(await page.evaluate<boolean>("document.getElementById('mics').hasAttribute('tabindex')"), "taken back once the focus really left").to.equal(false);
  });

  it("Cancel: the focus is back on the control", async () => {
    const page = await (browser as BrowserLike).newPage();
    await page.setContent(harness(script));
    await page.focus("#delete-a");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await page.waitForTimeout(100);
    expect(await active(page)).to.equal("delete-a");
  });
});
