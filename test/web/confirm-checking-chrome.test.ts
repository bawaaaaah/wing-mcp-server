// A yes pressed while another tab's sign-in is checked, then the check ends (the same operator), in a
// real Chrome (Playwright): where the focus goes is the browser's to say (focus fixup on an element
// removed), which the stand-in DOM of mount-dashboard.ts only imitates.
//
// Review of d110e4e..e389a7d: the yes focused the "Checking who is signed in…" line; once the
// check ended, the line unmounted with the focus in it: the focus fell to <body>, and nothing said a
// yes works again.
//
// Skipped, saying why, when no Chromium can be started (chrome.ts); REQUIRE_CHROME=1 fails instead.

import { expect } from "chai";
import { bundle, chromeOrSkip, servePage, type BrowserLike, type PageLike } from "./chrome.js";

const ENTRY = `
import { createRoot } from "react-dom/client";
import { ConfirmProvider, useConfirm } from "./components/ConfirmDialog.js";
import { draftsFollowToken, draftsSignedInAs } from "./auth/draft-owner.js";
import { getPrincipal, setToken } from "./auth/token-store.js";

function Page() {
  const confirm = useConfirm();
  return (
    <button id="replace" type="button" onClick={() => void confirm({ title: "Replace the preset?", confirmLabel: "Replace" }).then((ok) => { window.answered = ok; })}>
      Replace
    </button>
  );
}

setToken("session-1", "passkey:alice");
draftsSignedInAs(getPrincipal());
// Another tab stores session-2 for the same passkey: checked, the answer held until window.answerCheck().
window.anotherTabSignsIn = () => {
  setToken("session-2", "passkey:alice");
  void draftsFollowToken("session-2", () => new Promise((resolve) => { window.answerCheck = resolve; }));
};
createRoot(document.getElementById("root")).render(
  <ConfirmProvider>
    <Page />
  </ConfirmProvider>,
);
`;

describe("a yes pressed while the sign-in is checked, in Chrome (ConfirmDialog)", function () {
  this.timeout(60_000);
  let browser: BrowserLike | null = null;
  let html = "";
  const pages: PageLike[] = [];

  before(async function () {
    browser = await chromeOrSkip(this);
    const script = await bundle({ contents: ENTRY });
    html = `<!doctype html><html><body><div id="root"></div><script>${script}</script></body></html>`;
  });
  afterEach(async () => {
    for (const page of pages.splice(0)) {
      await page.close();
    }
  });
  after(async () => {
    await browser?.close();
  });

  it("the line keeps the focus while checked; once confirmed, the yes takes it (not <body>), the line still mounted", async () => {
    const page = await servePage(browser as BrowserLike, html);
    pages.push(page);
    await page.waitForFunction("document.getElementById('replace') !== null");
    await page.focus("#replace");
    await page.keyboard.press("Enter");
    await page.waitForFunction("document.querySelector('dialog').open");
    await page.evaluate<void>("window.anotherTabSignsIn()");
    await page.waitForFunction("document.querySelector('.confirm-dialog__checking').textContent !== ''");
    // aria-disabled: Playwright would not click it; the keyboard presses it as an operator does.
    await page.focus(".button--primary");
    await page.keyboard.press("Enter");
    await page.waitForFunction("document.activeElement === document.querySelector('.confirm-dialog__checking')");
    expect(await page.evaluate<boolean>("document.querySelector('dialog').open"), "still asked").to.equal(true);
    await page.evaluate<void>("window.answerCheck()");
    await page.waitForFunction("document.querySelector('.confirm-dialog__checking').textContent === ''");
    // A frame for the focus fixup (an element unmounted with the focus in it loses it then).
    await page.evaluate<void>("new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    expect(await page.evaluate<string>("document.activeElement.textContent"), "the yes").to.equal("Replace");
    expect(await page.evaluate<boolean>("document.activeElement.classList.contains('button--primary')")).to.equal(true);
    expect(await page.evaluate<boolean>("document.querySelector('.confirm-dialog__checking').isConnected"), "the live region kept").to.equal(true);
    await page.keyboard.press("Enter");
    await page.waitForFunction("window.answered !== undefined");
    expect(await page.evaluate<unknown>("window.answered")).to.equal(true);
  });
});
