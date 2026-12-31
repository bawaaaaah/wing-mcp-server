import { partText, refusalParts, withoutKey, type FieldProblem, type RefusalPart } from "../api/api-error.js";
import { normalizePeerHost } from "../../../shared/console-host.js";
import { withoutStaleHostNotes } from "../../../shared/field-problem.js";
import { createDraftStore, type DraftStore } from "../components/draft-store.js";
import type { ChangeAsks, Confirmation } from "../../../shared/change-asks.js";
import { confirmation, sendWithShowModeConfirm, showModeReasonsOf, type ShowModeRefusal } from "./show-mode-confirm.js";

/**
 * The Config tab's draft: only the settings edited in the form, by setting, each with the value it
 * had when its edit started (its base). Save sends those settings alone (PATCH, each with its base as
 * `expect`) and the server lays them over the config in force: nothing the form did not edit is sent,
 * so a change made elsewhere meanwhile (Sync turned off, the bridge, show mode, the box map, a tool)
 * is never put back from the page's copy. A setting changed elsewhere since its edit started is a
 * conflict: shown, and refused by the server, rather than overwritten unseen.
 */
export interface ConfigLeafDraft {
  /** As edited (undefined: a number field cleared, saved as the setting's default). */
  value: unknown;
  /** The setting's value when the edit started. */
  base: unknown;
}

/** The edited settings, by name. Null: nothing edited. Never empty. */
export type ConfigDraft = Readonly<Record<string, ConfigLeafDraft>>;

type Values = Readonly<Record<string, unknown>>;

interface SchemaProperty {
  type?: unknown;
  enum?: unknown;
}

/** One setting set by PATCH /api/plugins/wing/config (see ConfigLeafEdit on the server). */
export interface ConfigPatchEdit {
  path: string[];
  value: unknown;
  expect: unknown;
}

/** An edited setting whose value changed elsewhere since its edit started. */
export interface ConfigConflict {
  key: string;
  base: unknown;
  current: unknown;
  mine: unknown;
}

/** The Config tab's draft, held across the tab, the page and a new sign-in (see DraftStore). */
export const configDraftStore: DraftStore<ConfigDraft> = createDraftStore<ConfigDraft>("Config settings");

/**
 * Whether two values of a setting are the same: as JSON carries them (-0 is 0), absent and undefined
 * read as null (a setting not in the config is one at its default). The server's PATCH compares with
 * the very same rule (sameSettingValue, src/core/plugin.ts; test/web/config-edits.test.ts checks
 * they agree): a value one side reads as unchanged is never a conflict to the other.
 */
export function sameSetting(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}
const same = sameSetting;

function isLeaf(property: SchemaProperty | undefined): boolean {
  return property !== undefined && (Array.isArray(property.enum) || ["string", "number", "integer", "boolean"].includes(String(property.type)));
}

/**
 * The settings the Config tab edits: the schema's top-level strings, numbers and booleans. Not
 * `sync` (the Sync tab's, which never sends `enabled` unless the operator changes it), nor the lists
 * and maps another tab or tool owns (profiles, safes, the box map), nor the server's own records.
 */
export function configFormFields(schema: unknown): string[] {
  const properties = (schema as { properties?: Record<string, SchemaProperty> } | undefined)?.properties ?? {};
  return Object.keys(properties).filter((key) => isLeaf(properties[key]));
}

/** The schema the form renders: only configFormFields. */
export function configFormSchema<S>(schema: S): S {
  const properties = (schema as { properties?: Record<string, SchemaProperty> } | undefined)?.properties;
  if (!properties) {
    return schema;
  }
  const fields = new Set(configFormFields(schema));
  return { ...schema, properties: Object.fromEntries(Object.entries(properties).filter(([key]) => fields.has(key))) };
}

