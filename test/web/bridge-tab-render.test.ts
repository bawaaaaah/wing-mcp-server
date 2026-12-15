// The Bridge tab rendered from a status the real WingBridge builds (no DOM, no effects; see
// render-dashboard.ts): what the operator sees at rest.

import { expect } from "chai";
import { WingBridge, type BridgeStatus } from "../../src/plugins/wing/wing-bridge.js";
import { WingStateCache } from "../../src/plugins/wing/wing-state-cache.js";
import { loadDashboard, renderDashboard } from "./render-dashboard.js";

function serverStatus(over: (status: BridgeStatus) => BridgeStatus): BridgeStatus {
  const bridge = new WingBridge(new WingStateCache());
  return over(bridge.getStatus());
}

describe("Bridge tab at rest", () => {
  let WingBridgeTab: unknown;

  before(async () => {
    ({ WingBridgeTab } = await loadDashboard<{ WingBridgeTab: unknown }>("pages/WingBridgeTab.js"));
  });

  const render = (status: BridgeStatus) => renderDashboard(WingBridgeTab, {}, [[["wing-bridge"], status]]);
  const fieldValue = (html: string, label: string): string | undefined =>
    new RegExp(`<span>${label}</span><input[^>]*value="([^"]*)"`).exec(html)?.[1];

  it("shows the configured native port while native apps are off, not 2222", async () => {
    const html = await render(serverStatus((s) => ({ ...s, enabled: true, native: { ...s.native, enabled: false, port: 3222, proxy: null } })));
    expect(fieldValue(html, "Native port")).to.equal("3222");
  });

  // UI review of 5d5afe7..6e471ee: "Apply port" was disabled once confirmed (busy, then the port
  // applied), so the focus fell to <body> on a phone; aria-disabled keeps it on the button.
  it("Apply port with nothing to apply: aria-disabled, still focusable (not disabled)", async () => {
    const html = await render(serverStatus((s) => ({ ...s, enabled: true, native: { ...s.native, enabled: true } })));
    const buttons = [...html.matchAll(/<button([^>]*)>Apply port<\/button>/g)].map((m) => m[1] ?? "");
    expect(buttons).to.have.length(2);
    for (const attrs of buttons) {
      expect(attrs).to.match(/aria-disabled="(true|false)"/);
      expect(attrs).to.not.match(/\sdisabled=/);
    }
    // The native port's field shows the port in force: nothing to apply.
    expect(buttons[1]).to.include('aria-disabled="true"');
  });

  const chipClass = (html: string, name: string): string | undefined =>
    new RegExp(`class="([^"]*)"[^>]*>${name}</button>`).exec(html)?.[1];

  it("marks a safe strip with the lock, an allowed strip (allow list) without it", async () => {
    const safe = await render(serverStatus((s) => ({ ...s, enabled: true, safes: { ...s.safes, ch: [2] } })));
    expect(chipClass(safe, "Ch 2")).to.equal("safe-chip safe-chip--on safe-chip--locked");
    expect(chipClass(safe, "Ch 3")).to.equal("safe-chip");
    const allowed = await render(serverStatus((s) => ({ ...s, enabled: true, safesMode: "whitelist", safes: { ...s.safes, ch: [2] } })));
    expect(chipClass(allowed, "Ch 2")).to.equal("safe-chip safe-chip--on");
  });

  it("separates the time of the last OSC answer from the unreachable state's words", async () => {
    const html = await render(
      serverStatus((s) => ({
        ...s,
        enabled: true,
        consoles: { ...s.consoles, B: { ...s.consoles.B, configured: true, host: "10.0.0.2", oscReachable: "unreachable", oscLastAnswerAt: Date.UTC(2026, 0, 1, 12) } },
      })),
    );
    // Separate pieces; the "·" between them is drawn by CSS at the end of the first, never at a line start.
    expect(html).to.match(/<small class="console-state__extra error">no answer to OSC<\/small> <small class="console-state__extra">last OSC answer [^<]+<\/small>/);
    const cells = [...html.matchAll(/<td[^>]*class="bridge-tables__status"[^>]*>(.*?)<\/td>/g)].map((m) => (m[1] ?? "").replace(/<[^>]+>/g, ""));
    expect(cells.join("\n")).to.include("last OSC answer").and.not.include("·");
  });
  it("says both faults when console B's native link fails and it does not answer OSC either", async () => {
    const html = await render(
      serverStatus((s) => ({
        ...s,
        enabled: true,
        consoles: {
          ...s.consoles,
          B: {
            ...s.consoles.B,
            configured: true,
            host: "10.0.0.2",
            oscReachable: "unreachable",
            oscLastAnswerAt: null,
            native: { configured: true, endpoint: "10.0.0.2:2222", upstream: "connecting", sessions: 1, map: { nodes: 0 } as never, lastError: "connect ECONNREFUSED", notice: null },
          },
        },
      })),
    );
    expect(html).to.match(/>Unreachable<\/span> <small class="console-state__extra error">refused the connection<\/small> <small class="console-state__extra error">no answer to OSC either<\/small>/);
  });
});
