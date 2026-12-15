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
});
