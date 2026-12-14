// What the Sync tab's Save, OFF and ON send, and what the page says once they are answered, apart
// from React so that they can be tested: WingSyncTab wires them to its mutations, state and line.

import type { WingSyncConfig, WingSyncSettings } from "../api/sync-types.js";
import { offKeptServerSettings, SYNC_OFF_REQUEST } from "./sync-model.js";

/** The settings a Save sends: the page's draft without `enabled`, which the Live switch alone sets. */
export function settingsToSave(draft: WingSyncConfig): WingSyncSettings {
  const settings: WingSyncSettings = { ...draft, enabled: undefined };
  delete settings.enabled;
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
  if (key === "scopes" && Array.isArray(a) && Array.isArray(b)) return asSet(a) === asSet(b);
  if (key === "strips" && Array.isArray(a) && Array.isArray(b)) {
    const strip = (s: unknown): unknown => (s !== null && typeof s === "object" && "scopes" in s && Array.isArray(s.scopes) ? { ...s, scopes: asSet(s.scopes) } : s);
    return asSet(a.map(strip)) === asSet(b.map(strip));
  }
  return canonical(a) === canonical(b);
}

/**
 * What the page says once its Save is answered, and whether its edits stay on screen. `sent`: the
 * settings sent (no `enabled`); `base`: the server's settings the Save was made over (what the
 * switch showed included); `answered`: the settings the server saved. A setting the Save changed is
 * the server's now, as it saved it (a host trimmed, its brackets dropped): nothing to compare. One it
 * left as it was reads otherwise only when another change landed first (another client, a tool, laid
 * under the Save): the edits then stay, Discard showing the server's version, and the settings are
 * named. Sync turned on or off meanwhile is said too: the Save itself never switches it.
 */
export function saveOutcome(sent: WingSyncSettings, base: WingSyncConfig, answered: WingSyncConfig): { notice: string; keepEdits: boolean } {
  const switched = answered.enabled === base.enabled ? "" : answered.enabled ? " Live sync was turned on meanwhile: it is on." : " Live sync was turned off meanwhile: it is off.";
  const landed = SETTING_KEYS.filter((key) => sameSetting(key, sent[key], base[key]) && !sameSetting(key, answered[key], base[key]));
  if (landed.length === 0) return { notice: `Saved.${switched}`, keepEdits: false };
  return {
    notice: `Saved, but another change landed first (${landed.map((key) => SETTING_LABELS[key]).join(", ")}): the server's settings differ from your screen, which still shows your edits (Discard shows the server's).${switched}`,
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
  if (abandoned) return { ok: true, notice: "Your edits were not saved: live sync was turned off." };
  if (savedBySave) return { ok: true, notice: "Live sync is off. Your changes were saved." };
  if (failedSave) return { ok: true, notice: "Live sync is off. Your edits were not saved." };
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

/**
 * The alert's first words when the OFF request failed, from the settings and status read since
 * (`savedOn`: the settings in force say on; `offNotSaved`: the status's): sync may be off all the
 * same, in force but not saved, when the server could not write it.
 */
export function offFailedLead(savedOn: boolean, offNotSaved: string | null): string {
  if (offNotSaved !== null) return "Live sync is off, but turning it off was not saved.";
  return savedOn ? "Live sync is still on: it could not be turned off." : "Live sync is off.";
}
