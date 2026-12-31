// What the Sync tab's Save, OFF and ON send, and what the page says once they are answered, apart
// from React so that they can be tested: WingSyncTab wires them to its mutations, state and line.

import { ApiError } from "../api/api-error.js";
import type { WingSyncConfig, WingSyncSettings } from "../../../shared/sync-dto.js";
import { devicesCutOffText } from "./show-mode-confirm.js";
import { offKeptServerSettings, riskySyncChanges, SYNC_OFF_REQUEST } from "./sync-model.js";

/** The page's settings without `enabled`, which the Live switch alone sets: what a Save sends of them (see settingsToSaveOver). */
export function settingsToSave({ enabled: _enabled, ...settings }: WingSyncConfig): WingSyncSettings {
  return settings;
}

/** `value` as JSON, object keys sorted: two values holding the same data read the same. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v !== null && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v,
  );
}

/** Whether two sets of sync settings hold the same values, `enabled` aside (the switch's). */
export function sameSettings(a: WingSyncConfig | WingSyncSettings, b: WingSyncConfig | WingSyncSettings): boolean {
  return canonical({ ...a, enabled: undefined }) === canonical({ ...b, enabled: undefined });
}

/**
 * Whether the Sync tab holds a draft the server does not: edits that differ from the saved settings
 * (`saved`, or, not known yet, the settings the edits started from). `enabled` aside, as everywhere.
 */
export function syncDraftPending(edits: WingSyncConfig | null, saved: WingSyncConfig | null | undefined, editsFrom: WingSyncConfig | null): boolean {
  if (edits === null) {
    return false;
  }
  const base = saved ?? editsFrom;
  return base === null || !sameSettings(edits, base);
}

type SettingKey = Exclude<keyof WingSyncConfig, "enabled">;

/** The settings a Save carries, as the tab names them, in the order it shows them. */
const SETTING_LABELS = {
  peerHost: "console B's host",
  peerOscPort: "console B's OSC port",
  master: "master console",
  direction: "default direction",
  scopes: "default scopes",
  syncAll: "sync all channels and aux",
  strips: "strips",
} as const satisfies Record<SettingKey, string>;
const SETTING_KEYS = Object.keys(SETTING_LABELS) as SettingKey[];

/** A list whose order means nothing, as a set: each item's canonical form, sorted, once. */
function asSet(items: readonly unknown[]): string {
  return canonical([...new Set(items.map(canonical))].sort());
}

/** Whether a setting holds the same value in both: the default scopes and the strips (each one's own scopes too) as sets. */
function sameSetting(key: SettingKey, a: WingSyncConfig[SettingKey], b: WingSyncConfig[SettingKey]): boolean {
  if (key === "scopes" && Array.isArray(a) && Array.isArray(b)) {
    return asSet(a) === asSet(b);
  }
  if (key === "strips" && Array.isArray(a) && Array.isArray(b)) {
    const strip = (s: unknown): unknown => (s !== null && typeof s === "object" && "scopes" in s && Array.isArray(s.scopes) ? { ...s, scopes: asSet(s.scopes) } : s);
    return asSet(a.map(strip)) === asSet(b.map(strip));
  }
  return canonical(a) === canonical(b);
}

/**
 * The settings a Save sends (settingsToSave), each one the operator left as it was when the edits
 * started (`started`: the server's settings then) taken from the server's latest (`latest`): the page
 * holds a whole copy of the settings from its first edit, and sending back what it holds of the
 * others would revert a change made elsewhere meanwhile. The ones edited are sent as on screen.
 */
export function settingsToSaveOver(draft: WingSyncConfig, started: WingSyncConfig, latest: WingSyncConfig): WingSyncSettings {
  const pick = <K extends SettingKey>(key: K): WingSyncConfig[K] => (sameSetting(key, draft[key], started[key]) ? latest[key] : draft[key]);
  return {
    peerHost: pick("peerHost"),
    peerOscPort: pick("peerOscPort"),
    master: pick("master"),
    direction: pick("direction"),
    scopes: pick("scopes"),
    syncAll: pick("syncAll"),
    strips: pick("strips"),
  } satisfies Record<SettingKey, unknown>;
}

/**
 * What the edits still on screen after an answered Save start from (the page's `editsFrom`, the
 * `started` of its next Save): a setting the Save sent as edited (on screen otherwise than where the
 * edits started) from the server's answer, which holds it as saved; one the Save left as it was from
 * where the edits started still, as the screen shows it: a change that landed there elsewhere is the
 * server's, and the next Save must not send the screen's value back over it. Not re-based, a setting
 * saved and then edited back to where the edits started read as left as it was, and went out as the
 * server's latest: the change back silently lost.
 */
