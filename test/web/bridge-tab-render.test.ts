// The Bridge tab rendered from a status the real WingBridge builds (no DOM, no effects; see
// render-dashboard.ts): what the operator sees at rest.

import { expect } from "chai";
import { WingBridge, type BridgeStatus } from "../../src/plugins/wing/wing-bridge.js";
import { WingStateCache } from "../../src/plugins/wing/wing-state-cache.js";
import { ApiError } from "../../web/src/api/api-error.js";
import { friendlyError, labelBridgeFields, refusedPortField } from "../../web/src/pages/bridge-tables.js";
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

  it("a blocked path may go over to the next line after each slash, and nowhere else", async () => {
    const blocks = ["/ch/1/fdr", "/ch/", "fx", "/$ctl//x"].map((path) => ({ at: 0, client: "10.0.0.2:5000", transport: "osc" as const, console: "A" as const, path, reason: "safe" }));
    const html = await render(serverStatus((s) => ({ ...s, enabled: true, recentBlocks: blocks })));
    const paths = [...html.matchAll(/<td role="cell"><code>(.*?)<\/code>/g)].map((m) => m[1]);
    expect(paths).to.deep.equal(["/<wbr/>ch/<wbr/>1/<wbr/>fdr<wbr/>", "/<wbr/>ch/<wbr/>", "fx<wbr/>", "/<wbr/>$ctl/<wbr/>/<wbr/>x<wbr/>"]);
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

  it("says why a device is refused by the refusal's code, the server's words in the tooltip", async () => {
    const html = await render(
      serverStatus((s) => ({
        ...s,
        enabled: true,
        clients: [
          {
            transport: "osc",
            address: "10.0.0.9",
            port: 9000,
            firstSeenAt: 0,
            lastSeenAt: 0,
            messages: 1,
            writesForwarded: 0,
            writesBlocked: 0,
            subscription: null,
            console: null,
            routeError: "the server's own words",
            routeRefusal: { code: "console_unset", console: "B" },
            identity: { mac: null, model: null, profile: null },
          },
        ],
      })),
    );
    expect(html).to.include("Refused: Console B has no address");
    expect(html).to.match(/title="the server(?:&#x27;|')s own words"/);
  });

  // It said "not set or not reachable, it is refused": an app on OSC is let in (WingBridge.getStatus, oscReachable).
  it("says what a device gets of a console with no address, and of one that does not answer, as the banner does", async () => {
    const html = await render(serverStatus((s) => ({ ...s, enabled: true })));
    expect(html).to.include("if its console has no address, it is refused; if that console does not answer, a native app (WING-Q) cannot connect and an app on OSC is let in but gets no answer, until it does.");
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

  // UI review at 827e518: the native listener's EADDRINUSE sat under the OSC port, raw, and stayed
  // after the bridge was turned off. Each listener's failure is now shown by its own port, in words.
  it("shows the native listener's failure next to the native port (described by it), not under the OSC port", async () => {
    const said = "The native bridge could not listen: port 8970 is already in use (by another program, or by this server itself): pick another port.";
    const html = await render(serverStatus((s) => ({ ...s, enabled: true, native: { ...s.native, enabled: true, port: 8970 }, listenErrors: { osc: null, native: said, discovery: null } })));
    expect(html).to.match(/<span>Native port<\/span><input[^>]*aria-invalid="true"[^>]*aria-describedby="bridge-native-port-error"/);
    expect(html).to.include(`id="bridge-native-port-error" class="error" role="alert">${said.replace(/'/g, "&#x27;")}`);
    expect(html).to.not.include("bridge-osc-port-error");
    expect(html).to.not.match(/EADDRINUSE/);
  });

  it("says the discovery responder's failure as an alert, as the two port errors are", async () => {
    const said = "The discovery responder (UDP) could not listen: port 2222 is already in use.";
    const html = await render(serverStatus((s) => ({ ...s, enabled: true, native: { ...s.native, enabled: true }, listenErrors: { osc: null, native: null, discovery: said } })));
    expect(html).to.include(`<p class="error" role="alert">${said}</p>`);
  });

  it("shows nothing once the server clears the failure (listener started, turned off)", async () => {
    const html = await render(serverStatus((s) => ({ ...s, enabled: true, native: { ...s.native, enabled: true }, listenErrors: { osc: null, native: null, discovery: null } })));
    expect(html).to.not.include("bridge-native-port-error");
    expect(html).to.not.match(/aria-invalid/);
  });
});

describe("Bridge tab: a refused setting said by its label", () => {
  it("reads the key as the field's label, not twice", () => {
    expect(labelBridgeFields("bridgeOscPort: The console runs on this machine and already uses port 8971: pick another bridge OSC port (e.g. 3223).")).to.equal(
      "OSC port: The console runs on this machine and already uses port 8971: pick another bridge OSC port (e.g. 3223).",
    );
    expect(labelBridgeFields("bridgeNativePort: bridgeNativePort must be an integer between 1 and 65535 (got 0).")).to.equal("Native port: must be an integer between 1 and 65535 (got 0).");
    expect(labelBridgeFields("Console B has no host")).to.equal("Console B has no host");
    expect(friendlyError(new Error("bridgeNativePort: port 8787 is this server's own web and MCP port"))).to.match(/^Native port: port 8787/);
  });

  it("reads the server's errors[] rather than its message", () => {
    const err = new ApiError("bridgeNativePort: taken; bridgeOscPort: free", 422, null, null, { errors: [{ field: "bridgeNativePort", message: "taken; bridgeOscPort: free" }] });
    expect(refusedPortField(err)).to.equal("native");
    expect(labelBridgeFields(err)).to.equal("Native port: taken; bridgeOscPort: free");
  });

  it("knows which port field a refusal is about", () => {
    expect(refusedPortField(new Error("bridgeOscPort: taken"))).to.equal("osc");
    expect(refusedPortField(new Error("bridgeNativePort: taken"))).to.equal("native");
    expect(refusedPortField(new Error("Console B has no host"))).to.equal(null);
  });
});
