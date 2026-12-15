// Two consoles on the bridge ("Console A" / "Console B"), as the Bridge tab names them. No DOM and no
// import of the API layer, so unit tests (and the server's typecheck) load it alone; the shapes are
// the parts of BridgeStatus (api/queries.ts) it reads.

export type Table = "A" | "B";

interface NativeSide {
  upstream: "connected" | "connecting" | "disconnected";
  sessions: number;
  lastError: string | null;
  /** A neutral event worth showing (a console moved, its tablets were let go): not a fault. */
  notice?: { message: string; at: number } | null;
  map: { nodes: number };
}

interface TableSide {
  configured: boolean;
  host: string;
  native?: NativeSide | null;
  /** Whether the console answers the server's OSC client (BridgeConsoleStatus.oscReachable). */
  oscReachable: "reachable" | "unreachable" | "unknown";
}

interface RoutingStatus {
  consoles: Record<Table, TableSide>;
  defaultConsole: Table;
  profiles: readonly { id?: string; name?: string; console: Table }[];
}

/** "Console A · 192.168.1.20" — the console a device is served by, named for the operator. */
export function tableLabel(status: { consoles: Record<Table, TableSide> }, id: Table): string {
  const side = status.consoles[id];
  if (!side.configured) return id === "B" ? "Console B · not set — Sync tab" : "Console A · no console host";
  return `Console ${id} · ${side.host}`;
}

/** Whether two consoles are in play: console B is configured, or something is routed to it. */
export function twoTables(status: RoutingStatus): boolean {
  return status.consoles.B.configured || status.defaultConsole === "B" || status.profiles.some((p) => p.console === "B");
}

/** "console B" in a server message, as the page names it everywhere else: "Console B". */
export function normalizeConsoleNames(text: string): string {
  return text.replace(/\bconsole ([AB])\b/gi, (_all, id: string) => `Console ${id.toUpperCase()}`);
}

/** A server's reason for operator text: no config keys like "(sync.peerHost)", console names normalised, one short line. */
export function cleanDetail(text: string, max = 80): string {
  // Whitespace first (one pass, linear), so nothing below backtracks over a long run of it.
  const clean = normalizeConsoleNames(text.replace(/\s+/g, " ").trim())
    .replace(/ ?\((?:[a-z]+\.[A-Za-z.]+)\)/g, "")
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

/**
 * Safes column of the consoles table: "—" when the console is not set, "no safes" for the raw "none".
 * "resolving" says the server keeps asking (backing off up to 30 s) until the console answers.
 */
export function safesText(side: { configured: boolean; safesState: string }): string {
  if (!side.configured) return "—";
  if (side.safesState === "none") return "no safes";
  if (side.safesState === "resolving") return "reading patch, retrying…";
  return side.safesState;
}

/** A red line for a confirmation that sends devices to a console that is not answering, else undefined. */
export function unreachableNote(status: { consoles: Record<Table, TableSide> }, id: Table, apps = 2): string | undefined {
  const state = consoleState(status, id);
  if (state.kind !== "unreachable" && state.kind !== "connecting") return undefined;
  return `Console ${id} is not answering now${state.detail ? ` (${state.detail})` : ""}: ${apps === 1 ? "this app" : "these apps"} will be refused until it does.`;
}

/** The neutral note under a console's state ("console moved to …: its tablets were let go"), kept apart from lastError. */
export function consoleNotice(status: { consoles: Record<Table, TableSide> }, id: Table): { message: string; at: number } | null {
  const notice = status.consoles[id].native?.notice;
  if (!notice) return null;
  const message = normalizeConsoleNames(notice.message.trim());
  return { message: message.charAt(0).toUpperCase() + message.slice(1), at: notice.at };
}

export type ConsoleStateKind = "unset" | "reachable" | "connecting" | "unreachable" | "idle";

export interface ConsoleState {
  kind: ConsoleStateKind;
  text: string;
  detail: string;
  /**
   * The other fault, when two are known: the native link's state is the primary one (a failing link
   * refuses the tablets routed there; OSC apps are never refused for a console that does not answer),
   * and the server's OSC client getting no answer is said here. Absent with one fault or none.
   */
  also?: string;
}

/**
 * Where a console stands, from what the status exposes: no address; its native link up
 * (reachable); not answering the server's OSC client, or its native link failing (unreachable);
 * the native link coming up (connecting); answering OSC with no native app on it (reachable); or
 * not known yet (idle: no native app uses it and it has not answered yet — not a fault). With the
 * native link's state known and no answer to OSC, both are said (`also`).
 */
export function consoleState(status: { consoles: Record<Table, TableSide> }, id: Table): ConsoleState {
  const side = status.consoles[id];
  if (!side.configured) return { kind: "unset", text: "Not set", detail: id === "B" ? "no address (Sync tab)" : "no address" };
  const native = side.native;
  const oscDown = side.oscReachable === "unreachable";
  // A live link wins: a lastError left over from an earlier failure is history, not the state.
  if (native?.upstream === "connected") {
    const up: ConsoleState = { kind: "reachable", text: "Reachable", detail: native.map.nodes > 0 ? `${native.map.nodes} nodes mapped` : "" };
    return oscDown ? { ...up, also: "no answer to OSC" } : up;
  }
  if (native?.lastError) {
    const down: ConsoleState = { kind: "unreachable", text: "Unreachable", detail: cleanDetail(native.lastError) };
    return oscDown ? { ...down, also: "no answer to OSC either" } : down;
  }
  if (oscDown) return { kind: "unreachable", text: "Unreachable", detail: "no answer to OSC" };
  if (native?.upstream === "connecting") return { kind: "connecting", text: "Connecting…", detail: "" };
  const noApp = native && native.sessions > 0 ? "" : "no native app connected";
  if (side.oscReachable === "reachable") return { kind: "reachable", text: "Reachable", detail: noApp };
  return { kind: "idle", text: "Idle", detail: noApp };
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
    const profiles = status.profiles.filter((p) => p.console === id).map((p) => p.name ?? p.id ?? "");
    const isDefault = status.defaultConsole === id;
    if (profiles.length === 0 && !isDefault) continue;
    out.push({ console: id, kind: state.kind, profiles, isDefault, detail: state.detail });
  }
  return out;
}

