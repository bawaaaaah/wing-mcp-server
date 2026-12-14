import { expect } from "chai";
import type { WingSyncConfig } from "../../web/src/api/sync-types.js";
import { offFailedLead, onOutcomeNotice, sameSettings, saveOutcome, sendSyncOff, settingsToSave } from "../../web/src/pages/sync-actions.js";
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
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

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

  // saveOutcome(sent, base, answered): `base` is the server's copy the Save was made over.
  it("saveOutcome: answered as sent -> 'Saved.', the edits dropped", () => {
    expect(saveOutcome(settingsToSave(ON), ON, ON)).to.deep.equal({ notice: "Saved.", keepEdits: false });
    expect(saveOutcome(settingsToSave(OFF), OFF, OFF)).to.deep.equal({ notice: "Saved.", keepEdits: false });
    const edited = { ...ON, peerHost: "10.0.0.3", syncAll: true };
    expect(saveOutcome(settingsToSave(edited), ON, edited)).to.deep.equal({ notice: "Saved.", keepEdits: false });
  });

  it("saveOutcome: sync turned off or on elsewhere meanwhile is said (the Save itself never switches it)", () => {
    expect(saveOutcome(settingsToSave(ON), ON, OFF)).to.deep.equal({ notice: "Saved. Live sync was turned off meanwhile: it is off.", keepEdits: false });
    expect(saveOutcome(settingsToSave(OFF), OFF, ON)).to.deep.equal({ notice: "Saved. Live sync was turned on meanwhile: it is on.", keepEdits: false });
  });

  it("saveOutcome: a field the Save changed is the server's as it saved it (a host trimmed, unbracketed): 'Saved.', the edits dropped", () => {
    // A trailing space typed: saved trimmed.
    expect(saveOutcome(settingsToSave({ ...ON, peerHost: "10.0.0.3 " }), ON, { ...ON, peerHost: "10.0.0.3" })).to.deep.equal({ notice: "Saved.", keepEdits: false });
    // Brackets typed around an IPv6 host saved before IPv6 was refused (a saved one is kept): saved without them.
    const v6: WingSyncConfig = { ...ON, peerHost: "fe80::1" };
    expect(saveOutcome(settingsToSave({ ...v6, peerHost: "[fe80::1]" }), v6, v6)).to.deep.equal({ notice: "Saved.", keepEdits: false });
  });

  it("saveOutcome: lists whose order means nothing (scopes, strips) compare as sets", () => {
    const two: WingSyncConfig = { ...ON, strips: [...ON.strips, { kind: "ch", a: 2, direction: "inherit", scopes: ["mute", "fader"] }] };
    const reordered: WingSyncConfig = { ...two, scopes: ["dyn", "eq"], strips: [{ kind: "ch", a: 2, direction: "inherit", scopes: ["fader", "mute"] }, two.strips[0]!] };
    // Reordered by the page: no change, nothing landed meanwhile.
    expect(saveOutcome(settingsToSave(reordered), two, two)).to.deep.equal({ notice: "Saved.", keepEdits: false });
    // Left as they were, answered in another order: the same settings.
    expect(saveOutcome(settingsToSave(two), two, reordered)).to.deep.equal({ notice: "Saved.", keepEdits: false });
  });

  it("saveOutcome: a field the Save left as it was, answered otherwise (another change landed first) -> the edits stay, the field named", () => {
    const sent = settingsToSave({ ...ON, peerHost: "10.0.0.3" }); // the Save changed the host only
    const outcome = saveOutcome(sent, ON, { ...ON, peerHost: "10.0.0.3", scopes: ["eq"], syncAll: true });
    expect(outcome).to.deep.equal({
      notice:
        "Saved, but another change landed first (default scopes, sync all channels and aux): the server's settings differ from your screen, which still shows your edits (Discard shows the server's).",
      keepEdits: true,
    });
    const andOff = saveOutcome(settingsToSave(ON), ON, { ...OFF, peerHost: "10.0.0.9" });
    expect(andOff.keepEdits).to.equal(true);
    expect(andOff.notice).to.match(/^Saved, but another change landed first \(console B's host\): .* Live sync was turned off meanwhile: it is off\.$/);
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
        if (opts.answered instanceof Error) throw opts.answered;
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

  it("offFailedLead: a failed OFF may have left sync off, in force but not saved", () => {
    expect(offFailedLead(false, "disk full")).to.equal("Live sync is off, but turning it off was not saved.");
    expect(offFailedLead(true, "disk full")).to.equal("Live sync is off, but turning it off was not saved.");
    expect(offFailedLead(true, null)).to.equal("Live sync is still on: it could not be turned off.");
    expect(offFailedLead(false, null)).to.equal("Live sync is off.");
  });
});