/**
 * The draft once the form reads `value`. `mounted` is what the form was given when it mounted (its
 * state starts from it): a setting the form still reads as it was given, and not in the draft, is not
 * edited by the form, whatever the config holds now. A new edit's base is what the form was given (what
 * the operator saw); an edit already held keeps its own. Back to its base, a setting leaves the draft;
 * none left: null. Except while its save is under way (`inFlight`: the draft being sent, see
 * configSaveInFlight) with another value: typed back, it is still an edit, over what that save lands.
 * Every setting of `fields` named by either value or the draft is read, so one the form dropped (a
 * number cleared) counts too.
 */
export function configDraftAfterChange(prev: ConfigDraft | null, mounted: Values, value: Values, fields: readonly string[], inFlight: ConfigDraft | null = null): ConfigDraft | null {
  const own = new Set(fields);
  const keys = new Set([...Object.keys(value), ...Object.keys(mounted), ...Object.keys(prev ?? {})].filter((key) => own.has(key)));
  const next: Record<string, ConfigLeafDraft> = {};
  for (const key of keys) {
    const held = prev !== null && Object.hasOwn(prev, key) ? prev[key] : undefined;
    const now = value[key];
    if (!held && same(now, mounted[key])) {
      continue;
    }
    const base = held ? held.base : mounted[key];
    const sending = inFlight !== null && Object.hasOwn(inFlight, key) ? inFlight[key] : undefined;
    if (same(now, base) && !(sending && !same(now, sending.value))) {
      continue;
    }
    next[key] = { value: now, base };
  }
  return Object.keys(next).length === 0 ? null : next;
}

/** What the form shows: the config as it is now, the edited settings over it. */
export function configFormValue(current: Values, draft: ConfigDraft | null): Record<string, unknown> {
  const shown: Record<string, unknown> = { ...current };
  for (const [key, leaf] of Object.entries(draft ?? {})) {
    shown[key] = leaf.value;
  }
  return shown;
}

/**
 * Whether the form, showing `shown`, is out of step with `current` (the config in force): a setting it
 * shows that is not in the draft and differs from what is in force. Only then does it need to mount
 * again on the config (which loses the focus and the cursor of the field being typed in); a config
 * that changed only where the draft has edits, or to what the form shows already, needs nothing.
 */
export function configFormOutOfStep(shown: Values, current: Values, draft: ConfigDraft | null, fields: readonly string[]): boolean {
  return fields.some((key) => !(draft !== null && Object.hasOwn(draft, key)) && !same(shown[key], current[key]));
}

/** What the Config form was mounted with (see WingConfigForm): its key, the config then, and the value it was given. */
export interface ConfigFormMount {
  key: number;
  current: Values;
  value: Values;
}

/**
 * The form's mount once the config in force is `current` (a save read back, a change elsewhere):
 * mounted again on it (a new key) when the form, showing `shown`, is out of step with it
 * (configFormOutOfStep); else the same mount, its `value` brought up to the config as it is with the
 * draft over it, without mounting again (the focus and cursor kept). `value` is what a setting the
 * form reads unchanged is compared with: left as it was mounted, a setting saved since read as an
 * edit back to its old value the next time any field changed, with a stale base (a later Save then
 * put it back over a value changed elsewhere, no conflict).
 */
export function configFormOnNewConfig(mounted: ConfigFormMount, current: Values, shown: Values | null, draft: ConfigDraft | null, fields: readonly string[]): ConfigFormMount {
  const outOfStep = configFormOutOfStep(shown ?? mounted.value, current, draft, fields);
  return { key: outOfStep ? mounted.key + 1 : mounted.key, current, value: configFormValue(current, draft) };
}

/** Whether the draft holds an edit. */
export function configDraftPending(draft: ConfigDraft | null): boolean {
  return draft !== null && Object.keys(draft).length > 0;
}

/**
 * The edited settings whose value in `current` is no longer their base: changed elsewhere since. Not
 * one `current` holds as edited: nothing of anyone's to overwrite (see configDraftSettled). What was edited as
 * it is sent (settingAsSent), not as typed.
 */
