// The Bridge tab's device profile editor, mounted (final UI review at 4345fe8):
// - "New profile" left the focus on the button, the editor opening under the sticky bar;
// - "Save profile" dropped the focus on <body>;
// - "Only these strips" with no strip was saved and listed "only nothing".

import { expect } from "chai";
import { WingBridge, type BridgeStatus } from "../../src/plugins/wing/wing-bridge.js";
import { WingStateCache } from "../../src/plugins/wing/wing-state-cache.js";
import { BridgeProfileSchema } from "../../src/plugins/wing/wing-config.js";
import { mountPage, type FakeElement, type Mounted } from "./mount-dashboard.js";
import { loadDashboard } from "./render-dashboard.js";

const button = (m: Mounted, text: string, within?: FakeElement): FakeElement => {
  const found = (within ?? m.container).querySelectorAll("button").find((e) => e.textContent === text);
  if (!found) {
    throw new Error(`no button ${text}`);
  }
  return found;
};
const editor = (m: Mounted): FakeElement | null => m.container.querySelector("div.profile-editor");

describe("Bridge tab: the device profile editor (mounted)", function () {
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

  const base: BridgeStatus = { ...new WingBridge(new WingStateCache()).getStatus(), enabled: false };

  async function mount(): Promise<{ m: Mounted; posts: unknown[] }> {
    let status = base;
    const posts: unknown[] = [];
    const m = await mountPage(WingBridgeTab, {}, {
      seed: [[["wing-bridge"], status]],
      answer: (path, init) => {
        if (path.endsWith("/bridge/profiles") && init.method === "POST") {
          posts.push(init.body);
          status = { ...status, profiles: [...status.profiles, BridgeProfileSchema.parse(init.body)] };
          return status;
        }
        if (path.endsWith("/bridge")) {
          return status;
        }
        return undefined;
      },
    });
    mounted = m;
    return { m, posts };
  }

  it("'New profile': the editor is scrolled into view and its first field (Name) focused", async () => {
    const { m } = await mount();
    const scrolled: unknown[] = [];
    // Every input the editor will make is a new element: record the scroll on the prototype's stand-in.
    const proto = Object.getPrototypeOf(m.container) as { scrollIntoView?: (o: unknown) => void };
    proto.scrollIntoView = (options: unknown) => void scrolled.push(options);
    try {
      await m.click(button(m, "New profile"), 30);
    } finally {
      delete proto.scrollIntoView;
    }
    const name = editor(m)?.querySelector("input");
    expect(name, "the editor is open").to.not.equal(null);
    expect(m.doc.activeElement).to.equal(name);
    expect(scrolled).to.deep.equal([{ block: "center" }]);
  });

  it("'Only these strips' with none: not sent, said at the Save button (role=alert, focused)", async () => {
    const { m, posts } = await mount();
    await m.click(button(m, "New profile"), 30);
    const form = editor(m) as FakeElement;
    await m.type(form.querySelector("input") as FakeElement, "Drums");
    await m.click(button(m, "Save profile", form), 30);
    expect(posts).to.have.length(0);
    const alert = form.querySelectorAll("p").find((e) => e.getAttribute("role") === "alert");
    expect(alert?.textContent).to.include("Pick at least one strip");
    expect(m.doc.activeElement).to.equal(alert);
    // A strip picked: the message goes, and Save sends.
    await m.click(button(m, "Ch 1", form), 10);
    expect(form.querySelectorAll("p").find((e) => e.getAttribute("role") === "alert")).to.equal(undefined);
  });

  it("'Save profile': the focus goes to the saved profile's row (its Edit button), never to <body>", async () => {
    const { m, posts } = await mount();
    await m.click(button(m, "New profile"), 30);
    const form = editor(m) as FakeElement;
    await m.type(form.querySelector("input") as FakeElement, "Drums");
    await m.click(button(m, "Ch 1", form), 10);
    await m.click(button(m, "Save profile", form), 80);
    expect(posts).to.have.length(1);
    expect(editor(m), "closed").to.equal(null);
    expect(m.doc.activeElement.getAttribute("aria-label")).to.equal("Edit profile Drums");
  });

  it("'Cancel' on a new profile: the focus goes back to 'New profile'", async () => {
    const { m } = await mount();
    await m.click(button(m, "New profile"), 30);
    await m.click(button(m, "Cancel", editor(m) as FakeElement), 30);
    expect(m.doc.activeElement.textContent).to.equal("New profile");
  });
});
