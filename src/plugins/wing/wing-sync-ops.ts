// What the sync MCP tools and the dashboard's /sync routes share: reading the sync settings, saving
// them through the plugin config (validated by WingSyncConfigSchema) and running an initial sync.
// None of this touches wing-sync.ts's logic; the engine is reached only through `ctx.sync`.

import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { namesDryRun } from "../../core/dry-run.js";
import type { ChangeAsks, Confirmation, ToldAsk } from "#shared/change-asks.js";
import {
  SYNC_STRIP_COUNTS,
  SYNC_STRIP_KINDS,
  WingSyncConfigSchema,
  WingSyncStripSchema,
  defaultSyncConfig,
  peerHostFormatProblem,
  syncPeerHostClash,
  syncPeerBridgeClash,
  bridgeRoutesToB,
  syncTurnedOff,
} from "./wing-config.js";
import type { WingSyncConfig, WingSyncStrip } from "./wing-config.js";
import { formatZodIssues, shownReasons, WingConfigValueError, WingConfirmRequiredError, WingRequestError, WingValueError, type FieldProblem } from "./wing-errors.js";
import type { WingConfigPatch, WingPluginContext } from "./wing-plugin.js";
import { changeAsks, clearConfigChange, confirmedDevicesNote, HOW_KEYS, HOW_SHAPE, type RefuseChange, type ShowModeClearance } from "./wing-show-mode.js";
import type { WingSyncReport, WingSyncStatus } from "./wing-sync.js";
import { assertShowModeAllows } from "./wing-write.js";

/** The stored sync settings, or null when none were ever saved. */
export function readSyncConfig(ctx: WingPluginContext): WingSyncConfig | null {
  return ctx.getConfig().sync ?? null;
}

export function describeSyncIssues(error: z.ZodError): string {
  return formatZodIssues(error.issues, "sync");
}

/** A sync change show mode refuses without `confirm: true` (the dashboard answers it with 403). */
export class WingSyncConfirmRequiredError extends WingConfirmRequiredError {
  constructor(
    reasons: string[],
    /** How many connected devices it cuts off, where it moves console B under them. */
    devices?: number,
    /** What confirms it, when sending it again with confirm: true would not (a subclass's). */
    howToConfirm = "Confirm with the operator, then send it again with confirm: true.",
  ) {
    super(`Show mode is on and this sync change makes one console follow the other live (${shownReasons(reasons)}). ${howToConfirm}${confirmedDevicesNote(devices)}`, reasons, devices);
  }
}

/**
 * The same refusal for the whole settings sent with `enabled: false` and `confirm: true` while sync
 * is off (an older Sync tab's OFF button, or its confirmed Save): that confirm is the OFF's, not the
 * settings' (see saveConfirmedOff), so the same body sent again would be refused again. Says what
 * confirms them: the settings without `enabled`, as the Sync tab's Save sends them.
 */
export class WingSyncOffSettingsConfirmRequiredError extends WingSyncConfirmRequiredError {
  constructor(reasons: string[], devices?: number) {
    super(
      reasons,
      devices,
      "With enabled: false, confirm: true only confirms turning sync off, and sync is off: confirm with the operator, then send the " +
        "settings again without enabled, with confirm: true (as the Sync tab's Save does), or reload the Sync tab.",
    );
  }
}

/**
 * Validates a whole sync config: the schema, and console B not being console A. WingValueError
 * names each problem, `enabled: false` or not: an edit made while sync is off is checked like any
 * other. Turning sync off never comes here (saveSyncOff validates nothing, so it is never refused).
 */
export function validateSyncConfig(ctx: WingPluginContext, candidate: unknown): WingSyncConfig {
  return checkSyncConfig(ctx, parseSyncConfig(candidate));
}

/** The schema's part of validateSyncConfig. */
function parseSyncConfig(candidate: unknown): WingSyncConfig {
  const parsed = WingSyncConfigSchema.safeParse(candidate);
  if (!parsed.success) {
    throw WingConfigValueError.fromIssues(parsed.error.issues, "sync");
  }
  return parsed.data;
}