export function configConflicts(draft: ConfigDraft | null, current: Values): ConfigConflict[] {
  return Object.entries(draft ?? {})
    .map(([key, leaf]) => ({ key, base: leaf.base ?? null, current: current[key] ?? null, mine: settingAsSent(key, leaf.value) }))
    .filter(({ base, current: now, mine }) => !same(now, base) && !same(now, mine));
}

/**
 * An edited setting as PATCH sends it (null: its default): the console's host and the bridge's interface as the
 * server saves them (a space pasted with one is no part of it).
 */
function settingAsSent(key: string, value: unknown): unknown {
  if (typeof value !== "string") {
    return value ?? null;
  }
  return key === "host" ? normalizePeerHost(value) : key === "bridgeBindAddress" ? value.trim() : value;
}

/**
 * The draft without the edits `current` already holds (a save whose answer was lost, the same value
 * set elsewhere): the very draft when there is none, null when nothing is left.
 */
export function configDraftSettled(draft: ConfigDraft | null, current: Values): ConfigDraft | null {
  if (draft === null) {
    return null;
  }
  const left = Object.entries(draft).filter(([key, leaf]) => !same(current[key], leaf.value));
  if (left.length === Object.keys(draft).length) {
    return draft;
  }
  return left.length === 0 ? null : Object.fromEntries(left);
}

/**
 * The values in force a 409 from PATCH names (its body's `conflicts`, each with the setting's `actual`
 * value), by setting: what the conflict note shows, without waiting for the config to be read again.
 * Empty when the body lists none the Config tab edits (one path, one setting).
 */
export function refusedSettingValues(body: unknown): Record<string, unknown> {
  const conflicts = typeof body === "object" && body !== null ? (body as { conflicts?: unknown }).conflicts : undefined;
  if (!Array.isArray(conflicts)) {
    return {};
  }
  const values: Record<string, unknown> = {};
  for (const conflict of conflicts as unknown[]) {
    if (typeof conflict !== "object" || conflict === null) {
      continue;
    }
    const { path, actual } = conflict as { path?: unknown; actual?: unknown };
    if (!Array.isArray(path) || path.length !== 1 || typeof path[0] !== "string") {
      continue;
    }
    values[path[0]] = actual ?? null;
  }
  return values;
}

/**
 * How the Config tab's last Save went (`conflict`: refused with 409, the settings it names known;
 * `reconnects`: the save changes how the console is reached, which the server applies before it answers;
 * `asking`: show mode's question is open, nothing is applied until it is answered). An error's `httpStatus`: the
 * server's answer (absent: no answer, a network error);
 * `sent`: the draft that Save sent (what a 422 refused, whatever was typed while it was on its way).
 */
export type ConfigSaveStatus =
  | { state: "idle" }
  | { state: "saving"; reconnects: boolean; asking?: boolean }
  | { state: "saved" }
  | { state: "error"; message: string; conflict: boolean; httpStatus?: number; problems?: readonly FieldProblem[] | null; sent?: ConfigDraft };

/**
 * The status the server refuses a well-formed save's value with (each setting named in its message):
 * 422, as every route answers a value refused. A 403 is show mode, a 409 a conflict, a 500 or 502 a
 * failure: none of them is about a value of the form.
 */
export const VALUE_REFUSED_STATUS = 422;

/**
 * The status a server from before the statuses were harmonised refused a value with: 400. Read as a
 * value refused only when its message names a setting ("oscPort: ..."), so a tab open across a
 * server update (or a server not updated yet) still shows it under the field; a 400 naming no setting
 * (a body the server could not read) is said as it is.
 */
export const LEGACY_VALUE_REFUSED_STATUS = 400;

/** The form's setting a refusal's part is about (its field's first segment: "boxPresets.x" is boxPresets), null when it names none. */
const settingOf = (part: RefusalPart): string | null => part.field?.split(".")[0] ?? null;

/**
 * Whether a Save's error is the server refusing a value of the form: a 422 (VALUE_REFUSED_STATUS), or
 * a 400 whose message names a setting (LEGACY_VALUE_REFUSED_STATUS). `fields`: the form's settings;
 * given, the 400 must name one of them.
 */
