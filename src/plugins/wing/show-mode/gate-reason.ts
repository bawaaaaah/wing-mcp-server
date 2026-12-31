// What a show-mode gate finds in a change (GateReason), and the words shared by the refusals built on it.

import { createHash } from "node:crypto";
import type { MovingDevices, ToldAsk } from "#shared/change-asks.js";
import type { BridgeListener } from "./bridge-record.js";

/** The devices connected to the bridge now, by the listener that serves them. */
export interface ConnectedDevices {
  /** OSC apps heard lately (the OSC bridge forgets a silent one). */
  readonly osc: number;
  readonly native: number;
}

/**
 * One thing a change would newly do live: its words, and what kind of change it is, which decides the
 * advice of the refusals (a refusal never reads the words back).
 */
export type GateReason = {
  readonly text: string;
  /** What this save changes there is on the Config tab only: the Bridge tab, where the rest of the bridge is set, does not edit it. */
  readonly tab?: "config" | undefined;
  /**
   * What a yes to it covers (toldOf): its words when absent. Given where they say who is connected now (each thing
   * apart from how many it is done to, so that fewer is not another question), or less than what decides it (toldBy).
   */
  readonly told?: readonly ToldAsk[];
} & (
  | {
      /**
       * - "sync-console-a": console A replaced (host or OSC port) under a running sync;
       * - "console-a": console A's address changing under the devices routed to it;
       * - "discovery-host": console A's host changing while the bridge answers discovery in its name,
       *   no device being routed to it;
       * - "console-a-live": console A's address changing under a running listener of the bridge (OSC,
       *   native), no device being routed to it: the listener restarts, which cuts its apps off;
       * - "console-a-back-on": a listener turned back on for another console A than it last ran for;
       * - "listener": a setting of the bridge's own that restarts a running listener, or that discovery announces;
       * - "bridge-on": the bridge, or the first of its listeners, turned on with another routing than it last ran with;
       * - "other": the rest.
       */
      readonly kind: "sync-console-a" | "console-a" | "discovery-host" | "console-a-live" | "console-a-back-on" | "listener" | "bridge-on" | "other";
    }
  /** The native or the discovery port only; `backOn`: not in use before, it is being turned back on at another port. */
  | { readonly kind: "port"; readonly port: "native" | "discovery"; readonly backOn: boolean }
  /** The bridge, or a part of it, turned off while devices are connected to it (discovery: to the native bridge it announces). */
  | { readonly kind: "part-off"; readonly part: BridgeListener | "bridge"; /** How many. */ readonly devices: number }
  /** Console B's address changing under the devices routed to it; `devices`: the connected ones it cuts off, by the listener that serves them; undefined: the bridge served nobody. */
  | { readonly kind: "console-b"; readonly devices: ConnectedDevices | undefined }
  /** More of the console read-only for bridged apps (bridgeRightsChangesNeedingConfirm). */
  | { readonly kind: "rights" }
  /** Web origins the native bridge lets in no more (bridgeOriginsChangesNeedingConfirm). */
  | { readonly kind: "origins" }
  /** The connected devices that go to the other console, how many to each. */
  | { readonly kind: "moving"; readonly to: MovingDevices }
);

/** `value` in a few characters: the words of a reason do not say all of it, and a yes is to this one. */
export const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);

/**
 * What a yes to `text` covers where the same words may stand for another change: `decided`, what it goes from and to
 * (and who it concerns, connected or not), and the connected devices it is done to, where it is done to some.
 */
export const toldBy = (text: string, decided: unknown, devices = 0): readonly ToldAsk[] => [{ ask: `${text} ${digest(decided)}`, ...(devices > 0 ? { devices } : {}) }];

