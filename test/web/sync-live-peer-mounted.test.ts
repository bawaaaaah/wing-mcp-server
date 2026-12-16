// Live sync and a new Console B, with the Sync tab mounted for real (its effects and refs run).
//
// Review of 827e518..3087362: the check that a new Console B is saved first ran at the tap only, from a
// ref left null while sync was on, so an ON queued behind an OFF started toward the SAVED console B;
// and "Save, then Live sync at once" was refused ("Save ... first") where the ON used to wait for the
// Save in flight.

import { expect } from "chai";
import { mountPage, type FakeElement } from "./mount-dashboard.js";
import { loadDashboard } from "./render-dashboard.js";
import { WingSyncConfigSchema, type WingSyncConfig } from "../../src/plugins/wing/wing-config.js";
import { WingSyncEngine } from "../../src/plugins/wing/wing-sync.js";

type Component = (props: never) => unknown;
type Page = Awaited<ReturnType<typeof mountPage>>;

const liveSwitch = (p: Page): FakeElement => p.container.querySelectorAll("button").find((e) => e.getAttribute("role") === "switch" && (e.textContent ?? "").includes("Live sync")) as FakeElement;
const hostField = (p: Page): FakeElement => p.container.querySelectorAll("input").find((e) => e.getAttribute("data-sync-field") === "host") as FakeElement;
const puts = (p: Page): WingSyncConfig[] => p.requests.filter((r) => r.method === "PUT").map((r) => r.body as WingSyncConfig);

async function overviewOf(config: WingSyncConfig): Promise<{ config: WingSyncConfig; status: unknown }> {
  const engine = new WingSyncEngine();
  engine.configure(config);
  return { config, status: await engine.status() };
}

/** Says yes to the "Turn live sync on?" question when it is open. */
async function acceptTurnOn(p: Page): Promise<void> {
  const yes = p.byText("Turn live sync on").find((e) => e.tagName === "BUTTON");
  if (yes) {
    await p.click(yes, 40);
  }
}

describe("Sync tab (mounted): Live sync and a new Console B", function () {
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

  it("Save, then Live sync at once: the ON waits for the Save and starts toward the Console B it saved", async () => {
    const saved = WingSyncConfigSchema.parse({ peerHost: "10.0.0.2" });
    let current = saved;
    let releaseSave: () => void = () => undefined;
    const overview = await overviewOf(saved);
    page = await mountPage(WingSyncTab, {}, {
      seed: [[["wing-sync"], overview]],
      answer: (path, init) => {
        if (path.endsWith("/sync/config") && init.method === "PUT") {
          const body = init.body as Partial<WingSyncConfig> & { confirm?: boolean };
          if (body.enabled === undefined) {
            // The Save: held until released.
            return new Promise((resolve) =>
              (releaseSave = () => {
                current = { ...current, ...body, enabled: current.enabled } as WingSyncConfig;
                resolve({ config: current });
              }),
            );
          }
          const rest: Record<string, unknown> = { ...body };
          delete rest.confirm;
          current = { ...current, ...rest } as WingSyncConfig;
          return { config: current };
        }
        if (path.includes("/sync")) {
          return { ...overview, config: current };
        }
        return undefined;
      },
    });
    const p = page;
    await p.type(hostField(p), "10.0.0.3");
    await p.click(p.byText("Save changes").find((e) => e.tagName === "BUTTON") as FakeElement, 10);
    expect(puts(p), "the Save sent").to.have.length(1);
    await p.click(liveSwitch(p), 10);
    expect(p.container.textContent, "not refused").to.not.include("Save the new Console B address first");
    await p.act(async () => {
      releaseSave();
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    await acceptTurnOn(p);
    const on = puts(p).find((b) => b.enabled === true);
    expect(on, "the ON sent once the Save landed").to.not.equal(undefined);
    expect(on?.peerHost).to.equal("10.0.0.3");
  });

  it("an ON queued behind an OFF, with a new Console B typed and not saved: refused, nothing sent toward the saved one", async () => {
    const saved = WingSyncConfigSchema.parse({ peerHost: "10.0.0.2", enabled: true });
    let current = saved;
    let releaseOff: () => void = () => undefined;
    const overview = await overviewOf(saved);
    page = await mountPage(WingSyncTab, {}, {
      seed: [[["wing-sync"], overview]],
      answer: (path, init) => {
        if (path.endsWith("/sync/config") && init.method === "PUT") {
          const body = init.body as Partial<WingSyncConfig>;
          if (body.enabled === false) {
            return new Promise((resolve) =>
              (releaseOff = () => {
                current = { ...current, enabled: false };
                resolve({ config: current });
              }),
            );
          }
          current = { ...current, ...body } as WingSyncConfig;
          return { config: current };
        }
        if (path.includes("/sync")) {
          return { ...overview, config: current };
        }
        return undefined;
      },
    });
    const p = page;
    await p.type(hostField(p), "10.0.0.3");
    await p.click(liveSwitch(p), 10); // OFF, held
    expect(puts(p).filter((b) => b.enabled === false), "the OFF sent").to.have.length(1);
    await p.click(liveSwitch(p), 10); // ON, queued behind it
    await p.act(async () => {
      releaseOff();
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
    await acceptTurnOn(p);
    expect(puts(p).filter((b) => b.enabled === true), "no ON toward the saved Console B").to.have.length(0);
    expect(p.container.textContent).to.include("Save the new Console B address first: Live sync would start toward the saved one (10.0.0.2:2223).");
  });
});
