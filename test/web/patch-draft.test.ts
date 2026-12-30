// The Patch tab's draft (and the Config tab's), held outside the tab and the page in a typed draft
// store: the Wing page marks the tab and asks before leaving while one is pending, the tab shown or
// not; the draft stays registered as unsaved while the page is not mounted (the sign-in form took its
// place: session expired, a 401, a sign-out in another tab) and is there again after a new sign-in.
// Dropped only when the operator leaves the page in its dialog, or signs out.
//
// Before, the page dropped the Patch draft whenever it unmounted (a session expiry lost it), the
// draft was untyped (patchDraft<T>() cast whatever was held), and a tab switch right after "Save
// boxes" left "Patch •" behind (only the tab's effect, unmounted by then, would clear it).

import { expect } from "chai";
import { ApiError } from "../../web/src/api/api-error.js";
import { createDraftStore, discardAllDrafts } from "../../web/src/components/draft-store.js";
import { resetUnsaved, unsavedEdits } from "../../web/src/components/unsaved.js";
import {
  boxMapEdits,
  boxSaveErrorText,
  boxSaveRefusal,
  clearSavedPatchDraft,
  discardWingDrafts,
  ownPreset,
  patchDraftHeld,
  patchDraftStore,
  patchMapConflict,
  patchRowsAtMount,
  patchRowsFollow,
  PRESET_NAME_MAX,
  presetEdits,
  presetNameChecked,
} from "../../web/src/pages/patch-draft.js";
import { withoutBox } from "../../web/src/pages/patch-rows.js";
import { configDraftStore } from "../../web/src/pages/config-edits.js";
import { UNSAVED_MARK, wingTabsShown } from "../../web/src/pages/wing-tabs.js";
import { loadDashboard, renderDashboard } from "./render-dashboard.js";

const row = (id: number) => ({ id, group: "A", first: 1, last: 8, device: "DL16", model: "", via: "", feedFirst: 1, feedLast: 8, feedGroup: "", feedTouched: false, outOffset: 0 as const, splitter: false, inPdf: true });

describe("draft stores", () => {
  afterEach(() => {
    discardAllDrafts();
    resetUnsaved();
  });

  it("are registered as unsaved while they hold edits, no component mounted", () => {
    const store = createDraftStore<{ n: number }>("Things");
    let told = 0;
    const unsubscribe = store.subscribe(() => void (told += 1));
    try {
      expect(store.pending()).to.equal(false);
      store.set({ n: 1 });
      expect(store.get()).to.deep.equal({ n: 1 });
      expect(unsavedEdits()).to.deep.equal(["Things"]);
      store.set({ n: 2 });
      expect(unsavedEdits(), "registered once").to.deep.equal(["Things"]);
      store.set(null);
      expect(unsavedEdits()).to.deep.equal([]);
      expect(told).to.equal(3);
    } finally {
      unsubscribe();
    }
  });

  it("are all dropped by discardAllDrafts (Sign out), and the Wing page's by discardWingDrafts (Leave)", () => {
    patchDraftStore.set({ rows: [row(1)], base: undefined });
    configDraftStore.set({ host: { value: "10.0.0.9", base: "10.0.0.1" } });
    expect(unsavedEdits()).to.have.members(["Patch", "Config settings"]);
    discardWingDrafts();
    expect(patchDraftStore.get()).to.equal(null);
    expect(configDraftStore.get()).to.equal(null);
    expect(unsavedEdits()).to.deep.equal([]);
    patchDraftStore.set({ rows: [row(2)], base: undefined });
    discardAllDrafts();
    expect(patchDraftStore.pending()).to.equal(false);
  });
});

