// Overview's console cards (UI review at 827e518): with the console offline they said "No show loaded"
// and "Not recording", a state nobody had read. While the console does not answer they now say so.

import { expect } from "chai";
import { mountPage, type Mounted } from "./mount-dashboard.js";
import { loadDashboard } from "./render-dashboard.js";

const time = { display: "00:00", seconds: 0 };
const MEDIA = {
  usb: { state: "READY", volumeName: "USB" },
  play: { state: "STOP", songs: [], currentIndex: null, file: "", song: "", album: "", artist: "", pos: time, total: time, resolution: "", channels: "", rate: "", format: "", repeat: false },
  rec: { state: "STOP", file: "", time },
};

const hints = (m: Mounted) => m.container.querySelectorAll("span").filter((e) => e.getAttribute("class") === "stat__hint").map((e) => e.textContent);
const settle = (m: Mounted, ms: number) => m.act(() => new Promise((resolve) => setTimeout(resolve, ms)));

describe("Overview console cards while the console does not answer", function () {
  this.timeout(10000);
  let mounted: Mounted | null = null;
  afterEach(async () => {
    await mounted?.unmount();
    mounted = null;
  });

  it("offline: scene, player and recorder say unknown, not 'No show loaded' / 'Not recording'", async () => {
    const { ConsoleSummary } = await loadDashboard<{ ConsoleSummary: unknown }>("components/ConsoleSummary.js");
    mounted = await mountPage(ConsoleSummary, {}, { answer: () => ({ status: 502, body: { error: "WING OSC request timed out after 1000ms" } }) });
    await settle(mounted, 600);
    const unknown = "Unknown (console not answering)";
    expect(hints(mounted)).to.deep.equal([unknown, unknown, unknown]);
    expect(mounted.container.textContent).to.not.include("No show loaded");
    expect(mounted.container.textContent).to.not.include("Not recording");
  });

  it("a stale read kept by a refetch that failed is not shown as the console's state", async () => {
    const { ConsoleSummary } = await loadDashboard<{ ConsoleSummary: unknown }>("components/ConsoleSummary.js");
    let online = true;
    const m = await mountPage(ConsoleSummary, {}, {
      seed: [
        [["wing-scenes"], { current: { index: 1, name: "Opening", show: "" }, scenes: [] }],
        [["wing-media"], MEDIA],
      ],
      answer: () => (online ? undefined : { status: 502, body: { error: "The console did not answer." } }),
    });
    mounted = m;
    expect(hints(m)).to.deep.equal(["No show loaded", "No track", "Not recording"]);
    online = false;
    type Client = { refetchQueries: (f: object) => Promise<unknown> };
    await m.act(async () => {
      await (m.client as unknown as Client).refetchQueries({}).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 600));
    });
    expect(hints(m)).to.deep.equal(["Unknown (console not answering)", "Unknown (console not answering)", "Unknown (console not answering)"]);
  });
});