/** The rest of validateSyncConfig, on settings the schema parsed: every refusal at once. */
function checkSyncConfig(ctx: WingPluginContext, sync: WingSyncConfig): WingSyncConfig {
  const config = ctx.getConfig();
  const problems: FieldProblem[] = [];
  const clash = syncPeerHostClash(config.host, sync, config.oscPort);
  if (clash) {
    problems.push({ field: "peerHost", message: clash });
  }
  const bridgeClash = syncPeerBridgeClash({ ...config, sync }, bridgeRoutesToB(config));
  if (bridgeClash) {
    problems.push({ field: bridgeClash.field, message: bridgeClash.message });
  }
  // A malformed name is refused when it is new; one already saved stays (and is only warned about).
  const format = peerHostFormatProblem(sync.peerHost);
  if (format && sync.peerHost !== readSyncConfig(ctx)?.peerHost) {
    problems.push({ field: "peerHost", message: format });
  }
  const [first, ...rest] = problems;
  if (first) {
    throw new WingConfigValueError([first, ...rest]);
  }
  return sync;
}

/**
 * The fields PUT /sync/config needs in a body that is not the OFF: every setting of the schema but
 * `enabled`, which a body may leave out to keep sync as it is (see saveSyncConfig).
 */
const SYNC_CONFIG_REQUIRED_FIELDS = (Object.keys(WingSyncConfigSchema.shape) as (keyof WingSyncConfig)[]).filter(
  (key): key is Exclude<keyof WingSyncConfig, "enabled"> => key !== "enabled",
);

/**
 * What PUT /sync/config saves for a request body, and whether it carries `confirm: true` (taken out
 * of the settings; anything but `true` is false). `{ "enabled": false }` alone (the Sync tab's OFF
 * button) is the OFF as asked for: `{ enabled: false }`, which saveSyncConfig turns into an OFF of the
 * settings in force when it applies, whatever they were when it arrived (see isOffAsAsked). Any other
 * body replaces the whole settings and must name every one but `enabled`
 * (`SYNC_CONFIG_REQUIRED_FIELDS`): a missing one would silently fall back to its schema default and
 * overwrite the saved value (master B / both / custom scopes back to A / toSlave / defaults).
 * `enabled` left out keeps sync as it is. `enabled: false` with `confirm: true` may leave settings out:
 * with some missing it is the OFF, which saves none of them (see saveSyncConfig). A body that is not
 * a JSON object, or one missing a setting, is refused (WingRequestError: 400 on the route).
 * `dryRun: true` is taken out too: the change is then read as sent without `confirm`; one that is no boolean is
 * refused, rather than the change saved, as is a key that is none of these. So is what the operator's yes was given for (Confirmation).
 */
