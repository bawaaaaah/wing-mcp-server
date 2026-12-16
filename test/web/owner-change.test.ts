// Another operator signing in at the same desk (another tab, a #token link, the sign-in form after an
// expired session): nothing the operator before left open may act under the new token, and the pages
// start again from what is saved. Mounted for real (mount-dashboard.ts): effects, state and remounts.
//
// UI review of 5d5afe7..6e471ee: ConfirmProvider sits above the Wing page's key, so Alice's open
// "Replace the preset?" (or show mode's question, "Remove the box?") could be confirmed after Bob
// signed in and save her edits with his token; the Tools page's choices (and the other pages' state)
// outlived the change; the edits vanished without a word; a tab left on the sign-in form stayed there
// when another tab signed in.

import { expect } from "chai";
import { mountDashboard, type FakeElement, type Mounted } from "./mount-dashboard.js";
import { loadDashboard, renderDashboard } from "./render-dashboard.js";

interface Owner {
  draftsSignedInAs: (principal: string | null) => void;
  resetDraftOwner: () => void;
  draftsDropped: () => { what: string[] } | null;
  dismissDraftsDropped: () => void;
  ownerGuard: () => () => boolean;
}
interface Drafts {
  createDraftStore: <T>(what: string) => { set: (value: T | null) => void; get: () => T | null };
  discardAllDrafts: () => void;
}
interface Unsaved {
  resetUnsaved: () => void;
  markUnsaved: (what: string) => () => void;
}
interface Questions {
  createQuestions: <O>() => {
    ask: (options: O) => Promise<boolean>;
    answer: (ok: boolean) => void;
    current: () => O | null;
    followOwner: () => () => void;
  };
}
type Component = (props: never) => unknown;

