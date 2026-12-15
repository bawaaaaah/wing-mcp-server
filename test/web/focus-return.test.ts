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
        if (!next || next.at > end) break;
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
                  if (!ok) return;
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
          if (path === "/api/auth/oauth-clients") return { clients };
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
