// The pages' headings, for a screen reader's list of them: a page's h1 was followed by h3s (the cards'
// titles) and h4s. Each level now follows the one above; a heading within a card looks as it did.

import { expect } from "chai";
import { WingBridge } from "../../src/plugins/wing/wing-bridge.js";
import { WingStateCache } from "../../src/plugins/wing/wing-state-cache.js";
import { WingSyncConfigSchema } from "../../src/plugins/wing/wing-config.js";
import { WingSyncEngine } from "../../src/plugins/wing/wing-sync.js";
import { loadDashboard, renderDashboard } from "./render-dashboard.js";

/** The heading levels of `html`; a tab's page has its h1 before them. */
const levels = (html: string): number[] => [...html.matchAll(/<h([1-6])[\s>]/g)].map((match) => Number(match[1]));
const skipped = (all: readonly number[]): string[] => all.flatMap((level, i) => (level > (all[i - 1] ?? 0) + 1 ? [`h${all[i - 1] ?? 0} -> h${level}`] : []));

describe("headings: no level skipped", () => {
  let status: unknown;
  let overview: unknown;
  before(async () => {
    // React Query read first, with no `window`: with one, it keeps what it is given for five minutes, and the run with it.
    await loadDashboard("pages/WingBridgeTab.js");
    status = new WingBridge(new WingStateCache()).getStatus();
    const engine = new WingSyncEngine();
    overview = { config: WingSyncConfigSchema.parse({}), status: await engine.status() };
  });

  for (const [module, name, tab, least] of [
    ["pages/WingBridgeTab.js", "WingBridgeTab", true, 5],
    ["pages/WingSyncTab.js", "WingSyncTab", true, 3],
    ["pages/ConnectGuidePage.js", "ConnectGuidePage", false, 3],
    ["pages/OverviewPage.js", "OverviewPage", false, 3],
  ] as const) {
    it(name, async () => {
      const location = { hostname: "localhost", origin: "http://localhost", href: "http://localhost/" };
      const saved = (["location", "window"] as const).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
      Object.defineProperty(globalThis, "location", { value: location, configurable: true });
      Object.defineProperty(globalThis, "window", { value: { location }, configurable: true });
      try {
        const Component = (await loadDashboard<Record<string, unknown>>(module))[name];
        const html = await renderDashboard(Component, {}, [
          [["wing-bridge"], status],
          [["wing-sync"], overview],
          [["plugin-config", "wing"], { config: { host: "10.0.0.1", boxMap: {}, boxPresets: {} }, schema: {} }],
        ]);
        const all = [...(tab ? [1] : []), ...levels(html)];
        expect(all.length, "headings found").to.be.greaterThan(least);
        expect(skipped(all), all.join(" ")).to.deep.equal([]);
      } finally {
        for (const [key, was] of saved) {
          if (was) {
            Object.defineProperty(globalThis, key, was);
          } else {
            delete (globalThis as { location?: unknown; window?: unknown })[key];
          }
        }
      }
    });
  }
});