describe("Patch draft held for the Wing page", () => {
  afterEach(() => {
    discardAllDrafts();
    resetUnsaved();
  });

  it("after Save boxes, is cleared at once when it is still what was saved; edits made meanwhile are kept", () => {
    const savedRows = [row(1)];
    patchDraftStore.set({ rows: savedRows, base: undefined });
    clearSavedPatchDraft(savedRows);
    expect(patchDraftStore.get(), "the tab may be gone already: no stale Patch •").to.equal(null);
    const typedMeanwhile = [row(1), row(2)];
    patchDraftStore.set({ rows: typedMeanwhile, base: undefined });
    clearSavedPatchDraft(savedRows);
    expect(patchDraftStore.get()?.rows).to.equal(typedMeanwhile);
  });

  it("marks the Patch tab in the strip of the Wing page, on another tab too", async () => {
    expect(wingTabsShown(new Set(["patch"])).find(([id]) => id === "patch")).to.deep.equal(["patch", `Patch${UNSAVED_MARK}`, "Patch, unsaved changes"]);
    // Through the dashboard's own module instance (the page's), not this test's.
    const draft = await loadDashboard<{ patchDraftStore: { set: (rows: unknown) => void } }>("pages/patch-draft.js");
    draft.patchDraftStore.set({ rows: [row(1)], base: undefined });
    try {
      const { WingPage } = await loadDashboard<{ WingPage: unknown }>("pages/WingPage.js");
      const html = await renderDashboard(WingPage, {}, [], "/wing?tab=sync");
      expect(html).to.match(/aria-label="Patch, unsaved changes"[^>]*>Patch •</);
    } finally {
      draft.patchDraftStore.set(null);
    }
  });
});

