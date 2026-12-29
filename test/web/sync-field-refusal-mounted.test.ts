// The Sync tab's Console B fields and the server's refusals, mounted (UI review at 3087362):
// - each refusal is said right after its own field (both used to sit under the OSC port on a phone);
// - a field's refusal is gone once that field is corrected (it stayed until the next Save), and is
//   back when the refused value is typed again, as the Config tab does;
// - Live sync refused because Console B is Console A itself: an alert, and the Host marked invalid
//   (it was plain text in the bar);
// - nothing saved yet: the "save first" line does not end with "the saved one (none)".

import { expect } from "chai";
import { mountPage, type FakeElement } from "./mount-dashboard.js";
import { loadDashboard } from "./render-dashboard.js";
import { WingSyncConfigSchema, type WingSyncConfig } from "../../src/plugins/wing/wing-config.js";
import { WingSyncEngine } from "../../src/plugins/wing/wing-sync.js";
import { livePeerUnsavedReason } from "../../web/src/pages/sync-model.js";

type Component = (props: never) => unknown;
type Page = Awaited<ReturnType<typeof mountPage>>;

const field = (p: Page, name: "host" | "port"): FakeElement => p.container.querySelectorAll("input").find((e) => e.getAttribute("data-sync-field") === name) as FakeElement;
const liveSwitch = (p: Page): FakeElement => p.container.querySelectorAll("button").find((e) => e.getAttribute("role") === "switch" && (e.textContent ?? "").includes("Live sync")) as FakeElement;
const describedText = (p: Page, input: FakeElement): string | null => {
  const id = input.getAttribute("aria-describedby");
  return id ? (p.doc.getElementById(id)?.textContent ?? null) : null;
};

async function overviewOf(config: WingSyncConfig): Promise<{ config: WingSyncConfig; status: unknown }> {
  const engine = new WingSyncEngine();
  engine.configure(config);
  return { config, status: await engine.status() };
}

