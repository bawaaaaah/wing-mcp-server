// The Config tab mounted for real (mount-dashboard.ts), a Save refused (400) by the server: what the
// refusal still says while the operator corrects the form.

import { expect } from "chai";
import { mountPage, type FakeElement, type Mounted } from "./mount-dashboard.js";
import { loadDashboard } from "./render-dashboard.js";

describe("Config tab, mounted: a Save refused (400)", function () {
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
    await page.setProps({ held: held({ state: "error", conflict: false, httpStatus: 400, message }) });
    return page;
  }
  const input = (p: Mounted, key: string): FakeElement => {
    const found = p.container.querySelectorAll("input").find((e) => e.id.endsWith(`-${key}`));
    if (!found) throw new Error(`no field ${key}`);
    return found;
  };

  // Fable review of 5d5afe7..6e471ee: a setting corrected, then typed back to the value refused,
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

  // An error that names no setting of the form stayed whatever was edited.
  it("an error naming no setting goes at the next edit; the settings' own stay", async () => {
    const p = await refused("the config file is not writable; host: not a host name");
    expect(p.container.textContent).to.include("the config file is not writable");
    await p.type(input(p, "meterUdpPort"), "14135");
    expect(p.container.textContent).to.not.include("the config file is not writable");
    expect(p.container.textContent).to.include("Not a host name");
  });
});
