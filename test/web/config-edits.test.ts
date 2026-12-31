// The Config tab's draft and Save: only the settings edited in the form, each with the value it had
// when its edit started (its base), sent alone over PATCH and laid by the server over the config in
// force. The form shows only the tab's own settings (no `sync` fieldset: the Sync tab owns it).
//
// Before, Save read the config again and PUT the whole of it with the edits over it: a failed read fell
// back to the page's stale copy, a draft could carry `sync` back on, edits typed during the save were
// dropped with the draft, a save finishing after a tab switch left "Config •" behind, and a setting
// changed elsewhere since it was edited was overwritten without a word.

import { expect } from "chai";
import { createDraftStore } from "../../web/src/components/draft-store.js";
import { resetUnsaved } from "../../web/src/components/unsaved.js";
import {
  isValueRefusal,
  configConflicts,
  configDraftAfterChange,
  configDraftSettled,
  ConfigSaveDeclinedError,
  configSaveErrorShown,
  configSaveInFlight,
  patchConfirmingShowMode,
  refusedSettingValues,
  configDraftAfterSave,
  configDraftPending,
  configFormFields,
  configEditedSummary,
  configFormOnNewConfig,
  configFormOutOfStep,
  configFormSchema,
  configSaveProblems,
  configSaveFieldProblems,
  configSaveReconnects,
  configFormValue,
  configPatchEdits,
  resolveConfigConflicts,
  saveConfigDraft,
  sameSetting,
  type ConfigDraft,
  type ConfigFormMount,
  type ConfigPatchEdit,
} from "../../web/src/pages/config-edits.js";
import { sameSettingValue } from "../../src/core/plugin.js";
import { loadDashboard, renderDashboard } from "./render-dashboard.js";

const SCHEMA = {
  type: "object",
  properties: {
    host: { type: "string" },
    oscPort: { type: "integer" },
    showMode: { type: "boolean" },
    bridgeEnabled: { type: "boolean" },
    bridgeSerialMode: { type: "string", enum: ["derived", "real"] },
    sync: { type: "object", properties: { enabled: { type: "boolean" }, peerHost: { type: "string" } } },
    bridgeProfiles: { type: "array", items: {} },
    bridgeSafes: { type: "object", properties: { ch: { type: "array" } } },
    boxMap: { type: "object", additionalProperties: {} },
    bridgeLastActiveRouting: { type: "object", additionalProperties: {} },
  },
};
const FIELDS = configFormFields(SCHEMA);
const saved0 = { host: "10.0.0.1", oscPort: 2223 };
const saved = { host: "10.0.0.1", oscPort: 2223, showMode: false, bridgeEnabled: true, sync: { enabled: true, peerHost: "10.0.0.2" }, bridgeSafes: { ch: [1] } };

/** The form's value once `edits` are typed in a form mounted on `mounted`. */
const typed = (mounted: Record<string, unknown>, edits: Record<string, unknown>) => ({ ...mounted, ...edits });

describe("Config tab: the form", () => {
  it("shows only the tab's own settings: no sync fieldset, nothing another tab owns", () => {
    expect(FIELDS).to.deep.equal(["host", "oscPort", "showMode", "bridgeEnabled", "bridgeSerialMode"]);
    expect(Object.keys((configFormSchema(SCHEMA) as { properties: object }).properties)).to.deep.equal(FIELDS);
  });

  // The page reads its settings off the schema; the server's PATCH has its own list. Two definitions:
  // a setting one has and the other not is a form field Save cannot send, or one it can but never shows.
  it("edits exactly the settings PATCH accepts (the real schema)", async () => {
    const { configLeafSettings, wingConfigJsonSchema } = await import("../../src/plugins/wing/wing-config.js");
    expect(configFormFields(wingConfigJsonSchema())).to.have.members([...configLeafSettings()]);
    expect(configFormFields(wingConfigJsonSchema())).to.have.length(configLeafSettings().size);
  });

  it("renders without a sync fieldset (the real schema)", async () => {
    const { wingConfigJsonSchema } = await import("../../src/plugins/wing/wing-config.js");
    const { JsonSchemaForm } = await loadDashboard<{ JsonSchemaForm: unknown }>("components/JsonSchemaForm.js");
    const html = await renderDashboard(JsonSchemaForm, { schema: configFormSchema(wingConfigJsonSchema()), value: { host: "", sync: { enabled: true } }, onSubmit: () => undefined });
    expect(html).to.not.match(/<fieldset/);
    expect(html).to.not.match(/Peer host|Sync/i);
    expect(html).to.match(/OSC port/);
  });

  it("marks the edited fields and holds Save while one is being saved (aria-disabled: the focus stays)", async () => {
    const { JsonSchemaForm } = await loadDashboard<{ JsonSchemaForm: unknown }>("components/JsonSchemaForm.js");
    const html = await renderDashboard(JsonSchemaForm, {
      schema: configFormSchema(SCHEMA),
      value: saved,
      onSubmit: () => undefined,
      edited: new Set(["host"]),
      submitDisabled: true,
      submitLabel: "Saving…",
    });
    expect(html).to.match(/json-schema-form__field--edited[^>]*><label[^>]*>Host<span class="json-schema-form__mark"[^>]*>edited<\/span>/);
    expect((html.match(/json-schema-form__field--edited/g) ?? []).length).to.equal(1);
    expect(html).to.match(/<button type="submit" class="json-schema-form__save" aria-disabled="true">Saving…<\/button>/);
  });
});