export function editsFromAfterSave(started: WingSyncConfig, draft: WingSyncConfig, answered: WingSyncConfig): WingSyncConfig {
  const from = <K extends SettingKey>(key: K): WingSyncConfig[K] => (sameSetting(key, draft[key], started[key]) ? started[key] : answered[key]);
  return {
    enabled: answered.enabled,
    peerHost: from("peerHost"),
    peerOscPort: from("peerOscPort"),
    master: from("master"),
    direction: from("direction"),
    scopes: from("scopes"),
    syncAll: from("syncAll"),
    strips: from("strips"),
  } satisfies Record<keyof WingSyncConfig, unknown>;
}

/**
 * What a Save asks about before it goes ("Change a running sync?"): what `sent` changes from `base`,
 * the server's settings the Save is made over, sync on or off as it is there (the Save never switches
 * it). Not over the settings last shown: a change made elsewhere and not shown yet (sync turned on,
 * console B moved) would be missed, or asked about as this Save's own.
 */
export function saveRisks(sent: WingSyncSettings, base: WingSyncConfig): string[] {
  return riskySyncChanges(base, { ...sent, enabled: base.enabled });
}

/**
 * Show mode's `reasons` that are not sync's own (the bridge's: devices routed to console B, cut off or
 * moved): sync's are what saveRisks says already, in the tab's words (syncChangesNeedingConfirm).
 */
