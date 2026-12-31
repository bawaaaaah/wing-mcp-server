import { expect } from "chai";
import { ApiError, errorCode } from "../../web/src/api/api-error.js";
import type { WingSyncConfig } from "../../shared/sync-dto.js";
import {
  besideConsoleBLine,
  editsFromAfterSave,
  offFailedLead,
  onBase,
  onOutcomeNotice,
  riskShowModeNote,
  sameSettings,
  saveOutcome,
  saveRisks,
  sendSyncOff,
  settingsToSave,
  settingsToSaveOver,
} from "../../web/src/pages/sync-actions.js";
import { SYNC_OFF_REQUEST } from "../../web/src/pages/sync-model.js";

// What the Sync tab's Save, OFF and ON send, and what the page says once they are answered
// (web/src/pages/sync-actions.ts): WingSyncTab passes its mutations, refs and state to these.

const ON: WingSyncConfig = {
  enabled: true,
  peerHost: "10.0.0.2",
  peerOscPort: 2223,
  master: "A",
  direction: "toSlave",
  scopes: ["eq", "dyn"],
  syncAll: false,
  strips: [{ kind: "ch", a: 1, b: 1, direction: "inherit", scopes: "inherit" }],
};
const OFF: WingSyncConfig = { ...ON, enabled: false };

