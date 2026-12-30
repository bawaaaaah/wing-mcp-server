// Console B's state as the Sync tab says it, mounted (final UI review at 4345fe8): while console B had
// not answered yet the connection line said "Console B attached" (the pill "Connecting…"), and once
// it was in error the bar still said "Saved." under a red "Error" pill.

import type { ConsoleFailure } from "../../shared/console-failure.js";
import { expect } from "chai";
import { mountPage, type FakeElement } from "./mount-dashboard.js";
import { loadDashboard } from "./render-dashboard.js";
import { WingSyncConfigSchema, type WingSyncConfig } from "../../src/plugins/wing/wing-config.js";
import { WingSyncEngine } from "../../src/plugins/wing/wing-sync.js";

type Component = (props: never) => unknown;
type Page = Awaited<ReturnType<typeof mountPage>>;
type Peer = { state: "disabled" | "connecting" | "connected" | "error"; lastActivityAt: string | null; error: string | null; failure?: ConsoleFailure | null };

const hostField = (p: Page): FakeElement => p.container.querySelectorAll("input").find((e) => e.getAttribute("data-sync-field") === "host") as FakeElement;
const barText = (p: Page): string => p.container.querySelectorAll("section").find((e) => e.getAttribute("aria-label") === "Sync actions")?.textContent ?? "";

async function overviewOf(config: WingSyncConfig, peer: Peer): Promise<{ config: WingSyncConfig; status: unknown }> {
  const engine = new WingSyncEngine();
  engine.configure(config);
  const status = (await engine.status()) as unknown as { peer: Record<string, unknown>; peerAttached: boolean };
  return { config, status: { ...status, peerAttached: true, peer: { ...status.peer, ...peer } } };
}

describe("Sync tab (mounted): Console B's state in the connection line and the bar", function () {
  this.timeout(10000);
  let WingSyncTab: Component;
  let page: Page | null = null;

  before(async () => {
    ({ WingSyncTab } = await loadDashboard<{ WingSyncTab: Component }>("pages/WingSyncTab.js"));
  });
  afterEach(async () => {
    await page?.unmount();
    page = null;
  });

  async function mount(peer: Peer, enabled = false): Promise<Page> {
    let current = WingSyncConfigSchema.parse({ peerHost: "10.0.0.2", enabled });
    const overview = await overviewOf(current, peer);
    page = await mountPage(WingSyncTab, {}, {
      seed: [[["wing-sync"], overview]],
      answer: (path, init) => {
        if (path.endsWith("/sync/config") && init.method === "PUT") {
          current = { ...current, ...(init.body as Partial<WingSyncConfig>), enabled: current.enabled };
          return { config: current };
        }
        if (path.includes("/sync")) {
          return { ...overview, config: current };
        }
        return undefined;
      },
    });
    return page;
  }

  it("until console B first answers, the line says 'Connecting to console B…', not 'attached'", async () => {
    const p = await mount({ state: "connected", lastActivityAt: null, error: null });
    expect(p.container.textContent).to.include("Connecting to console B…");
    expect(p.container.textContent).to.not.include("Console B attached");
    await p.unmount();
    page = null;
    const answered = await mount({ state: "connected", lastActivityAt: new Date().toISOString(), error: null });
    expect(answered.container.textContent).to.include("Console B attached");
  });

  it("console B in error: the bar says so with the error, after 'Saved.' too", async () => {
    const p = await mount({ state: "error", lastActivityAt: null, error: "did not answer (timed out)" });
    expect(barText(p)).to.include("Console B is not answering: did not answer (timed out)");
    await p.type(hostField(p), "10.0.0.3");
    await p.click(p.byText("Save changes").find((e) => e.tagName === "BUTTON") as FakeElement, 60);
    const bar = barText(p);
    expect(bar).to.include("Saved.");
    expect(bar).to.include("Console B is not answering: did not answer (timed out)");
  });

  it("console B in error with a failure code: said in the tab's words, in the bar and the status", async () => {
    const p = await mount({ state: "error", lastActivityAt: null, error: "in other words", failure: { code: "ENOTFOUND", host: "wing-b.local" } });
    expect(barText(p)).to.include("Console B's address wing-b.local cannot be found. Check the host name.");
    const values = p.container.querySelectorAll("dd").map((e) => e.textContent);
    expect(values.filter((text) => text.startsWith("The address wing-b.local cannot be found. Check the host name."))).to.have.length(1);
  });

  it("console B silent: said once (not 'Console B is not answering: The console did not answer')", async () => {
    const p = await mount({ state: "error", lastActivityAt: null, error: "WING OSC request timed out after 1000ms", failure: { code: "osc_timeout" } });
    expect(barText(p)).to.include("Console B did not answer: check that it is on, and its address and OSC port. Still trying.").and.not.include("is not answering: The console");
  });

  // UI review: "everything is in sync (0 match)" and "the consoles match" with no strip listed.
  it("Compare with no strip listed: nothing to compare, in the bar, the card and the hint, as Sync now says it", async () => {
    const p = await mount({ state: "connected", lastActivityAt: new Date().toISOString(), error: null }, true);
    await p.click(p.byText("Compare").find((e) => e.tagName === "BUTTON") as FakeElement, 60);
    expect(barText(p)).to.include("nothing to compare, no strip is set to sync");
    const said = p.container.textContent ?? "";
    expect(said).to.include("Nothing to compare. No strip is set to sync. Add strips or turn on");
    expect(said).to.not.match(/everything (?:is )?in sync|consoles match/u);
  });
});
