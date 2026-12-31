// The Bridge tab's port refusals, mounted (UI review at 3087362):
// - the OSC port typed equal to the native one (discovery on) was refused under the native port's key:
//   its words sat in the OSC card as "Native port: …" while the OSC field the operator typed was not
//   marked invalid. Both clashing fields are marked now, the words by the one typed.
// - a refused native port (this server's own web port) stayed red after the saved port was typed back:
//   Apply is then disabled, so nothing cleared it. An edit clears it now.

import { expect } from "chai";
import { WingBridge, type BridgeStatus } from "../../src/plugins/wing/wing-bridge.js";
import { WingStateCache } from "../../src/plugins/wing/wing-state-cache.js";
import { mountPage, type FakeElement, type Mounted } from "./mount-dashboard.js";
import { loadDashboard } from "./render-dashboard.js";

function serverStatus(over: (status: BridgeStatus) => BridgeStatus): BridgeStatus {
  return over(new WingBridge(new WingStateCache()).getStatus());
}

const settle = (m: Mounted, ms = 50) => m.act(() => new Promise((resolve) => setTimeout(resolve, ms)));

/** The number field under the label `label`. */
function portField(m: Mounted, label: string): FakeElement {
  const span = m.container.querySelectorAll("span").find((e) => e.textContent === label && e.parentNode instanceof Object && (e.parentNode as FakeElement).tagName === "LABEL");
  const input = (span?.parentNode as FakeElement | undefined)?.querySelector("input");
  if (!input) {
    throw new Error(`no field ${label}`);
  }
  return input;
}

function applyButtons(m: Mounted): FakeElement[] {
  return m.container.querySelectorAll("button").filter((e) => e.textContent === "Apply port");
}

describe("Bridge tab: port refusals (mounted)", function () {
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

  // Bridge off: Apply sends at once (no apps to drop, no question).
  const status = serverStatus((s) => ({ ...s, enabled: false, osc: s.osc ? { ...s.osc, port: 2223 } : s.osc, native: { ...s.native, enabled: true, port: 2222 }, discovery: { ...s.discovery, enabled: true } }));

  it("OSC port typed equal to the native port: the OSC field is invalid and says so, the native one is marked too", async () => {
    const m = await mountPage(WingBridgeTab, {}, {
      seed: [[["wing-bridge"], status]],
      answer: (path, init) =>
        path.endsWith("/bridge") && init.method === "POST"
          ? { status: 422, body: { error: "bridgeNativePort: With discovery on, the bridge's OSC and native ports must differ (both listen on UDP)." } }
          : undefined,
    });
    mounted = m;
    await m.type(portField(m, "OSC port"), "2222");
    await m.click(applyButtons(m)[0] as FakeElement, 50);
    const osc = portField(m, "OSC port");
    const native = portField(m, "Native port");
    expect(osc.getAttribute("aria-invalid")).to.equal("true");
    const said = m.doc.getElementById(osc.getAttribute("aria-describedby") ?? "");
    expect(said?.textContent).to.match(/native port/i);
    expect(said?.textContent).to.not.match(/^Native port:/);
    // Said by the OSC card, before the native apps' section.
    expect(said?.getAttribute("id")).to.equal("bridge-osc-port-error");
    expect(native.getAttribute("aria-invalid")).to.equal("true");
    expect(native.getAttribute("aria-describedby")).to.equal("bridge-osc-port-error");
    // Not said twice (a generic line in the card).
    expect(m.container.textContent.split("must differ").length - 1).to.equal(1);
    // The native port's own: maybe a swap, which this tab cannot send; where it can be is said.
    expect(said?.textContent).to.include("To swap the two ports, change both in one save on the Config tab.");
    // Fixed by moving the native port instead: the clash is no longer shown.
    await m.type(native, "3222");
    expect(portField(m, "OSC port").getAttribute("aria-invalid")).to.equal(null);
    expect(m.doc.getElementById("bridge-osc-port-error")).to.equal(null);
  });

  // UI review: on a phone the words were under the screen's edge, the field alone in red.
  it("a refusal comes into view; a listener failing on the saved port, there when the tab opens, moves nothing", async () => {
    const failing = { ...status, enabled: true, listenErrors: { osc: "port 2223 is taken", native: null, discovery: null } } as BridgeStatus;
    const scrolled: unknown[] = [];
    let m: Awaited<ReturnType<typeof mountPage>> | null = null;
    let proto: { scrollIntoView?: unknown } = {};
    try {
      m = await mountPage(WingBridgeTab, {}, {
        seed: [[["wing-bridge"], failing]],
        answer: (path, init) => (path.endsWith("/bridge") && init.method === "POST" ? { status: 422, body: { error: "bridgeNativePort: port 8980 is this server's own web and MCP port." } } : undefined),
      });
      mounted = m;
      proto = Object.getPrototypeOf(m.container) as typeof proto;
      proto.scrollIntoView = function (this: FakeElement, options: unknown): void {
        scrolled.push([this.getAttribute("id"), options]);
      };
      await m.act(async () => {
        m?.client.setQueryData(["wing-bridge"], { ...failing, listenErrors: { osc: "port 2223 is still taken", native: null, discovery: null } });
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(m.doc.getElementById("bridge-osc-port-error")?.textContent).to.include("still taken");
      expect(scrolled).to.deep.equal([]);
      await m.type(portField(m, "Native port"), "8980");
      await m.click(applyButtons(m)[1] as FakeElement, 50);
      expect(scrolled).to.deep.equal([["bridge-native-port-error", { block: "nearest" }]]);
    } finally {
      delete proto.scrollIntoView;
    }
  });

  it("a refused native port is cleared when the field is edited (the saved port typed back)", async () => {
    const m = await mountPage(WingBridgeTab, {}, {
      seed: [[["wing-bridge"], status]],
      answer: (path, init) =>
        path.endsWith("/bridge") && init.method === "POST"
          ? { status: 422, body: { error: "bridgeNativePort: port 8980 is this server's own web and MCP port, so the native bridge cannot listen there: pick another native port (e.g. 3222)." } }
          : undefined,
    });
    mounted = m;
    await m.type(portField(m, "Native port"), "8980");
    await m.click(applyButtons(m)[1] as FakeElement, 50);
    expect(portField(m, "Native port").getAttribute("aria-invalid")).to.equal("true");
    expect(m.doc.getElementById("bridge-native-port-error")?.textContent).to.include("8980").and.not.include("swap");
    await m.type(portField(m, "Native port"), "2222");
    await settle(m);
    expect(portField(m, "Native port").getAttribute("aria-invalid")).to.equal(null);
    expect(m.doc.getElementById("bridge-native-port-error")).to.equal(null);
    expect(m.container.textContent).to.not.include("8980");
  });
});