describe("Config tab: the draft", () => {
  it("holds only the edited settings, each with its base", () => {
    expect(configDraftAfterChange(null, saved, { ...saved }, FIELDS)).to.equal(null);
    const draft = configDraftAfterChange(null, saved, typed(saved, { showMode: true }), FIELDS);
    expect(draft).to.deep.equal({ showMode: { value: true, base: false } });
    expect(configDraftPending(draft)).to.equal(true);
    // Not a setting of the form: never part of the draft.
    expect(configDraftAfterChange(null, saved, typed(saved, { bridgeSafes: { ch: [1, 2] }, sync: { enabled: false } }), FIELDS)).to.equal(null);
  });

  it("typed then erased: not dirty, also after a remount on the draft", () => {
    const one = configDraftAfterChange(null, saved, typed(saved, { host: "10.0.0.19" }), FIELDS);
    expect(configDraftAfterChange(one, saved, typed(saved, { host: "10.0.0.1" }), FIELDS)).to.equal(null);
    const remounted = configFormValue(saved, one);
    expect(configDraftAfterChange(one, remounted, typed(remounted, { host: "10.0.0.1" }), FIELDS)).to.equal(null);
  });

  it("a cleared number is an edit, also when the form drops the key (the union of keys is read)", () => {
    const cleared = { ...saved } as Record<string, unknown>;
    delete cleared.oscPort;
    expect(configDraftAfterChange(null, saved, cleared, FIELDS)).to.deep.equal({ oscPort: { value: undefined, base: 2223 } });
    expect(configDraftAfterChange(null, saved, typed(saved, { oscPort: undefined }), FIELDS)).to.deep.equal({ oscPort: { value: undefined, base: 2223 } });
    // Sent as null: back to the default.
    expect(configPatchEdits({ oscPort: { value: undefined, base: 2223 } })).to.deep.equal([{ path: ["oscPort"], value: null, expect: 2223 }]);
  });

  it("sends only the edited settings, each with the value it was edited from", () => {
    const draft: ConfigDraft = { host: { value: "10.0.0.9", base: "10.0.0.1" }, showMode: { value: true, base: false } };
    expect(configPatchEdits(draft)).to.deep.equal([
      { path: ["host"], value: "10.0.0.9", expect: "10.0.0.1" },
      { path: ["showMode"], value: true, expect: false },
    ]);
  });

  it("sends the console's host as the server saves it, not the spaces pasted with it", () => {
    for (const [typedHost, sent] of [[" 10.0.0.9 ", "10.0.0.9"], ["\t10.0.0.9\n", "10.0.0.9"], ["[10.0.0.9]", "10.0.0.9"], ["10.0.0.9.", "10.0.0.9"], ["foh.local ", "foh.local"], [" ", ""], ["bad host", "bad host"]]) {
      expect(configPatchEdits({ host: { value: typedHost, base: "10.0.0.1" } })).to.deep.equal([{ path: ["host"], value: sent, expect: "10.0.0.1" }]);
    }
    expect(configPatchEdits({ bridgeBindAddress: { value: " 127.0.0.2 ", base: "127.0.0.1" } })).to.deep.equal([{ path: ["bridgeBindAddress"], value: "127.0.0.2", expect: "127.0.0.1" }]);
    expect(configPatchEdits({ bridgeName: { value: " FOH ", base: "" } })[0]?.value, "another setting is sent as typed").to.equal(" FOH ");
  });
});