export function isValueRefusal(status: ConfigSaveStatus, fields?: readonly string[]): boolean {
  if (status.state !== "error" || status.conflict) {
    return false;
  }
  if (status.httpStatus === VALUE_REFUSED_STATUS) {
    return true;
  }
  if (status.httpStatus !== LEGACY_VALUE_REFUSED_STATUS) {
    return false;
  }
  const own = fields ? new Set(fields) : null;
  return refusalParts(status.message, status.problems).some((part) => {
    const key = settingOf(part);
    return key !== null && (own === null || own.has(key));
  });
}

/**
 * The settings whose change makes the server reconnect to the console before it answers the save
 * (WingPlugin.connectionSettingsChanged): the Save button says so meanwhile.
 */
export const CONNECTION_SETTINGS: ReadonlySet<string> = new Set(["host", "oscPort", "oscStrictSourcePort", "discoveryPort", "meterTcpPort", "meterUdpPort"]);

/** Whether saving `draft` reconnects to the console (an edited connection setting). */
export function configSaveReconnects(draft: ConfigDraft | null): boolean {
  return Object.keys(draft ?? {}).some((key) => CONNECTION_SETTINGS.has(key));
}

/**
 * The edits made while a Save is on its way (`sent`: the draft it sends, configSaveInFlight): each
 * setting of the draft not sent, or typed again since. Null when none: what the draft holds is what is
 * being saved, not an unsaved edit.
 */
export function configEditedDuringSave(draft: ConfigDraft | null, sent: ConfigDraft | null): ConfigDraft | null {
  const during = Object.entries(draft ?? {}).filter(([key, leaf]) => {
    const out = sent && Object.hasOwn(sent, key) ? sent[key] : undefined;
    return !out || !same(out.value, leaf.value);
  });
  return during.length === 0 ? null : Object.fromEntries(during);
}

/** The action bar's summary of the draft: "1 setting edited", "3 settings edited", "" for none. */
export function configEditedSummary(draft: ConfigDraft | null): string {
  const n = Object.keys(draft ?? {}).length;
  return n === 0 ? "" : `${n} setting${n === 1 ? "" : "s"} edited`;
}

/** One refusal of a 422: of a setting of the form (its key and label), or of none (`field` null). */
export type ConfigSaveProblem = { readonly field: string; readonly label: string; readonly said: string } | { readonly field: null; readonly said: string };

export interface ConfigSaveProblems {
  readonly text: string;
  readonly byField: Record<string, string>;
  readonly parts: readonly ConfigSaveProblem[];
}

/**
 * A 422 (what it says, refusalParts; or its message, cut up) as the Config tab shows it: each setting
 * by its label rather than its key, not named twice ("oscPort: oscPort must be..." reads "OSC port:
 * must be..."), and by setting (`byField`) for the field to show it. Parts that name no setting of the
 * form are kept as they are. `parts`: the same one by one, each with the setting to go to; a setting
 * refused for two reasons is one of them, saying both.
 */
export function configSaveProblems(refusal: string | readonly RefusalPart[], fields: readonly string[], labelOf: (key: string) => string): ConfigSaveProblems {
  const own = new Set(fields);
  const byField: Record<string, string> = {};
  const parts: ConfigSaveProblem[] = [];
  for (const part of typeof refusal === "string" ? refusalParts(refusal) : refusal) {
    const key = settingOf(part);
    if (key === null || !own.has(key)) {
      parts.push({ field: null, said: partText(part) });
      continue;
    }
    const why = withoutKey(part.message, key);
    // A setting the server names by its key in passing ("the meter port (meterUdpPort)"): by its label.
    const said = (why.charAt(0).toUpperCase() + why.slice(1)).replace(/\((\w+)\)/g, (all, named: string) => (own.has(named) ? `(${labelOf(named)})` : all));
    const at = parts.findIndex((p) => p.field === key);
    byField[key] = at >= 0 ? `${byField[key]} ${said}` : said;
    parts.splice(at >= 0 ? at : parts.length, 1, { field: key, label: labelOf(key), said: byField[key] });
  }
  return { text: parts.map((p) => (p.field === null ? p.said : `${p.label}: ${p.said}`)).join(" "), byField, parts };
}

