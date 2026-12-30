// Show mode's question, as the Bridge and Sync tabs ask it: a change the server refuses with 403 in
// show mode is sent again with `confirm: true` only once the operator, shown the server's reasons,
// has said yes.

import type { ChangeAsks, ToldAsk } from "../../../shared/change-asks.js";
import { bodyField } from "../../../shared/field-problem.js";
import { plural } from "./bridge-tables.js";
import { humaniseSyncText } from "./sync-model.js";

/** Show mode refusing a change (HTTP 403): what the operator is asked about. */
export interface ShowModeRefusal {
  /** The server's reasons (what the change does now). */
  reasons: readonly string[];
  /**
   * The change refused already carried `confirm: true`: the settings it depends on changed after the
   * operator confirmed it, so what it does now needs a new confirmation.
   */
  afterConfirm: boolean;
  /** How many connected devices the change cuts off, 0 included; absent when the server did not say. */
  devices?: number;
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
  return Array.isArray(told) ? (told as readonly ToldAsk[]) : undefined;
}

/**
 * The operator's yes as the Bridge and Sync routes take it: `confirm: true`, with how many devices the question
 * said are cut off and what the server said the change does, where it said so: more by the time it is saved, it
 * asks again rather than save what nobody was asked about.
 */
export function confirmation(confirmed: boolean, devices?: number, told?: readonly ToldAsk[]): { confirm?: true; confirmedDevices?: number; confirmedAsks?: readonly ToldAsk[] } {
  return confirmed ? { confirm: true, ...(devices === undefined ? {} : { confirmedDevices: devices }), ...(told === undefined ? {} : { confirmedAsks: told }) } : {};
}

/** Who the change cuts off, as the question says it; null when the server did not say. */
export function devicesCutOffText(devices: number | undefined): string | null {
  if (devices === undefined) {
    return null;
  }
  return devices === 0 ? "No connected device is cut off right now." : `${plural(devices, "connected device")} will be cut off.`;
}

/** What is changing, as the server's reasons name it before what it changed from and to, and the verb it has there. */
const NOT_DONE_YET: readonly (readonly [RegExp, string])[] = [
  [/^(console [AB]) moved(?= \()/i, "$1 will move"],
  [/^((?:console A (?:host|OSC port)|peer|console A's discovery port|the bridge's [a-z ]+|the (?:OSC|native) bridge's [a-z ]+)) changed\b/i, "$1 will change"],
  [/^(profile ".*") now matches(?= other devices )/, "$1 will match"],
  [/^(profile ".*") removed(?=: its devices go)/, "$1 will be removed"],
];

/** Who a console about to move cuts off, for a reason that does not say it ("" for any other one). */
function consequenceOfMove(text: string): string {
  const move = /^console [AB] will move \(([^)]*)\) while (?:devices are routed to it|tablets find the bridge through it)$/i.exec(text);
  const [, change = ""] = move ?? [];
  if (!move) {
    return "";
  }
  // The OSC port alone, on the same host: only the OSC bridge talks to it; the native port, the native one.
  const osc = /^(.+):\d+ -> \1:\d+$/.test(change);
  return `: connected ${change.includes(" native port ") ? "tablets" : osc ? "OSC apps" : "devices"} are cut off`;
}

/**
 * Show mode's reasons as the question lists them, each once: a sentence, arrows, no API wording
 * (humaniseSyncText), consoles by their name, and what is asked about told as what will happen, the
 * server naming it in the past ("console A moved (…)"). Left as it is where it is past: a listener or the
 * bridge turned back on after its console or its port changed. A console moving cuts off the apps on it, and console
 * A moving while tablets only find the bridge through it all of them, on console B too: said, the reason
 * not saying it.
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
    text = humaniseSyncText(text).replace(/\bconsole ([AB])\b/g, "Console $1");
    return text.charAt(0).toUpperCase() + text.slice(1);
  });
  return [...new Set(shown.filter((text) => text !== ""))];
}

/**
 * What the server asks about a change (a dry run's `asks`), read before the page asks its own question of
 * one that does more than that question says: whatever the page knows of show mode, which may be out of
 * date. Null when the server refused the change: nothing to ask, its reason is in the mutation's error.
 * The mutation is reset once answered, nothing having been saved.
 */
export async function askServerFirst(probe: () => Promise<{ asks?: ChangeAsks }>, reset: () => void): Promise<ChangeAsks | null> {
  try {
    const { asks } = await probe();
    reset();
    return asks ?? { showMode: false, reasons: [], told: [] };
  } catch {
    return null;
  }
}

/** How a send ended: saved; the operator said no (or `ask` gave up); or an error other than show mode's. */
export type ShowModeSendOutcome = "saved" | "declined" | "failed";

/**
 * Sends a change, with `confirm: true` from the start only when the page asked the operator about it
 * before sending (`confirmed`: the page's own question, answered yes, while show mode looked on).
 * Whenever show mode refuses it (`refusalOf`: the server's reasons for a 403, null for any other
 * error), the mutation is reset and the operator is asked with those reasons (`ask`), and it is sent
 * again, with `confirm: true`, only on a yes. Never silently: not after `confirm: true` (the settings
 * it depends on changed since), nor when it went without (show mode turned on since the page read
 * it), the page's own question answered or not: the server's reasons are what the operator confirms.
 * Any other error is never sent again, and not reset (it stays on screen).
 * `send` gets, with a yes, how many connected devices the question answered said are cut off (`devices`
 * for the page's own, else what the refusal said; undefined: none said), and what it said the change does
 * (`told`, the same way): the server asks again when there is more by then.
 */
export async function sendWithShowModeConfirm(opts: {
  confirmed: boolean;
  devices?: number | undefined;
  told?: readonly ToldAsk[] | undefined;
  send: (confirmed: boolean, devices?: number, told?: readonly ToldAsk[]) => Promise<unknown>;
  refusalOf: (err: unknown) => readonly string[] | null;
  reset: () => void;
  ask: (refusal: ShowModeRefusal) => Promise<boolean>;
}): Promise<ShowModeSendOutcome> {
  let confirmed = opts.confirmed;
  let devices = opts.devices;
  let told = opts.told;
  for (;;) {
    try {
      await opts.send(confirmed, devices, told);
      return "saved";
    } catch (err) {
      const reasons = opts.refusalOf(err);
      if (reasons === null) {
        return "failed";
      }
      opts.reset();
      const counted = showModeDevicesOf(err);
      if (!(await opts.ask({ reasons, afterConfirm: confirmed, ...(counted === undefined ? {} : { devices: counted }) }))) {
        return "declined";
      }
      confirmed = true;
      devices = counted;
      told = showModeToldOf(err);
    }
  }
}
