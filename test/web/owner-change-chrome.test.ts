// Another operator signs in while a confirmation dialog is open, in a real Chrome (Playwright): the
// modal <dialog> makes the page behind inert, which the stand-in DOM of mount-dashboard.ts does not.
//
// UI review of c543a94..d110e4e, reproduced in Chromium: OwnerScoped focused the notice (or #main)
// while the dialog was still open (inert: focus() did nothing, and the focus was on the dialog's
// button, not <body>), then the dialog's close() gave the focus back to the button that had asked,
// unmounted by then: the focus fell to <body>.
//
// Skipped, saying why, when no Chromium can be started (chrome.ts); REQUIRE_CHROME=1 fails instead.

import { expect } from "chai";
import { bundle, chromeOrSkip, frames, servePage, type BrowserLike, type PageLike } from "./chrome.js";

const ENTRY = `
import { createRoot } from "react-dom/client";
import { ConfirmProvider, useConfirm } from "./components/ConfirmDialog.js";
import { DraftsDroppedNotice, OwnerScoped } from "./auth/OwnerScoped.js";
import { draftsSignedInAs } from "./auth/draft-owner.js";
import { createDraftStore } from "./components/draft-store.js";

function Page() {
  const confirm = useConfirm();
  return (
    <section>
      <h2>Presets</h2>
      <button id="replace" type="button" onClick={() => void confirm({ title: "Replace the preset?", confirmLabel: "Replace" }).then((ok) => { window.answered = ok; })}>
        Replace
      </button>
    </section>
  );
}

draftsSignedInAs("token:alice");
const patch = createDraftStore("Patch");
window.withDraft = () => patch.set({ n: 1 });
window.signIn = (principal) => draftsSignedInAs(principal);
createRoot(document.getElementById("root")).render(
  <ConfirmProvider>
    <main id="main" tabIndex={-1}>
      <DraftsDroppedNotice />
      <OwnerScoped>
        <Page />
      </OwnerScoped>
    </main>
  </ConfirmProvider>,
);
`;

describe("another operator signs in while a dialog is open, in Chrome (OwnerScoped, ConfirmDialog)", function () {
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

  async function askThenSignIn(withDraft: boolean): Promise<PageLike> {
    const page = await servePage(browser as BrowserLike, html);
    pages.push(page);
    await page.waitForFunction("document.getElementById('replace') !== null");
    if (withDraft) {
      await page.evaluate<void>("window.withDraft()");
    }
    await page.focus("#replace");
    await page.keyboard.press("Enter");
    await page.waitForFunction("document.querySelector('dialog').open");
    await page.evaluate<void>("window.signIn('passkey:bob')");
    // The dialog answered and closed, then the frames OwnerScoped places the focus at.
    await page.waitForFunction("!document.querySelector('dialog').open");
    await frames(page, 3);
    return page;
  }
  const active = (page: PageLike): Promise<string> =>
    page.evaluate<string>("(() => { const a = document.activeElement; return a ? (a.id || a.className || a.tagName) : 'null'; })()");

  it("edits dropped: the dialog closes, answered no, and the focus goes to the notice, not <body>", async () => {
    const page = await askThenSignIn(true);
    expect(await page.evaluate<boolean>("document.querySelector('dialog').open"), "closed").to.equal(false);
    expect(await page.evaluate<unknown>("window.answered"), "answered no").to.equal(false);
    expect(await active(page)).to.equal("drafts-dropped");
  });

  it("nothing dropped: the focus goes to the page (#main), not <body>", async () => {
    const page = await askThenSignIn(false);
    expect(await page.evaluate<boolean>("document.querySelector('dialog').open")).to.equal(false);
    expect(await active(page)).to.equal("main");
  });
});