export function syncConfigFromBody(body: unknown): { config: Record<string, unknown>; confirm: boolean; dryRun: boolean; confirmedDevices?: number | undefined; confirmedAsks?: readonly ToldAsk[] | undefined } {
  if (!isRecord(body)) {
    throw new WingRequestError("sync: the body must be a JSON object with the sync settings (Content-Type: application/json).");
  }
  const fields = Object.fromEntries(Object.entries(body).filter(([key]) => !HOW_KEYS.has(key)));
  const read = z.object(HOW_SHAPE).safeParse(body);
  if (!read.success) {
    throw new WingRequestError(describeSyncIssues(read.error));
  }
  const { dryRun = false, confirmedDevices, confirmedAsks } = read.data;
  const how = { confirm: body.confirm === true && !dryRun, dryRun, confirmedDevices, confirmedAsks };
  // A misspelled dryRun (or confirm) ignored would save what the client asked to look at. The OFF is refused for
  // nothing else than a dry run misspelled: enabled: false alone, or with confirm: true (another version's page, which
  // may send a setting this server has not). The whole settings sent with enabled: false and no confirm are an edit.
  const known = Object.fromEntries(Object.entries(fields).filter(([key]) => Object.hasOwn(WingSyncConfigSchema.shape, key)));
  const off = isOffAsAsked(known) || (fields.enabled === false && how.confirm);
  const unknown = Object.keys(fields).filter((key) => !Object.hasOwn(known, key) && (!off || namesDryRun(key)));
  if (unknown.length > 0) {
    throw new WingRequestError(`${unknown.join(", ")}: no setting of sync, nor dryRun, confirm, confirmedDevices or confirmedAsks: nothing was changed.`);
  }
  if (isOffAsAsked(known)) {
    return { config: { enabled: false }, ...how };
  }
  if (fields.enabled === false && how.confirm) {
    return { config: fields, ...how };
  }
  const missing = SYNC_CONFIG_REQUIRED_FIELDS.filter((key) => !Object.hasOwn(fields, key));
  if (missing.length > 0) {
    throw new WingRequestError(
      `${missing.join(", ")}: required (the body replaces the whole sync settings; leave out enabled to keep sync as it is, ` +
        'or send { "enabled": false } alone to turn sync off and keep the settings).',
    );
  }
  return { config: fields, ...how };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Whether `candidate` is `{ enabled: false }` and nothing else: the OFF as asked for (PUT
 * /sync/config's `{ "enabled": false }`, the Sync tab's OFF button, wing_sync_configure with enabled
 * false), whatever the settings when it arrives. It is an OFF when its turn in the plugin's queue
 * comes, an ON landing first included (saveSyncOff): no copy of the settings carries it as they were.
 */
function isOffAsAsked(candidate: unknown): boolean {
  if (!isRecord(candidate)) {
    return false;
  }
  const keys = Object.keys(candidate);
  return keys.length === 1 && keys[0] === "enabled" && candidate.enabled === false;
}

/** The settings of `next` that differ from `base`'s. */
function changedFields(next: WingSyncConfig, base: WingSyncConfig): (keyof WingSyncConfig)[] {
  return (Object.keys(next) as (keyof WingSyncConfig)[]).filter((key) => !isDeepStrictEqual(next[key], base[key]));
}

/**
 * Turns sync off: the sync settings in force when this save's turn in the plugin's queue comes,
 * turned off, everything else in them kept as it is then (the peer, the strips). Never refused, show
 * mode or not, confirmed or not: sync off carries nothing between the consoles and console B stays
 * where it is, so no gate finds anything. Sync stops at once, before the save waits for its turn,
 * and stays off if it cannot be saved (see ctx.turnSyncOff). Resolves with the sync settings saved, off.
 */
async function saveSyncOff(ctx: WingPluginContext): Promise<WingSyncConfig> {
  const current = ctx.getConfig();
  const clearance = clearConfigChange(
    { previous: current, patch: { sync: syncTurnedOff(current) } },
    { bridgeRouting: () => ctx.bridge.routingGate() },
    { confirm: undefined, refuse: (reasons) => new WingSyncConfirmRequiredError(reasons) },
  );
  const saved = await ctx.turnSyncOff({ clearance });
  return saved.sync ?? syncTurnedOff(saved);
}

/**
 * A sync save as a change of the sync settings: what it makes of the settings it is given. Called with
 * those of the moment, to check and confirm it, and again with those in force when it applies; pure.
 */
type SyncEdit = (sync: WingSyncConfig) => WingSyncConfig;

/**
 * Saves `edit` over the sync settings in force when this save's turn in the plugin's queue comes, so
 * that a save landing first (sync turned off, a strip set) is built upon, not undone. Checked now, on
 * the settings of the moment: invalid → WingValueError; in show mode a change that newly carries
 * anything between the consoles (see `syncChangesNeedingConfirm`), or that moves console B while the
 * bridge routes devices to it, is refused unless `confirm` (every gate of wing-show-mode.ts, sync's
 * first). When the settings in force are others by then, the plugin checks the change it applies
 * again (assertConfigChangeAllowed). With `offIfOn` (the whole settings sent with enabled: false and
 * confirm: true while sync is off, see saveConfirmedOff), sync on in the settings in force when its
 * turn comes (an ON queued before it) makes it the OFF instead, which saves nothing of `edit`
 * (ctx.turnSyncOff); a confirm it lacks is then asked for at that turn, only if sync is still off,
 * saying what confirms it (WingSyncOffSettingsConfirmRequiredError). Resolves with the sync settings
 * saved.
 */
async function saveSyncEdit(ctx: WingPluginContext, edit: SyncEdit, opts: Confirmation & { offIfOn?: boolean }): Promise<WingSyncConfig> {
  const current = ctx.getConfig();
  const next = validateSyncConfig(ctx, edit(current.sync ?? defaultSyncConfig()));
  const sources = { bridgeRouting: () => ctx.bridge.routingGate() };
  const refuse: RefuseChange = (texts, _reasons, devices) =>
    opts.offIfOn ? new WingSyncOffSettingsConfirmRequiredError(texts, devices) : new WingSyncConfirmRequiredError(texts, devices);
  let clearance: ShowModeClearance;
  try {
    const { confirm, confirmedDevices, confirmedAsks } = opts;
    clearance = clearConfigChange({ previous: current, patch: { sync: next } }, sources, { confirm, confirmedDevices, confirmedAsks, refuse });
  } catch (err) {
    // With offIfOn, not now: an ON queued before it makes it the OFF, which no gate refuses. A
    // clearance for no change, which is never the change applied: the plugin runs every gate on that
    // change at its turn, and refuses the edit with this same error if sync is still off.
    if (!opts.offIfOn || !(err instanceof WingSyncConfirmRequiredError)) {
      throw err;
    }
    clearance = clearConfigChange({ previous: current, patch: {} }, sources, { confirm: undefined, refuse });
  }
  // Over the settings checked, the settings checked; over others, the edit made again, parsed here:
  // invalid with what landed first (two strips of A fed into one of B), it is refused with the issues
  // worded as when made alone (validateSyncConfig: "strips.2.b: ..."), not as the plugin's parse of
  // the whole config words them ("sync.strips.2.b: ...").
  const patch: WingConfigPatch = (inForce) => ({
    sync: isDeepStrictEqual(inForce.sync, current.sync) ? next : WingSyncConfigSchema.parse(edit(inForce.sync ?? defaultSyncConfig())),
  });
  try {
    const saved = opts.offIfOn ? await ctx.turnSyncOff({ clearance, ifAlreadyOff: patch }) : await ctx.updateConfig(patch, { clearance });
    return saved.sync ?? next;
  } catch (err) {
    // The whole plugin config refusing it (a rule across sections): a value error, like the bridge's.
    if (err instanceof z.ZodError) {
      throw WingConfigValueError.fromIssues(err.issues, "sync");
    }
    throw err;
  }
}

/**
 * Validates and persists a whole sync config: what it changes from the settings of the moment (each
 * field that differs) is laid over the settings in force when it applies, see saveSyncEdit. A field
 * sent as it was changes nothing, so a stale copy does not undo a save that lands first (enabled:
 * true sent back as it was does not turn sync back on behind an OFF); `enabled` left out is as it is
 * (the Sync tab's Save, which never switches sync). The strips are one field: a candidate that
 * changes them replaces the whole list, a strip saved meanwhile (setSyncStrip) included, as the
 * whole settings it is (the Sync tab's Save) say. `{ enabled: false }` alone (isOffAsAsked), or
 * settings that change nothing but `enabled` to false, are an OFF, never refused: the settings in
 * force when it applies are turned off (saveSyncOff). Settings turning sync off that change anything
 * else are refused (WingValueError) without `confirm`: they may be a copy made before sync was turned
 * on, sent back with edits (a page's Save), which nothing tells from a deliberate OFF with changes;
 * each half sent alone is clear. With `confirm: true`, `enabled: false` is the OFF while sync is on
 * (see saveConfirmedOff). Resolves with the sync settings saved.
 */
export async function saveSyncConfig(ctx: WingPluginContext, candidate: unknown, opts: Confirmation = {}): Promise<WingSyncConfig> {
  if (isOffAsAsked(candidate)) {
    return saveSyncOff(ctx);
  }
  const base = readSyncConfig(ctx) ?? defaultSyncConfig();
  if (opts.confirm === true && isRecord(candidate) && candidate.enabled === false) {
    return saveConfirmedOff(ctx, candidate, base);
  }
  const next = settingsOver(ctx, candidate, base);
  if (next === "off") {
    return saveSyncOff(ctx);
  }
  const changed = Object.fromEntries(changedFields(next, base).map((key) => [key, next[key]]));
  return saveSyncEdit(ctx, (sync) => ({ ...sync, ...changed }), opts);
}

/**
 * The settings `candidate` (whole, or without `enabled`) makes over `base`, those of the moment, checked;
 * "off" when it turns sync off and changes nothing else. Refused as saveSyncConfig says.
 */
function settingsOver(ctx: WingPluginContext, candidate: unknown, base: WingSyncConfig): WingSyncConfig | "off" {
  const settings = isRecord(candidate) && !Object.hasOwn(candidate, "enabled") ? { ...candidate, enabled: base.enabled } : candidate;
  const parsed = parseSyncConfig(settings);
  if (base.enabled && !parsed.enabled) {
    const others = changedFields(parsed, base).filter((key) => key !== "enabled");
    if (others.length === 0) {
      return "off";
    }
    throw new WingValueError(
      `enabled: false with other changes (${others.join(", ")}): refused, as these may be settings copied before sync was turned on. ` +
        'Send { "enabled": false } alone to turn sync off, and the settings without enabled to change them.',
    );
  }
  return checkSyncConfig(ctx, parsed);
}

/**
 * What show mode asks about saving `candidate` (its reasons, show mode on or off), nothing saved nor
 * turned off: the refusals of the save itself (saveSyncConfig without `confirm`, the whole config's
 * included) come first. An OFF asks nothing.
 */
function syncConfigAsks(ctx: WingPluginContext, candidate: unknown): ChangeAsks {
  const current = ctx.getConfig();
  const next = isOffAsAsked(candidate) ? "off" : settingsOver(ctx, candidate, current.sync ?? defaultSyncConfig());
  if (next === "off") {
    return { showMode: current.showMode, reasons: [], told: [] };
  }
  try {
    ctx.parseConfigChange({ ...current, sync: next });
  } catch (err) {
    throw err instanceof z.ZodError ? WingConfigValueError.fromIssues(err.issues, "sync") : err;
  }
  return changeAsks({ previous: current, patch: { sync: next } }, { bridgeRouting: () => ctx.bridge.routingGate() });
}

/**
 * Sync settings with `enabled: false` and `confirm: true`: what an older Sync tab's OFF button sent
 * (the whole settings it last read, turned off, confirmed). The OFF, never refused, saving nothing
 * else (saveSyncOff), while sync is on as they arrive, or when they leave settings out. Otherwise,
 * sync being off, `enabled: false` is as it was and the whole settings are an edit, unless sync is on
 * in the settings in force when its turn comes (an ON queued before it): then it is the OFF. That
 * edit is checked as sent without `confirm`: it confirmed the OFF, not settings that may be a copy
 * made before (an OFF pressed in a tab left open: console B moved back under the devices routed to
 * it), and nothing tells that tab's OFF from its confirmed Save. What a gate finds is asked for
 * again, saying what confirms it (WingSyncOffSettingsConfirmRequiredError: the Sync tab's Save, which
 * leaves `enabled` out); a change in which they find nothing is saved.
 */
async function saveConfirmedOff(ctx: WingPluginContext, candidate: Record<string, unknown>, base: WingSyncConfig): Promise<WingSyncConfig> {
  if (base.enabled || !SYNC_CONFIG_REQUIRED_FIELDS.every((key) => Object.hasOwn(candidate, key))) {
    return saveSyncOff(ctx);
  }
  const next = validateSyncConfig(ctx, candidate);
  const changed = Object.fromEntries(changedFields(next, base).map((key) => [key, next[key]]));
  return saveSyncEdit(ctx, (sync) => ({ ...sync, ...changed }), { offIfOn: true });
}

/** What PUT /sync/config answers: the sync settings saved, and what an OFF sent with other changes did not save. */
export interface SyncConfigAnswer {
  config: WingSyncConfig;
  /** The settings the body changed that the OFF did not save (only with `enabled: false`, only when some). */
  ignored?: string[];
  /** The same, said as wing_sync_configure says it. */
  note?: string;
  /** After a dry run (`config`: the settings in force): what show mode asks about the change. */
  asks?: ChangeAsks;
}

/**
 * PUT /sync/config: `body` saved (syncConfigFromBody, saveSyncConfig). The answer names the settings
 * it changed from those in force when it arrived that are not saved as sent: only an OFF leaves any
 * out (it saves none of them; an edit saves each one it changed). Compared as parsed, so a value
 * spelled otherwise (a host with a space around it) is as it was.
 */
export async function putSyncConfig(ctx: WingPluginContext, body: unknown): Promise<SyncConfigAnswer> {
  const { config, dryRun, ...confirmation } = syncConfigFromBody(body);
  const arrivedOver = readSyncConfig(ctx) ?? defaultSyncConfig();
  if (dryRun) {
    return { config: arrivedOver, asks: syncConfigAsks(ctx, config) };
  }
  const saved = await saveSyncConfig(ctx, config, confirmation);
  const ignored = SYNC_CONFIG_REQUIRED_FIELDS.filter((key) => {
    if (!Object.hasOwn(config, key)) {
      return false;
    }
    const field = WingSyncConfigSchema.shape[key].safeParse(config[key]);
    const sent: unknown = field.success ? field.data : config[key];
    return !isDeepStrictEqual(sent, arrivedOver[key]) && !isDeepStrictEqual(sent, saved[key]);
  });
  return ignored.length === 0 ? { config: saved } : { config: saved, ignored, note: offIgnoredNote(ignored) };
}

/** What an answer says of the settings given with enabled: false, which the OFF does not save. */
function offIgnoredNote(fields: readonly string[]): string {
  return `Not saved (enabled: false only turns sync off): ${fields.join(", ")}. Send them without enabled to change them.`;
}

export const SYNC_EDGES = ["A->B", "B->A"] as const;

const MAX_STRIP_INDEX = Math.max(...Object.values(SYNC_STRIP_COUNTS));

export const SYNC_STRIP_REF_SHAPE = {
  kind: z.enum(SYNC_STRIP_KINDS),
  a: z.number().int().min(1).max(MAX_STRIP_INDEX).describe("Index on console A (ch 1-40, aux 1-8, bus 1-16, main 1-4, mtx 1-8)."),
};

/** A strip of console A, its index within the count of its kind. */
export const SyncStripRefSchema = z.object(SYNC_STRIP_REF_SHAPE).superRefine((ref, ctx) => {
  const max = SYNC_STRIP_COUNTS[ref.kind];
  if (ref.a > max) {
    ctx.addIssue({ code: "custom", path: ["a"], message: `${ref.kind} index must be 1..${max} (got ${ref.a}).` });
  }
});

export const SYNC_NOW_SHAPE = {
  edge: z.enum(SYNC_EDGES).optional(),
  dryRun: z.boolean().optional(),
  strips: z.array(SyncStripRefSchema).optional(),
  confirm: z.boolean().optional(),
};
export type SyncNowInput = z.infer<z.ZodObject<typeof SYNC_NOW_SHAPE>>;

/**
 * Runs the initial sync. With `enforceShowMode` (the tools), a real run is refused in show mode
 * unless `confirm`: sync writes are audible and can land on either console, so the gate is
 * conservative. The dashboard route applies its own confirm rule instead.
 */
export async function runSyncNow(ctx: WingPluginContext, input: SyncNowInput, enforceShowMode: boolean): Promise<WingSyncReport> {
  if (!input.dryRun && enforceShowMode) {
    assertShowModeAllows(ctx, ["/sync (strip writes on both consoles)"], input.confirm);
  }
  return ctx.sync.initialSync({
    ...(input.edge ? { edge: input.edge } : {}),
    dryRun: Boolean(input.dryRun),
    ...(input.strips ? { strips: input.strips } : {}),
  });
}

export async function readSyncStatus(ctx: WingPluginContext, compare: boolean): Promise<WingSyncStatus> {
  return ctx.sync.status({ compare });
}

/** The global sync settings, each optional: a field left out keeps its saved value. */
const SYNC_FIELDS = WingSyncConfigSchema.shape;
export const SYNC_CONFIGURE_SHAPE = {
  enabled: SYNC_FIELDS.enabled.unwrap().optional(),
  peerHost: SYNC_FIELDS.peerHost.unwrap().optional().describe("Console B's address."),
  peerOscPort: SYNC_FIELDS.peerOscPort.unwrap().optional().describe("Default 2223."),
  master: SYNC_FIELDS.master.unwrap().optional(),
  direction: SYNC_FIELDS.direction.unwrap().optional(),
  scopes: SYNC_FIELDS.scopes.unwrap().optional(),
  syncAll: SYNC_FIELDS.syncAll.unwrap().optional(),
  confirm: z.boolean().optional().describe("Required in show mode when the change makes more follow live (see above)."),
  confirmedDevices: HOW_SHAPE.confirmedDevices.describe("With confirm: how many connected devices the operator was told this cuts off (the refusal's count, when it moves the peer console under them). More by the time it applies: asked again."),
};
export type SyncConfigureInput = z.infer<z.ZodObject<typeof SYNC_CONFIGURE_SHAPE>>;

/** `value` without its undefined fields, so spreading it over saved settings keeps what was left out. */
function definedFields<T extends object>(value: T): { [K in keyof T]?: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as { [K in keyof T]?: Exclude<T[K], undefined> };
}

/**
 * What wing_sync_configure's answer adds under the settings it shows, for `input` answered with
 * `saved`: the fields given with enabled: false, which the OFF does not save, and an enabled: true
 * answered with sync off. That one was sent while sync was on, before an OFF landed: as it was, it
 * changed nothing, and the OFF turned sync off (it wins over a change made before it landed).
 */
export function configureSyncNotes(input: SyncConfigureInput, saved: WingSyncConfig): string[] {
  const notes: string[] = [];
  if (input.enabled === false) {
    const ignored = Object.keys(definedFields(input)).filter((key) => key !== "enabled" && !HOW_KEYS.has(key));
    if (ignored.length > 0) {
      notes.push(offIgnoredNote(ignored));
    }
  }
  if (input.enabled === true && !saved.enabled) {
    notes.push(
      "Not applied: enabled: true. Sync was turned off after this call was made, before it was saved (an OFF wins over a change sent before it landed). " +
        "Call again with enabled: true to turn it on.",
    );
  }
  return notes;
}

export async function configureSync(ctx: WingPluginContext, input: SyncConfigureInput): Promise<WingSyncConfig> {
  const { confirm, confirmedDevices, ...fields } = input;
  const changes = definedFields(fields);
  if (Object.keys(changes).length === 0) {
    const names = Object.keys(SYNC_CONFIGURE_SHAPE).filter((k) => !HOW_KEYS.has(k));
    throw new WingValueError(`Nothing to change: pass at least one of ${names.join(", ")}.`);
  }
  // enabled: false is the OFF, whatever the settings when it arrives: those in force when it applies
  // turned off, nothing else saved (the other fields given are not: see the tool's description).
  if (changes.enabled === false) {
    return saveSyncConfig(ctx, { enabled: false });
  }
  // The fields given that differ from the saved settings, laid over those in force when it applies.
  // `enabled` only when given: left out, it stays as it is in force (saveSyncConfig). Copied from
  // settings saved with sync off, it would make a confirmed change look like an older Sync tab's OFF
  // (saveConfirmedOff), whose confirm does not confirm its edits.
  const saved: Partial<WingSyncConfig> = { ...(readSyncConfig(ctx) ?? defaultSyncConfig()) };
  delete saved.enabled;
  return saveSyncConfig(ctx, { ...saved, ...changes }, { confirm, confirmedDevices });
}

const STRIP_FIELDS = WingSyncStripSchema.shape;
/** One strip's override. A field left out keeps its value; `b` or `enabled` null clears it. */
export const SYNC_STRIP_SET_SHAPE = {
  ...SYNC_STRIP_REF_SHAPE,
  b: z.number().int().min(1).max(MAX_STRIP_INDEX).nullable().optional()
    .describe("Index on console B (default: same as a); null goes back to the same index."),
  enabled: STRIP_FIELDS.enabled.unwrap().nullable().optional().describe("false excludes the strip; null clears the flag (synced)."),
  direction: STRIP_FIELDS.direction.unwrap().optional(),
  scopes: STRIP_FIELDS.scopes.unwrap().optional(),
  remove: z.boolean().optional().describe("Delete the override instead."),
  confirm: z.boolean().optional().describe("Required in show mode when the change makes more follow live (see above)."),
};
export type SyncStripSetInput = z.infer<z.ZodObject<typeof SYNC_STRIP_SET_SHAPE>>;

export async function setSyncStrip(ctx: WingPluginContext, input: SyncStripSetInput): Promise<WingSyncConfig> {
  const { kind, a, b, enabled, remove, confirm, ...rest } = input;
  const fields = definedFields(rest);
  // This strip's override, set in the strips in force when it applies: one saved meanwhile is kept.
  const edit = (sync: WingSyncConfig): WingSyncConfig => {
    const others = sync.strips.filter((s) => !(s.kind === kind && s.a === a));
    if (remove) {
      return { ...sync, strips: others };
    }
    const existing = sync.strips.find((s) => s.kind === kind && s.a === a);
    const entry: WingSyncStrip = { ...(existing ?? { direction: "inherit", scopes: "inherit" }), kind, a, ...fields };
    if (b === null) {
      delete entry.b;
    } else if (b !== undefined) {
      entry.b = b;
    }
    if (enabled === null) {
      delete entry.enabled;
    } else if (enabled !== undefined) {
      entry.enabled = enabled;
    }
    return { ...sync, strips: existing ? sync.strips.map((s) => (s === existing ? entry : s)) : [...sync.strips, entry] };
  };
  return saveSyncEdit(ctx, edit, { confirm });
}