describe("Config tab: when the form mounts again", () => {
  // Before, every new config (a save read back, a refetch) mounted the form again: the field being
  // typed in lost its focus and cursor, even when nothing it shows had changed.
  it("only when a setting it shows, not being edited, differs from the config in force", () => {
    const draft: ConfigDraft = { host: { value: "10.0.0.9", base: "10.0.0.1" } };
    const shown = configFormValue(saved, draft);
    // Changed only where the draft edits it (a conflict the note shows), or to what is shown: nothing.
    expect(configFormOutOfStep(shown, { ...saved, host: "10.0.0.5" }, draft, FIELDS)).to.equal(false);
    expect(configFormOutOfStep(shown, { ...saved }, draft, FIELDS)).to.equal(false);
    expect(configFormOutOfStep({ ...saved, host: "10.0.0.9" }, { ...saved, host: "10.0.0.9" }, null, FIELDS), "a save read back").to.equal(false);
    // A setting not edited here changed elsewhere: the form must show it.
    expect(configFormOutOfStep(shown, { ...saved, showMode: true }, draft, FIELDS)).to.equal(true);
    // Saved as normalised by the server: shown as saved.
    expect(configFormOutOfStep({ ...saved, host: " 10.0.0.9 " }, { ...saved, host: "10.0.0.9" }, null, FIELDS)).to.equal(true);
  });
});

// UI review W1: a config read back that did not mount the form again left the value it was
// mounted with as it was; a setting saved since then came back into the draft, with a stale base, as
// soon as another field changed, and a later Save put it back over a value changed elsewhere.
describe("Config tab: saved, then another field edited", () => {
  const WARM_SCHEMA = { type: "object", properties: { warmCacheOnConnect: { type: "boolean" }, bridgeSafesScope: { type: "string", enum: ["mix", "full"] } } };
  const fields = configFormFields(WARM_SCHEMA);

  /** Save the warm box ticked off, then change the safes scope: what the draft holds then. */
  function afterSaveThenOtherEdit() {
    const start = { warmCacheOnConnect: true, bridgeSafesScope: "mix" };
    let mounted: ConfigFormMount = { key: 0, current: start, value: configFormValue(start, null) };
    const shown1 = typed(mounted.value, { warmCacheOnConnect: false });
    const draft = configDraftAfterChange(null, mounted.value, shown1, fields);
    expect(draft).to.deep.equal({ warmCacheOnConnect: { value: false, base: true } });
    // Saved; the answer read back: the draft is empty, the form shows what is in force.
    const afterSave = { ...start, warmCacheOnConnect: false };
    mounted = configFormOnNewConfig(mounted, afterSave, shown1, null, fields);
    expect(mounted.key, "nothing to show again: not mounted again (focus kept)").to.equal(0);
    const shown2 = typed(shown1, { bridgeSafesScope: "full" });
    return { mounted, draft: configDraftAfterChange(null, mounted.value, shown2, fields) };
  }

  it("the draft holds only the other field", () => {
    expect(afterSaveThenOtherEdit().draft).to.deep.equal({ bridgeSafesScope: { value: "full", base: "mix" } });
  });

  it("end to end on the server: the warm setting changed elsewhere since is not put back", async () => {
    const { WingPlugin } = await import("../../src/plugins/wing/wing-plugin.js");
    const { EventBus } = await import("../../src/core/event-bus.js");
    let disk: Record<string, unknown> = { host: "", warmCacheOnConnect: false, bridgeSafesScope: "mix", bridgeBindAddress: "127.0.0.1" };
    const plugin = new WingPlugin({ get: () => disk, set: async (config: unknown) => void (disk = config as Record<string, unknown>) }, new EventBus());
    const [warn, error] = [console.warn, console.error];
    console.warn = console.error = () => undefined;
    await plugin.start();
    try {
      const { draft } = afterSaveThenOtherEdit();
      // Elsewhere (another tab, a tool): warm back on.
      await plugin.patchConfig([{ path: ["warmCacheOnConnect"], value: true }]);
      await plugin.patchConfig(configPatchEdits(draft as ConfigDraft));
      expect(disk).to.include({ warmCacheOnConnect: true, bridgeSafesScope: "full" });
    } finally {
      await plugin.stop();
      console.warn = warn;
      console.error = error;
    }
  });
});

