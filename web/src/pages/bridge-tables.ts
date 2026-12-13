// Two consoles on the bridge ("Console A" / "Console B"), as the Bridge tab names them. No DOM and no
// import of the API layer, so unit tests (and the server's typecheck) load it alone; the shapes are
// the parts of BridgeStatus (api/queries.ts) it reads.

export type Table = "A" | "B";

interface NativeSide {
  upstream: "connected" | "connecting" | "disconnected";
  sessions: number;
  lastError: string | null;
  map: { nodes: number };
}

interface TableSide {
  configured: boolean;
  host: string;
  native?: NativeSide | null;
}

interface RoutingStatus {
  consoles?: Record<Table, TableSide>;
  defaultConsole?: Table;
  profiles: readonly { id?: string; name?: string; console?: Table }[];
}

/** "Console A · 192.168.1.20" — the console a device is served by, named for the operator. */
export function tableLabel(status: { consoles?: Record<Table, TableSide> }, id: Table): string {
  const side = status.consoles?.[id];
  if (!side) return `Console ${id}`;
  if (!side.configured) return id === "B" ? "Console B · not set — Sync tab" : "Console A · no console host";
  return `Console ${id} · ${side.host}`;
}

/** Whether two consoles are in play: console B is configured, or something is routed to it. */
export function twoTables(status: RoutingStatus): boolean {
  if (!status.consoles) return false;
  return status.consoles.B.configured || status.defaultConsole === "B" || status.profiles.some((p) => p.console === "B");
}

export type ConsoleStateKind = "unset" | "reachable" | "connecting" | "unreachable" | "idle";

/**
 * Where a console stands, from what the status exposes: no address; its native link up
 * (reachable), coming up, failing (an error), or simply idle (no native app uses it, so the
 * bridge keeps no link open — not a fault).
 */
export function consoleState(status: { consoles?: Record<Table, TableSide> }, id: Table): { kind: ConsoleStateKind; text: string; detail: string } {
  const side = status.consoles?.[id];
  if (!side || !side.configured) return { kind: "unset", text: "Not set", detail: id === "B" ? "no address (Sync tab)" : "no address" };
  const native = side.native;
  if (native?.lastError) return { kind: "unreachable", text: "Unreachable", detail: native.lastError };
  if (native?.upstream === "connected") return { kind: "reachable", text: "Reachable", detail: native.map.nodes > 0 ? `${native.map.nodes} nodes mapped` : "" };
  if (native?.upstream === "connecting") return { kind: "connecting", text: "Connecting…", detail: "" };
  return { kind: "idle", text: "Idle", detail: native && native.sessions > 0 ? "" : "no native app connected" };
}

/** What the routing sends to a console that cannot serve it. */
export interface RoutingProblem {
  console: Table;
  kind: "unset" | "unreachable";
  profiles: string[];
  isDefault: boolean;
  detail: string;
}

/** Consoles that are unset or unreachable while the default or some profile is routed to them. */
export function routingProblems(status: RoutingStatus): RoutingProblem[] {
  const out: RoutingProblem[] = [];
  for (const id of ["A", "B"] as const) {
    const state = consoleState(status, id);
    if (state.kind !== "unset" && state.kind !== "unreachable") continue;
    const profiles = status.profiles.filter((p) => (p.console ?? "A") === id).map((p) => p.name ?? p.id ?? "");
    const isDefault = (status.defaultConsole ?? "A") === id;
    if (profiles.length === 0 && !isDefault) continue;
    out.push({ console: id, kind: state.kind, profiles, isDefault, detail: state.detail });
  }
  return out;
}

/** "2 profiles (Drummer, Lead) and the default are routed to Console B, which has no address — those devices are refused." */
export function routingProblemText(p: RoutingProblem): string {
  const parts: string[] = [];
  if (p.profiles.length > 0) parts.push(`${p.profiles.length} ${p.profiles.length === 1 ? "profile" : "profiles"} (${p.profiles.slice(0, 3).join(", ")}${p.profiles.length > 3 ? "…" : ""})`);
  if (p.isDefault) parts.push("the default");
  const joined = parts.join(" and ");
  const who = joined.charAt(0).toUpperCase() + joined.slice(1);
  const verb = p.profiles.length + (p.isDefault ? 1 : 0) === 1 ? "is" : "are";
  return p.kind === "unset"
    ? `${who} ${verb} routed to Console ${p.console}, which has no address — those devices are refused.`
    : `${who} ${verb} routed to Console ${p.console}, which is not reachable (${p.detail.slice(0, 120)}) — those devices cannot connect until it answers.`;
}

/** The raw refusal ("routed to console B, which is not configured (no sync peer host)") in a few words. */
export function shortRouteError(error: string): string {
  const id = /console ([AB])/i.exec(error)?.[1]?.toUpperCase();
  if (/not configured|no .*host/i.test(error)) return `Refused: Console ${id ?? "B"} has no address`;
  const text = error.replace(/^routed to console [AB],? ?/i, "");
  return `Refused: ${text.length > 80 ? `${text.slice(0, 79)}…` : text}`;
}

/** Connected apps, as the status lists them, that a routing change would move. */
export function affectedClients(
  clients: readonly { identity: { profile?: string | null } }[],
  who: { profileId: string } | { noProfile: true },
): number {
  return clients.filter((c) => ("profileId" in who ? c.identity.profile === who.profileId : c.identity.profile === null)).length;
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}
