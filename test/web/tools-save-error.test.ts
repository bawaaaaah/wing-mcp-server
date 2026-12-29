// The Tools page's Save failing (UI review at 827e518): its reason was drawn at the top of the
// catalogue, out of view from the Save bar at the bottom, and the bar still said only "Unsaved
// changes". The bar now says "Not saved." with a "Show what went wrong" that takes the focus to it.

import { expect } from "chai";
import { mountPage, type FakeElement } from "./mount-dashboard.js";
import { loadDashboard } from "./render-dashboard.js";

type Component = (props: never) => unknown;

const CATALOGUE = {
  groups: [{ id: "core", label: "Core mixing", description: "Faders and mutes.", category: "core", bytes: 2048 }],
  tools: [{ name: "wing_get", group: "core", readOnly: true, bytes: 2048 }],
  profiles: [
    { id: "all", label: "Everything", description: "All tools.", groups: ["core"] },
    { id: "read", label: "Read only", description: "Reads only.", groups: [], readOnlyOnly: true },
  ],
  totals: { tools: 1, bytes: 2048, approxTokens: 512 },
  visibility: { profile: "all" },
  unknown: [],
};

describe("Tools page: a Save that fails is said in the Save bar", function () {
  this.timeout(10000);
  let unmount: () => Promise<void> = async () => undefined;
  afterEach(async () => {
    await unmount();
    unmount = async () => undefined;
    const { resetUnsaved } = await loadDashboard<{ resetUnsaved: () => void }>("components/unsaved.js");
    resetUnsaved();
  });

  it("the words carry the context, and a server that says nothing is said so", async () => {
    const { toolsSaveErrorText } = await loadDashboard<{ toolsSaveErrorText: (e: unknown) => string }>("pages/ToolsPage.js");
    expect(toolsSaveErrorText(new Error("disk full"))).to.equal("Could not save the tool selection: disk full");
    expect(toolsSaveErrorText(new Error(""))).to.equal("Could not save the tool selection: the server did not say why");
  });

  it("a 500 on Save: 'Not saved.' in the bar, and its button focuses the reason", async () => {
    const { ToolsPage } = await loadDashboard<{ ToolsPage: Component }>("pages/ToolsPage.js");
    const m = await mountPage(ToolsPage, {}, {
      seed: [[["tools"], CATALOGUE]],
      answer: (path, init) => (path.startsWith("/api/tools") && init.method === "PUT" ? { status: 500, body: { error: "The tool selection file could not be written." } } : undefined),
    });
    unmount = () => m.unmount();
    await m.click(m.byText("Read only").find((e) => e.tagName === "BUTTON") as FakeElement);
    const bar = () => m.container.querySelectorAll("*").find((e) => e.getAttribute("aria-label") === "Unsaved changes");
    expect(bar()?.textContent).to.not.include("Not saved.");
    // The live region is there before the Save fails (one added with its text is not read out).
    const region = m.container.querySelectorAll("*").find((e) => e.id === "tools-save-announce") as FakeElement;
    expect(region?.getAttribute("role")).to.equal("alert");
    expect(region.textContent).to.equal("");
    await m.click(m.byText("Save").find((e) => e.tagName === "BUTTON") as FakeElement, 50);
    expect(m.requests.some((r) => r.method === "PUT")).to.equal(true);
    expect(bar()?.textContent).to.include("Not saved.");
    expect(region.isConnected, "the same region").to.equal(true);
    expect(region.textContent).to.equal("Not saved. Could not save the tool selection: The tool selection file could not be written.");
    const show = m.byText("Show what went wrong").find((e) => e.tagName === "BUTTON") as FakeElement;
    expect(show, "the bar's button").to.not.equal(undefined);
    expect(show.getAttribute("aria-controls")).to.equal("tools-save-error");
    const reason = m.container.querySelectorAll("*").find((e) => e.id === "tools-save-error") as FakeElement;
    expect(reason.textContent).to.equal("Could not save the tool selection: The tool selection file could not be written.");
    await m.click(show);
    expect(m.container.ownerDocument?.activeElement ?? null).to.equal(reason);
  });

  // UI review of 77e3487: these labels lacked the class the alignment is written for (checkbox-align-chrome.test.ts),
  // the box some 10 px above its text on a touch screen.
  it("the group and tool checkboxes are laid out as every form's are", async () => {
    const { ToolsPage } = await loadDashboard<{ ToolsPage: Component }>("pages/ToolsPage.js");
    const m = await mountPage(ToolsPage, {}, { seed: [[["tools"], CATALOGUE]] });
    unmount = () => m.unmount();
    await m.click(m.byText("Show tools").find((e) => e.tagName === "BUTTON") as FakeElement);
    const labels = m.container.querySelectorAll("label").filter((e) => e.querySelector("input")?.getAttribute("type") === "checkbox");
    expect(labels).to.have.length(2);
    for (const label of labels) {
      expect(label.getAttribute("class")).to.equal("json-schema-form__field json-schema-form__field--checkbox");
    }
  });
});