describe("Config tab: a setting changed elsewhere since it was edited", () => {
  const draft: ConfigDraft = { showMode: { value: true, base: false }, host: { value: "10.0.0.9", base: "10.0.0.1" } };
  const now = { ...saved, showMode: true, host: "10.0.0.5" };

  it("is a conflict, shown rather than overwritten", () => {
    expect(configConflicts(draft, saved)).to.deep.equal([]);
    // showMode: on elsewhere too, as edited here: nothing to overwrite, no conflict (configDraftSettled).
    expect(configConflicts(draft, now)).to.deep.equal([{ key: "host", base: "10.0.0.1", current: "10.0.0.5", mine: "10.0.0.9" }]);
    expect(configConflicts(draft, { ...now, showMode: null })).to.deep.equal([
      { key: "showMode", base: false, current: null, mine: true },
      { key: "host", base: "10.0.0.1", current: "10.0.0.5", mine: "10.0.0.9" },
    ]);
  });

  // UI review: "yours: “ 127.0.0.2 ”", over two lines, for what is saved as 127.0.0.2.
  it("says mine as it is sent, not as typed with spaces; none when that is what is there now", () => {
    const spaced: ConfigDraft = { host: { value: " 10.0.0.9 ", base: "10.0.0.1" }, bridgeBindAddress: { value: " 127.0.0.2 ", base: "" } };
    const elsewhere = { ...saved, host: "10.0.0.5", bridgeBindAddress: "127.0.0.3" };
    expect(configConflicts(spaced, elsewhere).map(({ mine }) => mine)).to.deep.equal(["10.0.0.9", "127.0.0.2"]);
    expect(configPatchEdits(spaced).map(({ value }) => value)).to.deep.equal(["10.0.0.9", "127.0.0.2"]);
    expect(configConflicts(spaced, { ...elsewhere, bridgeBindAddress: "127.0.0.2" }).map(({ key }) => key)).to.deep.equal(["host"]);
  });

  it("is resolved by keeping mine (over what is there now) or taking theirs", () => {
    // Mine over theirs: the base moves on; an edit now equal to the config is no edit.
    expect(resolveConfigConflicts(draft, now, "mine")).to.deep.equal({ host: { value: "10.0.0.9", base: "10.0.0.5" } });
    expect(resolveConfigConflicts(draft, now, "theirs")).to.equal(null);
    expect(resolveConfigConflicts({ ...draft, oscPort: { value: 3000, base: 2223 } }, now, "theirs")).to.deep.equal({ oscPort: { value: 3000, base: 2223 } });
  });
});

describe("Config tab: a Save refused with 409", () => {
  // Before, the note was built only from a refetch of the config, and the error was hidden whenever
  // a 409 came in: until the refetch answered (or forever, when it answered nothing to list), Save
  // said nothing at all.
  it("reads the values in force from the 409's own conflicts (no refetch needed)", () => {
    const body = { error: "Changed since it was read: host.", code: "config_conflict", conflicts: [{ path: ["host"], expected: "10.0.0.1", actual: "10.0.0.5" }, { path: ["showMode"], expected: false, actual: null }] };
    expect(refusedSettingValues(body)).to.deep.equal({ host: "10.0.0.5", showMode: null });
    const draft: ConfigDraft = { host: { value: "10.0.0.9", base: "10.0.0.1" } };
    expect(configConflicts(draft, { ...saved, ...refusedSettingValues(body) })).to.deep.equal([{ key: "host", base: "10.0.0.1", current: "10.0.0.5", mine: "10.0.0.9" }]);
    // Nothing usable: nothing to list.
    for (const odd of [null, "x", {}, { conflicts: "x" }, { conflicts: [{ path: ["sync", "enabled"], actual: 1 }, { path: [] }, 3] }]) {
      expect(refusedSettingValues(odd)).to.deep.equal({});
    }
  });

  it("shows the error whenever no conflict is listed", () => {
    const conflict = { state: "error" as const, message: "Not saved", conflict: true };
    expect(configSaveErrorShown(conflict, 1)).to.equal(false);
    expect(configSaveErrorShown(conflict, 0)).to.equal(true);
    expect(configSaveErrorShown({ ...conflict, conflict: false }, 1)).to.equal(true);
    expect(configSaveErrorShown({ state: "saved" }, 0)).to.equal(false);
  });

  it("an edit the config now holds is settled: no conflict, out of the draft", () => {
    const draft: ConfigDraft = { host: { value: "10.0.0.9", base: "10.0.0.1" }, showMode: { value: true, base: false } };
    const now = { ...saved, host: "10.0.0.9", showMode: false };
    expect(configConflicts(draft, now)).to.deep.equal([]);
    expect(configDraftSettled(draft, now)).to.deep.equal({ showMode: { value: true, base: false } });
    expect(configDraftSettled(draft, saved)).to.equal(draft);
    expect(configDraftSettled({ host: { value: "10.0.0.9", base: "10.0.0.1" } }, now)).to.equal(null);
    expect(configDraftSettled(null, now)).to.equal(null);
  });
});

