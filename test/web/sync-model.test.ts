import type { ConsoleFailure } from "../../shared/console-failure.js";
import { expect } from "chai";
import type { WingSyncConfig, WingSyncStripStatus } from "../../shared/sync-dto.js";
import {
  configIssueText,
  offKeptServerSettings,
  SYNC_OFF_REQUEST,
  pausedKeysLine,
  pausedKeysParts,
  differPhrase,
  sameAsConfigIssue,
  skippedOffNote,
  repeatedSuffix,
  resyncHint,
  consoleBlockReason,
  consoleLinkText,
  stillRejectedText,
  secondsLeft,
  activeStripCount,
  addStrip,
  applyDirection,
  compareHeadline,
  compareTotals,
  directionArrow,
  edgeArrow,
  formatDiffValue,
  formatClock,
  friendlyError,
  isStripOff,
  reportSummary,
  syncSelectedLabel,
  syncableSelection,
  humaniseSyncText,
  lastErrorMessage,
  statusNeedsResync,
  syncProblems,
  parseOptionalIndex,
  parseWhole,
  pruneSelection,
  masterFlipLines,
  riskySyncChanges,
  showNum,
  removeStrips,
  syncBadge,
  toggleScope,
  updateStrip,
  validateSyncConfig,
  effectiveStrips,
} from "../../web/src/pages/sync-model.js";
import { WingSyncConfigSchema } from "../../src/plugins/wing/wing-config.js";
import { listSyncedStrips } from "../../src/plugins/wing/wing-sync.js";

const CONFIG: WingSyncConfig = {
  enabled: true,
  peerHost: "192.168.1.51",
  peerOscPort: 2223,
  master: "A",
  direction: "toSlave",
  scopes: ["eq", "dyn", "gate", "filters"],
  syncAll: false,
  strips: [],
};

function listedConfig(): WingSyncConfig {
  return {
    ...CONFIG,
    strips: [
      { kind: "ch", a: 1, direction: "inherit", scopes: "inherit" },
      { kind: "aux", a: 2, direction: "inherit", scopes: "inherit" },
    ],
  };
}

