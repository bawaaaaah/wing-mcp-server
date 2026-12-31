// Show mode's question, as the Bridge and Sync tabs ask it: a change the server refuses with 403 in
// show mode is sent again with `confirm: true` only once the operator, shown the server's reasons,
// has said yes.

import type { AskedAgain, ChangeAsks, Confirmation, MovingDevices, ToldAsk } from "../../../shared/change-asks.js";
import { bodyField } from "../../../shared/field-problem.js";
import { plural } from "./bridge-tables.js";
import { keepArrows } from "./keep-arrows.js";
import { humaniseSyncText } from "./sync-model.js";

/** Show mode refusing a change (HTTP 403): what the operator is asked about. */
export interface ShowModeRefusal {
  /** The server's reasons (what the change does now). */
  reasons: readonly string[];
  /** The change refused already carried `confirm: true`: what it does now needs a new confirmation. */
  afterConfirm: boolean;
  /** With it, why: as the server says, or, from an older one that does not, as the question answered and this one compare (saysNoMore). */
  why?: AskedAgain;
  /** False: show mode is off, and the server asks again only for more devices cut off than were confirmed. */
  showMode?: false;
  /** How many connected devices the change cuts off, 0 included; absent when the server did not say. */
  devices?: number;
  /** How many go to each console, none included; absent when the server did not say (an older one). */
  moving?: MovingDevices;
}

/**
 * Show mode's refusal in an error the API client threw (ApiError): the reasons of a 403 whose body
 * carried a `reasons` list, which show mode's always does (maybe empty). Null for anything else: a
 * 403 without one (a token without the right, a proxy) is an error to show, not a question to ask.
 */
export function showModeReasonsOf(err: unknown): readonly string[] | null {
  if (typeof err !== "object" || err === null) {
    return null;
  }
  const { status, reasons } = err as { status?: unknown; reasons?: unknown };
  return status === 403 && Array.isArray(reasons) ? reasons.filter((r): r is string => typeof r === "string") : null;
}

/** How many connected devices the server said the change it refused cuts off; undefined when it did not say. */
export function showModeDevicesOf(err: unknown): number | undefined {
  const devices = typeof err === "object" && err !== null ? bodyField((err as { body?: unknown }).body, "devices") : undefined;
  return typeof devices === "number" ? devices : undefined;
}

/** What the server's 403 says a yes to its reasons is sent back with; undefined from one that does not (an older server's). */
export function showModeToldOf(err: unknown): readonly ToldAsk[] | undefined {
  const told = typeof err === "object" && err !== null ? bodyField((err as { body?: unknown }).body, "told") : undefined;
  return Array.isArray(told) && told.every(isToldAsk) ? told : undefined;
}

const ASKED_AGAIN: readonly AskedAgain[] = ["changed_meanwhile", "more_than_confirmed", "other_state"];

/** Why the server asks again about a change already confirmed; undefined when it does not say (an older one's). */
function askedAgainOf(err: unknown): AskedAgain | undefined {
  const code = typeof err === "object" && err !== null ? bodyField((err as { body?: unknown }).body, "code") : undefined;
  return ASKED_AGAIN.find((why) => why === code);
}

/** What the operator said yes to, and what the server asks about now. */
interface Asked {
  reasons: readonly string[] | undefined;
  devices: number | undefined;
  told: readonly ToldAsk[] | undefined;
}

/** The connected devices what was told is done to: the most of any one thing, and all of them together. */
function devicesTold(told: readonly ToldAsk[] = []): { most: number; all: number } {
  const counts = told.map(({ devices = 0 }) => devices);
  return { most: Math.max(0, ...counts), all: counts.reduce((sum, devices) => sum + devices, 0) };
}

/**
 * Whether `now` says nothing that `then` did not, to no more connected devices: its question must not say that it does more.
 * A thing told is compared with itself; one named otherwise since (its `ask` holds where the change starts from) by how many
 * devices in all, a rise under another name being more all the same.
 */
function saysNoMore(then: Asked, now: Asked): boolean {
  const devicesThen = new Map((then.told ?? []).map(({ ask, devices }) => [ask, devices ?? 0]));
  const renamed = (now.told ?? []).some(({ ask }) => !devicesThen.has(ask));
  const [was, is] = [devicesTold(then.told), devicesTold(now.told)];
  const more =
    (now.devices ?? 0) > (then.devices ?? 0) ||
    (now.told ?? []).some(({ ask, devices = 0 }) => devicesThen.has(ask) && devices > (devicesThen.get(ask) ?? 0)) ||
    (renamed && (is.most > was.most || is.all > was.all));
  const reasons = now.reasons ?? [];
  return !more && reasons.length > 0 && reasons.every((reason) => then.reasons?.includes(reason));
}