describe("Sync tab (mounted): Console B's fields and the server's refusals", function () {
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

  async function refusedSave(refusal: object = { error: "peerHost: must not contain spaces, control or non-ASCII characters; peerOscPort: is reserved by console A" }): Promise<Page> {
    const saved = WingSyncConfigSchema.parse({ peerHost: "10.0.0.2" });
    const overview = await overviewOf(saved);
    const p = await mountPage(WingSyncTab, {}, {
      seed: [[["wing-sync"], overview]],
      answer: (path, init) => {
        if (path.endsWith("/sync/config") && init.method === "PUT") {
          return { status: 422, body: refusal };
        }
        if (path.includes("/sync")) {
          return overview;
        }
        return undefined;
      },
    });
    page = p;
    await p.type(field(p, "host"), "zz 28");
    await p.type(field(p, "port"), "9127");
    await p.click(p.byText("Save changes").find((e) => e.tagName === "BUTTON") as FakeElement, 40);
    return p;
  }

  it("says each refusal right after its own field", async () => {
    const p = await refusedSave();
    const host = field(p, "host");
    const port = field(p, "port");
    expect(host.getAttribute("aria-invalid")).to.equal("true");
    expect(describedText(p, host)).to.match(/spaces/);
    expect(describedText(p, port)).to.match(/reserved/);
    // In the DOM: the host's error comes before the port's field (on a phone, the fields stack).
    const all = p.container.querySelectorAll("*");
    const hostError = p.doc.getElementById(host.getAttribute("aria-describedby") ?? "") as FakeElement;
    expect(all.indexOf(hostError)).to.be.lessThan(all.indexOf(port));
  });

  it("a field corrected loses its refusal (the other keeps its own); typed back, it shows again", async () => {
    const p = await refusedSave();
    await p.type(field(p, "host"), "10.0.0.9");
    expect(field(p, "host").getAttribute("aria-invalid")).to.equal(null);
    expect(describedText(p, field(p, "host"))).to.equal(null);
    expect(describedText(p, field(p, "port"))).to.match(/reserved/);
    await p.type(field(p, "host"), "zz 28");
    expect(describedText(p, field(p, "host"))).to.match(/spaces/);
  });

  const bar = (p: Page): string => (p.container.querySelectorAll("section").find((e) => e.id === "sync-actions") as FakeElement).textContent ?? "";

  // UI review of 77e3487: the bar kept "Not saved. Host or IP address: Must not contain spaces…" over the new problem.
  it("the refused field corrected, then a bad port: the bar says the port, not the old refusal", async () => {
    const p = await refusedSave({ error: "peerHost: must not contain spaces", errors: [{ field: "peerHost", message: "must not contain spaces" }] });
    expect(bar(p)).to.include("Not saved. Host or IP address: Must not contain spaces");
    await p.type(field(p, "host"), "10.0.0.9");
    expect(bar(p)).to.not.include("Not saved");
    await p.type(field(p, "port"), "0");
    expect(bar(p)).to.not.include("Must not contain spaces");
    expect(bar(p)).to.match(/port must be a whole number between 1 and 65535/i);
    await p.type(field(p, "port"), "9127");
    await p.type(field(p, "host"), "zz 28");
    expect(bar(p), "typed back").to.include("Must not contain spaces");
  });

  it("reads the server's errors[]: a message holding '; ' stays whole, under its own field", async () => {
    const p = await refusedSave({
      error: "peerHost: not reachable; port: closed; peerOscPort: taken",
      errors: [{ field: "peerHost", message: "not reachable; port: closed" }, { field: "sync.peerOscPort", message: "taken" }],
    });
    expect(describedText(p, field(p, "host"))).to.equal("Not reachable; port: closed");
    expect(describedText(p, field(p, "port"))).to.equal("Taken");
  });

  it("Live sync refused because Console B is Console A: an alert, and the Host marked invalid", async () => {
    const saved = WingSyncConfigSchema.parse({ peerHost: "10.0.0.1", peerOscPort: 2223 });
    const overview = await overviewOf(saved);
    const p = await mountPage(WingSyncTab, {}, {
      seed: [
        [["wing-sync"], overview],
        [["plugin-config", "wing"], { config: { host: "10.0.0.1", oscPort: 2223 } }],
      ],
      answer: (path) => (path.includes("/sync") ? overview : undefined),
    });
    page = p;
    await p.click(liveSwitch(p), 40);
    const alert = p.container.querySelectorAll("div").find((e) => (e.getAttribute("class") ?? "").includes("sync-bar__alert"));
    expect(alert?.textContent).to.include("Console B is Console A itself");
    expect(alert?.querySelector("p")?.getAttribute("class")).to.equal("error");
    const host = field(p, "host");
    expect(host.getAttribute("aria-invalid")).to.equal("true");
    expect(describedText(p, host)).to.include("Console B is Console A itself");
    // Another host typed: the refusal no longer describes it.
    await p.type(host, "10.0.0.2");
    expect(field(p, "host").getAttribute("aria-invalid")).to.equal(null);
    expect(alert?.textContent ?? "").to.not.include("Console B is Console A itself");
  });

  it("sync on, Console B typed as Console A: the Host is marked with the problem, not only listed", async () => {
    const saved = WingSyncConfigSchema.parse({ peerHost: "10.0.0.2", peerOscPort: 2223, enabled: true });
    const overview = await overviewOf(saved);
    const p = await mountPage(WingSyncTab, {}, {
      seed: [
        [["wing-sync"], overview],
        [["plugin-config", "wing"], { config: { host: "10.0.0.1", oscPort: 2223 } }],
      ],
      answer: (path) => (path.includes("/sync") ? overview : undefined),
    });
    page = p;
    await p.type(field(p, "host"), "10.0.0.1");
    expect(field(p, "host").getAttribute("aria-invalid")).to.equal("true");
    expect(describedText(p, field(p, "host"))).to.include("Console B is Console A itself");
  });

  it("nothing saved yet: the 'save first' line says so, not 'the saved one (none)'", () => {
    const said = livePeerUnsavedReason({ peerHost: "10.0.0.7", peerOscPort: 2223 }, { peerHost: "", peerOscPort: 2223 });
    expect(said).to.not.include("(none)");
    expect(said).to.match(/no Console B address is saved yet/i);
  });

  // Final UI review at 4345fe8: on a phone, scrolled down, a 422 on the host said "Not saved. Host or IP
  // address…" in the bar, but the field stayed off-screen, the focus on Save, and nothing led to it.
  it("a 422 naming a field: the field is scrolled to the middle, the message takes the focus, a link shows the field", async () => {
    const p = await mountRefusal();
    const scrolled: { field: string; options: unknown }[] = [];
    for (const name of ["host", "port"] as const) {
      Object.assign(field(p, name), { scrollIntoView: (options: unknown) => void scrolled.push({ field: name, options }) });
    }
    const saveButton = p.byText("Save changes").find((e) => e.tagName === "BUTTON") as FakeElement;
    saveButton.focus();
    await p.click(saveButton, 80);
    expect(scrolled).to.deep.equal([{ field: "host", options: { block: "center" } }]);
    const focused = p.doc.activeElement;
    expect(focused.textContent, "the bar's message focused").to.match(/^Not saved\./);
    // The link in the bar: the field, scrolled to and focused.
    const link = p.byText("Show the host").find((e) => e.tagName === "BUTTON") as FakeElement;
    expect(link, "a link to the field").to.not.equal(undefined);
    await p.click(link);
    expect(scrolled.length).to.equal(2);
    expect(p.doc.activeElement).to.equal(field(p, "host"));
  });

  async function mountRefusal(): Promise<Page> {
    const saved = WingSyncConfigSchema.parse({ peerHost: "10.0.0.2" });
    const overview = await overviewOf(saved);
    const p = await mountPage(WingSyncTab, {}, {
      seed: [[["wing-sync"], overview]],
      answer: (path, init) => {
        if (path.endsWith("/sync/config") && init.method === "PUT") {
          return { status: 422, body: { error: "peerHost: must not contain spaces, control or non-ASCII characters" } };
        }
        if (path.includes("/sync")) {
          return overview;
        }
        return undefined;
      },
    });
    page = p;
    await p.type(field(p, "host"), "bad host!");
    return p;
  }
});