// Before, the Patch tab read the config and PUT it back whole with its boxes over it: show mode
// turned on (or sync off) between that read and the save was put back as read.
describe("Patch tab: what a save sends", () => {
  const MAP = { A: [{ range: [1, 8], device: "DL16" }] };
  const OTHER = { B: [{ range: [1, 8], device: "SD8" }] };

  it("the box map alone, expecting the map the rows came from", () => {
    expect(boxMapEdits(OTHER, MAP)).to.deep.equal([{ path: ["boxMap"], value: OTHER, expect: MAP }]);
    expect(boxMapEdits(OTHER, undefined)).to.deep.equal([{ path: ["boxMap"], value: OTHER, expect: null }]);
  });

  it("one preset by name, saved or deleted", () => {
    expect(presetEdits("Hall", MAP, undefined)).to.deep.equal([{ path: ["boxPresets", "Hall"], value: MAP, expect: null }]);
    expect(presetEdits("Hall", null, MAP)).to.deep.equal([{ path: ["boxPresets", "Hall"], value: null, expect: MAP }]);
  });

  it("does not read the config and PUT it whole any more", async () => {
    const fs = await import("node:fs");
    const source = fs.readFileSync(new URL("../../web/src/pages/WingPatchTab.tsx", import.meta.url), "utf8");
    expect(source).to.not.match(/useUpdateConfig|apiFetch<PluginConfig>/);
    expect(source).to.match(/boxMapEdits\(/).and.match(/presetEdits\(/);
  });

  // End to end on the server: a stale Patch save after show mode was turned on.
  it("leaves show mode on when a page that read it off saves its boxes", async () => {
    const { WingPlugin } = await import("../../src/plugins/wing/wing-plugin.js");
    const { EventBus } = await import("../../src/core/event-bus.js");
    let disk: Record<string, unknown> = { host: "", showMode: false, boxMap: MAP, bridgeBindAddress: "127.0.0.1" };
    const plugin = new WingPlugin({ get: () => disk, set: async (config: unknown) => void (disk = config as Record<string, unknown>) }, new EventBus());
    const [warn, error] = [console.warn, console.error];
    console.warn = console.error = () => undefined;
    await plugin.start();
    try {
      const pageRead = structuredClone(plugin.getConfig() as Record<string, unknown>);
      await plugin.patchConfig([{ path: ["showMode"], value: true, expect: false }]);
      await plugin.patchConfig(boxMapEdits(OTHER, pageRead.boxMap));
      expect(disk.showMode).to.equal(true);
      expect(disk.boxMap).to.deep.equal(OTHER);
    } finally {
      await plugin.stop();
      console.warn = warn;
      console.error = error;
    }
  });
});

// Review: a draft picked up again (another tab looked at, an expired session) took the map in
// force at that moment as what Save expects, not the map its rows were loaded from: a map saved
// elsewhere meanwhile was overwritten without a 409.
describe("Patch draft: resumed with the map its rows came from", () => {
  const MAP = { A: [{ range: [1, 8], device: "DL16" }] };
  const OTHER = { B: [{ range: [1, 8], device: "SD8" }] };
  const key = (map: unknown) => JSON.stringify(map);

  afterEach(() => {
    discardAllDrafts();
    resetUnsaved();
  });

  it("the tab mounts on the draft's rows and its base, not on the map saved now", () => {
    expect(patchRowsAtMount(null, key)).to.deep.equal({ rows: null, source: null });
    const rows = [row(1)];
    patchDraftStore.set({ rows, base: MAP });
    const at = patchRowsAtMount(patchDraftStore.get(), key);
    expect(at.rows).to.equal(rows);
    expect(at.source).to.deep.equal({ base: MAP, key: key(MAP) });
  });

  it("edited rows over a map saved since: a conflict to settle; untouched rows just follow (no Patch •)", () => {
    expect(patchMapConflict(true, key(MAP), key(OTHER))).to.equal(true);
    expect(patchMapConflict(false, key(MAP), key(OTHER))).to.equal(false);
    expect(patchMapConflict(true, key(MAP), key(MAP))).to.equal(false);
    expect(patchMapConflict(true, null, key(OTHER))).to.equal(false);
  });

  it("draft kept, another client saves another map, Save: 409 (nothing overwritten)", async () => {
    const { WingPlugin } = await import("../../src/plugins/wing/wing-plugin.js");
    const { EventBus } = await import("../../src/core/event-bus.js");
    const { ConfigConflictError } = await import("../../src/core/plugin.js");
    let disk: Record<string, unknown> = { host: "", boxMap: MAP, bridgeBindAddress: "127.0.0.1" };
    const plugin = new WingPlugin({ get: () => disk, set: async (config: unknown) => void (disk = config as Record<string, unknown>) }, new EventBus());
    const [warn, error] = [console.warn, console.error];
    console.warn = console.error = () => undefined;
    await plugin.start();
    try {
      // Rows edited from MAP, the tab left: the draft keeps MAP as its base.
      patchDraftStore.set({ rows: [row(1)], base: MAP });
      // Another client saves OTHER.
      await plugin.patchConfig([{ path: ["boxMap"], value: OTHER, expect: MAP }]);
      // Back on the tab, Save.
      const at = patchRowsAtMount(patchDraftStore.get(), key);
      const err = await plugin.patchConfig(boxMapEdits({ C: [{ range: [1, 8], device: "SD8" }] }, at.source?.base)).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).to.be.instanceOf(ConfigConflictError);
      expect(disk.boxMap).to.deep.equal(OTHER);
    } finally {
      await plugin.stop();
      console.warn = warn;
      console.error = error;
    }
  });

  it("the tab sends the base the rows came from, and settles a conflict with Keep my edits / Use the new values", async () => {
    const fs = await import("node:fs");
    const source = fs.readFileSync(new URL("../../web/src/pages/WingPatchTab.tsx", import.meta.url), "utf8");
    expect(source).to.match(/boxMapEdits\(toWire\(models, savedRows \?\? \[\]\), source\?\.base\)/);
    expect(source).to.match(/patchRowsAtMount\(patchDraftStore\.get\(\), stable\)/);
    expect(source).to.match(/Keep my edits/).and.match(/Use the new values/);
    expect(source, "no window.confirm: the app's ConfirmDialog").to.not.match(/window\.confirm/);
  });
});

// Review of e919178..5d5afe7: a resumed draft whose only edit was an output mode read as
// untouched until the catalogue arrived (fetched on each mount): the rows were replaced by a map saved
// elsewhere meanwhile, and the draft dropped, with no conflict note.
describe("Patch draft: nothing reloaded or dropped before the catalogue is read", () => {
  const draft = { rows: [row(1)], base: { A: [] } };

  it("rows resumed from a draft are kept while the catalogue is not read, followed once it is", () => {
    const at = { rowsLoaded: true, dirty: false, sourceKey: "old", savedKey: "new" };
    expect(patchRowsFollow({ ...at, catalogueReady: false })).to.equal("keep");
    expect(patchRowsFollow({ ...at, catalogueReady: true })).to.equal("load");
    // Edited (once the catalogue tells): kept, the conflict note asks.
    expect(patchRowsFollow({ ...at, dirty: true, catalogueReady: true })).to.equal("keep");
    // No rows yet: loaded at once; rows without a source: the saved map adopted.
    expect(patchRowsFollow({ ...at, rowsLoaded: false, catalogueReady: false })).to.equal("load");
    expect(patchRowsFollow({ ...at, sourceKey: null, catalogueReady: false })).to.equal("adopt");
    expect(patchRowsFollow({ ...at, sourceKey: "new", catalogueReady: true })).to.equal("keep");
  });

  it("the draft held is not dropped while the catalogue is not read (or failed)", () => {
    expect(patchDraftHeld(false, draft.rows, draft.base, false, draft)).to.equal(draft);
    expect(patchDraftHeld(false, draft.rows, draft.base, true, draft)).to.equal(null);
    const edited = [row(2)];
    expect(patchDraftHeld(true, edited, draft.base, false, draft)).to.deep.equal({ rows: edited, base: draft.base });
    expect(patchDraftHeld(true, draft.rows, draft.base, true, draft), "the same draft, not a new one").to.equal(draft);
    expect(patchDraftHeld(false, null, undefined, false, null)).to.equal(null);
  });
});

// Review: Save boxes refused (409) with a map in the answer that compares as the rows' own (a
// stored map the server cannot read as boxes is refused as changed whatever is sent): no conflict note
// appeared, the focus went to it, and nothing was said.
describe("Patch tab: a refused Save boxes is always said", () => {
  const key = (map: unknown) => JSON.stringify(map);
  const MAP = { A: [{ range: [1, 8], device: "DL16" }] };
  const BROKEN = { A: "not boxes" };

  it("by the conflict note when the map in force differs from the rows' source, else by a note of its own", () => {
    expect(boxSaveRefusal({ boxMap: MAP }, true, key(BROKEN), key)).to.equal("conflict-note");
    expect(boxSaveRefusal({ boxMap: BROKEN }, true, key(BROKEN), key)).to.equal("fallback");
    expect(boxSaveRefusal({}, true, key(MAP), key)).to.equal("fallback");
  });

  it("a refused save says why, without the settings' own names", () => {
    const errors = [{ field: "boxMap", message: "The name \"DL16\" is used by 2 boxes: give each box its own name." }, { field: "boxPresets", message: "a preset's name may not be blank." }];
    expect(boxSaveErrorText(new ApiError("boxMap: ...; boxPresets: ...", 422, null, null, { errors }))).to.equal(
      "The name \"DL16\" is used by 2 boxes: give each box its own name. A preset's name may not be blank.",
    );
    expect(boxSaveErrorText(new ApiError("Internal error", 500))).to.equal("Internal error");
    expect(boxSaveErrorText("lost")).to.equal("lost");
  });

  it("end to end: a stored map the server cannot read, sent back as expected, is a 409 the note would not show", async () => {
    const { WingPlugin } = await import("../../src/plugins/wing/wing-plugin.js");
    const { EventBus } = await import("../../src/core/event-bus.js");
    const { ConfigConflictError } = await import("../../src/core/plugin.js");
    const plugin = new WingPlugin({ get: () => ({ host: "", bridgeBindAddress: "127.0.0.1" }), set: async () => undefined }, new EventBus());
    const [warn, error] = [console.warn, console.error];
    console.warn = console.error = () => undefined;
    await plugin.start();
    try {
      // What the server holds, as it would answer it in the 409 (the stored map, unread as boxes).
      const internals = plugin as unknown as { config: Record<string, unknown> };
      internals.config = { ...internals.config, boxMap: BROKEN };
      const err = await plugin.patchConfig(boxMapEdits(MAP, BROKEN)).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).to.be.instanceOf(ConfigConflictError);
      const refused = Object.fromEntries((err as InstanceType<typeof ConfigConflictError>).conflicts.map((c) => [c.path.join("."), c.actual]));
      expect(boxSaveRefusal(refused, true, key(BROKEN), key)).to.equal("fallback");
    } finally {
      await plugin.stop();
      console.warn = warn;
      console.error = error;
    }
  });
});