function isToldAsk(value: unknown): value is ToldAsk {
  const devices = bodyField(value, "devices");
  return typeof bodyField(value, "ask") === "string" && (devices === undefined || typeof devices === "number");
}

/** How many connected devices the server said go to each console: none when it told what the change does and named none. */
function showModeMovingOf(err: unknown): MovingDevices | undefined {
  const moving = typeof err === "object" && err !== null ? bodyField((err as { body?: unknown }).body, "moving") : undefined;
  const [A, B] = [bodyField(moving, "A"), bodyField(moving, "B")];
  if (typeof A === "number" && typeof B === "number") {
    return { A, B };
  }
  return showModeToldOf(err) === undefined ? undefined : { A: 0, B: 0 };
}

/**
 * The operator's yes as the Bridge and Sync routes take it: `confirm: true`, with how many devices the question
 * said are cut off and what the server said the change does, where it said so: more by the time it is saved, it
 * asks again rather than save what nobody was asked about.
 */
export function confirmation(confirmed: boolean, devices?: number, told?: readonly ToldAsk[]): Confirmation {
  return confirmed ? { confirm: true, ...(devices === undefined ? {} : { confirmedDevices: devices }), ...(told === undefined ? {} : { confirmedAsks: told }) } : {};
}

/**
 * Who the change cuts off, as the question says it beside its `reasons`; null when the server did not say. None while a
 * reason says who a move cuts off ("connected apps are cut off"): why none is, where it read as the contrary.
 */
export function devicesCutOffText(devices: number | undefined, reasons: readonly string[] = []): string | null {
  if (devices === undefined) {
    return null;
  }
  if (devices === 0 && reasons.some((reason) => /\bcut off\b/.test(reason))) {
    return "No app is connected there right now, so none is cut off.";
  }
  return devices === 0 ? "No connected app is cut off right now." : `${plural(devices, "connected app")} will be cut off.`;
}

