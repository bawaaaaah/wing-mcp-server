import { expect } from "chai";
import { affectedClients, consoleState, routingProblems, routingProblemText, shortRouteError, tableLabel, twoTables } from "../../web/src/pages/bridge-tables.js";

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
    expect(routingProblemText(problem!)).to.equal("1 profile (Drummer) and the default are routed to Console B, which has no address — those devices are refused.");
    expect(routingProblems({ ...status, defaultConsole: "A", profiles: [status.profiles[1]!] })).to.deep.equal([]);
  });

  it("shortens a refusal and counts the apps a routing change moves", () => {
    expect(shortRouteError("routed to console B, which is not configured (no sync peer host)")).to.equal("Refused: Console B has no address");
    expect(shortRouteError("routed to console B, which did not answer")).to.equal("Refused: which did not answer");
    const clients = [{ identity: { profile: null } }, { identity: { profile: "d" } }, { identity: { profile: undefined } }, { identity: { profile: null } }];
    expect(affectedClients(clients, { noProfile: true })).to.equal(2);
    expect(affectedClients(clients, { profileId: "d" })).to.equal(1);
  });
});