describe("Config tab: Save in show mode", () => {
  const edits: ConfigPatchEdit[] = [{ path: ["host"], value: "10.0.0.9", expect: "10.0.0.1" }];
  const told = [{ ask: "console A host changed 0123456789abcdef" }];
  const refusal = Object.assign(new Error("Show mode is on"), { status: 403, reasons: ["console A host changed"], body: { devices: 2, told } });

  // Before, PATCH answered show mode with a 400 the tab could only show: "change it from another tab".
  it("asks with the server's reasons, then sends the same edits again, confirmed for what was asked", async () => {
    const sent: [ConfigPatchEdit[], object][] = [];
    const asked: unknown[] = [];
    const answer = await patchConfirmingShowMode(edits, {
      patch: async (e, confirm) => {
        sent.push([e, confirm]);
        if (!confirm.confirm) {
          throw refusal;
        }
        return { ...saved0, host: "10.0.0.9" };
      },
      ask: async (question) => (asked.push(question), true),
    });
    expect(answer.host).to.equal("10.0.0.9");
    expect(sent).to.deep.equal([
      [edits, {}],
      [edits, { confirm: true, confirmedDevices: 2, confirmedAsks: told }],
    ]);
    expect(asked).to.deep.equal([{ reasons: ["console A host changed"], afterConfirm: false, devices: 2, moving: { A: 0, B: 0 } }]);
  });

  it("a No saves nothing (the draft kept); any other error is the save's error", async () => {
    let sends = 0;
    const declined = await patchConfirmingShowMode(edits, { patch: async () => (sends++, Promise.reject(refusal)), ask: async () => false }).catch((err: unknown) => err);
    expect(declined).to.be.instanceOf(ConfigSaveDeclinedError);
    expect(sends).to.equal(1);
    const other = Object.assign(new Error("Forbidden"), { status: 403, reasons: null });
    expect(await patchConfirmingShowMode(edits, { patch: () => Promise.reject(other), ask: async () => true }).catch((err: unknown) => err)).to.equal(other);
  });
});

describe("Config tab: one rule for \"unchanged\", page and server", () => {
  // Before, the server compared with isDeepStrictEqual (-0 is not 0) and the page as JSON: a stored
  // -0 was a conflict the page could never see nor settle.
  it("the page and the server compare a setting's values alike (-0 and 0, absent and null)", () => {
    const cases: [unknown, unknown][] = [
      [-0, 0],
      [0, 0],
      [1, 1.0],
      [undefined, null],
      [null, ""],
      ["a", "a"],
      ["a", " a"],
      [false, null],
      [true, "true"],
      [2223, "2223"],
    ];
    for (const [a, b] of cases) {
      expect(sameSetting(a, b), `${String(a)} / ${String(b)}`).to.equal(sameSettingValue(a, b));
    }
    expect(sameSettingValue(-0, 0)).to.equal(true);
  });
});

