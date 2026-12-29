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
    mounted = await mountPage(ConsoleSummary, {}, { answer: () => ({ status: 502, body: { error: "WING OSC request timed out after 1000ms", code: "osc_timeout" } }) });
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

  // UI review at 3087362: with the console frozen from the start (nothing ever read), each background
  // retry put the cards back to loading, so they flipped between "…" and "Unknown" every few seconds.
  it("a retry in flight after a failure keeps 'Unknown' (no flip back to '…')", async () => {
    const { ConsoleSummary } = await loadDashboard<{ ConsoleSummary: unknown }>("components/ConsoleSummary.js");
    let hang = false;
    const m = await mountPage(ConsoleSummary, {}, {
      answer: () => (hang ? new Promise(() => undefined) : { status: 502, body: { error: "WING OSC request timed out after 1000ms", code: "osc_timeout" } }),
    });
    mounted = m;
    await settle(m, 600);
    const unknown = "Unknown (console not answering)";
    expect(hints(m)).to.deep.equal([unknown, unknown, unknown]);
    hang = true;
    type Client = { refetchQueries: (f: object) => Promise<unknown> };
    await m.act(async () => {
      void (m.client as unknown as Client).refetchQueries({}).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(hints(m)).to.deep.equal([unknown, unknown, unknown]);
    expect(m.container.textContent).to.not.include("…");
  });

  // Review of 827e518..3087362: every failure said "console not answering", a sign-in refused or a
  // server bug included, and Prev/Next stayed live over a scene list that was no longer known.
  for (const [status, said] of [
    [401, "Unknown (sign in again)"],
    [403, "Unknown (not allowed for this sign-in)"],
    [500, "Unknown (server error)"],
    [503, "Unknown (the server is restarting)"],
  ] as const) {
    it(`a ${status} says what it is, not that the console is not answering`, async () => {
      const { ConsoleSummary } = await loadDashboard<{ ConsoleSummary: unknown }>("components/ConsoleSummary.js");
      mounted = await mountPage(ConsoleSummary, {}, { answer: () => ({ status, body: { error: "refused" } }) });
      await settle(mounted, 600);
      expect(hints(mounted)).to.deep.equal([said, said, said]);
    });
  }

  it("Prev and Next are disabled while the scene list is stale (its refetch failed)", async () => {
    const { ConsoleSummary } = await loadDashboard<{ ConsoleSummary: unknown }>("components/ConsoleSummary.js");
    let online = true;
    const m = await mountPage(ConsoleSummary, {}, {
      seed: [
        [["wing-scenes"], { current: { index: 1, name: "Opening", show: "" }, scenes: [{ index: 0, name: "Pre" }, { index: 1, name: "Opening" }, { index: 2, name: "Next" }] }],
        [["wing-media"], MEDIA],
      ],
      answer: () => (online ? undefined : { status: 502, body: { error: "The console did not answer." } }),
    });
    mounted = m;
    const button = (label: string) => m.container.querySelectorAll("button").find((e) => (e.textContent ?? "").includes(label));
    expect(button("Prev")?.hasAttribute("disabled")).to.equal(false);
    online = false;
    type Client = { refetchQueries: (f: object) => Promise<unknown> };
    await m.act(async () => {
      await (m.client as unknown as Client).refetchQueries({}).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 600));
    });
    expect(button("Prev")?.hasAttribute("disabled")).to.equal(true);
    expect(button("Next")?.hasAttribute("disabled")).to.equal(true);
  });

  // Review of 4345fe8: Play/Stop were disabled offline only because `play` was blanked while the
  // media read failed; their own guard on the unknown state, as Prev/Next have.
  it("Play and Stop are disabled while the player's state is unknown, whatever was read before", async () => {
    const { ConsoleSummary, playerActionsDisabled } = await loadDashboard<{ ConsoleSummary: unknown; playerActionsDisabled: (s: { mediaUnknown: boolean; hasPlayer: boolean; pending: boolean }) => boolean }>("components/ConsoleSummary.js");
    expect(playerActionsDisabled({ mediaUnknown: true, hasPlayer: true, pending: false })).to.equal(true);
    expect(playerActionsDisabled({ mediaUnknown: false, hasPlayer: true, pending: false })).to.equal(false);
    expect(playerActionsDisabled({ mediaUnknown: false, hasPlayer: false, pending: false })).to.equal(true);
    expect(playerActionsDisabled({ mediaUnknown: false, hasPlayer: true, pending: true })).to.equal(true);
    let online = true;
    const m = await mountPage(ConsoleSummary, {}, {
      seed: [
        [["wing-scenes"], { current: { index: 1, name: "Opening", show: "" }, scenes: [] }],
        [["wing-media"], MEDIA],
      ],
      answer: () => (online ? undefined : { status: 502, body: { error: "The console did not answer." } }),
    });
    mounted = m;
    const button = (label: string) => m.container.querySelectorAll("button").find((e) => (e.textContent ?? "").includes(label));
    expect(button("Play")?.hasAttribute("disabled")).to.equal(false);
    online = false;
    type Client = { refetchQueries: (f: object) => Promise<unknown> };
    await m.act(async () => {
      await (m.client as unknown as Client).refetchQueries({}).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 600));
    });
    expect(button("Play")?.hasAttribute("disabled")).to.equal(true);
    expect(button("Stop")?.hasAttribute("disabled")).to.equal(true);
  });
});
