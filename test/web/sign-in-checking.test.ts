// While a token set in another tab waits for the server's answer (draftsFollowToken), who it stands
// for is not known: nothing is sent with it, and the page says so.
//
// Review of c543a94..d110e4e: a Save without a dialog (Config, Save boxes, Tools) still went out
// under the new token during those seconds (7 s of retries, plus each request's own time, unbounded:
// a verify that never answered kept them forever), though a comment said "a save begun for them is not
// sent"; a yes on a dialog closed it without a word.

import { expect } from "chai";
import { fakeEvent, mountDashboard, mountPage, type FakeElement, type Mounted } from "./mount-dashboard.js";
import { loadDashboard } from "./render-dashboard.js";
import { WingSyncConfigSchema } from "../../src/plugins/wing/wing-config.js";
import { WingSyncEngine } from "../../src/plugins/wing/wing-sync.js";

interface Owner {
  draftsSignedInAs: (principal: string | null) => void;
  draftsFollowToken: (token: string | null, check: (signal: AbortSignal) => Promise<unknown>, options?: { retryMs?: readonly number[]; timeoutMs?: number; wait?: (ms: number) => Promise<void> }) => Promise<void>;
  signInUnconfirmed: () => boolean;
  onDraftOwnerChange: (listener: () => void) => () => void;
  draftsDropped: () => { why: string; what: string[] } | null;
  resetDraftOwner: () => void;
}
interface Tokens {
  setToken: (token: string, principal?: string | null) => void;
  clearToken: () => void;
  getPrincipal: () => string | null;
}
type Component = (props: never) => unknown;

