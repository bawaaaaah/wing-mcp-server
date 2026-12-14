import { expect } from "chai";
import {
  affectedClients,
  cleanDetail,
  consoleState,
  friendlyError,
  safesText,
  sendWithShowModeConfirm,
  unreachableNote,
  routingProblems,
  routingProblemText,
  shortRouteError,
  consoleNotice,
  tidyWarning,
  tableLabel,
  twoTables,
  type ShowModeRefusal,
} from "../../web/src/pages/bridge-tables.js";

function side(host: string): { configured: boolean; host: string } {
  return { configured: host !== "", host };
}

const profile = (console?: "A" | "B") => ({ id: "p", console });

describe("bridge tables (two consoles)", () => {
  it("names each table with its console's host, and says when B is not set", () => {
    const status = { consoles: { A: side("10.0.0.1"), B: side("") } };
    expect(tableLabel(status, "A")).to.equal("Console A · 10.0.0.1");
    expect(tableLabel(status, "B")).to.equal("Console B · not set — Sync tab");
    expect(tableLabel({ consoles: { A: side("10.0.0.1"), B: side("10.0.0.2") } }, "B")).to.equal("Console B · 10.0.0.2");
    // A server that predates two-console routing.
    expect(tableLabel({}, "A")).to.equal("Console A");
  });

  it("shows two tables only once B is set or something is routed to it", () => {
    const consoles = { A: side("10.0.0.1"), B: side("") };
    expect(twoTables({ consoles, defaultConsole: "A", profiles: [profile()] })).to.equal(false);
    expect(twoTables({ consoles, defaultConsole: "B", profiles: [] })).to.equal(true);
    expect(twoTables({ consoles, defaultConsole: "A", profiles: [profile("B")] })).to.equal(true);
    expect(twoTables({ consoles: { ...consoles, B: side("10.0.0.2") }, defaultConsole: "A", profiles: [] })).to.equal(true);
    expect(twoTables({ profiles: [] })).to.equal(false);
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
    expect(consoleState(mk({ native: native("connecting", { lastError: "ETIMEDOUT" }) }), "B")).to.include({ kind: "unreachable", detail: "ETIMEDOUT" });
    // A connected link wins over a stale lastError.
    expect(consoleState(mk({ native: native("connected", { lastError: "ETIMEDOUT" }) }), "B")).to.include({ kind: "reachable", text: "Reachable" });
    const idle = consoleState(mk({ native: native("disconnected") }), "B");
    expect(idle.kind).to.equal("idle");
    expect(idle.text).to.equal("Idle");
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
    expect(shortRouteError("routed to console B, which is not configured (no sync peer host)")).to.equal("Refused: Console B has no address");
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
    expect(shortRouteError("routed to console B: MAC address unknown (no ARP entry)")).to.match(/^Refused: MAC unknown here.*Key that profile on IP\.$/);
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
    expect(safesText({ configured: true, safesState: "resolving" })).to.equal("reading patch…");
    const down = { consoles: { A: { ...side("10.0.0.1"), native: native("connected") }, B: { ...side("10.0.0.2"), native: native("disconnected", { lastError: "ETIMEDOUT" }) } } } as never;
    expect(unreachableNote(down, "B")).to.equal("Console B is not answering now (ETIMEDOUT): these apps will be refused until it does.");
    expect(unreachableNote(down, "A")).to.equal(undefined);
    expect(unreachableNote(down, "B", 1)).to.equal("Console B is not answering now (ETIMEDOUT): this app will be refused until it does.");
  });
});

describe("bridge tab: a routing change refused by show mode (403)", () => {
  /** Show mode's refusal, as the fake server throws it. */
  class Refused extends Error {
    constructor(readonly reasons: string[]) {
      super("show mode");
    }
  }

  /**
   * Sends one change against a fake server that throws `answers` in turn (then saves), the operator
   * answering `yes` in turn. What was sent (each send's `confirm`), asked and reset.
   */
  async function run(opts: { asked: boolean; showMode: boolean; answers: Error[]; yes: boolean[] }) {
    const sent: boolean[] = [];
    const questions: ShowModeRefusal[] = [];
    let resets = 0;
    const saved = await sendWithShowModeConfirm({
      asked: opts.asked,
      showMode: opts.showMode,
      send: async (confirmed) => {
        sent.push(confirmed);
        const answer = opts.answers.shift();
        if (answer) throw answer;
      },
      refusalOf: (err) => (err instanceof Refused ? err.reasons : null),
      reset: () => void resets++,
      ask: async (refusal) => {
        questions.push(refusal);
        return opts.yes.shift() ?? false;
      },
    });
    return { saved, sent, questions, resets };
  }

  const MOVED = ["default console A -> B"];

  it("refused after confirm: true (the settings it depends on changed since): the server's reasons shown, sent again only once confirmed again", async () => {
    expect(await run({ asked: true, showMode: true, answers: [new Refused(MOVED)], yes: [true] })).to.deep.equal({
      saved: true,
      sent: [true, true],
      questions: [{ reasons: MOVED, afterConfirm: true }],
      resets: 1,
    });
    // The operator says no: not sent again.
    expect(await run({ asked: true, showMode: true, answers: [new Refused(MOVED)], yes: [false] })).to.deep.equal({
      saved: false,
      sent: [true],
      questions: [{ reasons: MOVED, afterConfirm: true }],
      resets: 1,
    });
  });

  it("confirmed by the operator, sent without confirm: true (show mode turned on since the page read it): sent again with it, not asked twice", async () => {
    expect(await run({ asked: true, showMode: false, answers: [new Refused(MOVED)], yes: [] })).to.deep.equal({
      saved: true,
      sent: [false, true],
      questions: [],
      resets: 1,
    });
  });

  it("nothing asked: the server's reasons are the question; refused again after that confirmation: asked again", async () => {
    const other = ['profile "Monitors" now matches other devices (console B)'];
    expect(await run({ asked: false, showMode: true, answers: [new Refused(MOVED), new Refused(other)], yes: [true, true] })).to.deep.equal({
      saved: true,
      sent: [false, true, true],
      questions: [
        { reasons: MOVED, afterConfirm: false },
        { reasons: other, afterConfirm: true },
      ],
      resets: 2,
    });
  });

  it("another error: not sent again, nothing asked, not reset (the error stays on screen)", async () => {
    expect(await run({ asked: true, showMode: true, answers: [new Error("boom")], yes: [true] })).to.deep.equal({
      saved: false,
      sent: [true],
      questions: [],
      resets: 0,
    });
  });
});
