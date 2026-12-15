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
import { createDraftStore, discardAllDrafts } from "../../web/src/components/draft-store.js";
import { resetUnsaved, unsavedEdits } from "../../web/src/components/unsaved.js";
import { boxMapEdits, clearSavedPatchDraft, discardWingDrafts, patchDraftStore, patchMapConflict, patchRowsAtMount, presetEdits } from "../../web/src/pages/patch-draft.js";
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

// Fable review: a draft picked up again (another tab looked at, an expired session) took the map in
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