describe("a token set in another tab, not confirmed yet: nothing sent with it", function () {
  this.timeout(10000);
  let owner: Owner;
  let tokens: Tokens;
  let mounted: Mounted | null = null;
  /** Answers the check under way (the same operator: passkey:alice both times). */
  let confirmCheck: () => void = () => undefined;
  let judged: Promise<void> = Promise.resolve();

  before(async () => {
    owner = await loadDashboard<Owner>("auth/draft-owner.js");
    tokens = await loadDashboard<Tokens>("auth/token-store.js");
  });
  beforeEach(() => {
    owner.resetDraftOwner();
    tokens.setToken("session-1", "passkey:alice");
    owner.draftsSignedInAs(tokens.getPrincipal());
  });
  afterEach(async () => {
    const settle = async (): Promise<void> => {
      confirmCheck();
      await judged;
    };
    if (mounted) {
      await mounted.act(settle);
    } else {
      await settle();
    }
    await mounted?.unmount();
    mounted = null;
    tokens.clearToken();
    owner.resetDraftOwner();
    const { configDraftStore } = await loadDashboard<{ configDraftStore: { discard: () => void } }>("pages/config-edits.js");
    configDraftStore.discard();
    const { patchDraftStore } = await loadDashboard<{ patchDraftStore: { discard: () => void } }>("pages/patch-draft.js");
    patchDraftStore.discard();
  });

  /**
   * The live region that says why a Save is held: mounted (empty) before the check starts, so the line
   * is read out when it appears. Returns a check, once the Save is held, that the same region says it
   * and that the Save names it (aria-describedby): a press on a Save that does nothing says why.
   */
  function heldLine(m: Mounted): (save: FakeElement) => void {
    const regions = m.container.querySelectorAll(".sign-in-checking");
    expect(regions, "the live region, mounted before").to.have.length(1);
    const region = regions[0] as FakeElement;
    expect(region.getAttribute("role")).to.equal("status");
    expect(region.textContent, "empty until the check").to.equal("");
    return (save) => {
      expect(region.isConnected, "the same region").to.equal(true);
      expect(region.textContent).to.include("Checking the sign-in…");
      expect(save.getAttribute("aria-describedby"), "the Save names it").to.equal(region.id);
    };
  }

  /** Another tab stores session-2 (the same passkey): checked, its answer held until confirmCheck(). */
  function anotherTabSignsIn(): void {
    tokens.setToken("session-2", "passkey:alice");
    judged = owner.draftsFollowToken("session-2", () => new Promise<void>((resolve) => (confirmCheck = resolve)), { wait: () => Promise.resolve() });
  }

  it("the pages are told when the check starts and when it ends", async () => {
    let told = 0;
    const off = owner.onDraftOwnerChange(() => (told += 1));
    try {
      anotherTabSignsIn();
      expect(owner.signInUnconfirmed()).to.equal(true);
      expect(told, "started").to.equal(1);
      confirmCheck();
      await judged;
      expect(owner.signInUnconfirmed()).to.equal(false);
      expect(told, "the same operator: ended").to.equal(2);
    } finally {
      off();
    }
  });

  it("a check that never answers is given up (aborted), tried again, then the drafts dropped: never held forever", async () => {
    // Review of d110e4e..e389a7d: "then the drafts dropped" was not checked, nor what the notice says.
    const { createDraftStore } = await loadDashboard<{ createDraftStore: <T>(what: string) => { set: (value: T) => void; get: () => T | null } }>("components/draft-store.js");
    const held = createDraftStore<{ n: number }>("Things");
    held.set({ n: 1 });
    tokens.setToken("session-3", "passkey:who");
    const signals: AbortSignal[] = [];
    await owner.draftsFollowToken(
      "session-3",
      (signal) => {
        signals.push(signal);
        return new Promise<void>(() => undefined);
      },
      { retryMs: [1], timeoutMs: 15, wait: () => Promise.resolve() },
    );
    expect(signals).to.have.length(2);
    expect(signals.every((signal) => signal.aborted), "each request aborted").to.equal(true);
    expect(owner.signInUnconfirmed()).to.equal(false);
    expect(held.get(), "the drafts dropped (fail closed)").to.equal(null);
    expect(owner.draftsDropped(), "the notice says why").to.deep.include({ why: "unchecked" });
    expect(owner.draftsDropped()?.what).to.include("Things");
  });

  describe("a confirmation dialog meanwhile", () => {
    it("says why a yes is not taken, its yes aria-disabled; stays open; once confirmed, a yes is a yes", async () => {
      const { ConfirmProvider, useConfirm } = await loadDashboard<{ ConfirmProvider: Component; useConfirm: () => (o: { title: string; confirmLabel?: string }) => Promise<boolean> }>(
        "components/ConfirmDialog.js",
      );
      let ask: ((o: { title: string; confirmLabel?: string }) => Promise<boolean>) | null = null;
      function Asker(): null {
        ask = useConfirm();
        return null;
      }
      mounted = await mountDashboard((React) => React.createElement(ConfirmProvider, null, React.createElement(Asker, null)));
      const m = mounted;
      let answered: boolean | "pending" = "pending";
      await m.act(() => void (ask as unknown as (o: object) => Promise<boolean>)({ title: "Replace the preset?", confirmLabel: "Replace" }).then((ok) => (answered = ok)));
      await m.act(() => anotherTabSignsIn());
      const line = "Checking who is signed in — try again in a moment.";
      expect(m.byText(line), "said").to.have.length(1);
      const yes = m.byText("Replace")[0] as FakeElement;
      expect(yes.getAttribute("aria-disabled")).to.equal("true");
      await m.click(yes);
      expect(answered, "not answered").to.equal("pending");
      expect(m.container.querySelector("dialog")?.open, "still asked").to.equal(true);
      const said = m.doc.activeElement;
      expect(said.textContent, "the line read out").to.equal(line);
      expect(said.getAttribute("role")).to.equal("status");
      await m.act(async () => {
        confirmCheck();
        await judged;
      });
      expect(m.byText(line)).to.have.length(0);
      // Review of d110e4e..e389a7d: the line unmounted with the focus in it (to <body>), and
      // nothing said a yes works again. It stays mounted (empty), and the yes takes the focus.
      expect(said.isConnected, "the live region kept").to.equal(true);
      expect(m.doc.activeElement, "the yes, which can be answered now").to.equal(m.byText("Replace")[0]);
      expect((m.byText("Replace")[0] as FakeElement).getAttribute("aria-disabled")).to.equal(null);
      await m.click(m.byText("Replace")[0] as FakeElement);
      expect(answered).to.equal(true);
    });

    it("a check that ends while the focus is elsewhere in the dialog leaves it there", async () => {
      const { ConfirmProvider, useConfirm } = await loadDashboard<{ ConfirmProvider: Component; useConfirm: () => (o: { title: string; confirmLabel?: string }) => Promise<boolean> }>(
        "components/ConfirmDialog.js",
      );
      let ask: ((o: { title: string; confirmLabel?: string }) => Promise<boolean>) | null = null;
      function Asker(): null {
        ask = useConfirm();
        return null;
      }
      mounted = await mountDashboard((React) => React.createElement(ConfirmProvider, null, React.createElement(Asker, null)));
      const m = mounted;
      await m.act(() => void (ask as unknown as (o: object) => Promise<boolean>)({ title: "Replace the preset?", confirmLabel: "Replace" }));
      await m.act(() => anotherTabSignsIn());
      const cancel = m.byText("Cancel")[0] as FakeElement;
      expect(m.doc.activeElement, "Cancel, as the dialog starts").to.equal(cancel);
      await m.act(async () => {
        confirmCheck();
        await judged;
      });
      expect(m.doc.activeElement, "no yes pressed: Enter still does not confirm").to.equal(cancel);
    });

    it("the same for a LeaveGuard's Leave (the same dialog): another operator's token then answers it Stay", async () => {
      const { createQuestions } = await loadDashboard<{
        createQuestions: <O>() => { ask: (o: O) => Promise<boolean>; answer: (ok: boolean) => string; current: () => O | null; followOwner: () => () => void };
      }>("components/confirm-questions.js");
      const questions = createQuestions<string>();
      const stop = questions.followOwner();
      try {
        const leave = questions.ask("Leave with unsaved settings?");
        tokens.setToken("bob-token");
        let answer: () => void = () => undefined;
        const bob = owner.draftsFollowToken("bob-token", () => new Promise<void>((resolve) => (answer = resolve)), { wait: () => Promise.resolve() });
        expect(questions.answer(true), "Leave while checked").to.equal("checking");
        expect(questions.current(), "still asked, not answered no without a word").to.equal("Leave with unsaved settings?");
        answer();
        await bob;
        expect(questions.current(), "Bob's: answered").to.equal(null);
        expect(await leave).to.equal(false);
      } finally {
        stop();
      }
    });
  });

  describe("the Saves are held, saying so", () => {
    it("Config: Save aria-disabled with the line, and a submit sends nothing", async () => {
      const { WingConfigTab, useConfigEdits } = await loadDashboard<{ WingConfigTab: Component; useConfigEdits: () => object }>("pages/WingPage.js");
      const React = (globalThis as unknown as { React: { createElement: (...a: unknown[]) => unknown } }).React;
      function Page(): unknown {
        return React.createElement(WingConfigTab, { held: useConfigEdits() });
      }
      const schema = { type: "object", properties: { host: { type: "string" }, meterUdpPort: { type: "integer" } } };
      const p = await mountPage(Page, {}, {
        seed: [[["plugin-config", "wing"], { config: { host: "console.local", meterUdpPort: 14135 }, schema }]],
        answer: (_path, init) => (init.method === "PATCH" ? { config: { host: "console.local", meterUdpPort: 14136 }, schema } : undefined),
      });
      mounted = p;
      const port = p.container.querySelectorAll("input").find((e) => e.id.endsWith("-meterUdpPort")) as FakeElement;
      await p.type(port, "14136");
      const said = heldLine(p);
      await p.act(() => anotherTabSignsIn());
      expect(p.container.textContent).to.include("Checking the sign-in…");
      expect((p.byText("Save")[0] as FakeElement).getAttribute("aria-disabled")).to.equal("true");
      said(p.byText("Save")[0] as FakeElement);
      const submit = async () =>
        p.act(async () => {
          const form = p.container.querySelector("form") as FakeElement;
          form.dispatchEvent(fakeEvent("submit", form));
          await new Promise((resolve) => setTimeout(resolve, 20));
        });
      await submit();
      expect(p.requests.filter((r) => r.method === "PATCH"), "nothing sent").to.have.length(0);
      await p.act(async () => {
        confirmCheck();
        await judged;
      });
      expect(p.container.textContent).to.not.include("Checking the sign-in…");
      await submit();
      expect(p.requests.filter((r) => r.method === "PATCH"), "sent once confirmed").to.have.length(1);
    });

    // Review of d110e4e..e389a7d: the Config test above went through the form's submit, which
    // JsonSchemaForm blocks while Save is aria-disabled: the guard in useConfigEdits.save() itself
    // was never proved. Called directly here (what a Save finishing in another tab's mount, or any
    // other caller, does).
    it("Config: useConfigEdits().save() itself sends nothing meanwhile, whoever calls it", async () => {
      const { useConfigEdits } = await loadDashboard<{ useConfigEdits: () => { save: () => void; dirty: boolean } }>("pages/WingPage.js");
      const { configDraftStore } = await loadDashboard<{ configDraftStore: { set: (value: unknown) => void } }>("pages/config-edits.js");
      let held: { save: () => void; dirty: boolean } | null = null;
      function Holder(): null {
        held = useConfigEdits();
        return null;
      }
      const schema = { type: "object", properties: { meterUdpPort: { type: "integer" } } };
      const p = await mountPage(Holder, {}, {
        seed: [[["plugin-config", "wing"], { config: { host: "console.local", meterUdpPort: 14135 }, schema }]],
        answer: (_path, init) => (init.method === "PATCH" ? { config: { host: "console.local", meterUdpPort: 14136 }, schema } : undefined),
      });
      mounted = p;
      await p.act(() => configDraftStore.set({ meterUdpPort: { value: 14136, base: 14135 } }));
      expect((held as unknown as { dirty: boolean }).dirty, "an edit held").to.equal(true);
      await p.act(() => anotherTabSignsIn());
      await p.act(async () => {
        (held as unknown as { save: () => void }).save();
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(p.requests.filter((r) => r.method === "PATCH"), "nothing sent").to.have.length(0);
      await p.act(async () => {
        confirmCheck();
        await judged;
      });
      await p.act(async () => {
        (held as unknown as { save: () => void }).save();
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(p.requests.filter((r) => r.method === "PATCH"), "sent once confirmed").to.have.length(1);
    });

    it("Patch: Save boxes aria-disabled with the line, and a press sends nothing", async () => {
      const { WingPatchTab } = await loadDashboard<{ WingPatchTab: Component }>("pages/WingPatchTab.js");
      const never = new Promise<unknown>(() => undefined);
      const p = await mountPage(WingPatchTab, {}, {
        seed: [[["plugin-config", "wing"], { config: { boxMap: { A: [{ range: [1, 8], device: "DL16" }] }, boxPresets: {} } }]],
        answer: (path, init) => {
          if (path.endsWith("/io/boxmap/models")) {
            return { models: [] };
          }
          if (path.endsWith("/link-status")) {
            return never;
          }
          if (path.endsWith("/config") && init.method === "PATCH") {
            return { config: { boxMap: {}, boxPresets: {} } };
          }
          return undefined;
        },
      });
      mounted = p;
      await p.act(() => new Promise((resolve) => setTimeout(resolve, 20)));
      const name = p.byLabel("Name of DL16") as FakeElement;
      await p.type(name, "Stage left");
      await p.leave(name);
      await p.act(() => anotherTabSignsIn());
      const save = p.byText("Save boxes").find((e) => e.tagName === "BUTTON") as FakeElement;
      expect(save.getAttribute("aria-disabled")).to.equal("true");
      expect(p.container.textContent).to.include("Checking the sign-in…");
      await p.click(save, 30);
      // Save as preset goes through the same refusal.
      await p.type(p.byLabel("Preset name") as FakeElement, "Sunday");
      await p.click(p.byText("Save as preset").find((e) => e.tagName === "BUTTON") as FakeElement, 30);
      expect(p.requests.filter((r) => r.method === "PATCH"), "nothing sent").to.have.length(0);
      expect(p.container.textContent).to.include("Not saved: Checking the sign-in… Try again in a moment.");
    });

    // Review of d110e4e..e389a7d: signInUnconfirmed() was read when the save was asked, but a
    // save queued behind another (saveChain) went out later, with whatever token was set by then.
    it("Patch: a save queued behind another is refused when its turn comes while the sign-in is checked", async () => {
      const { WingPatchTab } = await loadDashboard<{ WingPatchTab: Component }>("pages/WingPatchTab.js");
      const React = (globalThis as unknown as { React: { createElement: (...a: unknown[]) => unknown } }).React;
      // The tab mounted again (another tab looked at, then back) while its first save is on its way:
      // the saves are queued page-wide (saveChain), so the new mount's waits behind it.
      function Tab({ visit }: { visit: number }): unknown {
        return React.createElement(WingPatchTab, { key: visit });
      }
      const never = new Promise<unknown>(() => undefined);
      let answerFirst: (value: unknown) => void = () => undefined;
      const p = await mountPage(Tab, { visit: 1 }, {
        seed: [[["plugin-config", "wing"], { config: { boxMap: { A: [{ range: [1, 8], device: "DL16" }] }, boxPresets: {} } }]],
        answer: (path, init) => {
          if (path.endsWith("/io/boxmap/models")) {
            return { models: [] };
          }
          if (path.endsWith("/link-status")) {
            return never;
          }
          if (path.endsWith("/config") && init.method === "PATCH") {
            return new Promise((resolve) => (answerFirst = resolve));
          }
          return undefined;
        },
      });
      mounted = p;
      await p.act(() => new Promise((resolve) => setTimeout(resolve, 20)));
      const name = p.byLabel("Name of DL16") as FakeElement;
      await p.type(name, "Stage left");
      await p.leave(name);
      await p.click(p.byText("Save boxes").find((e) => e.tagName === "BUTTON") as FakeElement, 30);
      await p.setProps({ visit: 2 });
      await p.act(() => new Promise((resolve) => setTimeout(resolve, 20)));
      const again = p.byLabel("Name of Stage left") as FakeElement;
      await p.type(again, "Stage right");
      await p.leave(again);
      await p.click(p.byText("Save boxes").find((e) => e.tagName === "BUTTON") as FakeElement, 30);
      expect(p.requests.filter((r) => r.method === "PATCH"), "the first sent, the second queued").to.have.length(1);
      await p.act(() => anotherTabSignsIn());
      await p.act(async () => {
        answerFirst({ config: { boxMap: { A: [{ range: [1, 8], device: "Stage left" }] }, boxPresets: {} } });
        await new Promise((resolve) => setTimeout(resolve, 30));
      });
      expect(p.requests.filter((r) => r.method === "PATCH"), "the queued one not sent").to.have.length(1);
      expect(p.container.textContent).to.include("Not saved: Checking the sign-in… Try again in a moment.");
    });

    it("Tools: Save aria-disabled with the line, and a press sends nothing", async () => {
      const { ToolsPage } = await loadDashboard<{ ToolsPage: Component }>("pages/ToolsPage.js");
      const catalogue = {
        groups: [{ id: "core", label: "Core mixing", description: "Faders and mutes.", category: "core", bytes: 2048 }],
        tools: [{ name: "wing_get", group: "core", readOnly: true, bytes: 2048 }],
        profiles: [
          { id: "all", label: "Everything", description: "All tools.", groups: ["core"] },
          { id: "read", label: "Read only", description: "Reads only.", groups: [], readOnlyOnly: true },
        ],
        totals: { tools: 1, bytes: 2048, approxTokens: 512 },
        visibility: { profile: "all" },
        unknown: [],
      };
      const p = await mountPage(ToolsPage, {}, { seed: [[["tools"], catalogue]], answer: () => ({ ok: true }) });
      mounted = p;
      await p.click(p.byText("Read only").find((e) => e.tagName === "BUTTON") as FakeElement);
      const said = heldLine(p);
      await p.act(() => anotherTabSignsIn());
      const save = p.byText("Save").find((e) => e.tagName === "BUTTON") as FakeElement;
      expect(save.getAttribute("aria-disabled")).to.equal("true");
      said(save);
      expect(p.container.textContent).to.include("Checking the sign-in…");
      await p.click(save, 30);
      expect(p.requests.filter((r) => r.method !== "GET"), "nothing sent").to.have.length(0);
    });

    // Review of d110e4e..e389a7d: the Sync tab's Save went straight to the server when no line of
    // the edit was risky (no dialog to hold it).
    it("Sync: Save changes aria-disabled with the line, and a press sends nothing; once confirmed, it saves", async () => {
      const { WingSyncTab } = await loadDashboard<{ WingSyncTab: Component }>("pages/WingSyncTab.js");
      const saved = WingSyncConfigSchema.parse({ peerHost: "10.0.0.2" });
      const engine = new WingSyncEngine();
      engine.configure(saved);
      const overview = { config: saved, status: await engine.status() };
      const p = await mountPage(WingSyncTab, {}, {
        seed: [[["wing-sync"], overview]],
        answer: (path, init) => {
          if (path.endsWith("/sync/config") && init.method === "PUT") {
            return { config: { ...saved, peerHost: "10.0.0.3" } };
          }
          if (path.endsWith("/sync")) {
            return overview;
          }
          return undefined;
        },
      });
      mounted = p;
      const host = p.container.querySelectorAll("input").find((e) => e.getAttribute("data-sync-field") === "host") as FakeElement;
      await p.type(host, "10.0.0.3");
      const said = heldLine(p);
      await p.act(() => anotherTabSignsIn());
      const save = p.byText("Save changes").find((e) => e.tagName === "BUTTON") as FakeElement;
      expect(save.getAttribute("aria-disabled")).to.equal("true");
      said(save);
      expect(p.container.textContent).to.include("Checking the sign-in…");
      await p.click(save, 30);
      expect(p.requests.filter((r) => r.method === "PUT"), "nothing sent").to.have.length(0);
      await p.act(async () => {
        confirmCheck();
        await judged;
      });
      expect(p.container.textContent).to.not.include("Checking the sign-in…");
      // Past the Save's own focus step (30 ms after it is answered).
      await p.click(p.byText("Save changes").find((e) => e.tagName === "BUTTON") as FakeElement, 80);
      expect(p.requests.filter((r) => r.method === "PUT"), "sent once confirmed").to.have.length(1);
    });
  });
});
