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

/** "console B" in a server message, as the page names it everywhere else: "Console B". */
export function normalizeConsoleNames(text: string): string {
  return text.replace(/\bconsole ([AB])\b/g, "Console $1");
}

/** A server's reason for operator text: no config keys like "(sync.peerHost)", console names normalised, one short line. */
export function cleanDetail(text: string, max = 80): string {
  const clean = normalizeConsoleNames(text)
    .replace(/\s*\((?:[a-z]+\.[A-Za-z.]+)\)/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (clean.length <= max) return clean;
  // Cut at a word, and never inside an opened parenthesis.
  const cut = clean.slice(0, max - 1);
  const noParen = cut.replace(/\s*\([^)]*$/, "");
  const head = noParen !== cut || /\s/.test(clean.charAt(max - 1)) ? noParen : noParen.replace(/\s+\S*$/, "");
  return `${head}…`;
}

/** What an error reads as on screen: a network failure says nothing was changed; the rest is cleaned. */
export function friendlyError(err: unknown): string {
  const message = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  const status = (err as { status?: unknown } | null)?.status;
  if (status === 0 || /failed to fetch|networkerror|load failed|network request failed|fetch failed/i.test(message)) {
    return "Could not reach the server — nothing was changed";
  }
  return cleanDetail(message, 300);
}

/** Safes column of the consoles table: "—" when the console is not set, "no safes" for the raw "none". */
export function safesText(side: { configured: boolean; safesState: string }): string {
  if (!side.configured) return "—";
  if (side.safesState === "none") return "no safes";
  if (side.safesState === "resolving") return "reading patch…";
  return side.safesState;
}

/** A red line for a confirmation that sends devices to a console that is not answering, else undefined. */
export function unreachableNote(status: { consoles?: Record<Table, TableSide> }, id: Table): string | undefined {
  const state = consoleState(status, id);
  if (state.kind !== "unreachable" && state.kind !== "connecting") return undefined;
  return `Console ${id} is not answering now${state.detail ? ` (${state.detail})` : ""}: these apps will be refused until it does.`;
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
  // A live link wins: a lastError left over from an earlier failure is history, not the state.
  if (native?.upstream === "connected") return { kind: "reachable", text: "Reachable", detail: native.map.nodes > 0 ? `${native.map.nodes} nodes mapped` : "" };
  if (native?.lastError) return { kind: "unreachable", text: "Unreachable", detail: cleanDetail(native.lastError) };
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

/** "Console B has no address. Routed to it: 2 profiles (Drummer, Lead) and the default. Those devices are refused." */
export function routingProblemText(p: RoutingProblem): string {
  const parts: string[] = [];
  if (p.profiles.length > 0) parts.push(`${plural(p.profiles.length, "profile")}: ${p.profiles.slice(0, 3).join(", ")}${p.profiles.length > 3 ? "…" : ""}`);
  if (p.isDefault) parts.push("the default");
  const what = parts.join("; ");
  const detail = p.detail ? `: ${cleanDetail(p.detail, 80)}` : "";
  return p.kind === "unset"
    ? `Console ${p.console} has no address. Routed to it: ${what}. Those devices are refused.`
    : `Console ${p.console} is not reachable${detail}. Routed to it: ${what}. Those devices cannot connect until it answers.`;
}

/** The raw refusal ("routed to console B, which is not configured (no sync peer host)") in a few words. */
export function shortRouteError(error: string): string {
  const id = /console ([AB])/i.exec(error)?.[1]?.toUpperCase();
  if (/not configured|no .*host/i.test(error)) return `Refused: Console ${id ?? "B"} has no address`;
  const text = normalizeConsoleNames(error.replace(/^routed to console [AB],? ?/i, ""));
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