describe("Sync tab model", () => {
  it("names directions after the master", () => {
    expect(directionArrow("toSlave", "A")).to.equal("A → B");
    expect(directionArrow("toSlave", "B")).to.equal("B → A");
    expect(directionArrow("toMaster", "A")).to.equal("B → A");
    expect(directionArrow("both", "B")).to.equal("B ⇄ A");
    expect(directionArrow("off", "A")).to.equal("off");
  });

  it("draws a row's arrow in terms of A and B, falling back to the global direction", () => {
    expect(edgeArrow("toSlave", "A", "both")).to.equal("→");
    expect(edgeArrow("toSlave", "B", "both")).to.equal("←");
    expect(edgeArrow("toMaster", "A", "toSlave")).to.equal("←");
    expect(edgeArrow("inherit", "A", "both")).to.equal("⇄");
    expect(edgeArrow("off", "A", "both")).to.equal("·");
  });

  it("toggles scopes in a stable order", () => {
    expect(toggleScope(["gate", "eq"], "dyn")).to.deep.equal(["eq", "dyn", "gate"]);
    expect(toggleScope(["eq", "dyn"], "eq")).to.deep.equal(["dyn"]);
  });

  it("adds, edits and removes strips without touching others", () => {
    let config = addStrip(CONFIG, "ch", 3);
    config = addStrip(config, "aux", 2);
    expect(addStrip(config, "ch", 3)).to.equal(config); // already listed
    expect(addStrip(config, "ch", 41)).to.equal(config); // out of range
    expect(config.strips.map((s) => `${s.kind}${s.a}`)).to.deep.equal(["ch3", "aux2"]);
    config = updateStrip(config, "ch:3", { b: 7, direction: "both" });
    expect(config.strips[0]).to.include({ b: 7, direction: "both" });
    expect(config.strips[1].direction).to.equal("inherit");
    config = applyDirection(config, new Set(["aux:2"]), "off");
    expect(config.strips[1].direction).to.equal("off");
    config = removeStrips(config, new Set(["ch:3"]));
    expect(config.strips).to.have.length(1);
  });

  it("reports what the server would refuse", () => {
    expect(validateSyncConfig(CONFIG)).to.deep.equal([]);
    expect(validateSyncConfig({ ...CONFIG, peerHost: " " })[0]).to.match(/host is required/);
    expect(validateSyncConfig({ ...CONFIG, enabled: false, peerHost: "" })).to.deep.equal([]);
    expect(validateSyncConfig({ ...CONFIG, peerOscPort: 70000 })[0]).to.match(/port/);
    expect(validateSyncConfig({ ...CONFIG, peerOscPort: Number.NaN })[0]).to.match(/port/);
    const clash = addStrip(addStrip(CONFIG, "ch", 1), "ch", 2);
    const mapped = updateStrip(clash, "ch:2", { b: 1 });
    expect(validateSyncConfig(mapped).join(" ")).to.match(/two rows on Console B/);
    expect(validateSyncConfig(updateStrip(clash, "ch:1", { b: 9 }))).to.deep.equal([]);
    expect(validateSyncConfig(updateStrip(addStrip(CONFIG, "main", 1), "main:1", { b: 5 }))[0]).to.match(/1 to 4/);
  });

  const row = { kind: "ch", a: 1, direction: "inherit", scopes: "inherit" } as const;
  const stat = (extra: Partial<WingSyncStripStatus>): WingSyncStripStatus => ({
    kind: "ch", a: 1, b: 1, direction: "toSlave", edges: ["A->B"], scopes: ["eq"], origin: "strip", ...extra,
  });

  it("derives the in-sync badge", () => {
    expect(syncBadge({ ...row, direction: "off" }, stat({}), true).text).to.equal("Off");
    expect(syncBadge({ ...row, enabled: false }, stat({}), true).text).to.equal("Off");
    expect(syncBadge(row, stat({}), false).text).to.equal("");
    expect(syncBadge(row, undefined, true).text).to.equal("New");
    expect(syncBadge(row, stat({}), true).text).to.equal("");
    expect(syncBadge(row, stat({ inSync: 10, outOfSync: 0 }), true)).to.deep.equal({ tone: "ok", text: "In sync" });
    expect(syncBadge(row, stat({ inSync: 8, outOfSync: 2 }), true)).to.deep.equal({ tone: "warn", text: "2 values differ" });
    expect(syncBadge(row, stat({ error: "timeout" }), true).tone).to.equal("error");
  });

  it("totals a compare, skipping strips that were not compared", () => {
    expect(compareTotals([stat({ inSync: 8, outOfSync: 2 }), stat({ a: 2, inSync: 5, outOfSync: 0 }), stat({ a: 3, error: "x" })])).to.deep.equal({
      inSync: 13, outOfSync: 2, compared: 2,
    });
  });

  it("formats diff values", () => {
    expect(formatDiffValue(null)).to.equal("—");
    expect(formatDiffValue(-3.14159)).to.equal("-3.14");
    expect(formatDiffValue(4)).to.equal("4");
    expect(formatDiffValue("")).to.equal("(empty)");
  });

  it("applying a direction clears a row's disabled flag", () => {
    const off = { ...CONFIG, strips: [{ ...row, enabled: false as const }, { ...row, a: 2 }] };
    const next = applyDirection(off, new Set(["ch:1"]), "toSlave");
    expect(next.strips[0]).to.include({ direction: "toSlave" });
    expect(next.strips[0].enabled).to.equal(undefined);
    expect(next.strips[1]).to.equal(off.strips[1]);
  });

  it("prunes a selection to the rows that still exist", () => {
    const config = addStrip(CONFIG, "ch", 1);
    const kept = new Set(["ch:1"]);
    expect(pruneSelection(kept, config)).to.equal(kept);
    expect([...pruneSelection(new Set(["ch:1", "ch:9"]), config)]).to.deep.equal(["ch:1"]);
  });

  it("parses typed numbers strictly", () => {
    expect(parseWhole("12")).to.equal(12);
    expect(parseWhole(" 7 ")).to.equal(7);
    for (const bad of ["", "1e3", "-1", "1.5", "abc", "0x10"]) {
      expect(parseWhole(bad)).to.be.NaN;
    }
    expect(parseOptionalIndex("")).to.equal(undefined);
    expect(parseOptionalIndex("  ")).to.equal(undefined);
    expect(parseOptionalIndex("5")).to.equal(5);
    expect(parseOptionalIndex("x")).to.be.NaN;
    expect(showNum(Number.NaN)).to.equal("");
    expect(showNum(undefined)).to.equal("");
    expect(showNum(2223)).to.equal("2223");
  });

  it("counts active strips and words risky edits of a live sync", () => {
    const listed = { ...CONFIG, strips: [{ ...row, direction: "off" as const }, { ...row, a: 2 }, { ...row, kind: "bus" as const, a: 1 }] };
    expect(activeStripCount(listed)).to.equal(2);
    expect(activeStripCount({ ...listed, syncAll: true })).to.equal(40 + 8 - 1 + 1);
    expect(riskySyncChanges(CONFIG, CONFIG)).to.deep.equal([]);
    expect(riskySyncChanges(CONFIG, { ...CONFIG, enabled: false, master: "B" })).to.deep.equal([]);
    expect(riskySyncChanges(CONFIG, { ...CONFIG, direction: "both" })[0]).to.match(/A ⇄ B/);
    expect(riskySyncChanges(CONFIG, { ...CONFIG, syncAll: true })[0]).to.match(/Sync all turns on.*48 strips/);
    expect(riskySyncChanges(CONFIG, { ...CONFIG, scopes: ["eq", "dyn", "gate", "filters", "name"] })[0]).to.match(/Default scopes: adds Name\./);
    expect(riskySyncChanges(CONFIG, { ...CONFIG, scopes: ["eq", "dyn", "gate", "filters", "preamp", "fader"] })[0]).to.equal("Default scopes: adds Preamp (gain and +48V), Fader: you will hear them.");
    // narrowing the default scopes follows less, so it is not flagged
    expect(riskySyncChanges(CONFIG, { ...CONFIG, scopes: ["eq"] })).to.deep.equal([]);
  });

  it("flags enabling sync, with the strips and edges it starts", () => {
    const lines = riskySyncChanges({ ...listedConfig(), enabled: false }, listedConfig());
    expect(lines).to.have.length(1);
    expect(lines[0]).to.match(/Live sync turns on: 2 strips.*A → B: 2 strips/);
  });

  it("flags a change of console B's host or port, only while sync stays on", () => {
    expect(riskySyncChanges(CONFIG, { ...CONFIG, peerHost: "10.0.0.2" })[0]).to.match(/192\.168\.1\.51 to 10\.0\.0\.2/);
    expect(riskySyncChanges(CONFIG, { ...CONFIG, peerOscPort: 9000 })[0]).to.match(/2223 to 9000/);
    expect(riskySyncChanges(CONFIG, { ...CONFIG, peerHost: "10.0.0.2", enabled: false })).to.deep.equal([]);
  });

  it("reads console B's host case-insensitively, as the server compares it: WING.local is wing.local", () => {
    const named = { ...CONFIG, peerHost: "wing.local" };
    expect(riskySyncChanges(named, { ...named, peerHost: "WING.local" })).to.deep.equal([]);
  });

  it("flags strips that start syncing, direction gains and audible scopes per strip", () => {
    const base = listedConfig();
    const added = addStrip(base, "bus", 3);
    expect(riskySyncChanges(base, added)).to.deep.equal(["Bus 3 starts syncing to Bus 3 (A → B)."]);
    const remap = updateStrip(base, "ch:1", { b: 7 });
    expect(riskySyncChanges(base, remap)[0]).to.match(/Channel 1 starts syncing to Channel 7/);
    const both = updateStrip(base, "ch:1", { direction: "both" });
    expect(riskySyncChanges(base, both)).to.deep.equal(["Channel 1 direction changes from A → B to A ⇄ B."]);
    // narrowing and switching a strip off are not risky
    expect(riskySyncChanges(both, updateStrip(both, "ch:1", { direction: "toSlave" }))).to.deep.equal([]);
    expect(riskySyncChanges(base, updateStrip(base, "ch:1", { direction: "off" }))).to.deep.equal([]);
    const fader = updateStrip(base, "ch:1", { scopes: ["eq", "fader", "preamp"] });
    expect(riskySyncChanges(base, fader)).to.deep.equal(["Channel 1 starts copying Fader, Preamp (gain and +48V)."]);
    // a non-audible scope on a strip is not risky
    expect(riskySyncChanges(base, updateStrip(base, "ch:1", { scopes: ["eq", "name"] }))).to.deep.equal([]);
  });

  it("describes a master flip from the effective edges before and after", () => {
    const base: WingSyncConfig = {
      ...CONFIG,
      strips: [
        { kind: "ch", a: 1, direction: "inherit", scopes: "inherit" },
        { kind: "ch", a: 2, direction: "both", scopes: "inherit" },
        { kind: "aux", a: 1, direction: "toMaster", scopes: "inherit" },
        { kind: "bus", a: 3, direction: "off", scopes: "inherit" },
      ],
    };
    const lines = masterFlipLines(base, { ...base, master: "B" });
    expect(lines[0]).to.equal("Console B becomes master (it was A).");
    // each strip counted once: "both" is not counted under each way
    expect(lines[1]).to.equal("Strips per direction stay the same: A → B: 1 strip, B → A: 1 strip, A ⇄ B: 1 strip.");
    // inherit (toSlave): A→B becomes B→A, toMaster: B→A becomes A→B; "both" and "off" do not reverse
    expect(lines[2]).to.equal("Reverses direction (2 strips): Channel 1, Aux 1.");
    expect(masterFlipLines(base, base)).to.deep.equal([]);
    // the confirm lists it
    expect(riskySyncChanges(base, { ...base, master: "B" })).to.deep.equal(lines);
  });

  it("names the strips a default direction change moves, each counted once", () => {
    const base: WingSyncConfig = {
      ...CONFIG,
      strips: [
        { kind: "ch", a: 1, direction: "inherit", scopes: "inherit" },
        { kind: "ch", a: 3, b: 5, direction: "both", scopes: "inherit" },
      ],
    };
    expect(riskySyncChanges(base, { ...base, direction: "both" })).to.deep.equal([
      "Default direction changes from A → B to A ⇄ B: 1 strip follows it (Channel 1). After saving: A ⇄ B: 2 strips.",
    ]);
    const own: WingSyncConfig = { ...base, strips: [{ kind: "ch", a: 3, b: 5, direction: "both", scopes: "inherit" }] };
    expect(riskySyncChanges(own, { ...own, direction: "toMaster" })).to.deep.equal([
      "Default direction changes from A → B to B → A: no strip follows it (each strip has its own direction).",
    ]);
  });

  it("counts implicit Sync all strips in a master flip and caps the list of names", () => {
    const all: WingSyncConfig = { ...CONFIG, syncAll: true };
    const lines = masterFlipLines(all, { ...all, master: "B" });
    expect(lines[1]).to.equal("Now: A → B: 48 strips. After saving: B → A: 48 strips.");
    expect(lines[2]).to.match(/^Reverses direction \(48 strips\): Channel 1, Channel 2, Channel 3, Channel 4, Channel 5, Channel 6 and 42 more\.$/);
  });

  it("says which audible scopes a change of the default scopes brings", () => {
    expect(riskySyncChanges(CONFIG, { ...CONFIG, scopes: ["eq", "fader"] })[0]).to.equal("Default scopes: adds Fader: you will hear it.");
  });

  it("reads the top-level needsResync first, then the peer's", () => {
    expect(statusNeedsResync({ peer: {} })).to.equal(false);
    expect(statusNeedsResync({ peer: { needsResync: true } })).to.equal(true);
    expect(statusNeedsResync({ needsResync: true, peer: {} })).to.equal(true);
    expect(statusNeedsResync({ needsResync: false, peer: { needsResync: true } })).to.equal(false);
  });

  it("humanises server wording: arrows in, API instructions out", () => {
    expect(humaniseSyncText("ch 3 gains B->A and fader (master A -> B)")).to.equal("ch 3 gains B → A and fader (master A → B)");
    expect(humaniseSyncText("Show mode is on. Confirm with the operator, then send it again with confirm: true.")).to.equal(
      "Show mode is on. Confirm with the operator.",
    );
  });

  it("humanises long whitespace in linear time (a host name is operator-typed text)", () => {
    for (const text of [`peer a${" ".repeat(100_000)}b`, `peer a${" ".repeat(100_000)}-> b`, ` ,${" ".repeat(100_000)}x`]) {
      const started = performance.now();
      humaniseSyncText(text);
      expect(performance.now() - started, "ms for 100k spaces (quadratic takes many seconds)").to.be.lessThan(1500);
    }
    expect(humaniseSyncText("a   ->   b,  and  then  send  it  again  with  confirm: true.")).to.equal("a → b.");
  });

  it("maps network errors to plain words and keeps the raw text", () => {
    expect(friendlyError("Failed to fetch")).to.deep.include({ raw: "Failed to fetch" });
    expect(friendlyError("Failed to fetch").text).to.match(/cannot reach the server/);
    // A console that could not be asked: by the failure's code, whatever the words.
    const unreachable = "The console cannot be reached on the network.";
    const said: [ConsoleFailure, string][] = [
      [{ code: "ENOTFOUND", host: "wing-b.local" }, "The address wing-b.local cannot be found. Check the host name."],
      [{ code: "EAI_AGAIN", host: null }, "The address cannot be found. Check the host name."],
      [{ code: "ECONNREFUSED" }, "The console refused the connection. Check the address and port."],
      [{ code: "ETIMEDOUT" }, unreachable],
      [{ code: "EHOSTUNREACH" }, unreachable],
      [{ code: "ENETUNREACH" }, unreachable],
      [{ code: "EACCES" }, "The console has an address this server may not send to (a broadcast address, a firewall). Check the address."],
      [{ code: "osc_timeout" }, "The console did not answer: check that it is on, and its address and OSC port."],
      // No words of the tab's own: the server's.
      [{ code: "ECONNRESET" }, "in other words"],
    ];
    for (const [failure, text] of said) {
      expect(friendlyError("in other words", failure).text, failure.code).to.equal(text);
      expect(lastErrorMessage("Last sync error at 12:00:01: in other words", failure), failure.code).to.equal(text);
    }
    expect(friendlyError("read ECONNRESET", { code: "ECONNREFUSED" }).raw).to.equal("read ECONNRESET");
    // Without a code the words are not guessed at.
    expect(friendlyError("connect ECONNREFUSED 10.0.0.2:2223").text).to.equal("connect ECONNREFUSED 10.0.0.2:2223");
    expect(friendlyError("Bulk-set timed out A->B")).to.deep.equal({ text: "Bulk-set timed out A → B", raw: null });
  });

  it("drops a repeated 'Last sync error' prefix", () => {
    expect(lastErrorMessage("Last sync error at 12:00:01: timed out")).to.equal("timed out");
    expect(lastErrorMessage("timed out")).to.equal("timed out");
  });

  it("names the field of each problem", () => {
    const bad = { ...CONFIG, peerHost: "", peerOscPort: 0, strips: [{ ...row, b: 99 }] };
    expect(syncProblems(bad).map((p) => p.field)).to.deep.equal(["port", "host", "b:ch:1"]);
  });

  it("sums a compare up in one line", () => {
    const st = (o: Partial<WingSyncStripStatus>): WingSyncStripStatus => ({ kind: "ch", a: 1, b: 1, direction: "toSlave", edges: ["A->B"], scopes: ["eq"], origin: "strip", ...o });
    expect(compareHeadline([st({ inSync: 5, outOfSync: 0 })])).to.equal("everything in sync");
    expect(compareHeadline([st({ inSync: 5, outOfSync: 1 })])).to.equal("1 value differs");
    expect(compareHeadline([st({ inSync: 5, outOfSync: 3 }), st({ a: 2, inSync: 1, outOfSync: 1 }), st({ a: 3, error: "x" })])).to.equal(
      "1 not read · 4 values differ",
    );
    // UI review: "everything in sync" of no strip at all, or of strips none of which could be read.
    expect(compareHeadline([])).to.equal("nothing to compare, no strip is set to sync");
    expect(compareHeadline([st({ error: "x" })])).to.equal("1 not read");
  });

  it("counts only the selected strips that actually sync", () => {
    const mk = (direction: "inherit" | "off" | "both", enabled?: boolean) => ({ direction, enabled });
    expect(isStripOff(mk("off"))).to.equal(true);
    expect(isStripOff(mk("inherit", false))).to.equal(true);
    expect(isStripOff(mk("both"))).to.equal(false);
    const r = syncableSelection([mk("both"), mk("off"), mk("inherit", false), mk("inherit")]);
    expect(r.syncable).to.have.length(2);
    expect(r.off).to.equal(2);
    expect(syncSelectedLabel(2, 0)).to.equal("Sync 2 selected…");
    expect(syncSelectedLabel(2, 4)).to.equal("Sync 2 selected…");
    expect(syncSelectedLabel(0, 3)).to.equal("Sync 0 selected…");
    expect(skippedOffNote(0)).to.equal("");
    expect(skippedOffNote(1)).to.equal("1 selected strip is off and skipped.");
    expect(skippedOffNote(6)).to.equal("6 selected strips are off and skipped.");
    expect(syncSelectedLabel(0, 0)).to.equal("Sync now…");
  });

  it("gives the preview one short line to announce", () => {
    const strip = (n: number) => ({ kind: "ch" as const, a: n, b: n, edge: "A->B" as const, scopes: [], status: "OK", changed: n < 3 ? [{ key: "k", current: 1, next: 2 }] : [] });
    const report = { dryRun: true, ok: true, totalChanged: 2, strips: [strip(1), strip(2), strip(3)] };
    expect(reportSummary(report as never, false)).to.equal("Would change 2 values on 2 strips");
    expect(reportSummary({ ...report, totalChanged: 1, strips: [strip(1)] } as never, true)).to.equal("Written 1 value on 1 strip");
  });

  it("writes the clock hour without a leading zero", () => {
    const at = new Date(2026, 0, 1, 9, 5, 3).getTime();
    // numeric hour: "9:05:03 AM" in en-US, never "09:05:03 AM"; other locales follow their own habit.
    expect(formatClock(at)).to.equal(new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" }));
    if (new Intl.DateTimeFormat().resolvedOptions().locale.startsWith("en-US")) {
      expect(formatClock(at)).to.match(/^9:05:03/u);
    }
  });
});

describe("sync status additions", () => {
  const now = Date.parse("2026-01-01T10:00:00Z");
  const until = (ms: number): string => new Date(now + ms).toISOString();

  it("resyncHint reads differently for the first time, after an outage and after a compare", () => {
    expect(resyncHint({ compared: false, differs: false, afterOutage: false })).to.equal("Consoles have not been compared yet: run Compare, then Sync now.");
    expect(resyncHint({ compared: false, differs: false, afterOutage: true })).to.match(/changed while disconnected/u);
    expect(resyncHint({ compared: true, differs: true, afterOutage: false })).to.equal("The compare found differences: use Sync now… to bring Console B back in step.");
    expect(resyncHint({ compared: true, differs: false, afterOutage: true })).to.match(/consoles match/u);
    expect(resyncHint({ compared: true, noStrip: true, differs: false, afterOutage: true })).to.equal("Nothing was compared: no strip is set to sync.");
  });

  it("resyncHint asks for Compare only while Compare can run: otherwise it only says what happened", () => {
    expect(resyncHint({ compared: false, differs: false, afterOutage: false, reason: "peer-outage", actionable: false })).to.equal("A console was unreachable.");
    expect(resyncHint({ compared: false, differs: false, afterOutage: true, actionable: false })).to.equal("A console changed while disconnected.");
    expect(resyncHint({ compared: true, differs: true, afterOutage: false, actionable: false })).to.equal("The compare found differences.");
    expect(resyncHint({ compared: true, differs: false, afterOutage: false, actionable: false })).to.equal("Compared: the consoles match.");
    expect(resyncHint({ compared: false, differs: false, afterOutage: false, reason: "peer-outage", actionable: true })).to.equal("A console was unreachable: run Compare, then Sync now.");
  });

  it("names the console that does not answer, in the connection line and in the reason the actions are off", () => {
    const echo = { pushesBack: false, silent: false, lastEchoLagMs: null, lastEchoBeforeAck: null, down: false };
    const status = (aDown: boolean, bDown: boolean, state: "connected" | "error" | "connecting" | "disabled" = "connected") => ({
      consoleAttached: true,
      peerAttached: true,
      consoles: { A: { ...echo, down: aDown }, B: { ...echo, down: bDown } },
      peer: { host: "10.0.0.2", port: 2223, state, lastActivityAt: null, error: null, failure: null, needsResync: false },
    });
    expect(consoleLinkText(status(false, false), "A")).to.equal("attached");
    expect(consoleLinkText(status(true, false), "A")).to.equal("not answering");
    expect(consoleLinkText(status(false, false, "error"), "B")).to.equal("not answering");
    expect(consoleLinkText({ ...status(true, false), consoleAttached: false }, "A")).to.equal("not attached");
    // Console B not heard yet: connecting (the pill's "Connecting…"), never "attached".
    expect(consoleLinkText(status(false, false), "B")).to.equal("connecting");
    expect(consoleLinkText({ ...status(false, false), peer: { ...status(false, false).peer, lastActivityAt: "2026-01-01T00:00:00Z" } }, "B")).to.equal("attached");
    expect(consoleBlockReason(status(true, false), "connected")).to.equal("Console A is not answering: wait for it before comparing or syncing.");
    expect(consoleBlockReason(status(false, true, "error"), "error")).to.equal("Console B is not answering: wait for it before comparing or syncing.");
    expect(consoleBlockReason(status(true, true, "error"), "error")).to.equal("Consoles A and B are not answering: wait for them before comparing or syncing.");
    expect(consoleBlockReason(status(false, false, "connecting"), "connecting")).to.equal("Console B is not connected (connecting): connect it before comparing or syncing.");
    expect(consoleBlockReason(status(false, false), "connected")).to.equal("");
  });

  it("resyncHint names the server's reason and falls back to the generic copy without one", () => {
    const base = { compared: false, differs: false, afterOutage: false } as const;
    const copy: Record<string, string> = {
      "not-compared": "Consoles have not been compared yet: run Compare, then Sync now.",
      "peer-outage": "A console was unreachable: run Compare, then Sync now.",
      "write-failed": "A write to a console failed: run Compare, then Sync now.",
      conflict: "Both consoles changed the same control at once: run Compare, then Sync now.",
      "paused-key": "A control was paused after a loop was detected: run Compare, then Sync now.",
      "console-replaced": "A console was replaced: run Compare, then Sync now.",
    };
    for (const [reason, text] of Object.entries(copy)) {
      expect(resyncHint({ ...base, reason: reason as never })).to.equal(text);
    }
    expect(resyncHint({ ...base, afterOutage: true, reason: null })).to.match(/changed while disconnected/u);
    expect(resyncHint({ ...base, afterOutage: true })).to.match(/changed while disconnected/u);
    // A compare's own result still wins over the reason.
    expect(resyncHint({ compared: true, differs: true, afterOutage: false, reason: "conflict" })).to.match(/found differences/u);
    expect(resyncHint({ compared: true, differs: false, afterOutage: false, reason: "conflict" })).to.match(/consoles match/u);
  });

  it("stillRejectedText says the save did not clear the server's rejection", () => {
    expect(stillRejectedText("peerHost is empty")).to.match(/^Saved, but the server still rejects these settings: /u);
  });

  it("configIssueText is null when empty, else the sentence with the reason", () => {
    expect(configIssueText(null)).to.equal(null);
    expect(configIssueText("  ")).to.equal(null);
    expect(configIssueText("scopes: empty list")).to.equal("Saved sync settings were invalid and were disabled: scopes: empty list");
  });

  it("secondsLeft rounds up and never goes negative", () => {
    expect(secondsLeft(until(2100), now)).to.equal(3);
    expect(secondsLeft(until(-500), now)).to.equal(0);
    expect(secondsLeft("nope", now)).to.equal(0);
  });

  it("pausedKeysLine is one line, with 'N more', and drops expired keys", () => {
    expect(pausedKeysLine([], now)).to.equal(null);
    expect(pausedKeysLine([{ strip: "ch 1", key: "eq.1g", until: until(-1) }], now)).to.equal(null);
    expect(pausedKeysLine([{ strip: "ch 1", key: "eq.1g", until: until(2500) }], now)).to.equal("Paused 3 s: ch 1 eq.1g (loop detected)");
    expect(
      pausedKeysLine(
        [
          { strip: "ch 1", key: "eq.1g", until: until(2000) },
          { strip: "ch 2", key: "eq.1f", until: until(1000) },
          { strip: "ch 3", key: "name", until: until(-5) },
        ],
        now,
      ),
    ).to.equal("Paused 2 s: ch 1 eq.1g + 1 more (loop detected)");
  });

  it("repeatedSuffix shows ×N only above one", () => {
    expect(repeatedSuffix(undefined)).to.equal("");
    expect(repeatedSuffix(1)).to.equal("");
    expect(repeatedSuffix(12)).to.equal("12 times");
  });

  it("differPhrase agrees with the count", () => {
    expect(differPhrase(1)).to.equal("1 value differs");
    expect(differPhrase(4)).to.equal("4 values differ");
    expect(differPhrase(1, "strip")).to.equal("1 strip differs");
    expect(differPhrase(2, "value")).to.equal("2 values differ");
  });

  it("pausedKeysParts keeps the seconds out of the announced label", () => {
    const a = pausedKeysParts([{ strip: "ch 1", key: "eq.1g", until: until(9000) }, { strip: "ch 2", key: "fdr", until: until(4000) }], now);
    const b = pausedKeysParts([{ strip: "ch 1", key: "eq.1g", until: until(9000) }, { strip: "ch 2", key: "fdr", until: until(4000) }], now + 3000);
    expect(a?.label).to.equal("Paused: ch 1 eq.1g + 1 more (loop detected)");
    expect(a?.label).to.equal(b?.label);
    expect(a?.secs).to.equal(9);
    expect(b?.secs).to.equal(6);
    expect(pausedKeysParts([], now)).to.equal(null);
  });

  it("sameAsConfigIssue matches the issue repeated as the last error", () => {
    expect(sameAsConfigIssue("strip ch 41 is missing", "Saved sync settings were invalid: strip ch 41 is missing.")).to.equal(true);
    expect(sameAsConfigIssue("strip ch 41 is missing", "Timed out")).to.equal(false);
    expect(sameAsConfigIssue(null, "")).to.equal(false);
  });

  it("offKeptServerSettings spots an OFF answered with other settings", () => {
    const a = { enabled: true, peerHost: "10.0.0.2", peerOscPort: 2223, master: "A", direction: "toSlave", scopes: ["eq"], syncAll: false, strips: [] } as WingSyncConfig;
    expect(offKeptServerSettings(a, { ...a, enabled: false })).to.equal(false);
    expect(offKeptServerSettings(a, { ...a, enabled: false, peerHost: "10.0.0.3" })).to.equal(true);
  });

  it("the OFF button sends { enabled: false } alone (confirmed), never a copy of the page's settings", () => {
    expect(SYNC_OFF_REQUEST).to.deep.equal({ config: { enabled: false }, confirm: true });
  });
});

describe("Sync tab model: effectiveStrips matches the server", () => {
  it("leaves out a Sync all strip whose index on B an entry already feeds (ch 3 -> 5: 47 strips, not 48)", () => {
    const config: WingSyncConfig = { ...CONFIG, syncAll: true, strips: [{ kind: "ch", a: 3, b: 5, direction: "inherit", scopes: "inherit" }] };
    const strips = effectiveStrips(config);
    expect(strips).to.have.length(47);
    expect(strips.filter((s) => s.kind === "ch" && s.b === 5).map((s) => s.a)).to.deep.equal([3]);
    expect(activeStripCount(config)).to.equal(listSyncedStrips(WingSyncConfigSchema.parse(config)).length);
  });

  it("agrees with listSyncedStrips on random configs (strips, b, edges and scopes)", () => {
    let seed = 12345;
    const rand = (n: number) => {
      // mulberry32: a seeded generator whose low bits are not periodic, unlike a plain LCG.
      /* eslint-disable no-bitwise */
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), seed | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
      /* eslint-enable no-bitwise */
    };
    const pick = <T>(values: readonly T[]): T => values[rand(values.length)] as T;
    const kinds = ["ch", "aux", "bus", "main", "mtx"] as const;
    const counts = { ch: 40, aux: 8, bus: 16, main: 4, mtx: 8 };
    const directions = ["inherit", "toSlave", "toMaster", "both", "off"] as const;
    let compared = 0;
    for (let round = 0; round < 400; round++) {
      const strips: WingSyncConfig["strips"] = [];
      for (let i = rand(6); i > 0; i--) {
        const kind = pick(kinds);
        const a = 1 + rand(Math.min(counts[kind], 6));
        const strip: WingSyncConfig["strips"][number] = { kind, a, direction: pick(directions), scopes: rand(2) ? "inherit" : [pick(["eq", "fader", "mute"] as const)] };
        if (rand(2)) {
          strip.b = 1 + rand(Math.min(counts[kind], 6));
        }
        if (rand(4) === 0) {
          strip.enabled = rand(2) === 0;
        }
        strips.push(strip);
      }
      const candidate = { ...CONFIG, master: pick(["A", "B"] as const), direction: pick(["toSlave", "toMaster", "both"] as const), syncAll: rand(2) === 0, strips };
      const parsed = WingSyncConfigSchema.safeParse(candidate);
      if (!parsed.success) {
        continue;
      }
      compared++;
      const norm = (s: { kind: string; a: number; b: number; edges: readonly string[]; scopes: readonly string[] }) =>
        `${s.kind}:${s.a}->${s.b} [${[...s.edges].sort().join(",")}] (${[...s.scopes].join(",")})`;
      const server = listSyncedStrips(parsed.data).map(norm).sort();
      const web = effectiveStrips(candidate).map(norm).sort();
      expect(web, JSON.stringify(candidate)).to.deep.equal(server);
    }
    expect(compared).to.be.greaterThan(100);
  });
});
