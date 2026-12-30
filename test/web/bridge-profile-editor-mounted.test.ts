// The Bridge tab's device profile editor, mounted (final UI review at 4345fe8):
// - "New profile" left the focus on the button, the editor opening under the sticky bar;
// - "Save profile" dropped the focus on <body>;
// - "Only these strips" with no strip was saved and listed "only nothing".

import { expect } from "chai";
import { WingBridge, type BridgeStatus } from "../../src/plugins/wing/wing-bridge.js";
import { WingStateCache } from "../../src/plugins/wing/wing-state-cache.js";
import { BridgeProfileSchema } from "../../src/plugins/wing/wing-config.js";
import { fakeEvent, mountPage, type FakeElement, type Mounted } from "./mount-dashboard.js";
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

  /** `listed` false: the server's answers do not list the profile saved (its status is read again later: `list`). */
  async function mount(listed = true): Promise<{ m: Mounted; posts: unknown[]; list: () => Promise<void> }> {
    let status = base;
    const posts: unknown[] = [];
    const m = await mountPage(WingBridgeTab, {}, {
      seed: [[["wing-bridge"], status]],
      answer: (path, init) => {
        if (path.endsWith("/bridge/profiles") && init.method === "POST") {
          posts.push(init.body);
          const before = status;
          status = { ...status, profiles: [...status.profiles, BridgeProfileSchema.parse(init.body)] };
          return listed ? status : before;
        }
        if (path.endsWith("/bridge")) {
          return listed ? status : base;
        }
        return undefined;
      },
    });
    mounted = m;
    const list = () =>
      m.act(async () => {
        listed = true;
        m.client.setQueryData(["wing-bridge"], status);
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    return { m, posts, list };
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
    const rights = form.querySelectorAll("select").find((e) => e.querySelectorAll("option").some((o) => o.textContent === "Only these strips")) as FakeElement;
    expect(form.textContent).to.not.include("None picked yet");
    await m.type(rights, "allow");
    expect(form.textContent, "said before Save").to.include("None picked yet: pick at least one before saving.");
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

  // UI review: "Too big: expected string to have <=40 characters", and a MAC of "zz" saved.
  it("a name too long, a MAC that is none: said in the form's words, not sent", async () => {
    const { m, posts } = await mount();
    await m.click(button(m, "New profile"), 30);
    const form = editor(m) as FakeElement;
    const [name] = form.querySelectorAll("input");
    const mac = form.querySelectorAll("label").find((e) => e.textContent.startsWith("MAC"))?.querySelector("input") as FakeElement;
    const alert = (): string | undefined => form.querySelectorAll("p").find((e) => e.getAttribute("role") === "alert")?.textContent;
    await m.type(name as FakeElement, "x".repeat(41));
    await m.click(button(m, "Save profile", form), 30);
    expect(alert()).to.equal("Name: at most 40 characters (41 now).");
    await m.type(name as FakeElement, "Drums");
    expect(alert(), "gone as it is edited").to.equal(undefined);
    await m.type(mac, "zz");
    await m.click(button(m, "Save profile", form), 30);
    expect(alert()).to.match(/^MAC: "zz" is not a MAC address: six pairs/);
    expect(posts).to.have.length(0);
    await m.type(mac, "D2-E2-2D-B9-F4-86");
    await m.click(button(m, "Save profile", form), 60);
    expect(posts).to.have.length(1);
  });

  // UI review: disabled while it saved, the button lost the focus, which the question then gave back to nothing.
  it("'Save profile' while it is saved, and the question of show mode answered no: it keeps the focus", async () => {
    const posts: unknown[] = [];
    let answered = (): void => undefined;
    const held = new Promise<void>((resolve) => (answered = resolve));
    const m = await mountPage(WingBridgeTab, {}, {
      seed: [[["wing-bridge"], base]],
      answer: async (path, init) => {
        if (init.method !== "POST") {
          return path.endsWith("/bridge") ? base : undefined;
        }
        posts.push(init.body);
        await held;
        return { status: 403, body: { error: "Show mode is on.", reasons: ["why"] } };
      },
    });
    mounted = m;
    await m.click(button(m, "New profile"), 30);
    const form = editor(m) as FakeElement;
    await m.type(form.querySelector("input") as FakeElement, "Drums");
    const save = (): FakeElement => form.querySelectorAll("button").find((e) => e.className === "button--primary") as FakeElement;
    await m.act(() => save().focus());
    await m.click(save(), 20);
    expect([save().disabled, save().getAttribute("aria-disabled")], "on its way").to.deep.equal([false, "true"]);
    expect(m.doc.activeElement === save(), "on its way: has the focus").to.equal(true);
    await m.click(save(), 20);
    expect(posts, "not sent twice").to.have.length(1);
    await m.act(() => answered());
    await m.act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    await m.click(m.doc.body.querySelector("dialog")?.querySelectorAll("button").find((e) => e.textContent === "Cancel") as FakeElement, 50);
    await m.act(() => m.doc.frame());
    expect(m.doc.activeElement === save(), "answered no: has the focus").to.equal(true);
    expect(posts).to.have.length(1);
  });

  it("'Cancel' on a new profile: the focus goes back to 'New profile'", async () => {
    const { m } = await mount();
    await m.click(button(m, "New profile"), 30);
    await m.click(button(m, "Cancel", editor(m) as FakeElement), 30);
    expect(m.doc.activeElement.textContent).to.equal("New profile");
  });

  // UI review of 77e3487: a new profile opened on "Only these strips" with none, which no Save takes.
  it("a new profile saves as it opens: the global safes and no more", async () => {
    const { m, posts } = await mount();
    await m.click(button(m, "New profile"), 30);
    const form = editor(m) as FakeElement;
    await m.type(form.querySelector("input") as FakeElement, "Drums");
    await m.click(button(m, "Save profile", form), 60);
    expect(posts).to.have.length(1);
    expect(posts[0]).to.deep.include({ name: "Drums", mode: "safes", safes: { ch: [], aux: [], bus: [], main: [], mtx: [], dca: [] } });
  });

  // UI review of 77e3487: 100 Tab presses from Name to "Save profile", one per strip.
  it("the strips: one Tab stop per kind, the arrows move inside it; All and None pick a whole kind", async () => {
    const { m, posts } = await mount();
    await m.click(button(m, "New profile"), 30);
    const form = editor(m) as FakeElement;
    await m.type(form.querySelector("input") as FakeElement, "Drums");
    const toolbars = form.querySelectorAll("div").filter((e) => e.getAttribute("role") === "toolbar");
    expect(toolbars.map((e) => e.getAttribute("aria-label"))).to.deep.equal(["Channels", "Aux", "Buses", "Mains", "Matrices", "DCAs"]);
    const stops = (bar: FakeElement): string[] => bar.querySelectorAll("button").filter((e) => e.getAttribute("tabindex") === "0").map((e) => e.textContent ?? "");
    expect(toolbars.map(stops)).to.deep.equal([["Ch 1"], ["Aux 1"], ["Bus 1"], ["Main 1"], ["Mtx 1"], ["DCA 1"]]);
    const channels = toolbars[0] as FakeElement;
    const press = (key: string) => m.act(() => m.doc.activeElement.dispatchEvent(Object.assign(fakeEvent("keydown", m.doc.activeElement), { key })));
    button(m, "Ch 1", form).focus();
    await press("ArrowRight");
    expect(m.doc.activeElement.textContent).to.equal("Ch 2");
    await press("End");
    expect(m.doc.activeElement.textContent).to.equal("Ch 40");
    await press("ArrowRight");
    expect(m.doc.activeElement.textContent, "round").to.equal("Ch 1");
    await press("ArrowLeft");
    // The stand-in DOM moves the focus without saying so: said here, as a browser does.
    await m.act(() => m.doc.activeElement.dispatchEvent(fakeEvent("focusin", m.doc.activeElement)));
    expect(stops(channels), "Tab comes back to the last one").to.deep.equal(["Ch 40"]);
    await m.click(m.byLabel("Pick all Mains") as FakeElement);
    await m.click(m.byLabel("Pick all Aux") as FakeElement);
    await m.click(m.byLabel("Pick none of Aux") as FakeElement);
    await m.click(button(m, "Save profile", form), 60);
    expect((posts[0] as { safes: object }).safes).to.deep.equal({ ch: [], aux: [], bus: [], main: [1, 2, 3, 4], mtx: [], dca: [] });
  });

  // Aria-disabled is not disabled: the click still comes, and used to clear the form's error.
  it("All or None with nothing to do does nothing: what the form says stays", async () => {
    const { m } = await mount();
    await m.click(button(m, "New profile"), 30);
    const form = editor(m) as FakeElement;
    await m.type(form.querySelector("input") as FakeElement, "Drums");
    await m.type(form.querySelectorAll("select").find((e) => e.querySelectorAll("option").some((o) => o.textContent === "Only these strips")) as FakeElement, "allow");
    await m.click(button(m, "Save profile", form), 30);
    const alert = () => form.querySelectorAll("p").find((e) => e.getAttribute("role") === "alert")?.textContent;
    expect(alert()).to.include("Pick at least one strip");
    const none = m.byLabel("Pick none of Mains") as FakeElement;
    expect(none.getAttribute("aria-disabled")).to.equal("true");
    await m.click(none);
    expect(alert(), "nothing to unpick").to.include("Pick at least one strip");
    await m.click(m.byLabel("Pick all Mains") as FakeElement);
    expect(alert(), "strips picked").to.equal(undefined);
  });

  // Review of 77e3487: the row of a profile just saved took the focus whenever it came to be listed.
  it("the saved row listed late does not take the focus from a new profile's name being typed", async () => {
    const { m, list } = await mount(false);
    await m.click(button(m, "New profile"), 30);
    await m.type(editor(m)?.querySelector("input") as FakeElement, "Drums");
    await m.click(button(m, "Save profile", editor(m) as FakeElement), 60);
    expect(m.doc.activeElement.textContent, "held until the row is listed").to.equal("New profile");
    await m.click(button(m, "New profile"), 30);
    const name = editor(m)?.querySelector("input") as FakeElement;
    expect(m.doc.activeElement).to.equal(name);
    await list();
    expect(m.container.textContent, "listed").to.include("extra safes: none");
    expect(m.doc.activeElement, "still typing").to.equal(name);
  });

  it("the saved row listed late, nothing else touched: it takes the focus from 'New profile'", async () => {
    const { m, list } = await mount(false);
    await m.click(button(m, "New profile"), 30);
    await m.type(editor(m)?.querySelector("input") as FakeElement, "Drums");
    await m.click(button(m, "Save profile", editor(m) as FakeElement), 60);
    await list();
    expect(m.doc.activeElement.getAttribute("aria-label")).to.equal("Edit profile Drums");
  });
});