/** What is changing, as the server's reasons name it before what it changed from and to, and the verb it has there. */
const NOT_DONE_YET: readonly (readonly [RegExp, string])[] = [
  [/^(console [AB]) moved(?= \()/i, "$1 will move"],
  [/^((?:console A (?:host|OSC port)|peer|console A's discovery port|the bridge's [a-z ]+|the (?:OSC|native) bridge's [a-z ]+)) changed\b/i, "$1 will change"],
  [/^(profile ".*") now matches(?= other devices )/, "$1 will match"],
  [/^(profile ".*") removed(?=: its devices go)/, "$1 will be removed"],
];

/**
 * A console a device or the default is moved from and to, set apart from what is moved: "default console: A -> B", whose
 * "Console A" took a capital in the middle of it.
 */
function whereItGoes(text: string): string {
  return text.replace(/^(default|profile ".*") console (?=[AB] -> [AB]\b)/, "$1 console: ");
}

/** Who a console about to move cuts off, for a reason that does not say it ("" for any other one). */
function consequenceOfMove(text: string): string {
  const move = /^console [AB] will move \(([^)]*)\) while (?:devices are routed to it|tablets find the bridge through it)$/i.exec(text);
  const [, change = ""] = move ?? [];
  if (!move) {
    return "";
  }
  // The OSC port alone, on the same host: only the OSC bridge talks to it; the native port, the native one.
  const osc = /^(.+):\d+ -> \1:\d+$/.test(change);
  return `: connected ${change.includes(" native port ") ? "apps using the native port" : osc ? "apps using OSC" : "apps"} are cut off`;
}

/**
 * Who is connected, in the words of the page's own questions, a first one and the one asked again after it reading alike: the
 * server says tablets, devices or OSC apps, for a tool's caller too. What they are connected to is named beside it.
 */
function inAppsWords(text: string): string {
  return text
    .replace(/\b(\d+) connected OSC apps? and (\d+) connected tablets?\b/, (_, osc: string, native: string) => plural(Number(osc) + Number(native), "connected app"))
    .replace(/\b(connected) (?:OSC app|tablet|device)(s?)\b/gi, "$1 app$2")
    .replace(/\bits (?:apps|tablets) are cut off\b/, "its connected apps are cut off");
}

/**
 * Show mode's reasons as the question lists them, each once: a sentence, arrows, no API wording
 * (humaniseSyncText), consoles by their name, and what is asked about told as what will happen, the
 * server naming it in the past ("console A moved (…)"). Left as it is where it is past: a listener or the
 * bridge turned back on after its console or its port changed. A console moving cuts off the apps on it, and console
 * A moving while tablets only find the bridge through it all of them, on console B too: said, the reason
 * not saying it. Who is connected is a connected app, whatever the server calls it (inAppsWords). The sync's "peer" is Console B, as everywhere on the page, and its address said once: not again
 * beside the bridge's own reason for the same move.
 */
export function showModeReasonsShown(reasons: readonly string[]): string[] {
  const turnedOn = reasons.some((reason) => reason.startsWith("bridge turned on"));
  const shown = reasons.map((reason) => {
    let text = reason;
    if (!turnedOn && !/\bturned back on\b|\) since (?:it|discovery) last ran\b/.test(reason)) {
      for (const [past, future] of NOT_DONE_YET) {
        text = text.replace(past, future);
      }
      text += consequenceOfMove(text);
    }
    // Who is on it is said by who is cut off, in the page's own words.
    text = inAppsWords(humaniseSyncText(whereItGoes(text.replace(/\) while devices are routed to it(?=$|:)/, ")"))))
      .replace(/^peer (?=(?:will change|changed) \()/i, "Console B ")
      .replace(/\bconsole ([AB])\b/g, "Console $1");
    return keepArrows(text.charAt(0).toUpperCase() + text.slice(1));
  });
  const moveSaid = shown.some((text) => /^Console B (?:will move|moved) \(/.test(text));
  return [...new Set(shown.filter((text) => text !== "" && !(moveSaid && /^Console B (?:will change|changed) \(/.test(text))))];
}

/**
 * What the server asks about a change (a dry run's `asks`), read before the page asks its own question of
 * one that does more than that question says: whatever the page knows of show mode, which may be out of
 * date. The whole answer: what is in force there is in it too, the page's copy being a few seconds old. Null when the server refused the change: nothing to ask, its reason is in the mutation's error.
 * The mutation is reset once answered, nothing having been saved.
 */
export async function askServerFirst<Answer extends { asks?: ChangeAsks }>(probe: () => Promise<Answer>, reset: () => void): Promise<(Answer & { asks: ChangeAsks }) | null> {
  try {
    const answer = await probe();
    reset();
    return { ...answer, asks: answer.asks ?? { showMode: false, reasons: [], told: [] } };
  } catch {
    return null;
  }
}

/** Show mode's question over a refusal, in the words of every tab: its title, what comes before the reasons, them, and what comes after. */
export interface ShowModeQuestion {
  title: string;
  intro: string;
  reasons: string[];
  notes: string[];
}

/**
 * `first`: the intro of a first question (a change already confirmed has its own). `apps`: the connected apps the page
 * read as changing console, said only when the server does not count them itself: its count is the one of now.
 * `note`: said instead of any count.
 */
export function showModeQuestion(refusal: ShowModeRefusal, first: string, { apps, note }: { apps?: number | undefined; note?: string | undefined } = {}): ShowModeQuestion {
  const reasons = showModeReasonsShown(refusal.reasons);
  const intro = refusal.afterConfirm
    ? introAgain(refusal, reasons.length > 0)
    : reasons.length > 0
      ? first
      : "Show mode is on. This change needs your confirmation.";
  const moved = refusal.moving ? refusal.moving.A + refusal.moving.B : apps;
  const movedSaid = moved !== undefined && (moved > 0 || apps !== undefined) ? movedText(moved, refusal.devices ?? moved, reasons) : null;
  // A reason that counts them all as disconnected says it already, and so does how many change console when those are all.
  const cutOffSaid = reasons.some((reason) => Number(/: (\d+) connected apps? will be disconnected$/.exec(reason)?.[1]) === refusal.devices) || (movedSaid !== null && moved === refusal.devices);
  const counts = [cutOffSaid ? null : devicesCutOffText(refusal.devices, reasons), movedSaid].filter((text) => text !== null);
  const title = refusal.showMode === false ? "Confirm again?" : `Show mode asks for a ${refusal.afterConfirm ? "new " : ""}confirmation`;
  return { title, intro, reasons, notes: note === undefined ? counts : [note] };
}

/** What comes before the reasons of a question asked again: why it is. */
function introAgain({ why, showMode }: ShowModeRefusal, listed: boolean): string {
  // Off, show mode asks nothing: the server does, or what an older one's answer reads as.
  const again = showMode === false ? "Confirm again" : "Show mode asks again";
  if (why === "changed_meanwhile") {
    return `${again}: what this change depends on changed since you confirmed it.`;
  }
  if (why === "other_state") {
    return `${again}: the state this change starts from changed since you confirmed it. What it does now:`;
  }
  return `${showMode === false ? "This" : "Show mode is on, and this"} change does more than when you confirmed it${listed ? ". What it does now:" : ": it needs a new confirmation."}`;
}

/** The `apps` that change console, of the `cutOff` ones the change cuts off. */
function movedText(apps: number, cutOff: number, reasons: readonly string[]): string {
  if (apps === 0) {
    return "No connected app changes console.";
  }
  const sent = sentToOther(apps === 1 ? "it" : "they", apps, reasons);
  return apps < cutOff ? `${apps} of them ${apps === 1 ? "changes" : "change"} console: ${sent}` : `${plural(apps, "connected app")} affected; ${sent}`;
}

/**
 * What becomes of the `apps` connected ones sent to the other console (`who`), beside the `reasons` as the question lists
 * them: they reconnect, but not by themselves where the port or the interface they are set to moves too, nor before they
 * are served again where the bridge, or its part that serves them, is turned off with it. Which of the apps cut off that
 * keeps away is not known here to be the ones sent: said of its own, not as what they do.
 */
export function sentToOther(who: string, apps: number, reasons: readonly string[]): string {
  const says = (what: RegExp): boolean => reasons.some((reason) => what.test(reason));
  const moved = [...(says(/^The (?:OSC|native) bridge's port will change\b.*\bcut off$/) ? ["port"] : []), ...(says(/^The bridge's interface will change\b.*\bcut off$/) ? ["address"] : [])];
  const bridgeOff = says(/^The bridge will be turned off\b/);
  const off = [...(bridgeOff || says(/^Native apps will no longer be served\b/) ? ["native"] : []), ...(bridgeOff || says(/^The OSC bridge will be turned off\b/) ? ["OSC"] : [])];
  const only = [
    ...(moved.length > 0 ? [`those on a moved ${moved.join(" or ")} reconnect only once pointed at the new one`] : []),
    ...(off.length > 0 ? [`${off.join(" and ")} apps reconnect only once they are served again`] : []),
  ].join(", and ");
  if (only === "") {
    return `${who} ${apps === 1 ? "reconnects and then sees" : "reconnect and then see"} the other console.`;
  }
  return `${who} ${apps === 1 ? "sees" : "see"} the other console once reconnected. ${only.charAt(0).toUpperCase()}${only.slice(1)}.`;
}

/** How a send ended: saved; the operator said no (or `ask` gave up); or an error other than show mode's. */
export type ShowModeSendOutcome = "saved" | "declined" | "failed";

/**
 * Sends a change, with `confirm: true` from the start only when the page asked the operator about it
 * before sending (`confirmed`: the page's own question, answered yes, while show mode looked on).
 * Whenever show mode refuses it (`refusalOf`: the server's reasons for a 403, null for any other
 * error), the mutation is reset and the operator is asked with those reasons (`ask`), and it is sent
 * again, with `confirm: true`, only on a yes. Never silently: not after `confirm: true` (the settings
 * it depends on changed since, or it does more: the question says which), nor when it went without (show mode turned on since the page read
 * it), the page's own question answered or not: the server's reasons are what the operator confirms.
 * Any other error is never sent again, and not reset (it stays on screen).
 * `send` gets, with a yes, how many connected devices the question answered said are cut off (`devices`
 * for the page's own, else what the refusal said; undefined: none said), and what it said the change does
 * (`told`, the same way): the server asks again when there is more by then. `reasons`: the server's, that the page's own
 * question was made of.
 */
export async function sendWithShowModeConfirm(opts: {
  confirmed: boolean;
  devices?: number | undefined;
  told?: readonly ToldAsk[] | undefined;
  reasons?: readonly string[] | undefined;
  send: (confirmed: boolean, devices?: number, told?: readonly ToldAsk[]) => Promise<unknown>;
  refusalOf: (err: unknown) => readonly string[] | null;
  reset: () => void;
  ask: (refusal: ShowModeRefusal) => Promise<boolean>;
}): Promise<ShowModeSendOutcome> {
  let confirmed = opts.confirmed;
  let asked: Asked = { reasons: opts.reasons, devices: opts.devices, told: opts.told };
  for (;;) {
    try {
      await opts.send(confirmed, asked.devices, asked.told);
      return "saved";
    } catch (err) {
      const reasons = opts.refusalOf(err);
      if (reasons === null) {
        return "failed";
      }
      opts.reset();
      const now: Asked = { reasons, devices: showModeDevicesOf(err), told: showModeToldOf(err) };
      const why = confirmed ? (askedAgainOf(err) ?? (saysNoMore(asked, now) ? "other_state" : undefined)) : undefined;
      const moving = showModeMovingOf(err);
      const showModeOff = typeof err === "object" && err !== null && bodyField((err as { body?: unknown }).body, "showMode") === false;
      if (!(await opts.ask({ reasons, afterConfirm: confirmed, ...(why === undefined ? {} : { why }), ...(now.devices === undefined ? {} : { devices: now.devices }), ...(moving === undefined ? {} : { moving }), ...(showModeOff ? { showMode: false } : {}) }))) {
        return "declined";
      }
      confirmed = true;
      asked = now;
    }
  }
}