describe("another operator signs in: what the one before left", () => {
  let owner: Owner;
  let drafts: Drafts;
  let unsaved: Unsaved;
  let mounted: Mounted | null = null;
  const settled = (promise: Promise<boolean>): Promise<boolean | "pending"> => Promise.race([promise, new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 20))]);

  before(async () => {
    owner = await loadDashboard<Owner>("auth/draft-owner.js");
    drafts = await loadDashboard<Drafts>("components/draft-store.js");
    unsaved = await loadDashboard<Unsaved>("components/unsaved.js");
  });
  beforeEach(() => {
    owner.resetDraftOwner();
    owner.draftsSignedInAs("token:alice");
  });
  afterEach(async () => {
    await mounted?.unmount();
    mounted = null;
    drafts.discardAllDrafts();
    unsaved.resetUnsaved();
    owner.resetDraftOwner();
  });

  describe("a question asked for the operator before (confirm-questions.ts)", () => {
    it("is answered no when another signs in, and a yes given after that is a no", async () => {
      const { createQuestions } = await loadDashboard<Questions>("components/confirm-questions.js");
      const questions = createQuestions<string>();
      const stop = questions.followOwner();
      try {
        const replace = questions.ask("Replace the preset?");
        expect(questions.current()).to.equal("Replace the preset?");
        owner.draftsSignedInAs("token:alice");
        expect(await settled(replace), "the same operator: still asked").to.equal("pending");
        owner.draftsSignedInAs("passkey:bob");
        expect(await settled(replace)).to.equal(false);
        expect(questions.current()).to.equal(null);
        // Asked for Bob now: his yes is a yes.
        const mine = questions.ask("Delete the preset?");
        questions.answer(true);
        expect(await mine).to.equal(true);
      } finally {
        stop();
      }
      // Not followed (the dialog still drawn a moment): a yes after the change still counts as no.
      const late = questions.ask("Remove the box?");
      owner.draftsSignedInAs("token:carol");
      questions.answer(true);
      expect(await late).to.equal(false);
    });

    it("dismissing the notice of dropped edits is not another operator: the question stays", async () => {
      const { createQuestions } = await loadDashboard<Questions>("components/confirm-questions.js");
      const questions = createQuestions<string>();
      const stop = questions.followOwner();
      try {
        drafts.createDraftStore<{ n: number }>("Patch").set({ n: 1 });
        owner.draftsSignedInAs("passkey:bob");
        const asked = questions.ask("Replace?");
        owner.dismissDraftsDropped();
        expect(await settled(asked)).to.equal("pending");
        questions.answer(true);
        expect(await asked).to.equal(true);
      } finally {
        stop();
      }
    });
  });

  it("ConfirmProvider: Alice's open dialog closes, answered no, when Bob signs in", async () => {
    const { ConfirmProvider, useConfirm } = await loadDashboard<{ ConfirmProvider: Component; useConfirm: () => (options: { title: string }) => Promise<boolean> }>("components/ConfirmDialog.js");
    let ask: ((options: { title: string }) => Promise<boolean>) | null = null;
    function Asker(): null {
      ask = useConfirm();
      return null;
    }
    mounted = await mountDashboard((React) => React.createElement(ConfirmProvider, null, React.createElement(Asker, null)));
    const dialog = mounted.container.querySelector("dialog");
    let answer: Promise<boolean> | null = null;
    await mounted.act(() => {
      answer = (ask as unknown as (options: { title: string }) => Promise<boolean>)({ title: "Replace the preset “Sunday”?" });
    });
    expect(dialog?.open, "shown").to.equal(true);
    expect(mounted.byText("Replace the preset “Sunday”?")).to.have.length(1);
    await mounted.act(() => owner.draftsSignedInAs("passkey:bob"));
    expect(await settled(answer as unknown as Promise<boolean>)).to.equal(false);
    expect(dialog?.open, "closed").to.equal(false);
    expect(mounted.byText("Replace the preset “Sunday”?")).to.have.length(0);
  });

  it("OwnerScoped: what it holds mounts again (its state anew) when the drafts change hands, not otherwise", async () => {
    const { OwnerScoped } = await loadDashboard<{ OwnerScoped: Component }>("auth/OwnerScoped.js");
    let mounts = 0;
    function Page(): unknown {
      const React = (globalThis as unknown as { React: { useState: <T>(init: () => T) => [T] } }).React;
      const [mount] = React.useState(() => ++mounts);
      return `mount ${mount}`;
    }
    mounted = await mountDashboard((React) => React.createElement(OwnerScoped, null, React.createElement(Page, null)));
    expect(mounted.container.textContent).to.equal("mount 1");
    await mounted.act(() => owner.draftsSignedInAs("token:alice"));
    expect(mounted.container.textContent, "the same operator").to.equal("mount 1");
    await mounted.act(() => owner.draftsSignedInAs("passkey:bob"));
    expect(mounted.container.textContent).to.equal("mount 2");
  });

  it("every page is in it: the Wing page, and the app's routes (the Tools page's choices, a passkey's name)", async () => {
    const { OwnerScoped } = await loadDashboard<{ OwnerScoped: Component }>("auth/OwnerScoped.js");
    // Once, by the app's routes, around every page (the Wing page's own OwnerScoped was redundant,
    // review of 6e471ee..c543a94: what the tree holds is checked here, not the source's text).
    const { App } = await loadDashboard<{ App: () => unknown }>("App.js");
    const { Routes } = (await import(["react-router-dom"].join(""))) as { Routes: unknown };
    // App's tree: TokenGate > Layout > OwnerScoped > Routes.
    type El = { type: unknown; props: { children?: unknown } };
    const find = (node: unknown, type: unknown, above: unknown[] = []): unknown[] | null => {
      if (node === null || typeof node !== "object") {
        return null;
      }
      const el = node as El;
      if (el.type === type) {
        return [...above, el.type];
      }
      for (const child of ([] as unknown[]).concat(el.props?.children ?? [])) {
        const found = find(child, type, [...above, el.type]);
        if (found) {
          return found;
        }
      }
      return null;
    };
    const path = find(App(), Routes);
    expect(path, "the routes are drawn").to.not.equal(null);
    expect(path).to.include(OwnerScoped);
  });

  describe("the notice of dropped edits", () => {
    it("names what was unsaved when another operator signed in, until dismissed", async () => {
      drafts.createDraftStore<{ n: number }>("Patch").set({ n: 1 });
      unsaved.markUnsaved("Tools");
      owner.draftsSignedInAs("passkey:bob");
      expect(owner.draftsDropped()?.what).to.have.members(["Patch", "Tools"]);
      const { DraftsDroppedNotice } = await loadDashboard<{ DraftsDroppedNotice: Component }>("auth/OwnerScoped.js");
      const html = await renderDashboard(DraftsDroppedNotice, {});
      expect(html).to.match(/role="status"/);
      expect(html).to.match(/Another operator signed in: the changes not saved here before \((Patch, Tools|Tools, Patch)\) were discarded\./);
      owner.dismissDraftsDropped();
      expect(owner.draftsDropped()).to.equal(null);
      expect(await renderDashboard(DraftsDroppedNotice, {}), "the live region alone, empty").to.equal('<div role="status" class="drafts-dropped__live"></div>');
    });

    // UI review of 6e471ee..c543a94: the region came with its text already in it (not announced by
    // every screen reader); Dismiss, its button gone, left the focus on <body>; so did the pages
    // mounted again for Bob when the focus was in them.
    it("is a live region there before its text, and Dismiss sends the focus to the page, not <body>", async () => {
      const { DraftsDroppedNotice } = await loadDashboard<{ DraftsDroppedNotice: Component }>("auth/OwnerScoped.js");
      mounted = await mountDashboard((React) => React.createElement("main", { id: "main", tabIndex: -1 }, React.createElement(DraftsDroppedNotice, null)));
      const region = mounted.container.querySelector("div");
      expect(region?.getAttribute("role")).to.equal("status");
      expect(region?.textContent).to.equal("");
      drafts.createDraftStore<{ n: number }>("Patch").set({ n: 1 });
      await mounted.act(() => owner.draftsSignedInAs("passkey:bob"));
      expect(mounted.container.querySelector("div"), "the same region, now with its text").to.equal(region);
      expect(region?.textContent).to.include("Another operator signed in");
      const dismiss = mounted.byText("Dismiss")[0];
      dismiss?.focus();
      await mounted.click(dismiss as FakeElement);
      expect(region?.textContent).to.equal("");
      expect(mounted.doc.activeElement.id).to.equal("main");
    });

    it("the page mounted again with the focus in it: the focus goes to the notice, else to #main", async () => {
      const { DraftsDroppedNotice, OwnerScoped } = await loadDashboard<{ DraftsDroppedNotice: Component; OwnerScoped: Component }>("auth/OwnerScoped.js");
      mounted = await mountDashboard((React) =>
        React.createElement(
          "main",
          { id: "main", tabIndex: -1 },
          React.createElement(DraftsDroppedNotice, null),
          React.createElement(OwnerScoped, null, React.createElement("button", { type: "button" }, "Save")),
        ),
      );
      mounted.byText("Save")[0]?.focus();
      drafts.createDraftStore<{ n: number }>("Patch").set({ n: 1 });
      // Placed at the next frame (a dialog left open is closed first: owner-change-chrome.test.ts).
      await mounted.act(() => owner.draftsSignedInAs("passkey:bob"));
      await mounted.act(() => mounted?.doc.frame());
      expect(mounted.doc.activeElement.className, "the notice, read out").to.equal("drafts-dropped");
      await mounted.act(() => owner.dismissDraftsDropped());
      mounted.byText("Save")[0]?.focus();
      await mounted.act(() => owner.draftsSignedInAs("passkey:carol"));
      await mounted.act(() => mounted?.doc.frame());
      expect(mounted.doc.activeElement.id, "nothing dropped: the page").to.equal("main");
    });

    // UI review of c543a94..d110e4e: a change that dropped nothing sent the focus to the notice left
    // from the change before, as if it told of this one.
    it("a change that drops nothing: the notice not read yet stays, as it was, and the focus goes to the page", async () => {
      const { DraftsDroppedNotice, OwnerScoped } = await loadDashboard<{ DraftsDroppedNotice: Component; OwnerScoped: Component }>("auth/OwnerScoped.js");
      mounted = await mountDashboard((React) =>
        React.createElement(
          "main",
          { id: "main", tabIndex: -1 },
          React.createElement(DraftsDroppedNotice, null),
          React.createElement(OwnerScoped, null, React.createElement("button", { type: "button" }, "Save")),
        ),
      );
      drafts.createDraftStore<{ n: number }>("Patch").set({ n: 1 });
      await mounted.act(() => owner.draftsSignedInAs("passkey:bob"));
      await mounted.act(() => mounted?.doc.frame());
      const told = owner.draftsDropped();
      mounted.byText("Save")[0]?.focus();
      await mounted.act(() => owner.draftsSignedInAs("passkey:carol"));
      await mounted.act(() => mounted?.doc.frame());
      expect(owner.draftsDropped(), "the notice as it was").to.deep.equal(told);
      expect(mounted.container.textContent).to.include("Another operator signed in");
      expect(mounted.doc.activeElement.id, "the page, not the old notice").to.equal("main");
    });

    it("says nothing when nothing was unsaved, nor for the same operator", async () => {
      owner.draftsSignedInAs("passkey:bob");
      expect(owner.draftsDropped()).to.equal(null);
      drafts.createDraftStore<{ n: number }>("Patch").set({ n: 1 });
      owner.draftsSignedInAs("passkey:bob");
      expect(owner.draftsDropped()).to.equal(null);
    });
  });

  it("ownerGuard: a write begun for one operator knows when another has signed in", () => {
    const stillAlice = owner.ownerGuard();
    owner.draftsSignedInAs("token:alice");
    expect(stillAlice()).to.equal(true);
    owner.draftsSignedInAs("passkey:bob");
    expect(stillAlice()).to.equal(false);
  });

  describe("a tab left on the sign-in form", () => {
    const host = globalThis as Record<string, unknown>;
    const saved = new Map<string, PropertyDescriptor | undefined>();
    let verified = 0;
    beforeEach(() => {
      for (const key of ["fetch", "location", "history"]) {
        saved.set(key, Object.getOwnPropertyDescriptor(host, key));
      }
      verified = 0;
      Object.assign(host, {
        location: { hash: "", pathname: "/", search: "", hostname: "localhost" },
        history: { state: null, replaceState: () => undefined },
        fetch: async (url: string) => {
          if (url === "/api/auth/verify") {
            verified += 1;
          }
          return new Response(JSON.stringify(url === "/api/auth/verify" ? { ok: true } : { available: false }), { status: 200, headers: { "Content-Type": "application/json" } });
        },
      });
    });
    afterEach(async () => {
      // Unmounted while the stand-ins are still there (the gate's effects read them).
      await mounted?.unmount();
      mounted = null;
      const tokens = await loadDashboard<{ clearToken: () => void }>("auth/token-store.js");
      tokens.clearToken();
      for (const [key, descriptor] of saved) {
        if (descriptor) {
          Object.defineProperty(host, key, descriptor);
        } else {
          delete host[key];
        }
      }
    });

    it("signs in when another tab does (the token set there), rather than waiting for a reload", async () => {
      const tokens = await loadDashboard<{ clearToken: () => void; setToken: (token: string, principal?: string | null) => void }>("auth/token-store.js");
      tokens.clearToken();
      const { TokenGate } = await loadDashboard<{ TokenGate: Component }>("auth/TokenGate.js");
      mounted = await mountDashboard((React) => React.createElement(TokenGate, null, "the app"));
      await mounted.act(() => new Promise((resolve) => setTimeout(resolve, 10)));
      expect(mounted.byText("Connect"), "the sign-in form").to.have.length(1);
      // What the storage event from the other tab does here: the token store tells its listeners.
      await mounted.act(async () => {
        tokens.setToken("bob-token");
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      expect(verified).to.equal(1);
      expect(mounted.container.textContent).to.equal("the app");
    });

    // Was a regex over TokenGate.tsx's source (draft-owner.test.ts): now what the mounted gate does.
    it("signed in, another tab's token: the gate has the server check it, then the drafts are judged (another operator's dropped)", async () => {
      const tokens = await loadDashboard<{ clearToken: () => void; setToken: (token: string, principal?: string | null) => void }>("auth/token-store.js");
      tokens.setToken("alice-token");
      owner.resetDraftOwner();
      const { TokenGate } = await loadDashboard<{ TokenGate: Component }>("auth/TokenGate.js");
      mounted = await mountDashboard((React) => React.createElement(TokenGate, null, "the app"));
      await mounted.act(() => new Promise((resolve) => setTimeout(resolve, 10)));
      expect(mounted.container.textContent).to.equal("the app");
      expect(verified, "at load").to.equal(1);
      const patch = drafts.createDraftStore<{ n: number }>("Patch");
      patch.set({ n: 1 });
      await mounted.act(async () => {
        tokens.setToken("bob-token");
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      expect(verified, "the new token checked").to.equal(2);
      expect(patch.get(), "Alice's draft dropped once Bob's token is confirmed").to.equal(null);
      expect(owner.draftsDropped()?.what).to.deep.equal(["Patch"]);
      expect(mounted.container.textContent, "the page kept").to.equal("the app");
    });

    // Review of d110e4e..e389a7d: a token set in another tab while the gate was loading was
    // ignored: the check under way answered for the old token, then the drafts went to the new one's
    // operator, never checked.
    it("loading, another tab's token: once the check under way is answered, the new token is checked in turn", async () => {
      const tokens = await loadDashboard<{ clearToken: () => void; setToken: (token: string, principal?: string | null) => void }>("auth/token-store.js");
      tokens.setToken("alice-token");
      owner.resetDraftOwner();
      const checked: string[] = [];
      let answerFirst: () => void = () => undefined;
      const ok = (): Response => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
      host.fetch = (url: string, init: { headers?: Headers } = {}) => {
        if (url !== "/api/auth/verify") {
          return Promise.resolve(new Response(JSON.stringify({ available: false }), { status: 200, headers: { "Content-Type": "application/json" } }));
        }
        checked.push(new Headers(init.headers).get("Authorization") ?? "");
        return checked.length === 1 ? new Promise<Response>((resolve) => (answerFirst = () => resolve(ok()))) : Promise.resolve(ok());
      };
      const { TokenGate } = await loadDashboard<{ TokenGate: Component }>("auth/TokenGate.js");
      mounted = await mountDashboard((React) => React.createElement(TokenGate, null, "the app"));
      await mounted.act(async () => {
        tokens.setToken("bob-token");
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      expect(mounted.container.textContent, "still loading").to.equal("Checking authentication...");
      await mounted.act(async () => {
        answerFirst();
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      expect(checked, "Bob's token checked too").to.deep.equal(["Bearer alice-token", "Bearer bob-token"]);
      expect(mounted.container.textContent).to.equal("the app");
    });

    it("what the gate does on a token change (gateOnTokenChange)", async () => {
      const { gateOnTokenChange } = await loadDashboard<{ gateOnTokenChange: (token: string | null, state: string, own?: boolean) => string }>("auth/TokenGate.js");
      expect(gateOnTokenChange(null, "authenticated")).to.equal("sign-in-form");
      expect(gateOnTokenChange("t", "unauthenticated")).to.equal("verify");
      expect(gateOnTokenChange("t", "error")).to.equal("verify");
      expect(gateOnTokenChange("t", "unauthenticated", true), "this tab's own form verifies it").to.equal("none");
      expect(gateOnTokenChange("t", "authenticated")).to.equal("judge-drafts");
      expect(gateOnTokenChange("t", "loading")).to.equal("none");
    });
  });
});
