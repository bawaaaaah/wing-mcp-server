import { expect } from "chai";
import {
  affectedClients,
  clearSafesTitle,
  cleanDetail,
  consoleState,
  afterProfileDeleted,
  disconnectQuestion,
  disconnectingChangeOf,
  disconnectText,
  droppedApps,
  mayDisconnect,
  friendlyError,
  nativeErrorText,
  safesText,
  unreachableNote,
  routingProblems,
  routingProblemText,
  shortRouteError,
  consoleNotice,
  tidyWarning,
  tableLabel,
  twoTables,
} from "../../web/src/pages/bridge-tables.js";

function side(host: string, oscReachable: "reachable" | "unreachable" | "unknown" = "unknown") {
  return { configured: host !== "", host, oscReachable };
}

const profile = (console: "A" | "B") => ({ id: "p", console });

describe("bridge tables (two consoles)", () => {
  it("names each table with its console's host, and says when B is not set", () => {
    const status = { consoles: { A: side("10.0.0.1"), B: side("") } };
    expect(tableLabel(status, "A")).to.equal("Console\u00a0A\u00a0·\u00a010.0.0.1");
    expect(tableLabel(status, "B")).to.equal("Console\u00a0B\u00a0· not set — Sync tab");
    expect(tableLabel({ consoles: { A: side("10.0.0.1"), B: side("10.0.0.2") } }, "B")).to.equal("Console\u00a0B\u00a0·\u00a010.0.0.2");
    expect(tableLabel({ consoles: { A: side(""), B: side("") } }, "A")).to.equal("Console\u00a0A\u00a0· no console host");
  });

  it("shows two tables only once B is set or something is routed to it", () => {
    const consoles = { A: side("10.0.0.1"), B: side("") };
    expect(twoTables({ consoles, defaultConsole: "A", profiles: [profile("A")] })).to.equal(false);
    expect(twoTables({ consoles, defaultConsole: "B", profiles: [] })).to.equal(true);
    expect(twoTables({ consoles, defaultConsole: "A", profiles: [profile("B")] })).to.equal(true);
    expect(twoTables({ consoles: { ...consoles, B: side("10.0.0.2") }, defaultConsole: "A", profiles: [] })).to.equal(true);
  });

  const native = (upstream: "connected" | "connecting" | "disconnected", extra: { sessions?: number; lastError?: string | null } = {}) => ({
    upstream,
    sessions: extra.sessions ?? 0,
    lastError: extra.lastError ?? null,
    map: { nodes: 12 },
  });

  it("states each console: not set, reachable, connecting, unreachable, idle (not 'disconnected')", () => {
    const mk = (b: Record<string, unknown>) => ({ consoles: { A: { ...side("10.0.0.1"), native: native("connected") }, B: { ...side("10.0.0.2"), ...b } } }) as never;
    expect(consoleState(mk({ configured: false, host: "" }), "B").kind).to.equal("unset");
    expect(consoleState(mk({}), "A")).to.include({ kind: "reachable", text: "Reachable" });
    expect(consoleState(mk({ native: native("connecting") }), "B").kind).to.equal("connecting");
    expect(consoleState(mk({ native: native("connecting", { lastError: "ETIMEDOUT" }) }), "B")).to.include({ kind: "unreachable", detail: "did not answer (timed out)" });
    // A connected link wins over a stale lastError.
    expect(consoleState(mk({ native: native("connected", { lastError: "ETIMEDOUT" }) }), "B")).to.include({ kind: "reachable", text: "Reachable" });
    const idle = consoleState(mk({ native: native("disconnected") }), "B");
    expect(idle.kind).to.equal("idle");
    expect(idle.text).to.equal("Idle");
  });

  it("states a console with no native app by whether it answers the server's OSC client", () => {
    const mk = (oscReachable: "reachable" | "unreachable" | "unknown", extra: Record<string, unknown> = {}) =>
      ({ consoles: { A: side("10.0.0.1", "reachable"), B: { ...side("10.0.0.2", oscReachable), ...extra } } }) as never;
    expect(consoleState(mk("unreachable"), "B")).to.deep.equal({ kind: "unreachable", text: "Unreachable", detail: "no answer to OSC", refuses: false });
    expect(consoleState(mk("unreachable", { native: native("disconnected") }), "B").kind).to.equal("unreachable");
    expect(consoleState(mk("reachable"), "B")).to.deep.equal({ kind: "reachable", text: "Reachable", detail: "no native app connected" });
    expect(consoleState(mk("unknown"), "B").kind).to.equal("idle");
    // A live native link wins, as before.
    expect(consoleState(mk("unreachable", { native: native("connected") }), "B").kind).to.equal("reachable");
    // The routing banner and the confirmations read the same state.
    const routed = { ...(mk("unreachable") as object), defaultConsole: "B" as const, profiles: [] };
    expect(routingProblems(routed as never)).to.deep.equal([{ console: "B", kind: "unreachable", profiles: [], isDefault: true, detail: "no answer to OSC", refuses: false }]);
    // Silent on OSC only: nobody is refused for that (OSC apps are let in), so the page does not say so.
    expect(routingProblemText(routingProblems(routed as never)[0]!)).to.equal(
      "Console B is not answering OSC. Routed to it: every device no profile matches. Apps on OSC are let in but get no answer until it does.",
    );
    expect(unreachableNote(mk("unreachable"), "B", 1)).to.equal("Console B is not answering now (no answer to OSC): this app gets no answer from it until it does (it is not refused).");
  });

  it("shows both faults when the native link fails and OSC does not answer: the native one first (it refuses the tablets)", () => {
    const mk = (oscReachable: "reachable" | "unreachable" | "unknown", extra: Record<string, unknown> = {}) =>
      ({ consoles: { A: side("10.0.0.1", "reachable"), B: { ...side("10.0.0.2", oscReachable), ...extra } } }) as never;
    // Native link failing and no OSC answer: both said, the native error as the state's detail.
    expect(consoleState(mk("unreachable", { native: native("connecting", { lastError: "ECONNREFUSED" }) }), "B")).to.deep.equal({
      kind: "unreachable",
      text: "Unreachable",
      detail: "refused the connection",
      also: "no answer to OSC either",
      refuses: true,
    });
    // Native link up, OSC silent: reachable for the tablets, the OSC fault still said.
    expect(consoleState(mk("unreachable", { native: native("connected") }), "B")).to.deep.equal({
      kind: "reachable",
      text: "Reachable",
      detail: "12 nodes mapped",
      also: "no answer to OSC",
    });
    // Link up but its node map failed: the count of an old or partial map is not shown as mapped.
    const failedMap = { ...native("connected"), map: { nodes: 72, state: "error" as const } };
    expect(consoleState(mk("reachable", { native: failedMap }), "B")).to.deep.equal({ kind: "reachable", text: "Reachable", detail: "node map failed" });
    const walking = { ...native("connected"), map: { nodes: 0, state: "walking" as const } };
    expect(consoleState(mk("reachable", { native: walking }), "B").detail).to.equal("mapping nodes…");
    // One fault only: nothing else said.
    expect(consoleState(mk("reachable", { native: native("connecting", { lastError: "ECONNREFUSED" }) }), "B")).to.not.have.property("also");
    expect(consoleState(mk("unknown", { native: native("connected") }), "B")).to.not.have.property("also");
    expect(consoleState(mk("unreachable"), "B")).to.not.have.property("also");
    // The routing banner keeps reading the primary state.
    const routed = { ...(mk("unreachable", { native: native("connected") }) as object), defaultConsole: "B" as const, profiles: [] };
    expect(routingProblems(routed as never)).to.deep.equal([]);
  });

  it("says a native link's failure by its code; an older server's, sent with none, by what its message starts with", () => {
    const said: [string, Parameters<typeof nativeErrorText>[1], string][] = [
      ["cannot reach console B: connect ECONNREFUSED 10.0.0.2:2222", { code: "ECONNREFUSED" }, "refused the connection (10.0.0.2:2222)"],
      ["connect ETIMEDOUT 10.0.0.2:2222", { code: "ETIMEDOUT" }, "did not answer (timed out) (10.0.0.2:2222)"],
      ["connect EHOSTUNREACH 10.0.0.2:2222 - Local (10.0.0.9:0)", { code: "EHOSTUNREACH" }, "cannot be reached (no route to it) (10.0.0.2:2222 - Local (10.0.0.9:0))"],
      ["read ECONNRESET", { code: "ECONNRESET" }, "closed the connection"],
      ["cannot reach console A: getaddrinfo ENOTFOUND desk.local", { code: "ENOTFOUND", host: "desk.local" }, "address not found (desk.local)"],
      // A code the page has no words for, or another way of saying one: as the server says it.
      ["write EPIPE", { code: "EPIPE" }, "write EPIPE"],
      ["write ECONNRESET", { code: "ECONNRESET" }, "write ECONNRESET"],
      // Each address of a name tried: no message of its own, the code says it.
      ["cannot reach console B: ", { code: "ECONNREFUSED" }, "refused the connection"],
    ];
    for (const [message, failure, words] of said) {
      expect(nativeErrorText(message, failure), message).to.equal(words);
    }
    for (const [message, , words] of said.slice(0, -1)) {
      expect(nativeErrorText(message), `older server: ${message}`).to.equal(words);
    }
    // The server says there is no code: the message is not read for one.
    expect(nativeErrorText("no answer from 10.0.0.2:2222 within 5.0 s", null)).to.equal("no answer from 10.0.0.2:2222 within 5.0 s");
    expect(nativeErrorText("ETIMEDOUT", null)).to.equal("ETIMEDOUT");
  });

  it("does not keep a console unreachable on a stale native error once OSC answers and no tablet is on it", () => {
    const mk = (oscReachable: "reachable" | "unreachable" | "unknown", n: ReturnType<typeof native>) =>
      ({ consoles: { A: side("10.0.0.1", "reachable"), B: { ...side("10.0.0.2", oscReachable), native: n } }, defaultConsole: "B", profiles: [] }) as never;
    const stale = native("disconnected", { lastError: "cannot reach console B: connect ECONNREFUSED 10.0.0.2:2222" });
    expect(consoleState(mk("reachable", stale), "B")).to.deep.equal({
      kind: "reachable",
      text: "Reachable",
      detail: "no native app connected",
      note: "last native attempt failed: refused the connection (10.0.0.2:2222)",
    });
    expect(routingProblems(mk("reachable", stale))).to.deep.equal([]);
    // Still a fault while a tablet waits on it, while the link retries, or with OSC silent or unknown.
    expect(consoleState(mk("reachable", { ...stale, sessions: 1 }), "B").kind).to.equal("unreachable");
    expect(consoleState(mk("reachable", { ...stale, upstream: "connecting" }), "B").kind).to.equal("unreachable");
    expect(consoleState(mk("unknown", stale), "B").kind).to.equal("unreachable");
    // The banner names the cause once, in words: no "cannot reach Console B:" after "Console B is not reachable".
    const [problem] = routingProblems(mk("unknown", stale));
    expect(routingProblemText(problem!)).to.equal(
      "Console B is not reachable: refused the connection (10.0.0.2:2222). Routed to it: every device no profile matches. Native apps (WING-Q) routed there cannot connect until it answers; apps on OSC are let in but get no answer.",
    );
  });

  it("names one strip as one in the question of Clear all", () => {
    expect(clearSafesTitle(1, false)).to.equal("Clear the only safe strip?");
    expect(clearSafesTitle(1, true)).to.equal("Clear the only allowed strip?");
    expect(clearSafesTitle(12, false)).to.equal("Clear all 12 safe strips?");
  });

  it("asks before dropping connected apps (bridge off, a port moved), in the words of those connected then; with none, nothing", () => {
    const clients = [{ transport: "osc" as const }, { transport: "osc" as const }, { transport: "native" as const }];
    const [OFF, OSC, NATIVE] = [{ kind: "off" } as const, { kind: "oscPort", from: 2223, to: 3223 } as const, { kind: "nativePort", from: 2222, to: 3222 } as const];
    for (const change of [OFF, OSC, NATIVE]) {
      expect(disconnectQuestion(change, 0), change.kind).to.equal(null);
    }
    expect(droppedApps(NATIVE, [{ transport: "osc" }])).to.equal(0);
    expect(disconnectQuestion(OFF, 3)?.title).to.equal("Turn the bridge off?");
    expect(disconnectQuestion(OSC, 2)?.title).to.equal("Move the bridge's OSC port to 3223?");
    expect([OFF, OSC, NATIVE].map((change) => droppedApps(change, clients))).to.deep.equal([3, 2, 1]);
    expect(disconnectText(OFF, 3)).to.match(/^3 connected apps will be disconnected/);
    expect(disconnectText(OSC, 2)).to.match(/^2 connected apps will be disconnected.*port 3223 \(now 2223\)/);
    expect(disconnectText(NATIVE, 1)).to.match(/^1 connected app will be disconnected: it reaches/);
  });

  it("the Config tab's edits that may cut connected apps off, and the Bridge tab's question for them when it has one", () => {
    const edit = (key: string, value: unknown, expected?: unknown) => ({ path: [key], value, expect: expected });
    const NATIVE_OFF = { kind: "nativeOff" } as const;
    expect(disconnectQuestion(NATIVE_OFF, 1)?.title).to.equal("Stop serving native apps?");
    expect(disconnectText(NATIVE_OFF, 1)).to.match(/^1 connected app will be disconnected/);
    expect(droppedApps(NATIVE_OFF, [{ transport: "osc" }, { transport: "native" }])).to.equal(1);
    const OSC_OFF = { kind: "oscOff" } as const;
    expect(disconnectQuestion(OSC_OFF, 2)?.title).to.equal("Stop serving OSC apps?");
    expect(disconnectText(OSC_OFF, 2)).to.match(/^2 connected apps will be disconnected.*until OSC apps are served again\.$/);
    expect(droppedApps(OSC_OFF, [{ transport: "osc" }, { transport: "native" }, { transport: "osc" }])).to.equal(2);
    for (const [edits, may, change] of [
      [[edit("bridgeEnabled", false, true)], true, { kind: "off" }],
      [[edit("bridgeNative", false, true)], true, NATIVE_OFF],
      [[edit("bridgeNativePort", 3222, 2222), edit("bridgeName", "FOH")], true, { kind: "nativePort", from: 2222, to: 3222 }],
      [[edit("bridgeOscPort", 3223, 2223)], true, { kind: "oscPort", from: 2223, to: 3223 }],
      [[edit("bridgeOsc", false, true)], true, { kind: "oscOff" }],
      // No question of its own, or more than one thing: what the server says of it.
      [[edit("bridgeOsc", true, false)], true, null],
      [[edit("bridgeBindAddress", "10.0.0.2", "")], true, null],
      [[edit("bridgeOscPort", null, 3223)], true, null],
      [[edit("bridgeOscPort", 3223, 2223), edit("bridgeNative", false, true)], true, null],
      [[edit("bridgeEnabled", true, false), edit("bridgeOscPort", 3223, 2223)], true, null],
      [[edit("bridgeNative", true, false)], true, null],
      // A console's address, the default console: the server says who, whatever else is saved.
      [[edit("bridgeName", "FOH"), edit("host", "10.0.0.2")], true, null],
      [[edit("oscPort", 2224, 2223)], true, null],
      [[edit("meterTcpPort", 2224, 2222)], true, null],
      [[edit("discoveryPort", 2224, 2222)], true, null],
      [[edit("bridgeDefaultConsole", "B", "A")], true, null],
      // Review: counted with the OSC apps the host cuts off, all said native, to be pointed at the new port.
      [[edit("bridgeNativePort", 3222, 2222), edit("host", "10.0.0.2")], true, null],
      [[edit("bridgeNative", false, true), edit("host", "10.0.0.2")], true, null],
      [[edit("bridgeEnabled", false, true), edit("host", "10.0.0.2")], true, { kind: "off" }],
      [[edit("showMode", true, false), edit("warmCacheOnConnect", false, true)], false, null],
    ] as const) {
      expect([mayDisconnect(edits), disconnectingChangeOf(edits)], JSON.stringify(edits)).to.deep.equal([may, change]);
    }
  });

  // UI review: deleting one said its devices "fall back to the global safes", with a profile for every device next to it.
  it("a profile deleted: its devices go to the profile that recognises them next, and to its console", () => {
    const lead = { id: "lead", name: "Lead", match: { ip: "10.0.0.9" }, console: "A" as const };
    const all = { id: "all", name: "Everyone", match: {}, console: "B" as const };
    const ipads = { id: "ipads", name: "iPads", match: { model: "iPad" }, console: "A" as const };
    const at = (address: string, model: string | null) => ({ address, identity: { mac: null, model, profile: "lead" } });
    const after = (profiles: (typeof lead | typeof all | typeof ipads)[], clients: ReturnType<typeof at>[] = []) => afterProfileDeleted({ profiles, defaultConsole: "A", clients }, "lead");
    expect(after([lead])).to.deep.equal({ rights: "the global safes", console: "A" });
    expect(after([lead, all])).to.deep.equal({ rights: "the profile “Everyone”", console: "B" });
    expect(after([lead, all, ipads], [at("10.0.0.9", "iPad")])).to.deep.equal({ rights: "the profile “iPads”", console: "A" });
    expect(after([lead, ipads], [at("10.0.0.9", "iPad"), at("10.0.0.9", null)])).to.deep.equal({ rights: "another profile or the global safes", console: "A" });
    expect(after([lead, all, ipads], [at("10.0.0.9", "iPad"), at("10.0.0.9", null)]).console).to.equal(null);
  });

  it("flags a profile or the default routed to a console that is unset or down", () => {
    const status = {
      consoles: { A: { ...side("10.0.0.1"), native: native("connected") }, B: side("") },
      defaultConsole: "B" as const,
      profiles: [{ id: "d", name: "Drummer", console: "B" as const }, { id: "g", name: "Bass", console: "A" as const }],
    };
    const [problem] = routingProblems(status);
    expect(problem).to.deep.include({ console: "B", kind: "unset", isDefault: true, profiles: ["Drummer"] });
    expect(routingProblemText(problem!)).to.equal("Console B has no address. Routed to it: the profile Drummer, and every device no profile matches. Those devices are refused.");
    expect(routingProblems({ ...status, defaultConsole: "A", profiles: [status.profiles[1]!] })).to.deep.equal([]);
  });

  it("shortens a refusal and counts the apps a routing change moves", () => {
    // By the refusal's code, whatever the server's words.
    expect(shortRouteError("in other words", { code: "console_unset", console: "B" })).to.equal("Refused: Console B has no address");
    expect(shortRouteError("in other words", { code: "console_unset", console: "A" })).to.equal("Refused: Console A has no address");
    expect(shortRouteError("in other words", { code: "mac_unknown" })).to.match(/^Refused: MAC unknown here.*Key that profile on IP\.$/);
    // The server's own words for the rest, and with no code (an older server).
    for (const code of ["mac_not_looked_up", "route_lookup_failed", "route_invalid"] as const) {
      expect(shortRouteError("route lookup failed: lookup broke", { code }), code).to.equal("Refused: route lookup failed: lookup broke");
    }
    expect(shortRouteError("routed to console B, which is not configured", null)).to.equal("Refused: routed to Console B, which is not configured");
    // The prefix goes only when the rest stands alone: never "Refused: which did not answer".
    expect(shortRouteError("routed to console B, which did not answer")).to.equal("Refused: routed to Console B, which did not answer");
    expect(shortRouteError("routed to console B: socket closed")).to.equal("Refused: socket closed");
    expect(shortRouteError("routed to console B,")).to.equal("Refused: routed to Console B,");
    expect(shortRouteError("routed to console B")).to.equal("Refused: routed to Console B");
    expect(shortRouteError("routed to console B,   which   did not answer")).to.equal("Refused: routed to Console B, which did not answer");
    expect(shortRouteError("routed to console B and then nothing")).to.equal("Refused: routed to Console B and then nothing");
    expect(shortRouteError("routed to console Backup: refused")).to.equal("Refused: routed to console Backup: refused");
    expect(shortRouteError("Routed to Console a; handshake failed")).to.equal("Refused: handshake failed");
    expect(shortRouteError("routed to console B, connect ETIMEDOUT " + "x".repeat(100))).to.have.length(9 + 80).and.to.match(/…$/);
    const t0 = Date.now();
    shortRouteError("routed to console B," + " ".repeat(200000) + "x");
    cleanDetail("a" + " ".repeat(200000) + "(b");
    expect(Date.now() - t0).to.be.below(500);
    expect(shortRouteError("routed to console A, handshake failed")).to.equal("Refused: handshake failed");
    const longDetail = routingProblemText({ console: "B", kind: "unreachable", profiles: ["A1", "A2", "A3", "A4", "A5"], isDefault: false, detail: "x".repeat(120) });
    expect(longDetail).to.not.match(/…\./);
    expect(longDetail).to.include("5 profiles (A1, A2, A3, and 2 more)");
    expect(tidyWarning("profile matches by model.… and so on….")).to.equal("Profile matches by model.… and so on…");
    expect(consoleNotice({ consoles: { A: side("a"), B: { ...side("b"), native: { ...native("connected"), notice: { message: "console B moved", at: 5 } } } } } as never, "B")).to.deep.equal({ message: "Console B moved", at: 5 });
    const clients = [{ identity: { profile: null } }, { identity: { profile: "d" } }, { identity: { profile: undefined } }, { identity: { profile: null } }];
    expect(affectedClients(clients, { noProfile: true })).to.equal(2);
    expect(affectedClients(clients, { profileId: "d" })).to.equal(1);
  });

  it("words errors, notes and safes for the operator", () => {
    expect(friendlyError(new TypeError("Failed to fetch"))).to.equal("Could not reach the server — nothing was changed");
    expect(friendlyError(Object.assign(new Error("boom"), { status: 0 }))).to.equal("Could not reach the server — nothing was changed");
    expect(friendlyError(new Error("console B is not set (sync.peerHost)"))).to.equal("Console B is not set");
    expect(cleanDetail("word ".repeat(30))).to.match(/…$/);
    expect(cleanDetail("connect ETIMEDOUT host:2222 (no answer for 30 seconds at all, really, truly)", 50)).to.equal("connect ETIMEDOUT host:2222…");
    expect(safesText({ configured: false, safesState: "none" })).to.equal("—");
    expect(safesText({ configured: true, safesState: "none" })).to.equal("no safes");
    expect(safesText({ configured: true, safesState: "resolving" })).to.equal("reading patch, retrying…");
    const down = { consoles: { A: { ...side("10.0.0.1"), native: native("connected") }, B: { ...side("10.0.0.2"), native: native("disconnected", { lastError: "ETIMEDOUT" }) } } } as never;
    expect(unreachableNote(down, "B")).to.equal("Console B is not answering now (did not answer (timed out)): native apps (WING-Q) will be refused until it does.");
    expect(unreachableNote(down, "A")).to.equal(undefined);
  });
  it("reads a long refusal or detail in linear time (no backtracking over repeated words)", () => {
    const n = 50_000;
    const time = (f: () => unknown): number => {
      const start = performance.now();
      f();
      return performance.now() - start;
    };
    for (const text of ["no ".repeat(n), "no " + "x ".repeat(n) + "host", "(".repeat(n), "(a." + "a.".repeat(n), " (".repeat(n), "console ".repeat(n)]) {
      expect(time(() => shortRouteError(text)), `shortRouteError ${text.slice(0, 12)}`).to.be.below(250);
      expect(time(() => cleanDetail(text, 300)), `cleanDetail ${text.slice(0, 12)}`).to.be.below(250);
    }
    expect(shortRouteError("host unreachable, no route")).to.equal("Refused: host unreachable, no route");
  });
});
