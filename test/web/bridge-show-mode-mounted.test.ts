// The Bridge tab in show mode, mounted: every control whose change the server may refuse with 403 asks
// the operator with its reasons. "Answer discovery" sent its change bare: turned back on after the
// discovery port moved, the API's "send it again with confirm: true" was shown as an error.

import { expect } from "chai";
import { WingBridge, type BridgeStatus } from "../../src/plugins/wing/wing-bridge.js";
import { WingStateCache } from "../../src/plugins/wing/wing-state-cache.js";
import { mountPage, type FakeElement, type Mounted } from "./mount-dashboard.js";
import { loadDashboard } from "./render-dashboard.js";

const REASON = "console A moved (10.0.0.1 discovery port 2222 -> 2300: discovery turned back on at another port) while tablets find the bridge through it";

describe("Bridge tab: show mode's question (mounted)", function () {
  this.timeout(10000);
  let WingBridgeTab: unknown;
  let mounted: Mounted | null = null;
  before(async () => {
    ({ WingBridgeTab } = await loadDashboard<{ WingBridgeTab: unknown }>("pages/WingBridgeTab.js"));
  });
  afterEach(async () => {
    await mounted?.unmount();
    mounted = null;
  });

  const checkbox = (m: Mounted, label: string): FakeElement => {
    const field = m.container.querySelectorAll("label").find((e) => e.textContent === label)?.querySelector("input");
    if (!field) {
      throw new Error(`no checkbox ${label}`);
    }
    return field;
  };
  /** Ticked, as a browser does before the click is heard (the stand-in DOM does not). */
  const tick = (m: Mounted, label: string): Promise<void> => {
    const field = checkbox(m, label);
    field.checked = true;
    return m.click(field, 50);
  };
  const dialogButton = (m: Mounted, text: string): FakeElement | undefined => m.doc.body.querySelectorAll("button").find((e) => e.textContent === text);

  for (const [label, field, off] of [
    ["Answer discovery (apps list the bridge)", "discovery", { discovery: false, native: true }],
    ["Serve native apps", "native", { discovery: true, native: false }],
  ] as const) {
    it(`"${label}" turned back on: asked with the server's reasons, sent again only on a yes`, async () => {
      const server = new WingBridge(new WingStateCache()).getStatus();
      const status: BridgeStatus = { ...server, enabled: true, native: { ...server.native, enabled: off.native }, discovery: { ...server.discovery, enabled: off.discovery } };
      const posts: unknown[] = [];
      const m = await mountPage(WingBridgeTab, {}, {
        seed: [[["wing-bridge"], status]],
        answer: (path, init) => {
          if (path.endsWith("/bridge") && init.method === "POST") {
            posts.push(init.body);
            return (init.body as { confirm?: boolean }).confirm === true
              ? status
              : { status: 403, body: { error: `Show mode is on and this bridge change moves devices to another console (${REASON}). Confirm with the operator, then send it again with confirm: true.`, reasons: [REASON] } };
          }
          return path.endsWith("/bridge") ? status : undefined;
        },
      });
      mounted = m;
      await tick(m, label);
      const shown = m.doc.body.textContent;
      expect(shown).to.include(REASON.replace("console A", "Console A").replace("->", "→"));
      expect(shown, "no API text").to.not.include("confirm: true");
      // A port moved, not a device: the question says neither that it changes console nor counts apps.
      expect(shown).to.not.include("to another console:").and.not.include("connected app is affected");
      expect(posts).to.deep.equal([{ [field]: true }]);
      await m.click(dialogButton(m, "Cancel") as FakeElement, 50);
      expect(posts, "not sent on a no").to.have.length(1);
      expect(m.container.textContent, "nothing left on screen").to.not.include("Show mode is on");
      await tick(m, label);
      await m.click(dialogButton(m, "Confirm and save") as FakeElement, 50);
      expect(posts.at(-1)).to.deep.equal({ [field]: true, confirm: true });
    });
  }

  // UI review: "0 connected apps will reconnect to Console B", and the bridge turned back on said "its apps
  // are cut off" beside "No connected app is affected".
  it("no app connected: said as such, by the default console's question and by the bridge turned back on", async () => {
    const server = new WingBridge(new WingStateCache()).getStatus();
    const consoles = { ...server.consoles, A: { ...server.consoles.A, configured: true, host: "10.0.0.1" }, B: { ...server.consoles.B, configured: true, host: "10.0.0.2" } };
    const show = async (status: BridgeStatus, reasons: string[] = []): Promise<Mounted> => {
      mounted = await mountPage(WingBridgeTab, {}, {
        seed: [[["wing-bridge"], status]],
        answer: (path, init) => (!path.endsWith("/bridge") ? undefined : init.method === "POST" ? { status: 403, body: { error: "Show mode is on.", reasons } } : status),
      });
      return mounted;
    };
    const on = await show({ ...server, enabled: true, consoles, clients: [] });
    const select = on.container.querySelectorAll("select").find((e) => e.parentNode?.textContent.startsWith("Devices no profile matches")) as FakeElement;
    await on.type(select, "B");
    await on.click(on.container.querySelectorAll("button").find((e) => e.textContent.startsWith("Apply") && e.className === "button--primary") as FakeElement, 50);
    expect(on.doc.body.textContent).to.include("No connected app is affected now.").and.not.include("0 connected");
    await on.unmount();

    const off = await show({ ...server, enabled: false, consoles, clients: [] }, ["the OSC bridge's port changed (2223 -> 3223) since it last ran: its apps are cut off"]);
    await off.click(dialogButton(off, "Turn bridge on") as FakeElement, 50);
    expect(off.doc.body.textContent).to.include("No connected app is affected.").and.include("apps set to the old one no longer reach it").and.not.include("cut off");
  });

  // UI review: "Apply name" sent its change bare, and so did other controls of the tab: the refusal
  // was shown in the API's words and nothing was saved. Every control, whatever the server refuses.
  for (const [state, on] of [["the bridge on", true], ["the bridge off", false]] as const) {
    it(`no control shows the API's words, each refusal is asked (${state})`, async () => {
      const server = new WingBridge(new WingStateCache()).getStatus();
      const profile = { id: "lead", name: "Lead", match: { ip: "10.0.0.9" }, mode: "safes" as const, safes: server.safes, allow: server.safes, scope: "full" as const, applyGlobal: true, console: "A" as const };
      const status: BridgeStatus = {
        ...server,
        enabled: on,
        safesMode: "whitelist",
        safeCount: 1,
        safes: { ...server.safes, ch: [1] },
        profiles: [profile],
        osc: { ...(server.osc ?? {}), port: 2223, listening: on } as BridgeStatus["osc"],
        native: { ...server.native, enabled: true, port: 2222 },
        discovery: { ...server.discovery, enabled: true, name: "FOH" },
        consoles: { ...server.consoles, A: { ...server.consoles.A, configured: true, host: "10.0.0.1" }, B: { ...server.consoles.B, configured: true, host: "10.0.0.2" } },
      };
      const refusal = { status: 403, body: { error: "Show mode is on and this bridge change does something (why). Confirm with the operator, then send it again with confirm: true.", reasons: ["why"] } };
      const refused = new Set<string>();
      let refusals = 0;
      const open = async (): Promise<Mounted> => {
        const m = await mountPage(WingBridgeTab, {}, {
          seed: [[["wing-bridge"], status]],
          answer: (path, init) => {
            const body = (init.body ?? {}) as Record<string, unknown>;
            if (path.endsWith("/bridge/safes") || body.dryRun === true || (init.method ?? "GET") === "GET") {
              return path.includes("/bridge") ? status : undefined;
            }
            if (body.confirm === true) {
              return status;
            }
            refusals++;
            for (const key of path.endsWith("/bridge") ? Object.keys(body) : [`${init.method} profile`]) {
              refused.add(key);
            }
            return refusal;
          },
        });
        mounted = m;
        // Something to apply for each Apply button.
        const texts = m.container.querySelectorAll("input").filter((e) => e.type === "number");
        await m.type(texts[0] as FakeElement, "3223");
        await m.type(texts[1] as FakeElement, "3222");
        await m.type(m.container.querySelectorAll("input").find((e) => e.type === "text") as FakeElement, "Monitors");
        const console_ = m.container.querySelectorAll("select").find((e) => e.options.map((o) => o.value).join() === "A,B");
        if (console_) {
          await m.type(console_, "B");
        }
        await m.click(m.byLabel("Edit profile Lead") as FakeElement);
        return m;
      };
      const controls = (m: Mounted): FakeElement[] =>
        m.container
          .querySelectorAll("button, input, select")
          .filter((e) => !e.className.includes("safe-chip") && !e.className.includes("link-button") && !(e.tagName === "INPUT" && e.type !== "checkbox"));
      const count = controls(await open()).length;
      await mounted?.unmount();
      expect(count, "controls found").to.be.greaterThan(12);
      for (let i = 0; i < count; i++) {
        const m = await open();
        const control = controls(m)[i] as FakeElement;
        const what = `${control.tagName} ${control.textContent || (control.parentNode?.textContent ?? "")}`;
        const before = refusals;
        if (control.tagName === "SELECT") {
          await m.type(control, control.options.find((o) => o.value !== control.value)?.value ?? "");
          await m.act(() => new Promise((resolve) => setTimeout(resolve, 20)));
        } else {
          control.checked = !control.checked;
          await m.click(control, 30);
        }
        // The page's own question first, answered yes.
        const asked = m.doc.body.querySelector("dialog");
        const yes = asked?.open ? asked.querySelectorAll("button").at(-1) : undefined;
        if (yes && yes.textContent !== "Confirm and save") {
          await m.click(yes, 30);
        }
        expect(m.doc.body.textContent, what).to.not.include("confirm: true");
        if (refusals > before) {
          expect(dialogButton(m, "Confirm and save"), `${what}: asked`).to.not.equal(undefined);
        }
        await m.unmount();
        mounted = null;
      }
      expect([...refused]).to.include.members(["enabled", "oscPort", "protectGlobal", "native", "discovery", "nativePort", "name", "safesMode", "safesScope", "POST profile", "DELETE profile"]);
    }).timeout(60_000);
  }
});