export function reasonsBesideSync(reasons: readonly string[]): string[] {
  return reasons.filter((reason) => !/^(?:turns sync on$|master [AB] -> |direction \w+ -> |peer changed \(|\w+ \d+ (?:starts syncing to|gains) )/.test(reason));
}

/**
 * The server's `reasons`, as shown (showModeReasonsShown), beside the page's own `lines`: where those say already
 * that Console B's address or port changes, the server's line keeps only what they do not say, who is cut off:
 * how many (`devices`, the server's count), said after the reasons where it is not in one's place, as on the Config tab.
 */
export function besideConsoleBLine(lines: readonly string[], reasons: readonly string[], devices?: number): string[] {
  const cutOff = devicesCutOffText(devices, reasons);
  const counted = cutOff === null ? [] : [cutOff];
  if (!lines.some((line) => /^Console B(?:'s OSC port)? changes from /.test(line))) {
    return [...reasons, ...counted];
  }
  const beside = reasons.map((reason) =>
    reason.replace(
      /^Console B will move \([^)]*\) while devices are routed to it: connected (.+) are cut off$/,
      (_, who: string) => cutOff ?? `Connected ${who} routed to Console B will be cut off.`,
    ),
  );
  return [...new Set([...beside, ...counted])];
}

/**
 * The line the risk dialog ("Change a running sync?", "Turn live sync on?") adds while show mode is
 * on: accepting it sends `confirm: true`, so show mode does not stop the save (it asks again only when
 * the settings changed after the confirmation). The Sync now dialog says the same. Null while off.
 */
export function riskShowModeNote(showMode: boolean, confirmLabel: string): string | null {
  return showMode ? `Show mode is on. \u201c${confirmLabel}\u201d is your confirmation: the change applies live, during the show.` : null;
}

/** The tab's names of `keys`, joined. */
const labelsOf = (keys: readonly SettingKey[]): string => keys.map((key) => SETTING_LABELS[key]).join(", ");

/**
 * What the page says once its Save is answered, and whether its edits stay on screen. `sent`: the
 * settings sent (no `enabled`); `base`: the server's settings the Save was made over (what the
 * switch showed included); `answered`: the settings the server saved; `started`: the server's
 * settings the edits started from. A setting the Save changed is the server's now, as it saved it (a
 * host trimmed, its brackets dropped): nothing to compare, but when it was changed elsewhere while
 * the edits were made (`base` differs from `started`), the Save replaced that change: it is named,
 * never "Saved." alone. One the Save left as it was reads otherwise only when another change landed
 * first (another client, a tool, laid under the Save): the edits then stay, Discard showing the
 * server's version, and the settings are named. Sync turned on or off meanwhile is said too: the
 * Save itself never switches it.
 */
export function saveOutcome(sent: WingSyncSettings, base: WingSyncConfig, answered: WingSyncConfig, started: WingSyncConfig): { notice: string; keepEdits: boolean } {
  const switched = answered.enabled === base.enabled ? "" : answered.enabled ? " Live sync was turned on meanwhile: it is on." : " Live sync was turned off meanwhile: it is off.";
  const landed = SETTING_KEYS.filter((key) => sameSetting(key, sent[key], base[key]) && !sameSetting(key, answered[key], base[key]));
  const replaced = SETTING_KEYS.filter((key) => !sameSetting(key, sent[key], base[key]) && !sameSetting(key, base[key], started[key]));
  if (landed.length === 0) {
    const over = replaced.length === 0 ? "Saved." : `Saved, over a change made elsewhere while you were editing (${labelsOf(replaced)}): yours replaced it.`;
    return { notice: `${over}${switched}`, keepEdits: false };
  }
  const also = replaced.length === 0 ? "" : ` It also replaced a change made elsewhere while you were editing (${labelsOf(replaced)}).`;
  return {
    notice: `Saved, but another change landed first (${labelsOf(landed)}): the server's settings differ from your screen, which still shows your edits (Discard shows the server's).${also}${switched}`,
    keepEdits: true,
  };
}

/** How the OFF button's request went, and what the page says about it (null: the error is in the bar). */
export interface SyncOffResult {
  readonly ok: boolean;
  readonly notice: string | null;
}

/**
 * The OFF button (WingSyncTab.turnOff): sends SYNC_OFF_REQUEST (`{ enabled: false }` alone) at once,
 * never after the page's own save in flight: the server applies the two in the order they arrive,
 * and the OFF turns off whatever is in force when its turn comes, that save's settings included.
 * The save is awaited only to say what became of the page's edits. `shown`: the settings the page
 * showed when the OFF was sent; `saving`: the page's save in flight (resolves with the settings it
 * saved, or null when it saved nothing), null when there is none; `after()`: read once both are over.
 */
export async function sendSyncOff(io: {
  send: (request: typeof SYNC_OFF_REQUEST) => Promise<{ config: WingSyncConfig }>;
  shown: WingSyncConfig;
  saving: Promise<WingSyncConfig | null> | null;
  after: () => { readonly hasEdits: boolean; readonly abandoned: boolean; readonly failedSave: boolean };
}): Promise<SyncOffResult> {
  const saving = io.saving?.catch(() => null) ?? null;
  let answered: WingSyncConfig;
  try {
    answered = (await io.send(SYNC_OFF_REQUEST)).config;
  } catch {
    return { ok: false, notice: null };
  }
  const savedBySave = saving ? await saving : null;
  const { hasEdits, abandoned, failedSave } = io.after();
  if (abandoned) {
    return { ok: true, notice: "Your edits were not saved: live sync was turned off." };
  }
  if (savedBySave) {
    return { ok: true, notice: "Live sync is off. Your changes were saved." };
  }
  if (failedSave) {
    return { ok: true, notice: "Live sync is off. Your edits were not saved." };
  }
  if (offKeptServerSettings(io.shown, answered)) {
    return {
      ok: true,
      notice: hasEdits
        ? "Live sync is off. The server kept its own settings. Your screen still shows your unsaved edits; Discard shows the server's version."
        : "Live sync is off. Its settings were changed elsewhere meanwhile: the screen shows them now.",
    };
  }
  return { ok: true, notice: "Live sync is off." };
}

/**
 * What the page says once its ON is answered with `answered`. Off: an OFF from elsewhere, sent
 * before this ON arrived, landed first (the ON was sent while sync was on there: as it was, it
 * changed nothing).
 */
export function onOutcomeNotice(answered: WingSyncConfig): string {
  return answered.enabled
    ? "Live sync is on."
    : "Live sync is still off: it was turned off elsewhere just before this ON was saved. Turn it on again if you still want it.";
}

/** The `code` of PUT /sync/config's 500 when the OFF is in force but could not be saved (WingSyncOffNotSavedError). */
export const SYNC_OFF_NOT_SAVED = "sync_off_not_saved";

/**
 * The alert's first words when the OFF request failed, from its error alone, never from settings
 * read before it (which may still say on): the server's code says when the OFF is in force but could
 * not be saved; any other failure (no answer, a refusal) may have left sync on.
 */
export function offFailedLead(error: unknown): string {
  return error instanceof ApiError && error.code === SYNC_OFF_NOT_SAVED
    ? "Live sync is off, but turning it off was not saved."
    : "Live sync may still be on: it could not be turned off.";
}

/**
 * The settings an ON (WingSyncTab.turnOn) is made over, which decide what it asks: the server's as
 * the page last read them (`latest`). After an OFF that failed (`afterFailedOff`) they are read
 * again first (`refresh`, null when that fails): the OFF may be in force all the same, not saved,
 * while a copy read before it still says on, and an ON made over that copy would not ask "Turn live
 * sync on?". Not read again, sync is taken as off, so that the ON asks.
 */
export async function onBase(io: {
  latest: () => WingSyncConfig;
  afterFailedOff: boolean;
  refresh: () => Promise<WingSyncConfig | null>;
}): Promise<WingSyncConfig> {
  if (!io.afterFailedOff) {
    return io.latest();
  }
  return (await io.refresh()) ?? { ...io.latest(), enabled: false };
}