/** Ends a sentence once: no second full stop after "…" or an existing one. */
export function endSentence(text: string): string {
  const t = text.trim();
  return /[.…!?]$/.test(t) ? t : `${t}.`;
}

/** A server warning as a sentence of the page: Console names normalised, first letter capital, no "…." */
export function tidyWarning(text: string): string {
  const t = normalizeConsoleNames(text.trim()).replace(/…\.+/g, "…").replace(/\.{3,}\./g, "…");
  return t.charAt(0).toUpperCase() + t.slice(1);
}

/** "Console B has no address. Routed to it: 2 profiles (Drummer, Lead), and every device no profile matches. Those devices are refused." */
export function routingProblemText(p: RoutingProblem): string {
  const parts: string[] = [];
  if (p.profiles.length === 1) parts.push(`the profile ${p.profiles[0]}`);
  else if (p.profiles.length > 1) {
    const more = p.profiles.length - 3;
    parts.push(`${p.profiles.length} profiles (${p.profiles.slice(0, 3).join(", ")}${more > 0 ? `, and ${more} more` : ""})`);
  }
  if (p.isDefault) parts.push("every device no profile matches");
  const what = parts.join(", and ");
  const detail = p.detail ? `: ${cleanDetail(p.detail, 80)}` : "";
  return p.kind === "unset"
    ? `Console ${p.console} has no address. Routed to it: ${what}. Those devices are refused.`
    : `${endSentence(`Console ${p.console} is not reachable${detail}`)} Routed to it: ${what}. Those devices cannot connect until it answers.`;
}

/**
 * /no .*host/i without its backtracking (quadratic over a long run of "no "): a "no " before a later
 * "host". `text` has its whitespace collapsed (no line break for `.` to stop at).
 */
function saysNoHost(text: string): boolean {
  const lower = text.toLowerCase();
  const no = lower.indexOf("no ");
  return no !== -1 && lower.lastIndexOf("host") >= no + 3;
}

/** The raw refusal ("routed to console B, which is not configured (no sync peer host)") in a few words. */
export function shortRouteError(raw: string): string {
  const error = raw.replace(/\s+/g, " ").trim();
  const id = /console ([AB])\b/i.exec(error)?.[1]?.toUpperCase();
  if (/MAC address unknown/i.test(error)) return "Refused: MAC unknown here, and a MAC-keyed profile decides its console. Key that profile on IP.";
  if (/not configured/i.test(error) || saysNoHost(error)) return `Refused: Console ${id ?? "B"} has no address`;
  // "routed to console B, handshake failed": drop the prefix only when what is left stands alone (not empty,
  // not a clause that continues the prefix: "which did not answer", "and ...").
  const rest = error.replace(/^routed to console [AB]\b[,:;]? ?/i, "");
  const text = normalizeConsoleNames(rest === "" || /^(?:which|whose|that|and|but)\b/i.test(rest) ? error : rest);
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
