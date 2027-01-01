// Two consoles on the bridge ("Console A" / "Console B"), as the Bridge tab names them. No DOM and no
// import of the API's transport, so unit tests (and the server's typecheck) load it alone; the shapes
// are the parts of BridgeStatus (api/queries.ts) it reads.

import type { ConsoleFailure } from "../../../shared/console-failure.js";
import { matchProfile, normalizeMac, type DeviceMatch } from "../../../shared/device-match.js";
import type { RouteRefusal } from "../../../shared/route-refusal.js";
import { ApiError, partText, refusalParts, withoutKey, type RefusalPart } from "../api/api-error.js";

export type Table = "A" | "B";

interface NativeSide {
  upstream: "connected" | "connecting" | "disconnected";
  sessions: number;
  lastError: string | null;
  /** `lastError` as a code; absent from an older server. */
  failure?: ConsoleFailure | null;
  /** A neutral event worth showing (a console moved, its tablets were let go): not a fault. */
  notice?: { message: string; at: number } | null;
  /** The console's node map: `state` absent from an older server (the count alone is then shown). */
  map: { nodes: number; state?: "idle" | "walking" | "ready" | "error" };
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

/** What the strips marked on the Bridge tab are, as short as SCOPE_OPTIONS; LIST_HELP says the rest under it. */
export const LIST_OPTIONS = { blacklist: "protected", whitelist: "the only ones writable" } as const;
export const LIST_HELP: Readonly<Record<keyof typeof LIST_OPTIONS, string>> = {
  blacklist: "Everything else is writable.",
  whitelist: "Everything else is read-only.",
};

/** What an "only these strips" list gives on the strips it names, short enough for a phone's select; SCOPE_HELP says the rest under it. */
export const SCOPE_OPTIONS = { mix: "Mix (levels, own bus)", full: "Everything" } as const;
export const SCOPE_HELP: Readonly<Record<keyof typeof SCOPE_OPTIONS, string>> = {
  mix:
    "A bus, main or matrix: its own processing and the settings of its inserted FX, and levels/pan of the sends into it, not its sends out. " +
    "A channel, aux or DCA: fader, mute and pan only. Which FX is inserted, and the FX’s model, stay the engineer’s.",
  full: "All of the strip: EQ, dynamics, sends, inserts on or off and the settings of the FX inserted in it. Which FX is inserted, and the FX’s model, stay the engineer’s.",
};

/** "Console A · 192.168.1.20" — the console a device is served by, named for the operator. Never cut at a line's end: "Console" / "B ·" / its address. */
export function tableLabel(status: { consoles: Record<Table, TableSide> }, id: Table): string {
  const side = status.consoles[id];
  if (!side.configured) {
    return id === "B" ? "Console\u00a0B\u00a0· not set — Sync tab" : "Console\u00a0A\u00a0· no console host";
  }
  return `Console\u00a0${id}\u00a0·\u00a0${side.host}`;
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
  if (clean.length <= max) {
    return clean;
  }
  // Cut at a word, and never inside an opened parenthesis.
  const cut = clean.slice(0, max - 1);
  const noParen = cut.replace(/\s*\([^)]*$/, "");
  const head = noParen !== cut || /\s/.test(clean.charAt(max - 1)) ? noParen : noParen.replace(/\s+\S*$/, "");
  return `${head}…`;
}

/** The bridge's settings as the Bridge tab labels them, for a refusal that names one by its key. */
export const BRIDGE_FIELD_LABELS: Readonly<Record<string, string>> = {
  bridgeOscPort: "OSC port",
  bridgeNativePort: "Native port",
  bridgeName: "Discovery name",
  bridgeBindAddress: "Interface",
  bridgeAdvertiseHost: "Advertised address",
  bridgeDiscovery: "Answer discovery",
  bridgeDefaultConsole: "Devices no profile matches",
};

/** What `err` refuses, setting by setting (the server's list when it sent one), a leading "config." dropped. */
function partsOf(err: unknown): RefusalPart[] {
  const message = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  return refusalParts(message, err instanceof ApiError ? err.problems : null).map((part) => ({ ...part, field: part.field?.replace(/^config\./, "") ?? null }));
}

/**
 * A refusal's "bridgeOscPort: bridgeOscPort must be..." as the tab says it: "OSC port: must be...",
 * each setting by its label, its key not repeated. Parts naming no bridge setting are kept.
 */
export function labelBridgeFields(refusal: unknown): string {
  return partsOf(refusal)
    .map((part) => {
      const label = part.field === null ? undefined : BRIDGE_FIELD_LABELS[part.field];
      return part.field === null || label === undefined ? partText(part) : `${label}: ${withoutKey(part.message, part.field)}`;
    })
    .join("; ");
}

/** What an error reads as on screen: a network failure says nothing was changed; the rest is cleaned, settings by their labels. */
export function friendlyError(err: unknown): string {
  const message = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  const status = (err as { status?: unknown } | null)?.status;
  if (status === 0 || /failed to fetch|networkerror|load failed|network request failed|fetch failed/i.test(message)) {
    return "Could not reach the server — nothing was changed";
  }
  return cleanDetail(labelBridgeFields(err), 300);
}

/** Which port field a refusal is about (its error shown there): the OSC or the native port, or null. */
export function refusedPortField(err: unknown): "osc" | "native" | null {
  const named = new Set(partsOf(err).map((part) => part.field));
  return named.has("bridgeOscPort") ? "osc" : named.has("bridgeNativePort") ? "native" : null;
}

export type PortField = "osc" | "native";

/** A port refusal as the tab shows it: the field it is said by, every field it marks, and its words. */
export interface PortRefusal {
  /** The field whose change was refused (its words are shown by it). */
  typed: PortField;
  /** The fields marked invalid: the one typed, and the one the server named when that is the other. */
  fields: ReadonlySet<PortField>;
  text: string;
}

const PORT_LABEL: Record<PortField, string> = { osc: "OSC port", native: "Native port" };

/**
 * A refusal of a port change (`sent`: what was sent), or null when the error is about no port. The
 * server names the field it checks: an OSC port typed equal to the native one (discovery on) comes
 * back under the native port's key, though the OSC port is what changed: both are marked then, and
 * the words, by the field typed, say what it clashes with. `saved`: the ports in force. The port typed
 * being the other one's, the operator may want them swapped, which this tab cannot do (it sends one
 * port at a time): the words then say where both change in one save.
 */
export function portRefusal(
  err: unknown,
  sent: { oscPort?: number; nativePort?: number } | undefined,
  saved?: { osc: number | undefined; native: number | undefined },
): PortRefusal | null {
  const named = refusedPortField(err);
  if (named === null) {
    return null;
  }
  const typed: PortField = sent?.oscPort !== undefined ? "osc" : sent?.nativePort !== undefined ? "native" : named;
  let text = friendlyError(err);
  if (typed !== named) {
    const prefix = `${PORT_LABEL[named]}: `;
    if (text.startsWith(prefix)) {
      const rest = text.slice(prefix.length);
      text = `Clashes with the ${PORT_LABEL[named].toLowerCase()}: ${/^[A-Z][a-z]/.test(rest) ? rest.charAt(0).toLowerCase() + rest.slice(1) : rest}`;
    }
  }
  const others = saved && (sent?.oscPort !== undefined ? sent.oscPort === saved.native : sent?.nativePort !== undefined && sent.nativePort === saved.osc);
  if (others) {
    text = `${text} To swap the two ports, change both in one save on the Config tab.`;
  }
  return { typed, fields: new Set<PortField>([typed, named]), text };
}

/**
 * Safes column of the consoles table: "—" when the console is not set, "no safes" for the raw "none".
 * "resolving" says the server keeps asking (backing off up to 30 s) until the console answers.
 */
export function safesText(side: { configured: boolean; safesState: string }): string {
  if (!side.configured) {
    return "—";
  }
  if (side.safesState === "none") {
    return "no safes";
  }
  if (side.safesState === "resolving") {
    return "reading patch, retrying…";
  }
  return side.safesState;
}

/**
 * A red line for a confirmation that sends devices to a console that is not answering, else undefined.
 * Only a failing native link refuses (the tablets on it); a console silent on OSC refuses nobody: OSC
 * apps are let in and get no answer until it answers.
 */
export function unreachableNote(status: { consoles: Record<Table, TableSide> }, id: Table, apps = 2): string | undefined {
  const state = consoleState(status, id);
  if (state.kind !== "unreachable" && state.kind !== "connecting") {
    return undefined;
  }
  const which = apps === 1 ? "this app" : "these apps";
  const detail = state.detail ? ` (${state.detail})` : "";
  return state.refuses === false
    ? `Console ${id} is not answering now${detail}: ${which} get${apps === 1 ? "s" : ""} no answer from it until it does (${apps === 1 ? "it is" : "they are"} not refused).`
    : `Console ${id} is not answering now${detail}: native apps (WING-Q) will be refused until it does.`;
}

/** The failures of a native link the page says in its own words; `syscall`: what Node's message starts with, before the code. */
const NATIVE_FAILURES: Readonly<Partial<Record<ConsoleFailure["code"], { syscall: string; words: string }>>> = {
  ECONNREFUSED: { syscall: "connect", words: "refused the connection" },
  ETIMEDOUT: { syscall: "connect", words: "did not answer (timed out)" },
  EHOSTUNREACH: { syscall: "connect", words: "cannot be reached (no route to it)" },
  ENETUNREACH: { syscall: "connect", words: "cannot be reached (network unreachable)" },
  ECONNRESET: { syscall: "read", words: "closed the connection" },
  ENOTFOUND: { syscall: "getaddrinfo", words: "address not found" },
};

/** What a system message for `code` starts with ("connect ECONNREFUSED", or the code alone), null when `text` does not. */
function codeLead(text: string, code: string, syscall: string): string | null {
  return [`${syscall} ${code}`, code].find((lead) => text.startsWith(lead)) ?? null;
}

/** The code a message from an older server, which sends no `failure`, starts with. */
function leadingCode(text: string): ConsoleFailure["code"] | null {
  const codes = Object.keys(NATIVE_FAILURES) as ConsoleFailure["code"][];
  return codes.find((code) => codeLead(text, code, NATIVE_FAILURES[code]?.syscall ?? "") !== null) ?? null;
}

/**
 * A native link's error in the operator's words: without the "cannot reach console X:" its own line
 * already says, and a failure the page knows by its code said plainly, with what the message adds to it
 * ("connect ECONNREFUSED 10.0.0.2:2222" -> "refused the connection (10.0.0.2:2222)"). `failure`:
 * undefined from an older server, whose message is all there is.
 */
export function nativeErrorText(raw: string, failure?: ConsoleFailure | null): string {
  const said = raw.replace(/\s+/g, " ").trim();
  const own = ["cannot reach console A:", "cannot reach console B:"].find((start) => said.startsWith(start)) ?? "";
  const text = said.slice(own.length).trim();
  const code = failure === undefined ? leadingCode(text) : (failure?.code ?? null);
  const known = code === null ? undefined : NATIVE_FAILURES[code];
  if (code === null || known === undefined) {
    return text;
  }
  const lead = codeLead(text, code, known.syscall);
  if (lead === null) {
    // Said another way than the system does; an error for each address tried says nothing of its own.
    return text || known.words;
  }
  const rest = text.slice(lead.length).trim();
  return rest ? `${known.words} (${rest})` : known.words;
}

/** The neutral note under a console's state ("console moved to …: its tablets were let go"), kept apart from lastError. */
export function consoleNotice(status: { consoles: Record<Table, TableSide> }, id: Table): { message: string; at: number } | null {
  const notice = status.consoles[id].native?.notice;
  if (!notice) {
    return null;
  }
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
  /**
   * Whether devices routed there are refused: only a failing native link refuses (its tablets). False
   * when the only fault is no answer to the server's OSC client: OSC apps are never refused for that.
   * Absent when the console is not unreachable.
   */
  refuses?: boolean;
  /** Past, not a fault now: a native attempt that failed while the console answers OSC and no tablet is on it. */
  note?: string;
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
  if (!side.configured) {
    return { kind: "unset", text: "Not set", detail: id === "B" ? "no address (Sync tab)" : "no address" };
  }
  const native = side.native;
  const oscDown = side.oscReachable === "unreachable";
  // A live link wins: a lastError left over from an earlier failure is history, not the state.
  if (native?.upstream === "connected") {
    const up: ConsoleState = { kind: "reachable", text: "Reachable", detail: mapDetail(native.map) };
    return oscDown ? { ...up, also: "no answer to OSC" } : up;
  }
  if (native?.lastError) {
    const failed = cleanDetail(nativeErrorText(native.lastError, native.failure));
    // History, not the state: no tablet on it, the link not retrying, and the console answers OSC.
    if (native.sessions === 0 && native.upstream === "disconnected" && side.oscReachable === "reachable") {
      return { kind: "reachable", text: "Reachable", detail: "no native app connected", note: `last native attempt failed: ${failed}` };
    }
    const down: ConsoleState = { kind: "unreachable", text: "Unreachable", detail: failed, refuses: true };
    return oscDown ? { ...down, also: "no answer to OSC either" } : down;
  }
  if (oscDown) {
    return { kind: "unreachable", text: "Unreachable", detail: "no answer to OSC", refuses: false };
  }
  if (native?.upstream === "connecting") {
    return { kind: "connecting", text: "Connecting…", detail: "" };
  }
  const noApp = native && native.sessions > 0 ? "" : "no native app connected";
  if (side.oscReachable === "reachable") {
    return { kind: "reachable", text: "Reachable", detail: noApp };
  }
  return { kind: "idle", text: "Idle", detail: noApp };
}

/** The node map in the console's state: failed or being walked, said as such; else how many nodes it holds. */
function mapDetail(map: NativeSide["map"]): string {
  if (map.state === "error") {
    return "node map failed";
  }
  if (map.state === "walking") {
    return "mapping nodes…";
  }
  return map.nodes > 0 ? `${map.nodes} nodes mapped` : "";
}

/** What the routing sends to a console that cannot serve it. */
export interface RoutingProblem {
  console: Table;
  kind: "unset" | "unreachable";
  profiles: string[];
  isDefault: boolean;
  detail: string;
  /** Unreachable: whether its native apps are refused (a failing native link), or it is only silent on OSC (ConsoleState.refuses). */
  refuses?: boolean;
}

/** Consoles that are unset or unreachable while the default or some profile is routed to them. */
export function routingProblems(status: RoutingStatus): RoutingProblem[] {
  const out: RoutingProblem[] = [];
  for (const id of ["A", "B"] as const) {
    const state = consoleState(status, id);
    if (state.kind !== "unset" && state.kind !== "unreachable") {
      continue;
    }
    const profiles = status.profiles.filter((p) => p.console === id).map((p) => p.name ?? p.id ?? "");
    const isDefault = status.defaultConsole === id;
    if (profiles.length === 0 && !isDefault) {
      continue;
    }
    out.push({ console: id, kind: state.kind, profiles, isDefault, detail: state.detail, ...(state.refuses === undefined ? {} : { refuses: state.refuses }) });
  }
  return out;
}

/** Ends a sentence once: no second full stop after "…" or an existing one. */
export function endSentence(text: string): string {
  const t = text.trim();
  return /[.…!?]$/.test(t) ? t : `${t}.`;
}

/** A server warning as a sentence of the page: Console names normalised, first letter capital, no "….". */
export function tidyWarning(text: string): string {
  const t = normalizeConsoleNames(text.trim())
    .replace(/…\.+/g, "…")
    .replace(/\.{3,}\./g, "…");
  return t.charAt(0).toUpperCase() + t.slice(1);
}

/** "Console B has no address. Routed to it: 2 profiles (Drummer, Lead), and every device no profile matches. Those devices are refused." */
export function routingProblemText(p: RoutingProblem): string {
  const parts: string[] = [];
  if (p.profiles.length === 1) {
    parts.push(`the profile ${p.profiles[0]}`);
  } else if (p.profiles.length > 1) {
    const more = p.profiles.length - 3;
    parts.push(`${p.profiles.length} profiles (${p.profiles.slice(0, 3).join(", ")}${more > 0 ? `, and ${more} more` : ""})`);
  }
  if (p.isDefault) {
    parts.push("every device no profile matches");
  }
  const what = parts.join(", and ");
  const detail = p.detail ? `: ${cleanDetail(p.detail, 80)}` : "";
  if (p.kind === "unset") {
    return `Console ${p.console} has no address. Routed to it: ${what}. Those devices are refused.`;
  }
  return p.refuses === false
    ? `${endSentence(`Console ${p.console} is not answering OSC${detail === ": no answer to OSC" ? "" : detail}`)} Routed to it: ${what}. Apps on OSC are let in but get no answer until it does.`
    : `${endSentence(`Console ${p.console} is not reachable${detail}`)} Routed to it: ${what}. Native apps (WING-Q) routed there cannot connect until it answers; apps on OSC are let in but get no answer.`;
}

/**
 * Why a device is refused, in a few words: by the refusal's code where the page has better words than
 * the server's ("routed to console B, which is not configured (no sync peer host)"), else `raw`, its
 * prefix dropped and cut to fit.
 */
export function shortRouteError(raw: string, refusal?: RouteRefusal | null): string {
  switch (refusal?.code) {
    case "mac_unknown":
      return "Refused: MAC unknown here, and a MAC-keyed profile decides its console. Key that profile on IP.";
    case "console_unset":
      return `Refused: Console ${refusal.console} has no address`;
    case "mac_not_looked_up":
    case "route_lookup_failed":
    case "route_invalid":
    case undefined:
      return `Refused: ${shortReason(raw)}`;
  }
}

/**
 * "routed to console B, handshake failed" as "handshake failed": the prefix dropped only when what is left
 * stands alone (not empty, not a clause that continues it: "which did not answer", "and ...").
 */
function shortReason(raw: string): string {
  const error = raw.replace(/\s+/g, " ").trim();
  const rest = error.replace(/^routed to console [AB]\b[,:;]? ?/i, "");
  const text = normalizeConsoleNames(rest === "" || /^(?:which|whose|that|and|but)\b/i.test(rest) ? error : rest);
  return text.length > 80 ? `${text.slice(0, 79)}…` : text;
}

/** Connected apps, as the status lists them, that a routing change would move. */
export function affectedClients(
  clients: readonly { identity: { profile?: string | null } }[],
  who: { profileId: string } | { noProfile: true },
): number {
  return clients.filter((c) => ("profileId" in who ? c.identity.profile === who.profileId : c.identity.profile === null)).length;
}

/** Connected apps the global list of strips applies to: all but those whose profile has a list of its own alone. */
export function globalListClients(
  clients: readonly { identity: { profile?: string | null } }[],
  profiles: readonly { id: string; mode: "allow" | "safes"; applyGlobal: boolean }[],
): number {
  const own = new Set(profiles.filter(({ mode, applyGlobal }) => mode === "allow" && !applyGlobal).map(({ id }) => id));
  return clients.filter(({ identity }) => !own.has(identity.profile ?? "")).length;
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/**
 * What the devices of the profile `id` get once it is deleted: another profile that recognises them (one
 * for every device, say), else the global safes, and from which console. Judged for the connected apps
 * that have it, or, none connected, for a device with its criteria. `console`: null when they differ.
 */
export function afterProfileDeleted(
  status: {
    readonly profiles: readonly { id: string; name: string; match: DeviceMatch; console: Table }[];
    readonly defaultConsole: Table;
    readonly clients: readonly { address: string; identity: { mac: string | null; model: string | null; profile?: string | null } }[];
  },
  id: string,
): { rights: string; console: Table | null } {
  const match: DeviceMatch = status.profiles.find((p) => p.id === id)?.match ?? {};
  const rest = status.profiles.filter((p) => p.id !== id);
  const using = status.clients.filter((c) => c.identity.profile === id).map(({ address, identity }) => ({ ip: address, mac: identity.mac, model: identity.model }));
  const next = (using.length > 0 ? using : [{ ip: match.ip ?? "", mac: normalizeMac(match.mac), model: match.model ?? null }]).map((device) => matchProfile(rest, device));
  const rights = new Set(next.map((p) => (p ? `the profile “${p.name}”` : "the global safes")));
  const consoles = new Set(next.map((p) => p?.console ?? status.defaultConsole));
  const [only, ...others] = rights;
  const [console, ...more] = consoles;
  return { rights: others.length === 0 && only !== undefined ? only : "another profile or the global safes", console: more.length === 0 && console !== undefined ? console : null };
}

/** The question of "Clear all" for `n` strips marked, allowed ones or safe ones. */
export function clearSafesTitle(n: number, allowed: boolean): string {
  const kind = allowed ? "allowed" : "safe";
  return n === 1 ? `Clear the only ${kind} strip?` : `Clear all ${n} ${kind} strips?`;
}

/** A bridge change that drops connected apps: the bridge or one of its two listeners turned off, or a listener moved to another port. */
export type DisconnectingChange = { kind: "off" } | { kind: "nativeOff" } | { kind: "oscOff" } | { kind: "oscPort" | "nativePort"; from: number; to: number };

/** The connected apps `change` drops: all of them (the bridge off), or those of the listener it moves or turns off. */
export function droppedApps(change: DisconnectingChange, clients: readonly { transport: "osc" | "native" }[]): number {
  return change.kind === "off" ? clients.length : clients.filter((c) => c.transport === (change.kind === "oscPort" || change.kind === "oscOff" ? "osc" : "native")).length;
}

/** The server's reasons that disconnectText says already: that the apps on what is turned off, or moved, are cut off. */
export const SAID_OF_DISCONNECTING = /^the (?:OSC )?bridge will be turned off: |^native apps will no longer be served: |^the (?:OSC|native) bridge's port changed /;

/**
 * Whether the Config tab's `edits` may cut connected apps off, or send them to another console: a console's address, or
 * anything of the bridge. Who, if anyone, is the server's to say (a dry run): it knows what each setting restarts.
 */
export function mayDisconnect(edits: readonly { path: readonly string[] }[]): boolean {
  return edits.some(({ path: [key = ""] }) => /^(?:host|oscPort|meterTcpPort|discoveryPort|bridge.*)$/.test(key));
}

/** The settings whose change cuts connected apps off, or sends them to another console, whichever else changes. */
const CUTS_OFF = /^(?:host|oscPort|meterTcpPort|bridge(?:Enabled|Osc|Native|OscPort|NativePort|BindAddress|DefaultConsole|Profiles))$/;

/**
 * What `edits` turn off or move, when the Bridge tab has a question for it; null: another change, or more than one that cuts
 * apps off (the server's count is then of them all, which no single one's words fit), the whole bridge turned off aside:
 * nothing else matters then.
 */
export function disconnectingChangeOf(edits: readonly { path: readonly string[]; value: unknown; expect?: unknown }[]): DisconnectingChange | null {
  if (edits.some(({ path, value }) => path[0] === "bridgeEnabled" && value === false)) {
    return { kind: "off" };
  }
  const own = edits.filter(({ path }) => CUTS_OFF.test(path[0] ?? ""));
  const [edit] = own;
  if (own.length !== 1 || !edit) {
    return null;
  }
  const [key] = edit.path;
  if (key === "bridgeNative" || key === "bridgeOsc") {
    return edit.value === false ? { kind: key === "bridgeOsc" ? "oscOff" : "nativeOff" } : null;
  }
  if ((key === "bridgeOscPort" || key === "bridgeNativePort") && typeof edit.value === "number" && typeof edit.expect === "number") {
    return { kind: key === "bridgeOscPort" ? "oscPort" : "nativePort", from: edit.expect, to: edit.value };
  }
  return null;
}

/**
 * The question asked before `change`, which drops connected apps: turning the bridge off drops them all;
 * moving the OSC port, the OSC apps (they must be pointed at the new one); the native port, the native
 * ones. Null when none is connected: the page has nothing to ask (show mode may: the server says so).
 */
export function disconnectQuestion(change: DisconnectingChange, dropped: number): { title: string; confirmLabel: string } | null {
  if (dropped === 0) {
    return null;
  }
  if (change.kind === "nativeOff") {
    return { title: "Stop serving native apps?", confirmLabel: "Stop serving" };
  }
  if (change.kind === "oscOff") {
    return { title: "Stop serving OSC apps?", confirmLabel: "Stop serving" };
  }
  return change.kind === "off"
    ? { title: "Turn the bridge off?", confirmLabel: "Turn off" }
    : { title: `Move the bridge's ${change.kind === "oscPort" ? "OSC" : "native"} port to ${change.to}?`, confirmLabel: "Move port" };
}

/** What disconnectQuestion's question says, for the `dropped` apps connected now: at least one. */
export function disconnectText(change: DisconnectingChange, dropped: number): string {
  if (change.kind === "off") {
    return `${plural(dropped, "connected app")} will be disconnected, and cannot reach the console through this server until the bridge is back on.`;
  }
  if (change.kind === "nativeOff" || change.kind === "oscOff") {
    return `${plural(dropped, "connected app")} will be disconnected, and cannot reach the console through this server until ${change.kind === "oscOff" ? "OSC" : "native"} apps are served again.`;
  }
  return `${plural(dropped, "connected app")} will be disconnected: ${dropped === 1 ? "it reaches" : "they reach"} the bridge again only once pointed at port ${change.to} (now ${change.from}).`;
}

/**
 * The server's reasons that the question of a move to another console (a profile's, one deleted, the default
 * console) does not say already: the move itself, and the connected apps that move with it. Those are kept when the profile will recognise
 * other devices too, or when they are not the ones the page showed (`named`): the apps named are then not only
 * the ones the operator saw.
 */
export function reasonsBesideMove(reasons: readonly string[], named = false): string[] {
  const others = named || reasons.some((reason) => /^profile ".*" now matches other devices/.test(reason));
  return reasons.filter((reason) => !/^(?:profile ".*"|default) console [AB] -> [AB]$|^profile ".*" removed: its devices go /.test(reason) && (others || !reason.startsWith("connected now and moving: ")));
}