describe("Config tab: Save", () => {
  afterEach(() => resetUnsaved());

  const savedOver = (config: Record<string, unknown>, edits: readonly ConfigPatchEdit[]) => {
    const next = { ...config };
    for (const edit of edits) {
      next[edit.path[0] as string] = edit.value ?? 2223;
    }
    return next;
  };

  it("sync turned off elsewhere while a Config setting is edited: sync stays off (only the setting is sent)", async () => {
    const store = createDraftStore<ConfigDraft>("Config settings");
    store.set(configDraftAfterChange(null, saved, typed(saved, { host: "10.0.0.9" }), FIELDS));
    // On the server, meanwhile: sync turned off from the Sync tab.
    let server: Record<string, unknown> = { ...saved, sync: { enabled: false, peerHost: "10.0.0.2" } };
    const sent: ConfigPatchEdit[][] = [];
    await saveConfigDraft(store, async (edits) => {
      sent.push([...edits]);
      server = savedOver(server, edits);
      return server;
    });
    expect(sent).to.deep.equal([[{ path: ["host"], value: "10.0.0.9", expect: "10.0.0.1" }]]);
    expect(server.sync).to.deep.equal({ enabled: false, peerHost: "10.0.0.2" });
    expect(store.get()).to.equal(null);
  });

  it("a failed save writes nothing else and keeps the draft (no read, no fallback to a stale copy)", async () => {
    const store = createDraftStore<ConfigDraft>("Config settings");
    const draft = configDraftAfterChange(null, saved, typed(saved, { host: "10.0.0.9" }), FIELDS);
    store.set(draft);
    let sends = 0;
    const failure = await saveConfigDraft(store, async () => {
      sends += 1;
      throw new Error("offline");
    }).then(
      () => null,
      (err: unknown) => err,
    );
    expect(String(failure)).to.match(/offline/);
    expect(sends).to.equal(1);
    expect(store.get()).to.deep.equal(draft);
  });

  it("what is typed while the save is under way is kept, the rest cleared", async () => {
    const store = createDraftStore<ConfigDraft>("Config settings");
    store.set({ host: { value: "10.0.0.9", base: "10.0.0.1" }, showMode: { value: true, base: false } });
    let finish = (_config: Record<string, unknown>): void => undefined;
    const saving = saveConfigDraft(store, () => new Promise((resolve) => (finish = resolve)));
    // Typed meanwhile: the host again, and a setting not in the save.
    store.set({ ...store.get(), host: { value: "10.0.0.10", base: "10.0.0.1" }, oscPort: { value: 3000, base: 2223 } });
    finish({ ...saved, host: "10.0.0.9", showMode: true });
    await saving;
    expect(store.get()).to.deep.equal({
      // Its base now what was saved: still an edit.
      host: { value: "10.0.0.10", base: "10.0.0.9" },
      oscPort: { value: 3000, base: 2223 },
    });
  });

  // Before, typing a setting back to its old value while its save was under way dropped it from the
  // draft (back to its base: no edit); the save then landed the value sent, the form remounted on it,
  // and what was typed last was lost without a word.
  it("a setting typed back to its old value while its save is under way stays an edit", async () => {
    const store = createDraftStore<ConfigDraft>("Config settings");
    store.set({ host: { value: "10.0.0.9", base: "10.0.0.1" } });
    let finish = (_config: Record<string, unknown>): void => undefined;
    const saving = saveConfigDraft(store, () => new Promise((resolve) => (finish = resolve)));
    expect(configSaveInFlight(store)).to.deep.equal({ host: { value: "10.0.0.9", base: "10.0.0.1" } });
    store.set(configDraftAfterChange(store.get(), saved, typed(saved, { host: "10.0.0.1" }), FIELDS, configSaveInFlight(store)));
    finish({ ...saved, host: "10.0.0.9" });
    await saving;
    expect(store.get()).to.deep.equal({ host: { value: "10.0.0.1", base: "10.0.0.9" } });
    expect(configSaveInFlight(store)).to.equal(null);
    // No save under way: back to its base is no edit.
    expect(configDraftAfterChange({ host: { value: "10.0.0.9", base: "10.0.0.1" } }, saved, typed(saved, { host: "10.0.0.1" }), FIELDS, null)).to.equal(null);
  });

  it("the saved value normalised by the server clears its edit", () => {
    const sent: ConfigDraft = { host: { value: " 10.0.0.9 ", base: "10.0.0.1" } };
    expect(configDraftAfterSave(sent, sent, { ...saved, host: "10.0.0.9" })).to.equal(null);
  });

  it("a save finishing after the tab was left clears the draft and the tab's mark (no component callback needed)", async () => {
    // The dashboard's own module instance (the page's), not this test's.
    const dash = await loadDashboard<{ configDraftStore: ReturnType<typeof createDraftStore<ConfigDraft>>; saveConfigDraft: typeof saveConfigDraft }>("pages/config-edits.js");
    const { WingPage } = await loadDashboard<{ WingPage: unknown }>("pages/WingPage.js");
    dash.configDraftStore.set({ host: { value: "10.0.0.9", base: "10.0.0.1" } });
    try {
      expect(await renderDashboard(WingPage, {}, [], "/wing?tab=mixer")).to.match(/aria-label="Config, unsaved changes"[^>]*>Config •</);
      // The Config tab is not shown (another tab was picked right after Save): the save still clears it.
      await dash.saveConfigDraft(dash.configDraftStore, async () => ({ ...saved, host: "10.0.0.9" }));
      expect(dash.configDraftStore.get()).to.equal(null);
      expect(await renderDashboard(WingPage, {}, [], "/wing?tab=mixer")).to.not.match(/Config •/);
    } finally {
      dash.configDraftStore.discard();
    }
  });
});