/** A promise and the functions that settle it, for a save the test ends when it chooses. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (err: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Lets every pending promise callback run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) {
    await Promise.resolve();
  }
}

describe("Sync tab actions: the server's reasons beside the page's own lines", () => {
  const reasons = ["Console B will move (10.0.0.2 → 10.0.0.3) while devices are routed to it: connected OSC apps are cut off", "Another one"];

  it("Console B's change is said once: the server's line keeps who is cut off", () => {
    for (const line of ["Console B changes from 10.0.0.2 to 10.0.0.3.", "Console B's OSC port changes from 2223 to 2224."]) {
      expect(besideConsoleBLine([line], reasons)).to.deep.equal(["Connected OSC apps routed to Console B will be cut off.", "Another one"]);
    }
  });

  // Review: who is cut off was not counted, where the Bridge and Config tabs do.
  it("with the server's count: how many instead of who, none included", () => {
    const line = "Console B changes from 10.0.0.2 to 10.0.0.3.";
    expect(besideConsoleBLine([line], reasons, 2)).to.deep.equal(["2 connected devices will be cut off.", "Another one"]);
    expect(besideConsoleBLine([line], reasons, 0)).to.deep.equal(["No device is connected there right now, so none is cut off.", "Another one"]);
    expect(besideConsoleBLine(["Sync will be turned on."], reasons, 1)).to.deep.equal([...reasons, "1 connected device will be cut off."]);
  });

  it("not said by the page: the server's line whole", () => {
    expect(besideConsoleBLine(["Sync will be turned on."], reasons)).to.deep.equal(reasons);
  });
});

describe("Sync tab actions: the Save sends the settings without `enabled`", () => {
  it("settingsToSave leaves `enabled` out (the switch alone turns sync on or off), everything else kept", () => {
    const settings = settingsToSave(ON);
    expect(Object.hasOwn(settings, "enabled")).to.equal(false);
    expect(JSON.parse(JSON.stringify(settings))).to.deep.equal(Object.fromEntries(Object.entries(ON).filter(([key]) => key !== "enabled")));
    expect(ON.enabled).to.equal(true); // the draft is not touched
  });

  it("sameSettings: `enabled` and key order aside, the same values read the same", () => {
    expect(sameSettings(ON, OFF)).to.equal(true);
    expect(sameSettings(ON, settingsToSave(OFF))).to.equal(true);
    const reordered = JSON.parse(JSON.stringify({ strips: ON.strips, syncAll: ON.syncAll, scopes: ON.scopes, direction: ON.direction, master: ON.master, peerOscPort: ON.peerOscPort, peerHost: ON.peerHost, enabled: ON.enabled })) as WingSyncConfig;
    expect(sameSettings(ON, reordered)).to.equal(true);
    expect(sameSettings(ON, { ...ON, peerHost: "10.0.0.3" })).to.equal(false);
    expect(sameSettings(ON, { ...ON, scopes: ["dyn", "eq"] })).to.equal(false); // order in a list matters
    expect(sameSettings(ON, { ...ON, strips: [{ ...ON.strips[0]!, b: 2 }] })).to.equal(false);
  });

  // saveOutcome(sent, base, answered, started): `base` is the server's copy the Save was made over,
  // `started` the one the edits started from (here the same: nothing changed elsewhere meanwhile).
  it("saveOutcome: answered as sent -> 'Saved.', the edits dropped", () => {
    expect(saveOutcome(settingsToSave(ON), ON, ON, ON)).to.deep.equal({ notice: "Saved.", keepEdits: false });
    expect(saveOutcome(settingsToSave(OFF), OFF, OFF, OFF)).to.deep.equal({ notice: "Saved.", keepEdits: false });
    const edited = { ...ON, peerHost: "10.0.0.3", syncAll: true };
    expect(saveOutcome(settingsToSave(edited), ON, edited, ON)).to.deep.equal({ notice: "Saved.", keepEdits: false });
  });

  it("saveOutcome: sync turned off or on elsewhere meanwhile is said (the Save itself never switches it)", () => {
    expect(saveOutcome(settingsToSave(ON), ON, OFF, ON)).to.deep.equal({ notice: "Saved. Live sync was turned off meanwhile: it is off.", keepEdits: false });
    expect(saveOutcome(settingsToSave(OFF), OFF, ON, OFF)).to.deep.equal({ notice: "Saved. Live sync was turned on meanwhile: it is on.", keepEdits: false });
  });

  it("saveOutcome: a field the Save changed is the server's as it saved it (a host trimmed, unbracketed): 'Saved.', the edits dropped", () => {
    // A trailing space typed: saved trimmed.
    expect(saveOutcome(settingsToSave({ ...ON, peerHost: "10.0.0.3 " }), ON, { ...ON, peerHost: "10.0.0.3" }, ON)).to.deep.equal({ notice: "Saved.", keepEdits: false });
    // Brackets typed around an IPv6 host saved before IPv6 was refused (a saved one is kept): saved without them.
    const v6: WingSyncConfig = { ...ON, peerHost: "fe80::1" };
    expect(saveOutcome(settingsToSave({ ...v6, peerHost: "[fe80::1]" }), v6, v6, v6)).to.deep.equal({ notice: "Saved.", keepEdits: false });
  });

  it("saveOutcome: lists whose order means nothing (scopes, strips) compare as sets", () => {
    const two: WingSyncConfig = { ...ON, strips: [...ON.strips, { kind: "ch", a: 2, direction: "inherit", scopes: ["mute", "fader"] }] };
    const reordered: WingSyncConfig = { ...two, scopes: ["dyn", "eq"], strips: [{ kind: "ch", a: 2, direction: "inherit", scopes: ["fader", "mute"] }, two.strips[0]!] };
    // Reordered by the page: no change, nothing landed meanwhile.
    expect(saveOutcome(settingsToSave(reordered), two, two, two)).to.deep.equal({ notice: "Saved.", keepEdits: false });
    // Left as they were, answered in another order: the same settings.
    expect(saveOutcome(settingsToSave(two), two, reordered, two)).to.deep.equal({ notice: "Saved.", keepEdits: false });
    // Changed elsewhere while editing, in another order only: nothing replaced.
    expect(saveOutcome(settingsToSave({ ...two, syncAll: true }), reordered, { ...reordered, syncAll: true }, two)).to.deep.equal({ notice: "Saved.", keepEdits: false });
  });

  it("saveOutcome: a field the Save left as it was, answered otherwise (another change landed first) -> the edits stay, the field named", () => {
    const sent = settingsToSave({ ...ON, peerHost: "10.0.0.3" }); // the Save changed the host only
    const outcome = saveOutcome(sent, ON, { ...ON, peerHost: "10.0.0.3", scopes: ["eq"], syncAll: true }, ON);
    expect(outcome).to.deep.equal({
      notice:
        "Saved, but another change landed first (default scopes, sync all channels and aux): the server's settings differ from your screen, which still shows your edits (Discard shows the server's).",
      keepEdits: true,
    });
    const andOff = saveOutcome(settingsToSave(ON), ON, { ...OFF, peerHost: "10.0.0.9" }, ON);
    expect(andOff.keepEdits).to.equal(true);
    expect(andOff.notice).to.match(/^Saved, but another change landed first \(console B's host\): .* Live sync was turned off meanwhile: it is off\.$/);
  });

  it("saveOutcome: a field changed elsewhere while the edits were made, that the Save sets otherwise -> 'Saved' is never said alone over it: the field named as replaced", () => {
    const old = "10.0.0.2";
    const elsewhere = { ...ON, peerHost: "10.0.0.9" };
    // Left as it was on screen, sent back as it was (what the page sent before it took the latest):
    // the Save puts the old host back over the one saved elsewhere.
    const reverted = saveOutcome({ ...settingsToSave(ON), peerHost: old }, elsewhere, { ...ON, peerHost: old }, ON);
    expect(reverted).to.deep.equal({
      notice: "Saved, over a change made elsewhere while you were editing (console B's host): yours replaced it.",
      keepEdits: false,
    });
    // Edited on screen too (10.0.0.3), while it was changed elsewhere: the same.
    const edited = saveOutcome(settingsToSave({ ...ON, peerHost: "10.0.0.3" }), elsewhere, { ...ON, peerHost: "10.0.0.3" }, ON);
    expect(edited.notice).to.equal("Saved, over a change made elsewhere while you were editing (console B's host): yours replaced it.");
    // Left as it was on screen and sent as the server has it (settingsToSaveOver): kept, not replaced.
    const kept = settingsToSaveOver({ ...ON, master: "B" }, ON, elsewhere);
    expect(saveOutcome(kept, elsewhere, { ...elsewhere, master: "B" }, ON)).to.deep.equal({ notice: "Saved.", keepEdits: false });
    // With another change landing first as well, and sync turned off meanwhile: all said.
    const all = saveOutcome(settingsToSave({ ...ON, peerHost: "10.0.0.3" }), elsewhere, { ...OFF, peerHost: "10.0.0.3", syncAll: true }, ON);
    expect(all).to.deep.equal({
      notice:
        "Saved, but another change landed first (sync all channels and aux): the server's settings differ from your screen, which still shows your edits (Discard shows the server's). " +
        "It also replaced a change made elsewhere while you were editing (console B's host). Live sync was turned off meanwhile: it is off.",
      keepEdits: true,
    });
  });

  it("settingsToSaveOver: a setting left as it was when the edits started is the server's latest (a change made elsewhere meanwhile is kept, not reverted); one edited is sent as on screen", () => {
    const started = ON;
    const latest: WingSyncConfig = { ...OFF, peerHost: "10.0.0.9", syncAll: true, strips: [] };
    const draft: WingSyncConfig = { ...ON, master: "B", scopes: ["dyn", "eq"] }; // master edited; scopes only reordered
    const sent = settingsToSaveOver(draft, started, latest);
    expect(Object.hasOwn(sent, "enabled")).to.equal(false);
    expect(sent).to.deep.equal({ ...settingsToSave(latest), master: "B" });
    // Nothing changed elsewhere: the draft as it is (its scopes as they were: only reordered).
    expect(settingsToSaveOver(draft, ON, ON)).to.deep.equal({ ...settingsToSave(ON), master: "B" });
    // Edited back to what it was when the edits started: left as it was, the server's latest.
    expect(settingsToSaveOver({ ...ON }, ON, latest)).to.deep.equal(settingsToSave(latest));
  });

  it("editsFromAfterSave: edits still on screen after a Save start from what it saved; a setting saved, then edited back, is sent as edited back", () => {
    // The port 2223 -> 3000, saved; the edits stay on screen (typing during the save, or another change landed first).
    const started = ON;
    const draft: WingSyncConfig = { ...ON, peerOscPort: 3000 };
    const sent = settingsToSaveOver(draft, started, ON);
    const answered: WingSyncConfig = { ...ON, peerOscPort: 3000 };
    expect(saveOutcome(sent, ON, answered, started).notice).to.equal("Saved.");
    const from = editsFromAfterSave(started, draft, answered);
    expect(from.peerOscPort).to.equal(3000);
    // The operator types 2223 back and saves: 2223 goes out, not the server's 3000.
    const back: WingSyncConfig = { ...ON, peerOscPort: 2223 };
    expect(settingsToSaveOver(back, from, answered).peerOscPort).to.equal(2223);
    // Without the re-base, it read as "left as it was" and went out as the server's.
    expect(settingsToSaveOver(back, started, answered).peerOscPort).to.equal(3000);
  });

  it("editsFromAfterSave: a setting the Save left as it was keeps where the edits started: a change that landed there elsewhere is not sent back over", () => {
    const started = ON;
    const draft: WingSyncConfig = { ...ON, master: "B" }; // master edited, syncAll left as it was
    const answered: WingSyncConfig = { ...ON, master: "B", syncAll: true }; // syncAll turned on elsewhere, landed first
    const outcome = saveOutcome(settingsToSaveOver(draft, started, ON), ON, answered, started);
    expect(outcome.keepEdits, "the screen differs from the server: the edits stay").to.equal(true);
    const from = editsFromAfterSave(started, draft, answered);
    expect(from).to.deep.equal({ ...ON, master: "B" });
    // Saved again as the screen shows it (syncAll still off there): syncAll is the server's, master the operator's.
    expect(settingsToSaveOver(draft, from, answered)).to.deep.equal(settingsToSave(answered));
    expect(settingsToSaveOver({ ...draft, master: "A" }, from, answered)).to.deep.equal({ ...settingsToSave(answered), master: "A" });
  });

  it("saveRisks: asked over the settings the Save is made over, sync on or off as there, not over those last shown", () => {
    const shown = OFF;
    const base: WingSyncConfig = { ...ON, peerHost: "10.0.0.9" }; // turned on elsewhere, console B moved there: not shown yet
    // Left as it was on screen, console B is sent as the server has it: not a change of this Save's.
    const sent = settingsToSaveOver({ ...shown, syncAll: true }, shown, base);
    const lines = saveRisks(sent, base);
    expect(lines.join("\n"), "sync is on there: the Save's own change is asked about").to.match(/Sync all turns on/);
    expect(lines.join("\n"), "console B as the server has it: no change to ask about").to.not.match(/Console B/);
    expect(saveRisks(settingsToSave(base), base)).to.deep.equal([]);
    expect(saveRisks({ ...settingsToSave(base), syncAll: true }, { ...base, enabled: false }), "sync off there: nothing runs").to.deep.equal([]);
  });
});

describe("Sync tab actions: the OFF button (turnOff) sends { enabled: false } alone, at once", () => {
  type After = { hasEdits: boolean; abandoned: boolean; failedSave: boolean };
  const NOTHING: After = { hasEdits: false, abandoned: false, failedSave: false };

  /** sendSyncOff against a fake `live.mutateAsync` that answers `answered` (or throws it). */
  function off(opts: { answered: WingSyncConfig | Error; saving?: Promise<WingSyncConfig | null> | null; after?: After; shown?: WingSyncConfig }) {
    const sent: unknown[] = [];
    let afterCalls = 0;
    const result = sendSyncOff({
      send: async (request) => {
        sent.push(request);
        if (opts.answered instanceof Error) {
          throw opts.answered;
        }
        return { config: opts.answered };
      },
      shown: opts.shown ?? ON,
      saving: opts.saving ?? null,
      after: () => {
        afterCalls++;
        return opts.after ?? NOTHING;
      },
    });
    return { result, sent, afterCalls: () => afterCalls };
  }

  it("sends SYNC_OFF_REQUEST, the object itself: { enabled: false } alone with confirm: true, never a copy of the page's settings", async () => {
    const { result, sent } = off({ answered: OFF });
    expect(await result).to.deep.equal({ ok: true, notice: "Live sync is off." });
    expect(sent).to.have.length(1);
    expect(sent[0]).to.equal(SYNC_OFF_REQUEST);
    expect(sent[0]).to.deep.equal({ config: { enabled: false }, confirm: true });
  });

  it("does not wait for the page's save in flight: the OFF is sent before that save is answered", async () => {
    const save = deferred<WingSyncConfig | null>();
    const { result, sent, afterCalls } = off({ answered: OFF, saving: save.promise });
    await settle();
    expect(sent).to.deep.equal([SYNC_OFF_REQUEST]); // sent while the save is still in flight
    expect(afterCalls()).to.equal(0); // the notice waits for the save
    save.resolve(OFF);
    expect(await result).to.deep.equal({ ok: true, notice: "Live sync is off. Your changes were saved." });
    expect(afterCalls()).to.equal(1);
  });

  it("the save's fate decides the notice: gave up for the OFF, failed, or saved nothing", async () => {
    const abandoned = off({ answered: OFF, saving: Promise.resolve(null), after: { ...NOTHING, abandoned: true } });
    expect(await abandoned.result).to.deep.equal({ ok: true, notice: "Your edits were not saved: live sync was turned off." });
    const failed = off({ answered: OFF, saving: Promise.resolve(null), after: { ...NOTHING, hasEdits: true, failedSave: true } });
    expect(await failed.result).to.deep.equal({ ok: true, notice: "Live sync is off. Your edits were not saved." });
    const declined = off({ answered: OFF, saving: Promise.resolve(null), after: { ...NOTHING, hasEdits: true } });
    expect(await declined.result).to.deep.equal({ ok: true, notice: "Live sync is off." });
  });

  it("a save that rejects is read as nothing saved (no unhandled rejection)", async () => {
    const save = deferred<WingSyncConfig | null>();
    const { result } = off({ answered: OFF, saving: save.promise, after: { ...NOTHING, failedSave: true } });
    save.reject(new Error("boom"));
    expect(await result).to.deep.equal({ ok: true, notice: "Live sync is off. Your edits were not saved." });
  });

  it("answered with other settings than shown: says so, with or without edits on screen", async () => {
    const changed = { ...OFF, peerHost: "10.0.0.9" };
    const withEdits = off({ answered: changed, after: { ...NOTHING, hasEdits: true } });
    expect((await withEdits.result).notice).to.equal(
      "Live sync is off. The server kept its own settings. Your screen still shows your unsaved edits; Discard shows the server's version.",
    );
    const without = off({ answered: changed });
    expect((await without.result).notice).to.equal("Live sync is off. Its settings were changed elsewhere meanwhile: the screen shows them now.");
  });

  it("the OFF failing: not ok, no notice (the error is in the bar), and the save is not waited for", async () => {
    const save = deferred<WingSyncConfig | null>(); // never settled
    const { result, afterCalls } = off({ answered: new Error("disk full"), saving: save.promise });
    expect(await result).to.deep.equal({ ok: false, notice: null });
    expect(afterCalls()).to.equal(0);
  });
});

