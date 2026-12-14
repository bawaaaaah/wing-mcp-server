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

/** Safes column of the consoles table: "—" when the console is not set, "no safes" for the raw "none". */
export function safesText(side: { configured: boolean; safesState: string }): string {
  if (!side.configured) return "—";
  if (side.safesState === "none") return "no safes";
  if (side.safesState === "resolving") return "reading patch…";
  return side.safesState;
}

/** A red line for a confirmation that sends devices to a console that is not answering, else undefined. */
export function unreachableNote(status: { consoles?: Record<Table, TableSide> }, id: Table, apps = 2): string | undefined {
  const state = consoleState(status, id);
  if (state.kind !== "unreachable" && state.kind !== "connecting") return undefined;
  return `Console ${id} is not answering now${state.detail ? ` (${state.detail})` : ""}: ${apps === 1 ? "this app" : "these apps"} will be refused until it does.`;
}

/** The neutral note under a console's state ("console moved to …: its tablets were let go"), kept apart from lastError. */
export function consoleNotice(status: { consoles?: Record<Table, TableSide> }, id: Table): { message: string; at: number } | null {
  const notice = status.consoles?.[id]?.native?.notice;
  if (!notice) return null;
  const message = normalizeConsoleNames(notice.message.trim());
  return { message: message.charAt(0).toUpperCase() + message.slice(1), at: notice.at };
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

/** The raw refusal ("routed to console B, which is not configured (no sync peer host)") in a few words. */
export function shortRouteError(raw: string): string {
  const error = raw.replace(/\s+/g, " ").trim();
  const id = /console ([AB])\b/i.exec(error)?.[1]?.toUpperCase();
  if (/MAC address unknown/i.test(error)) return "Refused: MAC unknown here, and a MAC-keyed profile decides its console. Key that profile on IP.";
  if (/not configured|no .*host/i.test(error)) return `Refused: Console ${id ?? "B"} has no address`;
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

/** Show mode refusing a change from the Bridge tab (HTTP 403): what the operator is asked about. */
export interface ShowModeRefusal {
  /** The server's reasons (what the change does now). */
  reasons: readonly string[];
  /**
   * The change refused already carried `confirm: true`: the settings it depends on changed after the
   * operator confirmed it, so what it does now needs a new confirmation.
   */
  afterConfirm: boolean;
}

/**
 * Sends a routing change from the Bridge tab once the operator has answered the tab's own question
 * (`asked`), with `confirm: true` when show mode is on. When show mode refuses it (`refusalOf`: the
 * server's reasons for a 403, null for any other error), it is sent again with `confirm: true` at once
 * only if the operator already confirmed this very change and it went without (show mode turned on
 * since the page read the config). Otherwise the operator is asked first (`ask`, with the reasons):
 * nothing was asked yet, or the change already carried `confirm: true` and the settings it depends on
 * changed after it was confirmed. Never sent again on a confirmation given for what it did before.
 * Resolves true once saved; false when the operator says no or the change fails otherwise (`reset`
 * only after a refusal: any other error stays on screen).
 */
export async function sendWithShowModeConfirm(opts: {
  asked: boolean;
  showMode: boolean;
  send: (confirmed: boolean) => Promise<unknown>;
  refusalOf: (err: unknown) => readonly string[] | null;
  reset: () => void;
  ask: (refusal: ShowModeRefusal) => Promise<boolean>;
}): Promise<boolean> {
  let confirmed = opts.asked && opts.showMode;
  for (;;) {
    try {
      await opts.send(confirmed);
      return true;
    } catch (err) {
      const reasons = opts.refusalOf(err);
      if (reasons === null) return false;
      opts.reset();
      if ((confirmed || !opts.asked) && !(await opts.ask({ reasons, afterConfirm: confirmed }))) return false;
      confirmed = true;
    }
  }
}