// UI review W5 and Review item 9-10: what the bar and the dialogs say.
describe("Config tab: what the bar and the show-mode question say", () => {
  const label = (key: string) => ({ oscPort: "OSC port", host: "Console IP address" })[key] ?? key;

  it("a 422 by label, not by key nor twice, and by field for the form", () => {
    expect(configSaveProblems("oscPort: oscPort must be an integer between 1 and 65535.", FIELDS, label)).to.deep.equal({
      text: "OSC port: Must be an integer between 1 and 65535.",
      byField: { oscPort: "Must be an integer between 1 and 65535." },
      parts: [{ field: "oscPort", label: "OSC port", said: "Must be an integer between 1 and 65535." }],
    });
    expect(configSaveProblems("host: not a host name; something else went wrong", FIELDS, label)).to.deep.equal({
      text: "Console IP address: Not a host name. something else went wrong".replace(". something", " something"),
      byField: { host: "Not a host name" },
      parts: [{ field: "host", label: "Console IP address", said: "Not a host name" }, { field: null, said: "something else went wrong" }],
    });
    expect(configSaveProblems("oscPort: UDP port 1 is both the OSC port and the console's (host) or the desk's (stage).", FIELDS, label).text, "another setting named by its key").to.include("the console's (Console IP address) or the desk's (stage)");
    expect(configSaveProblems("The change could not be saved.", FIELDS, label).byField).to.deep.equal({});
    // UI review: a port both out of range and taken was listed twice in the bar.
    expect(configSaveProblems([{ field: "oscPort", message: "oscPort must be a port." }, { field: "host", message: "no such name." }, { field: "oscPort", message: "The bridge uses it." }], FIELDS, label), "one setting, two reasons").to.deep.equal({
      text: "OSC port: Must be a port. The bridge uses it. Console IP address: No such name.",
      byField: { oscPort: "Must be a port. The bridge uses it.", host: "No such name." },
      parts: [{ field: "oscPort", label: "OSC port", said: "Must be a port. The bridge uses it." }, { field: "host", label: "Console IP address", said: "No such name." }],
    });
  });

  // Review of e919178..5d5afe7: every error was rewritten by setting, a 502 or a network error
  // starting with "host:" too, shown under the field as if the value were refused.
  // The statuses harmonised across the gateway: a value refused is 422; a 400 is a request the server
  // could not read (no value of the form to point at), so it is said as it is, like a 502 or a 500.
  it("puts only a 422 under the fields: a 400, a 502, a 500 or a network error is said as it is", () => {
    const error = (httpStatus: number | undefined) => ({ state: "error" as const, message: "host: the console did not answer", conflict: false, ...(httpStatus === undefined ? {} : { httpStatus }) });
    expect(configSaveFieldProblems(error(422), 0, FIELDS, label)).to.deep.include({ text: "Console IP address: The console did not answer", byField: { host: "The console did not answer" } });
    for (const httpStatus of [502, 500, 503, 403, undefined]) {
      expect(configSaveFieldProblems(error(httpStatus), 0, FIELDS, label), String(httpStatus)).to.equal(null);
    }
    expect(configSaveFieldProblems({ ...error(409), conflict: true }, 1, FIELDS, label)).to.equal(null);
    expect(configSaveFieldProblems({ state: "saved" }, 0, FIELDS, label)).to.equal(null);
  });

  // A tab open across a server update: a server from before the harmonised statuses refuses a value
  // with 400. Read as a value refused when it names a setting of the form; otherwise said as it is.
  it("takes a 400 naming a setting of the form as a value refused too (an older server), not one naming none", () => {
    const error = (httpStatus: number, message: string) => ({ state: "error" as const, message, conflict: false, httpStatus });
    expect(isValueRefusal(error(400, "oscPort: oscPort must be an integer between 1 and 65535"), FIELDS)).to.equal(true);
    expect(isValueRefusal(error(422, "oscPort: must be an integer"), FIELDS)).to.equal(true);
    expect(configSaveFieldProblems(error(400, "oscPort: oscPort must be an integer between 1 and 65535"), 0, FIELDS, label)).to.deep.include({
      text: "OSC port: Must be an integer between 1 and 65535",
      byField: { oscPort: "Must be an integer between 1 and 65535" },
    });
    expect(isValueRefusal(error(400, "config: the body must be a JSON object (the whole config)."), FIELDS)).to.equal(false);
    expect(isValueRefusal(error(400, "nope is not a setting this route edits"), FIELDS)).to.equal(false);
    expect(configSaveFieldProblems(error(400, "Bad Request"), 0, FIELDS, label)).to.equal(null);
    expect(isValueRefusal(error(502, "oscPort: no answer"), FIELDS)).to.equal(false);
  });

  it("counts the edits, and says when a save reconnects to the console", () => {
    expect(configEditedSummary(null)).to.equal("");
    expect(configEditedSummary({ host: { value: "a", base: "b" } })).to.equal("1 setting edited");
    expect(configEditedSummary({ host: { value: "a", base: "b" }, showMode: { value: true, base: false } })).to.equal("2 settings edited");
    expect(configSaveReconnects({ host: { value: "a", base: "b" } })).to.equal(true);
    expect(configSaveReconnects({ oscPort: { value: 1, base: 2 } })).to.equal(true);
    expect(configSaveReconnects({ showMode: { value: true, base: false } })).to.equal(false);
    expect(configSaveReconnects(null)).to.equal(false);
  });
});