/** A reason of no kind of its own, `decided` as for toldBy. */
export const other = (text: string, decided: unknown, devices?: number): GateReason => ({ kind: "other", text, told: toldBy(text, decided, devices) });
export const textsOf = (reasons: readonly GateReason[]): string[] => reasons.map((reason) => reason.text);
/** What `reasons` say the change does, for a client to send back with the operator's yes (ChangeAsks.told, a 403's `told`). */
export function toldOf(reasons: readonly GateReason[]): ToldAsk[] {
  return reasons.flatMap((reason) => reason.told ?? [{ ask: reason.text }]);
}
/** Whether `now` holds something `confirmed` does not: a thing not told, or one done to more connected devices than told. */
export function beyondTold(now: readonly ToldAsk[], confirmed: readonly ToldAsk[]): boolean {
  const told = new Map(confirmed.map(({ ask, devices }) => [ask, devices ?? 0]));
  return now.some(({ ask, devices = 0 }) => devices > (told.get(ask) ?? -1));
}
/** What an ask says in words, without the digest of what decides it (toldBy). */
const wordsOf = (ask: string): string => ask.replace(/ [0-9a-f]{16}$/, "");
/**
 * Whether `now` says nothing in words that `confirmed` did not, as many times at most, nor to more connected devices: where it is
 * beyondTold all the same, the state the change starts from is another one, rather than the change doing more.
 */
export function saysNoMore(now: readonly ToldAsk[], confirmed: readonly ToldAsk[]): boolean {
  const said = (asks: readonly ToldAsk[]): Map<string, { times: number; devices: number }> => {
    const all = new Map<string, { times: number; devices: number }>();
    for (const { ask, devices = 0 } of asks) {
      const { times, devices: others } = all.get(wordsOf(ask)) ?? { times: 0, devices: 0 };
      all.set(wordsOf(ask), { times: times + 1, devices: others + devices });
    }
    return all;
  };
  const then = said(confirmed);
  return [...said(now)].every(([words, { times, devices }]) => {
    const was = then.get(words);
    return was !== undefined && times <= was.times && devices <= was.devices;
  });
}
export const counted = (n: number, one: string): string => `${n} connected ${one}${n === 1 ? "" : "s"}`;

/**
 * Said at the end of a refusal that asks for a confirmation: how many connected devices the change cuts
 * off, and how to confirm it for that many. A tool's caller has only this message. "" when the change cuts
 * nobody off by itself (`devices` undefined: it stops and restarts no listener).
 */
export function confirmedDevicesNote(devices: number | undefined): string {
  if (devices === undefined) {
    return "";
  }
  const cut = devices === 0 ? "No connected device is" : `${counted(devices, "device")} ${devices === 1 ? "is" : "are"}`;
  return ` ${cut} cut off: send confirmedDevices: ${devices} with it, so that more by then are asked about again.`;
}

/** Nothing but the bridge's own listener settings: no device goes to another console, the words of a refusal say so. */
export function onlyListenerSettings(reasons: readonly GateReason[]): boolean {
  return reasons.length > 0 && reasons.every((reason) => reason.kind === "listener");
}

/** What a bridge change does, in the words of its refusals ("this bridge change …"): each kind of effect among `reasons`, once. */
export function bridgeChangeEffect(reasons: readonly GateReason[]): string {
  const has = (...kinds: GateReason["kind"][]): boolean => reasons.some((reason) => kinds.includes(reason.kind));
  // Listeners restart when devices move, too: the move is what is said.
  const moves = reasons.some(({ kind }) => kind !== "listener" && kind !== "part-off" && kind !== "rights" && kind !== "origins");
  const effects = [
    ...(moves ? ["moves devices to another console"] : has("listener") ? ["restarts what devices are connected to, or changes how they find it"] : []),
    ...(has("part-off")
      ? [reasons.some((reason) => reason.kind === "part-off" && reason.part === "bridge") ? "turns the bridge off under connected devices" : "turns off a part of the bridge connected devices use"]
      : []),
    ...(has("rights") ? ["makes more of the console read-only for bridged apps"] : []),
    ...(has("origins") ? ["stops letting in web pages the native bridge lets in"] : []),
  ];
  return effects.join(" and ");
}