// Review: presets were looked up with presets[name]: "toString" or "constructor" found
// Object.prototype's, asked "Replace?" for a preset that does not exist and sent a function as `expect`.
describe("Patch tab: presets by name", () => {
  const MAP = { A: [{ range: [1, 8], device: "DL16" }] };

  it("finds a preset of its own only", () => {
    const presets: Record<string, unknown> = { Hall: MAP };
    for (const name of ["toString", "constructor", "hasOwnProperty", "__proto__", "valueOf"]) {
      expect(ownPreset(presets, name), name).to.equal(undefined);
    }
    expect(ownPreset(presets, "Hall")).to.equal(MAP);
    expect(ownPreset({ toString: MAP } as Record<string, unknown>, "toString")).to.equal(MAP);
    // What Save as preset sends for a new "toString": expect none, not a function.
    expect(presetEdits("toString", MAP, ownPreset(presets, "toString"))).to.deep.equal([{ path: ["boxPresets", "toString"], value: MAP, expect: null }]);
  });

  // "A" and " A " were two presets; 61 to 64 characters got the server's "Invalid key in record".
  it("a name is saved trimmed, and one over 60 characters is refused in plain words", () => {
    expect(presetNameChecked("  Hall  ")).to.deep.equal({ name: "Hall" });
    expect(presetNameChecked("   ")).to.deep.equal({ problem: "Give the setup a name first." });
    expect(presetNameChecked(` ${"x".repeat(60)} `)).to.deep.equal({ name: "x".repeat(60) });
    expect(presetNameChecked("x".repeat(61))).to.deep.equal({ problem: "A preset's name is at most 60 characters (this one has 61)." });
    expect(PRESET_NAME_MAX).to.equal(60);
  });

  // UI review of 5d5afe7..6e471ee: "__proto__" got the server's "boxPresets: a preset may not be named
  // __proto__." (its path, not the operator's words).
  it("__proto__ is refused here, in plain words; constructor or toString are names like any other", () => {
    expect(presetNameChecked(" __proto__ ")).to.deep.equal({ problem: "“__proto__” cannot name a preset: choose another name." });
    expect(presetNameChecked("constructor")).to.deep.equal({ name: "constructor" });
    expect(presetNameChecked("toString")).to.deep.equal({ name: "toString" });
  });
});

// Review: Remove (and Save as preset) used the rows of the click after their dialog was
// answered: an edit made meanwhile (ranges tidied once the catalogue came, the saved map reloaded) was
// lost, or a row already gone removed again.
describe("Patch tab: removing a box from the rows as they are now", () => {
  const box = (id: number, device: string, via = "") => ({ ...row(id), device, via });

  it("works on the rows given, keeps what changed meanwhile, unplugs what hung under it", () => {
    const hub = box(1, "HUB4");
    const dl = box(2, "DL8", "HUB4");
    const other = box(3, "SD8");
    // Opened on [hub, dl, other]; meanwhile `other` was edited.
    const now = [hub, dl, { ...other, first: 9, last: 16 }];
    const done = withoutBox(now, hub.id);
    expect(done?.next.map((r) => [r.device, r.via, r.first])).to.deep.equal([
      ["DL8", "", 1],
      ["SD8", "", 9],
    ]);
    expect(done?.removed.device).to.equal("HUB4");
    expect(done?.index).to.equal(0);
    // Already gone meanwhile: nothing removed.
    expect(withoutBox([dl, other], hub.id)).to.equal(null);
  });
});
