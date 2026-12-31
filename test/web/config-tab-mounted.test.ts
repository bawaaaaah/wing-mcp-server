// The Config tab mounted for real (mount-dashboard.ts), a Save refused (422) by the server: what the
// refusal still says while the operator corrects the form.

import { expect } from "chai";
import { fakeEvent, mountPage, type FakeElement, type Mounted } from "./mount-dashboard.js";
import { loadDashboard } from "./render-dashboard.js";

describe("Config tab, mounted: a Save refused (422)", function () {
  this.timeout(10000);
  let WingConfigTab: unknown;
  let drafts: { configDraftStore: { discard: () => void } };
  let page: (Mounted & { setProps: (props: object) => Promise<void> }) | null = null;
  const schema = { type: "object", properties: { host: { type: "string" }, meterUdpPort: { type: "integer" } } };
  const held = (status: object) => ({ draft: null, dirty: true, status, save: () => undefined, dismiss: () => undefined });

  before(async () => {
    ({ WingConfigTab } = await loadDashboard<{ WingConfigTab: unknown }>("pages/WingPage.js"));
    drafts = await loadDashboard("pages/config-edits.js");
  });
  afterEach(async () => {
    await page?.unmount();
    page = null;
    drafts.configDraftStore.discard();
  });

  async function refused(message: string) {
    page = await mountPage(WingConfigTab, { held: held({ state: "idle" }) }, {
      seed: [[["plugin-config", "wing"], { config: { host: "bad host", meterUdpPort: 70000 }, schema }]],
      answer: () => new Promise(() => undefined),
    });
    await page.setProps({ held: held({ state: "error", conflict: false, httpStatus: 422, message }) });
    return page;
  }
  const input = (p: Mounted, key: string): FakeElement => {
    const found = p.container.querySelectorAll("input").find((e) => e.id.endsWith(`-${key}`));
    if (!found) {
      throw new Error(`no field ${key}`);
    }
    return found;
  };

  // Review of 5d5afe7..6e471ee: a setting corrected, then typed back to the value refused,
  // stayed "corrected": its error did not come back.
  it("a setting typed back to the value refused shows its error again", async () => {
    const p = await refused("meterUdpPort: meterUdpPort must be between 1 and 65535; host: not a host name");
    expect(p.container.textContent).to.include("Not saved: Meter UDP port: Must be between 1 and 65535");
    await p.type(input(p, "meterUdpPort"), "14135");
    expect(p.container.textContent).to.not.include("Must be between 1 and 65535");
    expect(p.container.textContent, "the other one stays").to.include("Not a host name");
    await p.type(input(p, "meterUdpPort"), "70000");
    expect(p.container.textContent).to.include("Must be between 1 and 65535");
  });

  // Review of 6e471ee..c543a94: the value refused was read from the form when the 400 came
  // back, not as the Save sent it: a setting corrected while the Save was on its way kept its error.
  it("the value refused is the one sent: corrected while the Save was on its way, no error under it", async () => {
    page = await mountPage(WingConfigTab, { held: held({ state: "saving", reconnects: false }) }, {
      seed: [[["plugin-config", "wing"], { config: { host: "console.local", meterUdpPort: 14135 }, schema }]],
      answer: () => new Promise(() => undefined),
    });
    const p = page;
    await p.type(input(p, "meterUdpPort"), "14136");
    const sent = { meterUdpPort: { value: 70000, base: 14135 } };
    await p.setProps({ held: held({ state: "error", conflict: false, httpStatus: 422, message: "meterUdpPort: meterUdpPort must be between 1 and 65535", sent }) });
    expect(p.container.textContent).to.not.include("Must be between 1 and 65535");
    await p.type(input(p, "meterUdpPort"), "70000");
    expect(p.container.textContent, "typed back to the value sent").to.include("Must be between 1 and 65535");
  });

  it("wired through the page's Save (useConfigEdits): the draft it sent is what the 422 refused", async () => {
    const { useConfigEdits } = await loadDashboard<{ useConfigEdits: () => object }>("pages/WingPage.js");
    const React = (globalThis as unknown as { React: { createElement: (...a: unknown[]) => unknown } }).React;
    function Page(): unknown {
      return React.createElement(WingConfigTab, { held: useConfigEdits() });
    }
    let refuse: (answer: unknown) => void = () => undefined;
    const p = await mountPage(Page, {}, {
      seed: [[["plugin-config", "wing"], { config: { host: "console.local", meterUdpPort: 14135 }, schema }]],
      answer: (_path, init) => (init.method === "PATCH" ? new Promise((resolve) => (refuse = resolve)) : undefined),
    });
    page = p;
    await p.type(input(p, "meterUdpPort"), "70000");
    // Save (the bar's submit button submits the form).
    await p.act(() => {
      const form = p.container.querySelector("form") as FakeElement;
      form.dispatchEvent(fakeEvent("submit", form));
    });
    expect(p.requests.filter((r) => r.method === "PATCH"), "sent").to.have.length(1);
    // Corrected while the Save is on its way.
    await p.type(input(p, "meterUdpPort"), "14136");
    await p.act(async () => {
      refuse({ status: 422, body: { error: "meterUdpPort: meterUdpPort must be between 1 and 65535" } });
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(p.container.textContent).to.not.include("Must be between 1 and 65535");
    await p.type(input(p, "meterUdpPort"), "70000");
    expect(p.container.textContent).to.include("Must be between 1 and 65535");
  });

  // Final UI review at 4345fe8: while the save reconnected to the console (~3 s), the bar said
  // "Unsaved · 1 setting edited" under a "Reconnecting to the console…" button.
  // Review: "Saved." under a host still shown with the space the server had dropped.
  for (const [what, typed, saved] of [["as it was in force", " 10.0.0.1 ", "10.0.0.1"], ["another", "10.0.0.9 ", "10.0.0.9"]] as const) {
    it(`a host typed with a space (${what}): once saved, the field shows it as saved`, async () => {
      const { useConfigEdits } = await loadDashboard<{ useConfigEdits: () => object }>("pages/WingPage.js");
      const React = (globalThis as unknown as { React: { createElement: (...a: unknown[]) => unknown } }).React;
      const Page = (): unknown => React.createElement(WingConfigTab, { held: useConfigEdits() });
      let config = { host: "10.0.0.1", meterUdpPort: 14135 };
      page = await mountPage(Page, {}, {
        seed: [[["plugin-config", "wing"], { config, schema }]],
        answer: (path, init) => {
          if (init.method === "PATCH") {
            config = { ...config, host: saved };
            return { config };
          }
          return path.endsWith("/plugins/wing/config") ? { config, schema } : undefined;
        },
      });
      const p = page;
      await p.type(input(p, "host"), typed);
      await p.act(async () => {
        const form = p.container.querySelector("form") as FakeElement;
        form.dispatchEvent(fakeEvent("submit", form));
        await new Promise((resolve) => setTimeout(resolve, 60));
      });
      expect(p.container.textContent).to.include("Saved.");
      expect(input(p, "host").value).to.equal(saved);
    });
  }

  it("while a Save is on its way the bar says so, not 'Unsaved'; only what is typed since counts as edited", async () => {
    const { useConfigEdits } = await loadDashboard<{ useConfigEdits: () => object }>("pages/WingPage.js");
    const React = (globalThis as unknown as { React: { createElement: (...a: unknown[]) => unknown } }).React;
    function Page(): unknown {
      return React.createElement(WingConfigTab, { held: useConfigEdits() });
    }
    let answer: (body: unknown) => void = () => undefined;
    const p = await mountPage(Page, {}, {
      seed: [[["plugin-config", "wing"], { config: { host: "console.local", meterUdpPort: 14135 }, schema }]],
      answer: (_path, init) => (init.method === "PATCH" ? new Promise((resolve) => (answer = resolve)) : undefined),
    });
    page = p;
    const bar = (): string => p.container.querySelector("div.config-actions__line")?.textContent ?? "";
    await p.type(input(p, "meterUdpPort"), "14136");
    expect(bar()).to.include("Unsaved");
    await p.act(() => {
      const form = p.container.querySelector("form") as FakeElement;
      form.dispatchEvent(fakeEvent("submit", form));
    });
    expect(bar()).to.equal("Reconnecting to the console…");
    await p.type(input(p, "host"), "console2.local");
    expect(bar()).to.equal("Reconnecting to the console… · 1 setting edited since");
    await p.act(async () => {
      answer({ config: { host: "console.local", meterUdpPort: 14136 }, schema });
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(bar(), "the saved value read from the answer: only the host left").to.include("Unsaved");
    expect(bar()).to.include("1 setting edited");
  });

  // UI review of c543a94..d110e4e: what was corrected after a 400 was the form's own state, lost when
  // another tab unmounted it: back on Config, the corrected error was shown again, and the value
  // refused became the corrected one.
  it("a refused value corrected, then a look at another tab: still corrected, and typed back still refused", async () => {
    const { useConfigEdits } = await loadDashboard<{ useConfigEdits: () => object }>("pages/WingPage.js");
    const React = (globalThis as unknown as { React: { useState: <T>(v: T) => [T, (v: T) => void]; createElement: (...a: unknown[]) => unknown } }).React;
    let show: (shown: boolean) => void = () => undefined;
    function Page(): unknown {
      const edits = useConfigEdits();
      const [shown, setShown] = React.useState(true);
      show = setShown;
      return shown ? React.createElement(WingConfigTab, { held: edits }) : null;
    }
    let refuse: (answer: unknown) => void = () => undefined;
    const p = await mountPage(Page, {}, {
      seed: [[["plugin-config", "wing"], { config: { host: "console.local", meterUdpPort: 14135 }, schema }]],
      answer: (_path, init) => (init.method === "PATCH" ? new Promise((resolve) => (refuse = resolve)) : undefined),
    });
    page = p;
    await p.type(input(p, "meterUdpPort"), "70000");
    await p.act(() => {
      const form = p.container.querySelector("form") as FakeElement;
      form.dispatchEvent(fakeEvent("submit", form));
    });
    await p.act(async () => {
      refuse({ status: 422, body: { error: "meterUdpPort: meterUdpPort must be between 1 and 65535" } });
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(p.container.textContent).to.include("Must be between 1 and 65535");
    await p.type(input(p, "meterUdpPort"), "14136");
    expect(p.container.textContent).to.not.include("Must be between 1 and 65535");
    await p.act(() => show(false));
    await p.act(() => show(true));
    expect(input(p, "meterUdpPort").value, "the draft kept").to.equal("14136");
    expect(p.container.textContent, "still corrected").to.not.include("between 1 and 65535");
    await p.type(input(p, "meterUdpPort"), "70000");
    expect(p.container.textContent, "the value refused is still the one sent").to.include("Must be between 1 and 65535");
    await p.type(input(p, "meterUdpPort"), "14136");
    expect(p.container.textContent).to.not.include("Must be between 1 and 65535");

    // A Save refused while another tab is shown: read when Config mounts again.
    await p.act(() => {
      const form = p.container.querySelector("form") as FakeElement;
      form.dispatchEvent(fakeEvent("submit", form));
    });
    await p.act(() => show(false));
    await p.act(async () => {
      refuse({ status: 422, body: { error: "meterUdpPort: meterUdpPort must be between 1 and 65530" } });
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await p.act(() => show(true));
    expect(p.container.textContent).to.include("Must be between 1 and 65530");
    await p.type(input(p, "meterUdpPort"), "14137");
    expect(p.container.textContent, "corrected").to.not.include("between 1 and 65530");
    await p.type(input(p, "meterUdpPort"), "14136");
    expect(p.container.textContent, "the value it sent").to.include("Must be between 1 and 65530");
  });

  // UI review: with a single error, correcting it dismissed the refusal: typed back to the value
  // refused, the error did not come back.
  it("the last error corrected, then typed back: shown again", async () => {
    const React = (globalThis as unknown as { React: { useState: <T>(v: T) => [T, (v: T) => void]; createElement: (...a: unknown[]) => unknown } }).React;
    const refusal = { state: "error", conflict: false, httpStatus: 422, message: "meterUdpPort: meterUdpPort must be between 1 and 65535" };
    function Holder(): unknown {
      const [status, setStatus] = React.useState<object>(refusal);
      return React.createElement(WingConfigTab, { held: { draft: null, dirty: true, status, save: () => undefined, dismiss: () => setStatus({ state: "idle" }) } });
    }
    page = await mountPage(Holder, {}, {
      seed: [[["plugin-config", "wing"], { config: { host: "console.local", meterUdpPort: 70000 }, schema }]],
      answer: () => new Promise(() => undefined),
    });
    const p = page;
    expect(p.container.textContent).to.include("Must be between 1 and 65535");
    await p.type(input(p, "meterUdpPort"), "14135");
    expect(p.container.textContent, "nor said in the bar").to.not.include("between 1 and 65535");
    await p.type(input(p, "meterUdpPort"), "70000");
    expect(p.container.textContent).to.include("Must be between 1 and 65535");
  });

  // UI review of c543a94..d110e4e: on a phone the refused field stayed off-screen, far above the bar
  // whose message took the focus.
  it("a 422: the message takes the focus, the first field refused is scrolled to the middle of the page", async () => {
    page = await mountPage(WingConfigTab, { held: held({ state: "saving", reconnects: false }) }, {
      seed: [[["plugin-config", "wing"], { config: { host: "bad host", meterUdpPort: 70000 }, schema }]],
      answer: () => new Promise(() => undefined),
    });
    const p = page;
    const scrolled: { field: string; options: unknown }[] = [];
    for (const key of ["host", "meterUdpPort"]) {
      Object.assign(input(p, key), { scrollIntoView: (options: unknown) => void scrolled.push({ field: key, options }) });
    }
    await p.setProps({ held: held({ state: "error", conflict: false, httpStatus: 422, message: "meterUdpPort: meterUdpPort must be between 1 and 65535" }) });
    expect(scrolled).to.deep.equal([{ field: "meterUdpPort", options: { block: "center" } }]);
    expect(p.doc.activeElement.textContent, "the message focused").to.include("Not saved: Meter UDP port");
  });

  // UI review: on a tablet the bar grew back to the long words once one of three was corrected.
  it("a 422: the bar keeps the short words it started with as the settings are corrected", async () => {
    const three = ["host", "meterUdpPort", "oscPort"].map((field) => ({ field, message: `${field} is refused` }));
    page = await mountPage(WingConfigTab, { held: held({ state: "idle" }) }, {
      seed: [[["plugin-config", "wing"], { config: { host: "bad host", meterUdpPort: 70000, oscPort: 70000 }, schema: { ...schema, properties: { ...schema.properties, oscPort: { type: "integer" } } } }]],
      answer: () => new Promise(() => undefined),
    });
    const p = page;
    await p.setProps({ held: held({ state: "error", conflict: false, httpStatus: 422, message: three.map((x) => `${x.field}: ${x.message}`).join("; "), problems: three }) });
    const bar = () => p.container.querySelector(".config-refusals");
    for (const [left, correct] of [[3, "oscPort"], [2, "meterUdpPort"], [1, null]] as const) {
      expect(bar()?.querySelectorAll("button"), `${left} left`).to.have.length(left);
      expect(bar()?.className, `${left} left`).to.equal("config-refusals config-refusals--many");
      if (correct) {
        await p.type(input(p, correct), "2223");
      }
    }
  });

  // Review of 344a933: several settings refused, only the first one scrolled to: the bar named the others,
  // with no way to them.
  it("a 422: each setting named in the bar is a button to its field", async () => {
    const p = await refused("host: not a host name; the file is not writable; meterUdpPort: meterUdpPort must be between 1 and 65535");
    const bar = p.doc.getElementById("config-actions") as FakeElement;
    expect(bar.textContent).to.include("Not saved: Console IP address: Not a host name").and.include("the file is not writable").and.include("Meter UDP port: Must be between");
    const links = bar.querySelectorAll("button").filter((b) => b.getAttribute("class") === "link-button");
    expect(links.map((b) => b.textContent)).to.deep.equal(["Console IP address", "Meter UDP port"]);
    const scrolled: unknown[] = [];
    Object.assign(input(p, "meterUdpPort"), { scrollIntoView: (options: unknown) => void scrolled.push(options) });
    await p.click(links[1] as FakeElement);
    expect(p.doc.activeElement).to.equal(input(p, "meterUdpPort"));
    expect(scrolled).to.deep.equal([{ block: "center" }]);
  });

  // UI review: the host corrected, the other refusal still said "the new one is refused".
  it("the note about the saved host goes once the host is corrected, and comes back with the value refused", async () => {
    const p = await refused('host: not a host name; meterUdpPort: UDP port 8998 is taken. (Judged with the console\'s host as currently saved, "127.0.0.1": the new one is refused.)');
    expect(p.container.textContent).to.include("currently saved");
    await p.type(input(p, "host"), "console.local");
    expect(p.container.textContent).to.include("UDP port 8998 is taken.").and.not.include("currently saved");
    await p.type(input(p, "host"), "bad host");
    expect(p.container.textContent).to.include("currently saved");
  });

  // An error that names no setting of the form stayed whatever was edited.
  it("an error naming no setting goes at the next edit; the settings' own stay", async () => {
    const p = await refused("the config file is not writable; host: not a host name");
    expect(p.container.textContent).to.include("the config file is not writable");
    await p.type(input(p, "meterUdpPort"), "14135");
    expect(p.container.textContent).to.not.include("the config file is not writable");
    expect(p.container.textContent).to.include("Not a host name");
  });

  // Review of 77e3487: the 422's errors[] was read by nobody; the message was cut at "; ", a refusal
  // that holds one said under no field, or under another.
  it("reads the server's errors[]: every setting refused under its field, a message holding '; ' whole", async () => {
    const { useConfigEdits } = await loadDashboard<{ useConfigEdits: () => object }>("pages/WingPage.js");
    const React = (globalThis as unknown as { React: { createElement: (...a: unknown[]) => unknown } }).React;
    function Page(): unknown {
      return React.createElement(WingConfigTab, { held: useConfigEdits() });
    }
    const errors = [{ field: "host", message: "not a host name; host: try its address" }, { field: "meterUdpPort", message: "meterUdpPort is taken" }];
    const p = await mountPage(Page, {}, {
      seed: [[["plugin-config", "wing"], { config: { host: "console.local", meterUdpPort: 14135 }, schema }]],
      answer: (_path, init) => (init.method === "PATCH" ? { status: 422, body: { error: errors.map((e) => `${e.field}: ${e.message}`).join("; "), errors } } : undefined),
    });
    page = p;
    await p.type(input(p, "host"), "bad host");
    await p.type(input(p, "meterUdpPort"), "3400");
    await p.act(async () => {
      const form = p.container.querySelector("form") as FakeElement;
      form.dispatchEvent(fakeEvent("submit", form));
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    const under = (key: string): string => p.doc.getElementById((input(p, key).getAttribute("aria-describedby") ?? "").split(" ").at(-1) ?? "")?.textContent ?? "";
    expect(under("host")).to.include("Not a host name; host: try its address");
    expect(under("meterUdpPort")).to.include("Is taken");
    // Corrected: both parts of its message go with it.
    await p.type(input(p, "host"), "console2.local");
    expect(p.container.textContent).to.not.include("try its address");
    expect(p.container.textContent).to.include("Is taken");
  });

  // The discovery port asks in show mode as the OSC and native ports do (a decision of the operator's).
  it("show mode asks before the discovery port moves: the server's reason said, saved with confirm: true on a yes", async () => {
    const { useConfigEdits } = await loadDashboard<{ useConfigEdits: () => object }>("pages/WingPage.js");
    const React = (globalThis as unknown as { React: { createElement: (...a: unknown[]) => unknown } }).React;
    function Page(): unknown {
      return React.createElement(WingConfigTab, { held: useConfigEdits() });
    }
    let answer = (): void => undefined;
    const withPort = { type: "object", properties: { host: { type: "string" }, discoveryPort: { type: "integer" } } };
    const p = await mountPage(Page, {}, {
      seed: [[["plugin-config", "wing"], { config: { host: "console.local", discoveryPort: 2222 }, schema: withPort }]],
      answer: (_path, init) =>
        init.method !== "PATCH"
          ? undefined
          : (init.body as { dryRun?: boolean }).dryRun === true
            ? { config: { host: "console.local", discoveryPort: 2222 }, asks: { showMode: true, reasons: [], told: [] } }
          : (init.body as { confirm?: boolean }).confirm === true
            ? new Promise((resolve) => (answer = () => resolve({ config: { host: "console.local", discoveryPort: 2300 }, schema: withPort })))
            : { status: 403, body: { error: "Show mode is on", reasons: ["console A's discovery port changed (2222 -> 2300): tablets no longer find the bridge in their list unless the console answers there, but connected ones stay connected"] } },
    });
    page = p;
    await p.type(input(p, "discoveryPort"), "2300");
    await p.act(async () => {
      const form = p.container.querySelector("form") as FakeElement;
      form.dispatchEvent(fakeEvent("submit", form));
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    const dialog = p.doc.body.querySelector("dialog") as FakeElement;
    expect(dialog.textContent).to.include("Console A's discovery port will change (2222\u00a0→\u00a02300): tablets no longer find the bridge in their list unless the console answers there, but connected ones stay connected");
    // UI review: "Reconnecting to the console…" while nothing was sent yet.
    const bar = (): string => p.container.querySelector("div.config-actions__line")?.textContent ?? "";
    expect(bar()).to.equal("Waiting for your confirmation…");
    // UI review: the button said it all again, two lines of it at 360px.
    const save = (): string => p.container.querySelectorAll("button").find((e) => e.getAttribute("type") === "submit")?.textContent ?? "";
    expect(save()).to.equal("Waiting…");
    expect(p.container.querySelectorAll("span").some((e) => e.getAttribute("role") === "status" && e.textContent === "Waiting for your confirmation…"), "read out whole").to.equal(true);
    await p.click(p.byText("Confirm and save").find((e) => e.tagName === "BUTTON") as FakeElement);
    expect(bar()).to.equal("Reconnecting to the console…");
    await p.act(async () => {
      answer();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    const sent = p.requests.filter((r) => r.method === "PATCH").map((r) => r.body as { confirm?: boolean });
    expect(sent.map((b) => b.confirm === true)).to.deep.equal([false, false, true]);
    expect(p.container.textContent).to.include("Saved.");
  });

  // Review: show mode off, "Bridge native port" changed with a tablet connected saved at once ("Saved."), where the Bridge tab asks.
  describe("what cuts connected apps off asks first, show mode off too, as the Bridge tab does", () => {
    interface Patch {
      edits: { path: string[]; value: unknown }[];
      dryRun?: boolean;
      confirm?: boolean;
      confirmedDevices?: number;
      confirmedAsks?: unknown;
    }
    const bridgeSchema = { type: "object", properties: { host: { type: "string" }, warmCacheOnConnect: { type: "boolean" }, bridgeDefaultConsole: { type: "string", enum: ["A", "B"] }, bridgeEnabled: { type: "boolean" }, bridgeNative: { type: "boolean" }, bridgeOsc: { type: "boolean" }, bridgeNativePort: { type: "integer" }, bridgeOscPort: { type: "integer" } } };
    const TOLD = [{ ask: "cut off", devices: 1 }];

    async function rig(asks: { showMode?: boolean; devices?: number; reasons?: string[]; moving?: { A: number; B: number } }, save?: (body: Patch) => unknown) {
      const { useConfigEdits } = await loadDashboard<{ useConfigEdits: () => object }>("pages/WingPage.js");
      const React = (globalThis as unknown as { React: { createElement: (...a: unknown[]) => unknown } }).React;
      const Page = (): unknown => React.createElement(WingConfigTab, { held: useConfigEdits() });
      let config: Record<string, unknown> = { host: "console.local", warmCacheOnConnect: true, bridgeDefaultConsole: "A", bridgeEnabled: true, bridgeNative: true, bridgeOsc: true, bridgeNativePort: 2222, bridgeOscPort: 2223 };
      const p = await mountPage(Page, {}, {
        seed: [[["plugin-config", "wing"], { config, schema: bridgeSchema }]],
        answer: (path, init) => {
          if (init.method !== "PATCH") {
            return path.endsWith("/wing/config") ? { config, schema: bridgeSchema } : undefined;
          }
          const body = init.body as Patch;
          if (body.dryRun) {
            return { config, asks: { showMode: false, reasons: ["the native bridge's port changed (2222 -> 3222): its tablets are cut off"], told: TOLD, ...asks } };
          }
          const other = save?.(body);
          if (other !== undefined) {
            return other;
          }
          config = { ...config, ...Object.fromEntries(body.edits.map(({ path: [key = ""], value }) => [key, value])) };
          return { config };
        },
      });
      page = p;
      const submit = () =>
        p.act(async () => {
          const form = p.container.querySelector("form") as FakeElement;
          form.dispatchEvent(fakeEvent("submit", form));
          await new Promise((resolve) => setTimeout(resolve, 50));
        });
      const dialog = (): string | null => (p.doc.body.querySelector("dialog")?.open ? (p.doc.body.querySelector("dialog")?.textContent ?? "") : null);
      const answer = (label: string) => p.click(p.byText(label).find((e) => e.tagName === "BUTTON") as FakeElement, 50);
      const sent = (): Patch[] => p.requests.filter((r) => r.method === "PATCH").map((r) => r.body as Patch);
      const uncheck = async (key: string) => {
        const field = input(p, key);
        field.checked = false;
        await p.click(field, 20);
      };
      return { p, submit, dialog, answer, sent, uncheck, config: () => config };
    }

    it("the native port: asked in the Bridge tab's words; not sent on a no, for those told on a yes", async () => {
      const { p, submit, dialog, answer, sent, config } = await rig({ devices: 1 });
      await p.type(input(p, "bridgeNativePort"), "3222");
      await submit();
      expect(dialog()).to.include("Move the bridge's native port to 3222?").and.include("1 connected app will be disconnected").and.include("(now 2222)").and.not.match(/show mode|port changed/i);
      await answer("Cancel");
      expect(sent().map((b) => b.dryRun)).to.deep.equal([true]);
      expect(p.container.textContent).to.not.include("Saved.");
      expect(input(p, "bridgeNativePort").value, "still to save").to.equal("3222");
      await submit();
      await answer("Move port");
      expect({ ...sent().at(-1), edits: null }).to.deep.equal({ edits: null, confirm: true, confirmedDevices: 1, confirmedAsks: TOLD });
      expect(config().bridgeNativePort).to.equal(3222);
      expect(p.container.textContent).to.include("Saved.");
    });

    it("the bridge, or its native apps, turned off: asked; several at once: the server's words for each", async () => {
      for (const [key, title] of [["bridgeEnabled", "Turn the bridge off?"], ["bridgeNative", "Stop serving native apps?"], ["bridgeOsc", "Stop serving OSC apps?"]] as const) {
        const one = await rig({ devices: 2, reasons: [] });
        await one.uncheck(key);
        await one.submit();
        expect(one.dialog(), key).to.include(title).and.include("will be disconnected");
        await one.answer("Cancel");
        await one.p.unmount();
        drafts.configDraftStore.discard();
      }
      const { p, submit, dialog, uncheck } = await rig({ devices: 3, reasons: ["native apps will no longer be served: 1 connected tablet will be disconnected", "the OSC bridge's port changed (2223 -> 3223): its apps are cut off"] });
      await uncheck("bridgeNative");
      await p.type(input(p, "bridgeOscPort"), "3223");
      await submit();
      expect(dialog()).to.include("Disconnect 3 connected apps?").and.include("Native apps will no longer be served").and.include("OSC bridge's port");
    });

    it("more connected by the time it is confirmed: asked again; nobody connected: saved, nothing asked", async () => {
      const more = { status: 403, body: { error: "more", code: "more_than_confirmed", showMode: false, devices: 2, told: [{ ask: "cut off", devices: 2 }], reasons: ["2 connected devices will be disconnected"] } };
      const { p, submit, dialog, answer, sent } = await rig({ devices: 1 }, (body) => (body.confirmedDevices === 1 ? more : undefined));
      await p.type(input(p, "bridgeNativePort"), "3222");
      await submit();
      await answer("Move port");
      expect(dialog()).to.include("Confirm again?");
      await answer("Confirm and save");
      expect(sent().at(-1)?.confirmedDevices).to.equal(2);
      await p.unmount();
      drafts.configDraftStore.discard();

      const none = await rig({ devices: 0 });
      await none.p.type(input(none.p, "bridgeNativePort"), "3222");
      await none.submit();
      expect(none.dialog()).to.equal(null);
      expect(none.sent().map(({ dryRun, confirm }) => [dryRun, confirm])).to.deep.equal([[true, undefined], [undefined, undefined]]);
      expect(none.p.container.textContent).to.include("Saved.");
    });

    it("show mode on: one question, the server's; an edit that cuts nobody off: no dry run", async () => {
      const refusal = { status: 403, body: { error: "Show mode is on", devices: 1, told: TOLD, reasons: ["the native bridge's port changed (2222 -> 3222): its tablets are cut off"] } };
      const { p, submit, dialog, answer, sent } = await rig({ showMode: true, devices: 1 }, (body) => (body.confirm ? undefined : refusal));
      await p.type(input(p, "bridgeNativePort"), "3222");
      await submit();
      expect(dialog()).to.include("Show mode asks for a confirmation");
      await answer("Confirm and save");
      expect(dialog()).to.equal(null);
      expect(sent().map(({ dryRun, confirm }) => [dryRun, confirm])).to.deep.equal([[true, undefined], [undefined, undefined], [undefined, true]]);
      await p.unmount();
      drafts.configDraftStore.discard();
      const other = await rig({ devices: 1 });
      await other.uncheck("warmCacheOnConnect");
      await other.submit();
      expect(other.sent().map(({ dryRun }) => dryRun)).to.deep.equal([undefined]);
    });

    // Decided: what cuts connected apps off asks first, whichever setting does it, show mode on or off.
    it("the console's address alone: asked of the server, then the operator; nothing saved on a no", async () => {
      const { p, submit, dialog, answer, sent, config } = await rig({ devices: 2, reasons: ["console A moved (console.local -> console2.local) while devices are routed to it"] });
      await p.type(input(p, "host"), "console2.local");
      await submit();
      expect(dialog()).to.include("Disconnect 2 connected apps?").and.include("Console A will move (console.local");
      await answer("Cancel");
      expect(config().host).to.equal("console.local");
      expect(sent().map(({ dryRun }) => dryRun)).to.deep.equal([true]);
      await submit();
      await answer("Confirm and save");
      expect({ ...sent().at(-1), edits: null }).to.deep.equal({ edits: null, confirm: true, confirmedDevices: 2, confirmedAsks: TOLD });
      expect(config().host).to.equal("console2.local");
    });

    // Review: "2 connected native apps … pointed at port 3222", the OSC app the host cuts off counted among them.
    it("the native port and the console's address in one Save: no word of native apps alone", async () => {
      const { p, submit, dialog } = await rig({ devices: 2, reasons: ["console A moved (console.local -> console2.local) while devices are routed to it", "the native bridge's port changed (2222 -> 3222): its tablets are cut off"] });
      await p.type(input(p, "bridgeNativePort"), "3222");
      await p.type(input(p, "host"), "console2.local");
      await submit();
      expect(dialog()).to.include("Disconnect 2 connected apps?").and.include("native bridge's port").and.not.match(/connected native app|pointed at/);
    });

    it("the default console and the native port in one Save: those on the moved port do not reconnect by themselves", async () => {
      const { p, submit, dialog } = await rig({ devices: 2, moving: { A: 0, B: 2 }, reasons: ["default console A -> B", "the native bridge's port changed (2222 -> 3222): its tablets are cut off"] });
      await p.type(p.container.querySelectorAll("select").find((e) => e.id.endsWith("-bridgeDefaultConsole")) as FakeElement, "B");
      await p.type(input(p, "bridgeNativePort"), "3222");
      await submit();
      expect(dialog())
        .to.include("They see the other console once reconnected. Those on a moved port reconnect only once pointed at the new one.")
        .and.not.include("They reconnect");
    });

    it("the default console and native apps no longer served in one Save: those do not reconnect by themselves", async () => {
      const { p, submit, dialog, uncheck } = await rig({ devices: 3, moving: { A: 0, B: 3 }, reasons: ["default console A -> B", "native apps will no longer be served: 3 connected tablets will be disconnected"] });
      await p.type(p.container.querySelectorAll("select").find((e) => e.id.endsWith("-bridgeDefaultConsole")) as FakeElement, "B");
      await uncheck("bridgeNative");
      await submit();
      expect(dialog()).to.include("They see the other console once reconnected. Native apps reconnect only once they are served again.").and.not.include("They reconnect");
    });

    // Review: "they then see the other console" of a native app a profile keeps on its own, the OSC app alone moving.
    it("one of the two cut off changes console, the other's part turned off: the other console is said of the first alone", async () => {
      for (const [field, reason, kept] of [
        ["bridgeNative", "native apps will no longer be served: 1 connected tablet will be disconnected", "Native"],
        ["bridgeOsc", "the OSC bridge will be turned off: 1 connected OSC app will be disconnected", "OSC"],
      ] as const) {
        const { p, submit, dialog, uncheck } = await rig({ devices: 2, moving: { A: 0, B: 1 }, reasons: ["default console A -> B", reason] });
        await p.type(p.container.querySelectorAll("select").find((e) => e.id.endsWith("-bridgeDefaultConsole")) as FakeElement, "B");
        await uncheck(field);
        await submit();
        expect(dialog()).to.include("Disconnect 2 connected apps?").and.include(`1 of them sees the other console once reconnected. ${kept} apps reconnect only once they are served again.`).and.not.include("then see");
        await p.unmount();
        drafts.configDraftStore.discard();
      }
    });

    it("the count said once: not in the intro, nor by the reason that has them all; a part of them is", async () => {
      const off = (n: number) => `the OSC bridge will be turned off: ${n} connected OSC apps will be disconnected`;
      for (const [devices, said, count] of [[2, "The OSC bridge will be turned off", 1], [3, "The OSC bridge will be turned off: 2 connected apps will be disconnected", 2]] as const) {
        const { p, submit, dialog, uncheck } = await rig({ devices, reasons: [off(2), "console A moved (console.local -> console2.local) while devices are routed to it"] });
        await uncheck("bridgeOsc");
        await p.type(input(p, "host"), "console2.local");
        await submit();
        expect(dialog()).to.include(said).and.include("Saving these settings disconnects them:");
        expect(dialog()?.match(/\d connected app/g), String(devices)).to.have.length(count);
        await p.unmount();
        drafts.configDraftStore.discard();
      }
    });

    it("the default console: how many are disconnected, and that they reconnect to the other one", async () => {
      const { p, submit, dialog, answer, sent } = await rig({ devices: 2, moving: { A: 0, B: 2 }, reasons: ["default console A -> B", "connected now and moving: 10.0.0.20: A -> B, 10.0.0.21: A -> B"] });
      await p.type(p.container.querySelectorAll("select").find((e) => e.id.endsWith("-bridgeDefaultConsole")) as FakeElement, "B");
      await submit();
      expect(dialog()).to.include("Disconnect 2 connected apps?").and.include("They reconnect and then see the other console.");
      await answer("Confirm and save");
      expect(sent().at(-1)?.confirmedDevices).to.equal(2);
    });
  });
});