// UI review W2/W6: Save, what is edited and Discard stay on screen in a sticky bar (as on the
// Sync tab); "Saving…" is the button's alone, a screen reader hears it from a status region.
describe("Config tab: the action bar", () => {
  it("holds Save (form=, aria-disabled), the edit count and Discard, under the form", async () => {
    const { wingConfigJsonSchema } = await import("../../src/plugins/wing/wing-config.js");
    const { WingPage } = await loadDashboard<{ WingPage: unknown }>("pages/WingPage.js");
    const draft = await loadDashboard<{ configDraftStore: { set: (d: unknown) => void } }>("pages/config-edits.js");
    const seed: [readonly unknown[], unknown][] = [[["plugin-config", "wing"], { schema: wingConfigJsonSchema(), config: { host: "10.0.0.1", oscPort: 2223, showMode: false } }]];
    const clean = await renderDashboard(WingPage, {}, seed, "/wing?tab=config");
    expect(clean).to.match(/<div class="card config-actions" id="config-actions">/);
    expect(clean).to.match(/<button type="submit" form="([^"]+)" class="button--primary config-actions__save" aria-disabled="true">Save<\/button>/);
    expect(clean).to.match(/<form class="json-schema-form" id="[^"]+" noValidate="">/);
    expect(clean).to.match(/No unsaved changes\./);
    expect(clean).to.match(/<span class="visually-hidden" role="status"><\/span>/);
    expect(clean, "one Save only: the form's own is hidden").to.not.match(/json-schema-form__save/);
    draft.configDraftStore.set({ showMode: { value: true, base: false } });
    try {
      const edited = await renderDashboard(WingPage, {}, seed, "/wing?tab=config");
      expect(edited).to.match(/Unsaved<\/span> 1 setting edited/);
      expect(edited).to.match(/aria-disabled="false">Save<\/button>/);
      expect(edited).to.match(/<button type="button" aria-disabled="false">Discard<\/button>/);
    } finally {
      draft.configDraftStore.set(null);
    }
  });
});