describe("Sync tab actions: what the ON and a failed OFF say", () => {
  it("onOutcomeNotice: 'Live sync is on.' only when the server answered it on", () => {
    expect(onOutcomeNotice(ON)).to.equal("Live sync is on.");
    expect(onOutcomeNotice(OFF)).to.equal(
      "Live sync is still off: it was turned off elsewhere just before this ON was saved. Turn it on again if you still want it.",
    );
  });

  it("offFailedLead: from the error alone: the server's code says the OFF is in force but not saved; any other failure may have left sync on", () => {
    const notSaved = new ApiError("Sync is off, but the OFF could not be saved (disk full): …", 500, null, errorCode({ error: "…", code: "sync_off_not_saved" }));
    expect(notSaved.code).to.equal("sync_off_not_saved");
    expect(offFailedLead(notSaved)).to.equal("Live sync is off, but turning it off was not saved.");
    for (const other of [
      new ApiError("disk full", 500),
      new ApiError("Unauthorized", 401),
      new ApiError("socket closed", 0),
      new ApiError("refused", 500, null, "another_code"),
      new TypeError("Failed to fetch"),
    ]) {
      expect(offFailedLead(other), String(other)).to.equal("Live sync may still be on: it could not be turned off.");
    }
  });

  it("apiFetch: a failed answer's `code` reaches the ApiError it throws (client.ts), which offFailedLead reads", async () => {
    // client.ts reads `location`, a DOM global the server's typecheck (which covers these tests) has
    // not: imported at run time, by a specifier it does not follow, with offFailedLead from the same
    // module graph (a dynamic import loads its own ApiError class, apart from this file's imports).
    const [clientModule, actionsModule]: string[] = ["../../web/src/api/client.js", "../../web/src/pages/sync-actions.js"];
    const client = (await import(clientModule)) as { apiFetch: (path: string) => Promise<unknown>; ApiError: typeof ApiError };
    const actions = (await import(actionsModule)) as { offFailedLead: typeof offFailedLead };
    const realFetch = globalThis.fetch;
    const answer = (body: unknown): Response => new Response(JSON.stringify(body), { status: 500, headers: { "Content-Type": "application/json" } });
    try {
      globalThis.fetch = async () => answer({ error: "Sync is off, but the OFF could not be saved (disk full).", code: "sync_off_not_saved" });
      const notSaved = await client.apiFetch("/test-only").then(() => null, (err: unknown) => err);
      expect(notSaved, String(notSaved)).to.be.instanceOf(client.ApiError);
      expect([(notSaved as ApiError).status, (notSaved as ApiError).code]).to.deep.equal([500, "sync_off_not_saved"]);
      expect(actions.offFailedLead(notSaved)).to.equal("Live sync is off, but turning it off was not saved.");
      globalThis.fetch = async () => answer({ error: "disk full" });
      const other = await client.apiFetch("/test-only").then(() => null, (err: unknown) => err);
      expect((other as ApiError).code).to.equal(null);
      // An OSC timeout is told by its code, not by its words.
      const answered = async (body: unknown): Promise<string> => {
        globalThis.fetch = async () => answer(body);
        return client.apiFetch("/test-only").then(() => "no error", (err: Error) => err.message);
      };
      expect(await answered({ error: "in other words", code: "osc_timeout" })).to.equal("The console did not answer in time.");
      expect(await answered({ error: "WingTimeoutError: console B did not answer" })).to.equal("console B did not answer");
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("errorCode: the body's `code` when it is a string, null otherwise", () => {
    expect(errorCode({ error: "x", code: "sync_off_not_saved" })).to.equal("sync_off_not_saved");
    for (const body of [{ error: "x" }, { error: "x", code: 5 }, null, "text", undefined]) {
      expect(errorCode(body), JSON.stringify(body)).to.equal(null);
    }
    expect(new ApiError("x", 500).code).to.equal(null);
  });
});

describe("Sync tab actions: what the ON is made over (turnOn)", () => {
  it("as the page last read the settings: not read again", async () => {
    let reads = 0;
    const base = await onBase({ latest: () => ON, afterFailedOff: false, refresh: async () => (reads++, OFF) });
    expect([base, reads]).to.deep.equal([ON, 0]);
  });

  it("after an OFF that failed: read again first, so that an OFF in force but not saved makes the ON ask its question", async () => {
    let reads = 0;
    const base = await onBase({ latest: () => ON, afterFailedOff: true, refresh: async () => (reads++, OFF) });
    expect([base, reads]).to.deep.equal([OFF, 1]);
  });

  it("after an OFF that failed, the settings not read again: taken as off (the ON asks), the rest as last read", async () => {
    const base = await onBase({ latest: () => ({ ...ON, syncAll: true }), afterFailedOff: true, refresh: async () => null });
    expect(base).to.deep.equal({ ...ON, syncAll: true, enabled: false });
  });
});

describe("riskShowModeNote (the sync risk dialog in show mode)", () => {
  it("says show mode is on and that the dialog's button is the confirmation, as Sync now does", () => {
    expect(riskShowModeNote(true, "Save changes")).to.equal(
      "Show mode is on. \u201cSave changes\u201d is your confirmation: the change applies live, during the show.",
    );
    expect(riskShowModeNote(true, "Turn live sync on")).to.include("\u201cTurn live sync on\u201d is your confirmation");
  });

  it("says nothing while show mode is off", () => {
    expect(riskShowModeNote(false, "Save changes")).to.equal(null);
  });
});
