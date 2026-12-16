// Focus after a confirmation dialog: back on the control that asked, not on <body>.
//
// UI review of 5d5afe7..6e471ee: after "Revoke" (OAuth clients), "Delete" (a measurement mic) and
// "Apply port" (Bridge, on a phone) were confirmed, the focus fell to <body>: the control was disabled
// while what it started ran (focus() on a disabled button does nothing), or its row was gone.

import { expect } from "chai";
import { FakeDocument, mountDashboard, mountPage, type FakeElement, type Mounted } from "./mount-dashboard.js";
import { loadDashboard } from "./render-dashboard.js";

type Remember = (target: unknown, doc: unknown, options?: { schedule?: (run: () => void, ms: number) => unknown; now?: () => number; waitMs?: number; lookMs?: number }) => () => void;

/** A clock and a timer queue the test runs by hand. */
function manualTime() {
  let time = 0;
  let queue: { at: number; run: () => void }[] = [];
  return {
    now: () => time,
    schedule: (run: () => void, ms: number) => void queue.push({ at: time + ms, run }),
    advance(ms: number) {
      const end = time + ms;
      for (;;) {
        queue.sort((a, b) => a.at - b.at);
        const next = queue[0];
        if (!next || next.at > end) {
          break;
        }
        queue = queue.slice(1);
        time = next.at;
        next.run();
      }
      time = end;
    },
  };
}