/**
 * The Save's error by setting (configSaveProblems), for a 422 only: the server's refusal of a value.
 * A 502, a 500 or a network error is said as it is, even when it starts with a word that names a
 * setting. null: nothing to put under the fields (no error, a conflict, or not a 422).
 */
export function configSaveFieldProblems(
  status: ConfigSaveStatus,
  listed: number,
  fields: readonly string[],
  labelOf: (key: string) => string,
  corrected: ReadonlySet<string> = new Set(),
  editedSince = corrected.size > 0,
): ConfigSaveProblems | null {
  if (status.state !== "error" || status.conflict || !isValueRefusal(status, fields) || !configSaveErrorShown(status, listed)) {
    return null;
  }
  // The settings corrected since (`corrected`: their value differs from the one refused) are out: the
  // others' errors stay, under their fields too. A part that names no setting of the form describes
  // the form as it was: out at the next edit (`editedSince`), whatever was edited.
  const own = new Set(fields);
  const left = refusalParts(status.message, status.problems).filter((part) => {
    const key = settingOf(part);
    return key === null || !own.has(key) ? !editedSince : !corrected.has(key);
  });
  if (left.every((part) => part.message === "")) {
    return null;
  }
  // "Judged with the console's host as saved: the new one is refused" goes with that refusal.
  const hosts = new Set(left.map((part) => part.field));
  const now = left.map((part) => ({ ...part, message: withoutStaleHostNotes(part.message, (setting) => hosts.has(setting)) }));
  return configSaveProblems(now, fields, labelOf);
}

/**
 * The settings whose value differs between two values of the form (`before`, `after`). With `before`
 * the form as the Save was refused, these are the settings corrected since: one typed back to the value
 * refused is not, and its error shows again.
 */
export function configFieldsChanged(before: Values, after: Values, fields: readonly string[]): string[] {
  return fields.filter((key) => !same(before[key], after[key]));
}

/**
 * Whether the Save's error is shown under the form: always, unless it is a conflict the note above
 * the form lists (`listed` conflicts): a 409 nothing can be listed for is never silent.
 */
export function configSaveErrorShown(status: ConfigSaveStatus, listed: number): boolean {
  return status.state === "error" && !(status.conflict && listed > 0);
}

/**
 * The conflicts settled: "mine" keeps each edit over what the config holds now (its base moves on to
 * it), "theirs" drops it; an edit the config already holds is dropped either way. The other edits are kept.
 */
export function resolveConfigConflicts(draft: ConfigDraft | null, current: Values, choice: "mine" | "theirs"): ConfigDraft | null {
  const settled = configDraftSettled(draft, current);
  const next: Record<string, ConfigLeafDraft> = { ...settled };
  for (const { key } of configConflicts(settled, current)) {
    const leaf = next[key] as ConfigLeafDraft;
    if (choice === "theirs") {
      delete next[key];
    } else {
      next[key] = { value: leaf.value, base: current[key] };
    }
  }
  return Object.keys(next).length === 0 ? null : next;
}

/** PATCH's edits for the draft: each setting, its value (settingAsSent), the base it was edited from. */
export function configPatchEdits(draft: ConfigDraft): ConfigPatchEdit[] {
  return Object.entries(draft).map(([key, leaf]) => ({ path: [key], value: settingAsSent(key, leaf.value), expect: leaf.base ?? null }));
}

/**
 * The draft once `sent` was saved, the server answering `saved` (the config in force, normalised):
 * a setting still as it was sent is saved, out of the draft; one typed again during the save stays,
 * its base now the saved value; one first edited during the save stays as it is.
 */
