// The Patch tab mounted for real (mount-dashboard.ts: effects, state, clicks, typing), its config
// seeded and the server's answers stubbed: what the operator does, and what the draft store holds.

import { expect } from "chai";
import { fakeEvent, mountPage, type Mounted } from "./mount-dashboard.js";
import { loadDashboard } from "./render-dashboard.js";

interface PatchDraftModule {
  patchDraftStore: { get: () => unknown; set: (value: unknown) => void; pending: () => boolean; discard: () => void };
}

const box = (id: number, device: string, first: number, last: number) => ({
  id,
  group: "A",
  first,
  last,
  device,
  model: "",
  via: "",
  feedFirst: 33,
  feedLast: 48,
  feedGroup: "",
  feedTouched: false,
  outOffset: 0,
  splitter: false,
  inPdf: true,
});

describe("Patch tab, mounted", function () {
  this.timeout(10000);
  let WingPatchTab: unknown;
  let drafts: PatchDraftModule;
  let page:
    | (Mounted & { requests: { path: string; method: string; body: unknown }[]; client: { setQueryData: (key: readonly unknown[], data: unknown) => void } })
    | null = null;
  const savedMap = { A: [{ range: [1, 8], device: "DL16" }] };
  const config = (boxMap: unknown = savedMap, boxPresets: unknown = {}) => ({ config: { boxMap, boxPresets } });
  const never = new Promise<unknown>(() => undefined);

  before(async () => {
    ({ WingPatchTab } = await loadDashboard<{ WingPatchTab: unknown }>("pages/WingPatchTab.js"));
    drafts = await loadDashboard<PatchDraftModule>("pages/patch-draft.js");
  });
  afterEach(async () => {
    await page?.unmount();
    page = null;
    drafts.patchDraftStore.discard();
  });

  async function open(options: { models?: () => unknown; boxMap?: unknown; boxPresets?: unknown; patch?: (body: unknown) => unknown } = {}) {
    page = await mountPage(WingPatchTab, {}, {
      seed: [[["plugin-config", "wing"], config(options.boxMap, options.boxPresets)]],
      answer: (path, init) => {
        if (path.endsWith("/io/boxmap/models")) {
          return options.models ? options.models() : never;
        }
        if (path.endsWith("/link-status")) {
          return never;
        }
        if (path.endsWith("/config") && init.method === "PATCH") {
          return options.patch?.(init.body);
        }
        return undefined;
      },
    });
    await page.act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    return page;
  }
  const button = (p: Mounted, text: string) => {
    const found = p.byText(text).find((e) => e.tagName === "BUTTON");
    if (!found) {
      throw new Error(`no button "${text}"`);
    }
    return found;
  };
  const field = (p: Mounted, label: string) => {
    const found = p.byLabel(label);
    if (!found) {
      throw new Error(`no field "${label}"`);
    }
    return found;
  };

  // Review of 5d5afe7..6e471ee: before the catalogue arrived, the draft store kept its draft
  // whatever the rows (patchDraftHeld), so Discard left it held: "Patch •" stayed, and the rows came
  // back on the next visit.
  it("Discard before the catalogue arrives drops the draft held, for good", async () => {
    drafts.patchDraftStore.set({ rows: [box(1, "DL16", 1, 16)], base: savedMap });
    const p = await open();
    await p.click(button(p, "Discard changes"));
    await p.click(p.byText("Discard").find((e) => e.closest("dialog")) as never, 30);
    expect(drafts.patchDraftStore.pending(), "dropped").to.equal(false);
    expect(field(p, "Number of channels of DL16").value).to.equal("8");
    await p.act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(drafts.patchDraftStore.pending(), "not held again").to.equal(false);
  });

  // Safari leaves the focus in the field when a button is tapped: what is being typed there must not be
  // applied when that field is left, after the discard (the rows are new ones, that field is gone).
  it("Discard (or 'Use the new values') pressed while typing: what was typed is dropped with the rest, leaving the field brings nothing back", async () => {
    for (const how of ["Discard changes", "Use the new values"]) {
      drafts.patchDraftStore.set({ rows: [box(1, "Stage", 1, 16)], base: how === "Discard changes" ? savedMap : { A: [{ range: [1, 4], device: "DL16" }] } });
      const p = await open({ models: () => ({ models: [] }) });
      const typed = field(p, "Name of Stage");
      typed.focus();
      await p.type(typed, "Left");
      await p.click(button(p, how));
      if (how === "Discard changes") {
        await p.click(p.byText("Discard").find((e) => e.closest("dialog")) as never, 30);
      }
      const active = p.doc.activeElement;
      await p.leave(typed);
      await p.leave(active);
      await p.act(() => new Promise((resolve) => setTimeout(resolve, 20)));
      expect(field(p, "Name of DL16").value, how).to.equal("DL16");
      expect(p.byLabel("Name of Left"), how).to.equal(null);
      expect(drafts.patchDraftStore.pending(), how).to.equal(false);
      await p.unmount();
      page = null;
    }
  });

  it("'Use the new values' before the catalogue arrives drops it too", async () => {
    // The rows came from a map saved over since: the conflict note offers the new one.
    drafts.patchDraftStore.set({ rows: [box(1, "DL16", 1, 16)], base: { A: [{ range: [1, 4], device: "DL16" }] } });
    const p = await open();
    await p.click(button(p, "Use the new values"), 30);
    expect(drafts.patchDraftStore.pending()).to.equal(false);
    await p.act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(drafts.patchDraftStore.pending(), "not held again").to.equal(false);
  });

  it("a catalogue read that lists no model is read: a draft equal to the saved map is dropped", async () => {
    drafts.patchDraftStore.set({ rows: [box(1, "DL16", 1, 8)], base: savedMap });
    await open({ models: () => ({ models: [] }) });
    expect(drafts.patchDraftStore.pending()).to.equal(false);
  });

  // Final UI review at 4345fe8: "Box removed." stayed in the status after Save boxes, Discard or a
  // preset saved, telling of a removal long settled.
  it("'Box removed.' goes once the boxes are saved, discarded or saved as a preset", async () => {
    const twoBoxes = { A: [{ range: [1, 8], device: "DL16" }, { range: [9, 16], device: "DL8" }] };
    const status = (p: Mounted): string => p.container.querySelectorAll("div").find((e) => e.getAttribute("role") === "status" && e.getAttribute("aria-live") === "polite")?.textContent ?? "";
    for (const [what, act] of [
      ["Save boxes", (p: Mounted) => p.click(button(p, "Save boxes"), 30)],
      [
        "Discard",
        async (p: Mounted) => {
          await p.click(button(p, "Discard changes"));
          await p.click(p.byText("Discard").find((e) => e.closest("dialog")) as never, 30);
        },
      ],
      [
        "Save as preset",
        async (p: Mounted) => {
          await p.type(field(p, "Preset name"), "Sunday AM");
          await p.click(button(p, "Save as preset"), 30);
        },
      ],
    ] as const) {
      const p = await open({ boxMap: twoBoxes, patch: () => ({ config: { boxMap: { A: [{ range: [1, 8], device: "DL16" }] }, boxPresets: { "Sunday AM": {} } } }) });
      const remove = p.container.querySelectorAll("button").find((e) => e.textContent === "Remove" && (e.getAttribute("aria-label") ?? "").includes("DL8"));
      await p.click(remove as never, 30);
      expect(status(p), `${what}: said`).to.equal("DL8 removed.");
      await act(p);
      expect(status(p), `${what}: gone`).to.equal("");
      await page?.unmount();
      page = null;
      drafts.patchDraftStore.discard();
    }
  });

  // UI review: the note under a row after its first port was moved stayed once the channels, group or
  // model were changed, saying a range the box no longer had.
  it("the first-port note goes once the channels, the group or the model change", async () => {
    for (const [what, act] of [
      [
        "channels",
        async (p: Mounted) => {
          await p.type(field(p, "Number of channels of DL16"), "4");
          await p.leave(field(p, "Number of channels of DL16"));
        },
      ],
      ["group", (p: Mounted) => p.type(field(p, "Port group of DL16"), "B")],
      ["model", (p: Mounted) => p.type(field(p, "Model of DL16"), "Midas DL16")],
    ] as const) {
      const p = await open();
      await p.type(field(p, "First port of DL16"), "45");
      await p.leave(field(p, "First port of DL16"));
      const note = /8 channels from port 45 would go past port 48/;
      expect(p.container.textContent, `${what}: said`).to.match(note);
      await act(p);
      expect(p.container.textContent, `${what}: gone`).to.not.match(note);
      await page?.unmount();
      page = null;
      drafts.patchDraftStore.discard();
    }
  });

  // UI review of c543a94..d110e4e: the note stayed after Save boxes, telling of a range now saved.
  it("goes once the boxes are saved", async () => {
    const p = await open({ patch: () => ({ config: config({ A: [{ range: [41, 48], device: "DL16" }] }).config }) });
    await p.type(field(p, "First port of DL16"), "45");
    await p.leave(field(p, "First port of DL16"));
    expect(p.container.textContent).to.match(/8 channels from port 45 would go past port 48/);
    await p.click(button(p, "Save boxes"), 30);
    expect(p.requests.filter((r) => r.method === "PATCH"), "saved").to.have.length(1);
    expect(p.container.textContent).to.not.match(/would go past port 48/);
  });

  // Review of d110e4e..e389a7d: the Save cleared the note also when it was born from an edit
  // made while the Save was on its way (a range not saved).
  it("a note born from an edit made during the save stays once it is answered", async () => {
    let answer: (value: unknown) => void = () => undefined;
    const p = await open({ patch: () => new Promise((resolve) => (answer = resolve)) });
    await p.type(field(p, "Name of DL16"), "Stage left");
    await p.leave(field(p, "Name of DL16"));
    await p.click(button(p, "Save boxes"), 30);
    await p.type(field(p, "First port of Stage left"), "45");
    await p.leave(field(p, "First port of Stage left"));
    const note = /8 channels from port 45 would go past port 48/;
    expect(p.container.textContent).to.match(note);
    await p.act(async () => {
      answer({ config: config({ A: [{ range: [1, 8], device: "Stage left" }] }).config });
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(p.byText("Saving…"), "the save answered").to.have.length(0);
    expect(p.container.textContent, "still to check: not what was saved").to.match(note);
  });

  it("a rename keeps it (the range it tells of is still the box's)", async () => {
    const p = await open();
    await p.type(field(p, "First port of DL16"), "45");
    await p.leave(field(p, "First port of DL16"));
    await p.type(field(p, "Name of DL16"), "Stage left");
    await p.leave(field(p, "Name of DL16"));
    expect(p.container.textContent).to.match(/8 channels from port 45 would go past port 48/);
  });

  // Review of 6e471ee..c543a94: a rename that made the box another model (its name decides it,
  // no model typed) tidied its range to that model, but the note told of the range before.
  it("a rename that makes it another model: the range is decided again, the note goes", async () => {
    const models = {
      models: [
        { id: "dl16", label: "Midas DL16", kind: "stagebox", size: 16, match: { source: "\\bDL16\\b", flags: "i" } },
        { id: "dl8", label: "Midas DL8", kind: "stagebox", size: 8, match: { source: "\\bDL8\\b", flags: "i" } },
      ],
    };
    const p = await open({ models: () => models, boxMap: { A: [{ range: [1, 16], device: "DL16" }] } });
    await p.type(field(p, "First port of DL16"), "45");
    await p.leave(field(p, "First port of DL16"));
    const note = /16 channels from port 45 would go past port 48/;
    expect(p.container.textContent).to.match(note);
    await p.type(field(p, "Name of DL16"), "DL8 left");
    await p.leave(field(p, "Name of DL16"));
    expect(field(p, "Number of channels of DL8 left").value, "a DL8 now").to.equal("8");
    expect(p.container.textContent).to.not.match(note);
  });

  // UI review: Enter in the preset's name field did nothing; "Give the setup a name first." stayed
  // while a name was typed.
  it("the preset's name: Enter saves, and what was said of an empty name goes as one is typed", async () => {
    const p = await open({ patch: () => ({ config: config(savedMap, {}).config }) });
    await p.click(button(p, "Save as preset"));
    expect(p.container.textContent).to.include("Give the setup a name first.");
    const name = field(p, "Preset name");
    await p.type(name, "S");
    expect(p.container.textContent).to.not.include("Give the setup a name first.");
    await p.type(name, "Sunday");
    await p.act(async () => {
      name.dispatchEvent(Object.assign(fakeEvent("keydown", name), { key: "Enter" }));
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    const patches = p.requests.filter((r) => r.method === "PATCH");
    expect(patches, "saved").to.have.length(1);
    expect((patches[0]?.body as { edits: { path: string[] }[] }).edits[0]?.path).to.deep.equal(["boxPresets", "Sunday"]);
  });

  // UI review of c543a94..d110e4e: Enter held down saved again on each repeated keydown once the save
  // before was done (a repeat is the key held, not pressed again).
  it("the preset's name: a repeated Enter (the key held down) saves nothing; pressed, it saves", async () => {
    const p = await open({ patch: () => ({ config: config(savedMap, { Monday: savedMap }).config }) });
    const name = field(p, "Preset name");
    await p.type(name, "Monday");
    const enter = (repeat: boolean) =>
      p.act(async () => {
        name.dispatchEvent(Object.assign(fakeEvent("keydown", name), { key: "Enter", repeat }));
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    await enter(true);
    await enter(true);
    expect(p.requests.filter((r) => r.method === "PATCH"), "held: nothing").to.have.length(0);
    await enter(false);
    expect(p.requests.filter((r) => r.method === "PATCH"), "pressed: saved").to.have.length(1);
  });

  // U3 (UI review at 5d5afe7), wired: the name being typed is what the checks read.
  it("a box added and named: 'no name' goes and Save boxes is offered before the field is left", async () => {
    const p = await open({ models: () => ({ models: [] }) });
    await p.click(button(p, "Add a box"));
    expect(p.container.textContent).to.include("A box has no name");
    expect(button(p, "Save boxes").disabled).to.equal(true);
    await p.type(field(p, "Name of box 2"), "Stage left");
    expect(p.container.textContent).to.not.include("A box has no name");
    expect(button(p, "Save boxes").disabled).to.equal(false);
  });

  // Review of 5d5afe7..6e471ee: a preset's `expect` was read once the dialog was answered, so a
  // preset changed elsewhere during the question was deleted or replaced without a 409.
  describe("a preset deleted or replaced: expected as the operator saw it when asked", () => {
    const sunday = { A: [{ range: [1, 8], device: "DL16" }] };
    const changedElsewhere = { A: [{ range: [1, 16], device: "DL32" }] };
    const sent = (p: { requests: { path: string; method: string; body: unknown }[] }) =>
      p.requests.filter((r) => r.method === "PATCH").map((r) => (r.body as { edits: { path: string[]; value: unknown; expect: unknown }[] }).edits);

    // The preset changes elsewhere (another tab, a tool) while the question is open, and the page hears of it.
    const elsewhere = async (p: Mounted) => {
      await p.act(async () => {
        page?.client.setQueryData(["plugin-config", "wing"], config(savedMap, { Sunday: changedElsewhere }));
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    };

    it("Delete", async () => {
      const p = await open({ boxPresets: { Sunday: sunday }, patch: () => ({ config: config(savedMap, {}).config }) });
      await p.type(field(p, "Saved presets"), "Sunday");
      await p.click(button(p, "Delete"));
      await elsewhere(p);
      await p.click(p.byText("Delete").find((e) => e.closest("dialog")) as never, 30);
      expect(sent(p)).to.deep.equal([[{ path: ["boxPresets", "Sunday"], value: null, expect: sunday }]]);
    });

    it("Save as preset over one of the same name, and the note says how many boxes", async () => {
      const p = await open({ boxPresets: { Sunday: sunday }, patch: () => ({ config: config(savedMap, {}).config }) });
      await p.type(field(p, "Preset name"), "Sunday");
      await p.click(button(p, "Save as preset"));
      expect(p.container.textContent, "one box: this box").to.include("it is replaced by this box.");
      await elsewhere(p);
      await p.click(p.byText("Replace").find((e) => e.closest("dialog")) as never, 30);
      const edits = sent(p);
      expect(edits).to.have.length(1);
      expect(edits[0]?.[0]?.expect).to.deep.equal(sunday);
      expect(p.container.textContent).to.include('Saved the box as "Sunday".');
    });
  });
});
