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
      expect(shown).to.include(REASON.replace("console A", "Console A"));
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
});