export function configDraftAfterSave(now: ConfigDraft | null, sent: ConfigDraft, saved: Values): ConfigDraft | null {
  const next: Record<string, ConfigLeafDraft> = {};
  for (const [key, leaf] of Object.entries(now ?? {})) {
    const out = Object.hasOwn(sent, key) ? sent[key] : undefined;
    if (!out) {
      next[key] = leaf;
      continue;
    }
    if (same(leaf.value, out.value) || same(leaf.value, saved[key])) {
      continue;
    }
    next[key] = { value: leaf.value, base: saved[key] };
  }
  return Object.keys(next).length === 0 ? null : next;
}

/**
 * Saves the store's draft: its settings alone (`send`: the PATCH), then the draft as configDraftAfterSave
 * leaves it. Nothing is read first and nothing else is sent: no copy of the config, stale or not, goes
 * out. The store is updated here, not in a component's callback, so a save finishing after the tab or
 * the page was left still clears what it saved. A failed save leaves the draft as it is and rejects.
 */
export async function saveConfigDraft(store: DraftStore<ConfigDraft>, send: (edits: ConfigPatchEdit[]) => Promise<Values>): Promise<Values | null> {
  const sent = store.get();
  if (!sent) {
    return null;
  }
  savesInFlight.set(store, sent);
  try {
    const saved = await send(configPatchEdits(sent));
    store.set(configDraftAfterSave(store.get(), sent, saved));
    return saved;
  } finally {
    if (savesInFlight.get(store) === sent) {
      savesInFlight.delete(store);
    }
  }
}

const savesInFlight = new WeakMap<DraftStore<ConfigDraft>, ConfigDraft>();

/** The draft `store`'s save is sending now (null: none under way): see configDraftAfterChange. */
export function configSaveInFlight(store: DraftStore<ConfigDraft>): ConfigDraft | null {
  return savesInFlight.get(store) ?? null;
}

/** The operator said no to show mode's question: nothing was saved, the draft is kept. */
export class ConfigSaveDeclinedError extends Error {
  constructor() {
    super("Not saved: show mode's confirmation was declined.");
    this.name = "ConfigSaveDeclinedError";
  }
}

/**
 * PATCH's edits sent as the Sync and Bridge tabs send theirs (sendWithShowModeConfirm): show mode
 * refusing them (403 with reasons), the operator is asked with the server's reasons (`ask`) and they
 * are sent again with `confirm: true` on a yes, given for what the refusal said (its devices, and what it told). Resolves with the config saved; rejects with
 * ConfigSaveDeclinedError on a no, with the error itself for anything else. `first`, for what may cut connected
 * apps off, show mode on or not: the server is asked what the edits do (`probe`, a dry run, its refusal the save's), and
 * the page's own question on it is asked before anything is sent (`ask`: null when there is none), the yes being for that.
 */
export async function patchConfirmingShowMode(
  edits: ConfigPatchEdit[],
  opts: { patch: (edits: ConfigPatchEdit[], confirmation: Confirmation) => Promise<Values>; ask: (refusal: ShowModeRefusal) => Promise<boolean>; first?: { probe: () => Promise<ChangeAsks>; ask: (asks: ChangeAsks) => Promise<boolean | null> } | undefined },
): Promise<Values> {
  const asks = await opts.first?.probe();
  const agreed = asks && opts.first ? await opts.first.ask(asks) : null;
  if (agreed === false) {
    throw new ConfigSaveDeclinedError();
  }
  let saved: Values | null = null;
  let failure: unknown = null;
  const outcome = await sendWithShowModeConfirm({
    confirmed: agreed === true,
    ...(agreed ? { devices: asks?.devices, told: asks?.told, reasons: asks?.reasons } : {}),
    send: async (confirmed, devices, told) => {
      try {
        saved = await opts.patch(edits, confirmation(confirmed, devices, told));
      } catch (err) {
        failure = err;
        throw err;
      }
    },
    refusalOf: showModeReasonsOf,
    reset: () => undefined,
    ask: opts.ask,
  });
  if (outcome === "saved" && saved !== null) {
    return saved;
  }
  if (outcome === "declined") {
    throw new ConfigSaveDeclinedError();
  }
  throw failure;
}