describe("focus back to the control that asked (focus-return.ts)", () => {
  let rememberFocus: Remember;
  before(async () => {
    ({ rememberFocus } = await loadDashboard<{ rememberFocus: Remember }>("components/focus-return.js"));
  });

  function page() {
    const doc = new FakeDocument();
    const section = doc.createElement("section");
    const row = doc.createElement("div");
    const button = doc.createElement("button");
    button.textContent = "Revoke";
    doc.body.appendChild(section);
    section.appendChild(row);
    row.appendChild(button);
    return { doc, section, row, button };
  }

  it("a control disabled while what it started runs: the section holds the focus, then the control gets it back", () => {
    const { doc, section, button } = page();
    const clock = manualTime();
    const back = rememberFocus(button, doc, clock);
    button.disabled = true;
    back();
    expect(doc.activeElement, "not <body>").to.equal(section);
    expect(section.getAttribute("tabindex")).to.equal("-1");
    clock.advance(300);
    button.disabled = false;
    clock.advance(100);
    expect(doc.activeElement).to.equal(button);
  });

  it("drawn again as another element (the same label): that one", () => {
    const { doc, row, button } = page();
    button.setAttribute("aria-label", "Delete the mic Beta 58");
    const clock = manualTime();
    const back = rememberFocus(button, doc, clock);
    row.removeChild(button);
    const again = doc.createElement("button") as FakeElement;
    again.setAttribute("aria-label", "Delete the mic Beta 58");
    row.appendChild(again);
    back();
    expect(doc.activeElement).to.equal(again);
  });

  it("drawn again without a label: the one with the same text at the same place", () => {
    const { doc, row, button } = page();
    const other = doc.createElement("button");
    other.textContent = "Apply port";
    doc.body.insertBefore(other, doc.body.firstChild);
    button.textContent = "Apply port";
    const clock = manualTime();
    const back = rememberFocus(button, doc, clock);
    row.removeChild(button);
    const again = doc.createElement("button");
    again.textContent = "Apply port";
    row.appendChild(again);
    back();
    expect(doc.activeElement).to.equal(again);
  });

  it("gone (its row deleted): the section that held it", () => {
    const { doc, section, row, button } = page();
    const clock = manualTime();
    const back = rememberFocus(button, doc, clock);
    section.removeChild(row);
    back();
    clock.advance(600);
    expect(doc.activeElement).to.equal(section);
  });

  it("gone, another row's of the same text left: the section, not that other row's button", () => {
    const { doc, section, row, button } = page();
    const otherRow = doc.createElement("div");
    const other = doc.createElement("button");
    other.textContent = "Revoke";
    section.appendChild(otherRow);
    otherRow.appendChild(other);
    const clock = manualTime();
    const back = rememberFocus(button, doc, clock);
    section.removeChild(row);
    back();
    clock.advance(600);
    expect(doc.activeElement).to.equal(section);
  });

  it("gone from a <details> (a mic deleted from its list): the summary that opens it", () => {
    const { doc, section } = page();
    const details = doc.createElement("details");
    const summary = doc.createElement("summary");
    const row = doc.createElement("div");
    const button = doc.createElement("button");
    button.setAttribute("aria-label", "Delete the mic ECM8000");
    section.appendChild(details);
    details.appendChild(summary);
    details.appendChild(row);
    row.appendChild(button);
    const clock = manualTime();
    const back = rememberFocus(button, doc, clock);
    details.removeChild(row);
    back();
    clock.advance(600);
    expect(doc.activeElement).to.equal(summary);
    expect(summary.hasAttribute("tabindex"), "still in the Tab order").to.equal(false);
  });

  it("never takes the focus from where someone put it", () => {
    const { doc, section, button } = page();
    const elsewhere = doc.createElement("input");
    section.appendChild(elsewhere);
    const clock = manualTime();
    const back = rememberFocus(button, doc, clock);
    button.disabled = true;
    back();
    elsewhere.focus();
    button.disabled = false;
    clock.advance(500);
    expect(doc.activeElement).to.equal(elsewhere);
  });

  // Reviews of 6e471ee..c543a94, reproduced in Chrome (focus-return-chrome.test.ts):
  // close() gives the focus back to the control, still enabled; at the frame it was on the control,
  // nobody's "idle" focus, and nothing was watched: disabled a moment later, the focus fell to <body>.
  it("already back on the control (the dialog's close()), disabled a moment later: the section holds the focus, not <body>", () => {
    const { doc, section, button } = page();
    const clock = manualTime();
    button.focus();
    const back = rememberFocus(button, doc, clock);
    back();
    expect(doc.activeElement).to.equal(button);
    clock.advance(100);
    button.disabled = true;
    doc.frame();
    expect(doc.activeElement, "Chrome's focus fixup").to.equal(doc.body);
    clock.advance(50);
    expect(doc.activeElement).to.equal(section);
    button.disabled = false;
    clock.advance(50);
    expect(doc.activeElement).to.equal(button);
  });

  it("Firefox: the control disabled keeps the focus (no fixup): the section takes it", () => {
    const { doc, section, button } = page();
    doc.focusFixup = "firefox";
    const clock = manualTime();
    button.focus();
    const back = rememberFocus(button, doc, clock);
    back();
    button.disabled = true;
    doc.frame();
    expect(doc.activeElement, "still the disabled control").to.equal(button);
    clock.advance(50);
    expect(doc.activeElement).to.equal(section);
  });

  it("back on the control, then its row removed: the section, not <body>", () => {
    const { doc, section, row, button } = page();
    const clock = manualTime();
    button.focus();
    const back = rememberFocus(button, doc, clock);
    back();
    clock.advance(200);
    section.removeChild(row);
    clock.advance(600);
    expect(doc.activeElement).to.equal(section);
  });

  it("the section holds the focus for that moment only: focusable and named after its heading meanwhile, as it was after", () => {
    const { doc, section, button } = page();
    const heading = doc.createElement("h3");
    heading.textContent = "OAuth clients";
    section.insertBefore(heading, section.firstChild);
    const clock = manualTime();
    const back = rememberFocus(button, doc, clock);
    button.disabled = true;
    back();
    expect(doc.activeElement).to.equal(section);
    expect(section.getAttribute("aria-label"), "a name, not only \"section\"").to.equal("OAuth clients");
    button.disabled = false;
    clock.advance(100);
    expect(doc.activeElement).to.equal(button);
    expect(section.hasAttribute("tabindex"), "no tabindex left").to.equal(false);
    expect(section.hasAttribute("aria-label")).to.equal(false);
  });

  it("the window loses the focus (Alt-Tab) while the section holds it: its tabindex and name stay, the focus is still on it", () => {
    const { doc, section, button } = page();
    const heading = doc.createElement("h3");
    heading.textContent = "OAuth clients";
    section.insertBefore(heading, section.firstChild);
    const clock = manualTime();
    const back = rememberFocus(button, doc, clock);
    button.disabled = true;
    back();
    expect(doc.activeElement).to.equal(section);
    doc.windowBlur();
    expect(section.getAttribute("tabindex"), "still focusable").to.equal("-1");
    expect(section.getAttribute("aria-label")).to.equal("OAuth clients");
    doc.frame();
    expect(doc.activeElement, "not dropped on <body>").to.equal(section);
    doc.windowBlur();
    // Back in the window, then the focus really leaves it: taken back then.
    button.disabled = false;
    clock.advance(100);
    expect(doc.activeElement).to.equal(button);
    expect(section.hasAttribute("tabindex"), "no tabindex left").to.equal(false);
    expect(section.hasAttribute("aria-label")).to.equal(false);
  });

  // Review of d110e4e..e389a7d: the control placed while the window was not focused (the step
  // runs on a timer, the operator in another window): Chrome fires no blur then, and the section kept
  // its tabindex and name until it was focused and left again.
  it("the control placed while the window is not focused (no blur): the section's tabindex and name taken back all the same", () => {
    const { doc, section, button } = page();
    const heading = doc.createElement("h3");
    heading.textContent = "OAuth clients";
    section.insertBefore(heading, section.firstChild);
    const clock = manualTime();
    const back = rememberFocus(button, doc, clock);
    button.disabled = true;
    back();
    expect(doc.activeElement).to.equal(section);
    doc.windowBlur();
    button.disabled = false;
    clock.advance(100);
    expect(doc.activeElement, "placed meanwhile").to.equal(button);
    expect(section.hasAttribute("tabindex"), "no tabindex left").to.equal(false);
    expect(section.hasAttribute("aria-label")).to.equal(false);
    doc.windowFocus();
    expect(doc.activeElement).to.equal(button);
  });

  it("the focus moved by someone else while the window is not focused: taken back at the next focus anywhere", () => {
    const { doc, section, row, button } = page();
    const other = doc.createElement("button");
    other.textContent = "Other";
    row.appendChild(other);
    const clock = manualTime();
    const back = rememberFocus(button, doc, clock);
    button.disabled = true;
    back();
    expect(doc.activeElement).to.equal(section);
    doc.windowBlur();
    // A script of the page moves it (no blur), then the window is focused again (focusin).
    other.focus();
    doc.windowFocus();
    expect(section.hasAttribute("tabindex"), "no tabindex left").to.equal(false);
  });

  it("a section that cannot take the focus by itself is not focused without its tabindex (the stand-in as a browser)", () => {
    const { doc, section } = page();
    section.focus();
    expect(doc.activeElement).to.equal(doc.body);
    section.setAttribute("tabindex", "-1");
    section.focus();
    expect(doc.activeElement).to.equal(section);
  });

  describe("through ConfirmProvider, the control disabled once confirmed", () => {
    let mounted: Mounted | null = null;
    afterEach(async () => {
      await mounted?.unmount();
      mounted = null;
    });

    it("Confirm: the focus waits for the control, not on <body>", async () => {
      const { ConfirmProvider, useConfirm } = await loadDashboard<{ ConfirmProvider: (props: never) => unknown; useConfirm: () => (o: { title: string; confirmLabel?: string }) => Promise<boolean> }>(
        "components/ConfirmDialog.js",
      );
      const React = (globalThis as unknown as { React: { useState: <T>(v: T) => [T, (v: T) => void]; createElement: (...a: unknown[]) => unknown } }).React;
      let finish: (() => void) | null = null;
      function Revoke(): unknown {
        const confirm = useConfirm();
        const [pending, setPending] = React.useState(false);
        return React.createElement("section", null, [
          React.createElement(
            "button",
            {
              key: "b",
              type: "button",
              disabled: pending,
              onClick: () =>
                void confirm({ title: "Revoke “claude.ai”?", confirmLabel: "Revoke" }).then((ok) => {
                  if (!ok) {
                    return;
                  }
                  setPending(true);
                  finish = () => setPending(false);
                }),
            },
            "Revoke",
          ),
        ]);
      }
      mounted = await mountDashboard((R) => R.createElement(ConfirmProvider, null, R.createElement(Revoke, null)));
      const trigger = mounted.byText("Revoke").find((e) => e.tagName === "BUTTON" && !e.closest("dialog")) as FakeElement;
      trigger.focus();
      await mounted.act(() => trigger.click());
      const yes = mounted.byText("Revoke").find((e) => e.closest("dialog")) as FakeElement;
      yes.focus();
      await mounted.act(async () => {
        yes.click();
        await new Promise((resolve) => setTimeout(resolve, 30));
      });
      expect(trigger.disabled, "disabled while it runs").to.equal(true);
      expect(mounted.doc.activeElement.tagName, "held by its section, not <body>").to.equal("SECTION");
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(mounted.doc.activeElement.tagName, "still held while it runs").to.equal("SECTION");
      // Done: enabled again (the render React does at the end of act), then looked at by the next step.
      await mounted.act(() => (finish as unknown as () => void)());
      expect(trigger.disabled).to.equal(false);
      await new Promise((resolve) => setTimeout(resolve, 120));
      const active = mounted.doc.activeElement;
      expect(active === trigger, `focused: ${active.tagName} ${active.textContent}`).to.equal(true);
    });
  });

  describe("through ConfirmProvider, the control disabled after the frame (a mutation's isPending), then its row gone", () => {
    let mounted: Mounted | null = null;
    afterEach(async () => {
      await mounted?.unmount();
      mounted = null;
    });

    it("the focus goes back to the control, then to its section: never <body>", async () => {
      const { ConfirmProvider, useConfirm } = await loadDashboard<{ ConfirmProvider: (props: never) => unknown; useConfirm: () => (o: { title: string; confirmLabel?: string }) => Promise<boolean> }>(
        "components/ConfirmDialog.js",
      );
      const React = (globalThis as unknown as { React: { useState: <T>(v: T) => [T, (v: T) => void]; createElement: (...a: unknown[]) => unknown } }).React;
      let setState: (s: "idle" | "pending" | "gone") => void = () => undefined;
      function Mic(): unknown {
        const confirm = useConfirm();
        const [state, set] = React.useState<"idle" | "pending" | "gone">("idle");
        setState = set;
        return React.createElement("section", null, [
          React.createElement("h3", { key: "h" }, "Measurement mics"),
          state === "gone"
            ? null
            : React.createElement(
                "div",
                { key: "row" },
                React.createElement(
                  "button",
                  { type: "button", disabled: state === "pending", onClick: () => void confirm({ title: "Delete the mic?", confirmLabel: "Delete" }) },
                  "Delete",
                ),
              ),
        ]);
      }
      mounted = await mountDashboard((R) => R.createElement(ConfirmProvider, null, R.createElement(Mic, null)));
      const trigger = mounted.byText("Delete").find((e) => e.tagName === "BUTTON" && !e.closest("dialog")) as FakeElement;
      trigger.focus();
      await mounted.act(() => trigger.click());
      const yes = mounted.byText("Delete").find((e) => e.tagName === "BUTTON" && e.closest("dialog")) as FakeElement;
      yes.focus();
      await mounted.act(() => yes.click());
      expect(mounted.doc.activeElement, "close() gave it back").to.equal(trigger);
      // Past the frame the answer's re-render runs; then the mutation's pending state disables it.
      await new Promise((resolve) => setTimeout(resolve, 40));
      await mounted.act(() => setState("pending"));
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(mounted.doc.activeElement.tagName, "held by its section, not <body>").to.equal("SECTION");
      await mounted.act(() => setState("gone"));
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(mounted.doc.activeElement.tagName, "its row gone: still the section").to.equal("SECTION");
    });
  });

  describe("OAuth clients: Revoke confirmed", () => {
    let mounted: Mounted | null = null;
    afterEach(async () => {
      await mounted?.unmount();
      mounted = null;
    });

    it("the focus is held by the card while it runs, and stays there once the client's row is gone", async () => {
      const { OAuthClientsCard } = await loadDashboard<{ OAuthClientsCard: unknown }>("components/OAuthClientsCard.js");
      const client = (clientId: string) => ({ clientId, clientName: clientId, redirectUris: [], registeredAt: null, activeGrants: 1, lastTokenIssuedAt: null });
      let clients = [client("claude.ai"), client("other")];
      let revoked: () => void = () => undefined;
      const card = await mountPage(OAuthClientsCard, {}, {
        seed: [[["oauth-clients"], { clients }]],
        answer: (path, init) => {
          if (init.method === "DELETE") {
            return new Promise((resolve) => {
              revoked = () => {
                clients = clients.filter((c) => !path.endsWith(c.clientId));
                resolve({ status: 204, body: null });
              };
            });
          }
          if (path === "/api/auth/oauth-clients") {
            return { clients };
          }
          return undefined;
        },
      });
      mounted = card;
      const trigger = card.byText("Revoke").find((e) => e.tagName === "BUTTON" && !e.closest("dialog")) as FakeElement;
      trigger.focus();
      await card.click(trigger);
      await card.click(card.byText("Revoke").find((e) => e.closest("dialog")) as FakeElement, 100);
      expect(card.doc.activeElement.tagName, "while it runs: held by the card, not <body>").to.equal("SECTION");
      await card.act(async () => {
        revoked();
        await new Promise((resolve) => setTimeout(resolve, 100));
      });
      expect(card.byText("claude.ai").length, "its row is gone").to.equal(0);
      expect(card.doc.activeElement.tagName).to.equal("SECTION");
    });
  });
});
