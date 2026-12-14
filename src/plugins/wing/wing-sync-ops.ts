// What the sync MCP tools and the dashboard's /sync routes share: reading the sync settings, saving
// them through the plugin config (validated by WingSyncConfigSchema) and running an initial sync.
// None of this touches wing-sync.ts's logic; the engine is reached only through `ctx.sync`.

import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { SYNC_STRIP_COUNTS, SYNC_STRIP_KINDS, WingSyncConfigSchema, WingSyncStripSchema, defaultSyncConfig, peerHostFormatProblem, syncPeerHostClash } from "./wing-config.js";
import type { WingConfig, WingSyncConfig, WingSyncStrip } from "./wing-config.js";
import { formatZodIssues, shownReasons, WingConfirmRequiredError, WingValueError } from "./wing-errors.js";
import type { WingConfigPatch, WingPluginContext } from "./wing-plugin.js";
import { clearConfigChange } from "./wing-show-mode.js";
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
  constructor(reasons: string[]) {
    const shown = shownReasons(reasons);
    super(
      `Show mode is on and this sync change makes one console follow the other live (${shown}). ` +
        "Confirm with the operator, then send it again with confirm: true.",
      reasons,
    );
  }
}

/**
 * Validates a whole sync config: the schema, and console B not being console A. WingValueError
 * names each problem. Turning sync off always works: a body with `enabled: false` that fails
 * validation (a field the operator could not fix in a hurry) turns the current settings off,
 * everything else kept as it was.
 */
export function validateSyncConfig(ctx: WingPluginContext, candidate: unknown): WingSyncConfig {
  const parsed = WingSyncConfigSchema.safeParse(candidate);
  if (!parsed.success) {
    const turningOff = typeof candidate === "object" && candidate !== null && (candidate as Record<string, unknown>).enabled === false;
    if (turningOff) return { ...(readSyncConfig(ctx) ?? defaultSyncConfig()), enabled: false };
    throw new WingValueError(describeSyncIssues(parsed.error));
  }
  const clash = syncPeerHostClash(ctx.getConfig().host, parsed.data, ctx.getConfig().oscPort);
  if (clash) throw new WingValueError(`peerHost: ${clash}`);
  // A malformed name is refused when it is new; one already saved stays (and is only warned about).
  const format = peerHostFormatProblem(parsed.data.peerHost);
  if (format && parsed.data.peerHost !== readSyncConfig(ctx)?.peerHost) throw new WingValueError(format);
  return parsed.data;
}

/** The fields PUT /sync/config needs in a body that does not turn sync off: every setting of the schema. */
const SYNC_CONFIG_REQUIRED_FIELDS: readonly string[] = Object.keys(WingSyncConfigSchema.shape);

/**
 * What PUT /sync/config saves for a request body, and whether it carries `confirm: true` (taken out
 * of the settings; anything but `true` is false). `{ "enabled": false }` alone (the Sync tab's OFF
 * button) is the OFF as asked for: `{ enabled: false }`, which saveSyncConfig turns into an OFF of the
 * settings in force when it applies, whatever they were when it arrived (see isOffAsAsked). Any other
 * body with `enabled: false` is laid over the saved settings (while sync is on, saveSyncConfig only
 * turns them off: see turnsSyncOff). Any other body replaces the whole settings and must name every
 * one (`SYNC_CONFIG_REQUIRED_FIELDS`): a missing one would silently fall back to its schema default
 * and overwrite the saved value (master B / both / custom scopes back to A / toSlave / defaults). A
 * body that is not a JSON object is refused (WingValueError).
 */
export function syncConfigFromBody(ctx: WingPluginContext, body: unknown): { config: unknown; confirm: boolean } {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new WingValueError("sync: the body must be a JSON object with the sync settings (Content-Type: application/json).");
  }
  const { confirm, ...fields } = body as Record<string, unknown>;
  if (isOffAsAsked(fields)) return { config: { enabled: false }, confirm: confirm === true };
  if (fields.enabled === false) return { config: { ...(readSyncConfig(ctx) ?? defaultSyncConfig()), ...fields }, confirm: confirm === true };
  const missing = SYNC_CONFIG_REQUIRED_FIELDS.filter((key) => !Object.hasOwn(fields, key));
  if (missing.length > 0) {
    throw new WingValueError(
      `${missing.join(", ")}: required (the body replaces the whole sync settings; send { "enabled": false } alone to turn sync off and keep them).`,
    );
  }
  return { config: fields, confirm: confirm === true };
}

/**
 * Whether `candidate` is `{ enabled: false }` and nothing else: the OFF as asked for (PUT
 * /sync/config's `{ "enabled": false }`, the Sync tab's OFF button, wing_sync_configure with enabled
 * false), whatever the settings when it arrives. It is an OFF when its turn in the plugin's queue
 * comes, an ON landing first included (saveSyncOff): no copy of the settings carries it as they were.
 */
function isOffAsAsked(candidate: unknown): boolean {
  if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) return false;
  const keys = Object.keys(candidate);
  return keys.length === 1 && keys[0] === "enabled" && (candidate as Record<string, unknown>).enabled === false;
}

/**
 * Whether saving `candidate`, settings that say `enabled: false` among the others (the whole
 * settings, or a body laid over the saved ones), turns sync off: the settings in force are on when it
 * arrives. Whatever else it carries (the settings as the sender last saw them, say) is not saved: see
 * saveSyncOff. While sync is already off, such settings are no request to turn it off but an edit,
 * saved and checked like any other: they may be a copy read while sync was off, `enabled: false` sent
 * as it was (the Sync tab's Save), which must not cancel an ON that lands first, confirmed or not.
 */
function turnsSyncOff(ctx: WingPluginContext, candidate: unknown): boolean {
  const off = typeof candidate === "object" && candidate !== null && (candidate as Record<string, unknown>).enabled === false;
  return off && readSyncConfig(ctx)?.enabled === true;
}

/**
 * Turns sync off: the sync settings in force when this save's turn in the plugin's queue comes,
 * turned off, everything else in them kept as it is then (the peer, the strips). Never refused, show
 * mode or not, confirmed or not: sync off carries nothing between the consoles and console B stays
 * where it is, so no gate finds anything. Sync stops at once, before the save waits for its turn
 * (`turnsSyncOff`, see ctx.updateConfig). Resolves with the sync settings saved, off.
 */
async function saveSyncOff(ctx: WingPluginContext): Promise<WingSyncConfig> {
  const off = (config: WingConfig): WingSyncConfig => ({ ...(config.sync ?? defaultSyncConfig()), enabled: false });
  const current = ctx.getConfig();
  const clearance = clearConfigChange(
    { previous: current, patch: { sync: off(current) } },
    { bridgeRouting: () => ctx.bridge.routingGate() },
    { confirm: undefined, refuse: (reasons) => new WingSyncConfirmRequiredError(reasons) },
  );
  const saved = await ctx.updateConfig((inForce) => ({ sync: off(inForce) }), { clearance, turnsSyncOff: true });
  return saved.sync ?? off(saved);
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
 * again (assertConfigChangeAllowed). Resolves with the sync settings saved.
 */
async function saveSyncEdit(ctx: WingPluginContext, edit: SyncEdit, opts: { confirm?: boolean | undefined }): Promise<WingSyncConfig> {
  const current = ctx.getConfig();
  const next = validateSyncConfig(ctx, edit(current.sync ?? defaultSyncConfig()));
  const clearance = clearConfigChange(
    { previous: current, patch: { sync: next } },
    { bridgeRouting: () => ctx.bridge.routingGate() },
    { confirm: opts.confirm, refuse: (reasons) => new WingSyncConfirmRequiredError(reasons) },
  );
  // Over the settings checked, the settings checked; over others, the edit made again, parsed here:
  // invalid with what landed first (two strips of A fed into one of B), it is refused with the issues
  // worded as when made alone (validateSyncConfig: "strips.2.b: ..."), not as the plugin's parse of
  // the whole config words them ("sync.strips.2.b: ...").
  const patch: WingConfigPatch = (inForce) => ({
    sync: isDeepStrictEqual(inForce.sync, current.sync) ? next : WingSyncConfigSchema.parse(edit(inForce.sync ?? defaultSyncConfig())),
  });
  try {
    return (await ctx.updateConfig(patch, { clearance })).sync ?? next;
  } catch (err) {
    // The whole plugin config refusing it (a rule across sections): a value error, like the bridge's.
    if (err instanceof z.ZodError) throw new WingValueError(describeSyncIssues(err));
    throw err;
  }
}

/**
 * Validates and persists a whole sync config: what it changes from the settings of the moment (each
 * field that differs) is laid over the settings in force when it applies, see saveSyncEdit. A field
 * sent as it was changes nothing, so a stale copy does not undo a save that lands first (enabled:
 * true sent back as it was does not turn sync back on behind an OFF). The strips are one field: a
 * candidate that changes them replaces the whole list, a strip saved meanwhile (setSyncStrip)
 * included, as the whole settings it is (the Sync tab's Save) say. `{ enabled: false }` alone
 * (isOffAsAsked), or settings with `enabled: false` while sync is on (turnsSyncOff), are an OFF,
 * never refused: the settings in force when it applies are turned off, nothing else of the candidate
 * saved (saveSyncOff). Resolves with the sync settings saved.
 */
export async function saveSyncConfig(ctx: WingPluginContext, candidate: unknown, opts: { confirm?: boolean | undefined } = {}): Promise<WingSyncConfig> {
  if (isOffAsAsked(candidate) || turnsSyncOff(ctx, candidate)) return saveSyncOff(ctx);
  const base = readSyncConfig(ctx) ?? defaultSyncConfig();
  const next = validateSyncConfig(ctx, candidate);
  const changed = Object.fromEntries(Object.entries(next).filter(([key, value]) => !isDeepStrictEqual(value, base[key as keyof WingSyncConfig])));
  return saveSyncEdit(ctx, (sync) => ({ ...sync, ...changed }), opts);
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
  if (ref.a > max) ctx.addIssue({ code: "custom", path: ["a"], message: `${ref.kind} index must be 1..${max} (got ${ref.a}).` });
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
  if (!input.dryRun && enforceShowMode) assertShowModeAllows(ctx, ["/sync (strip writes on both consoles)"], input.confirm);
  return ctx.sync.initialSync({
    ...(input.edge ? { edge: input.edge } : {}),
    dryRun: !!input.dryRun,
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
};
export type SyncConfigureInput = z.infer<z.ZodObject<typeof SYNC_CONFIGURE_SHAPE>>;

/** `value` without its undefined fields, so spreading it over saved settings keeps what was left out. */
function definedFields<T extends object>(value: T): { [K in keyof T]?: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as { [K in keyof T]?: Exclude<T[K], undefined> };
}

export async function configureSync(ctx: WingPluginContext, input: SyncConfigureInput): Promise<WingSyncConfig> {
  const { confirm, ...fields } = input;
  const changes = definedFields(fields);
  if (Object.keys(changes).length === 0) {
    const names = Object.keys(SYNC_CONFIGURE_SHAPE).filter((k) => k !== "confirm");
    throw new WingValueError(`Nothing to change: pass at least one of ${names.join(", ")}.`);
  }
  // enabled: false is the OFF, whatever the settings when it arrives: those in force when it applies
  // turned off, nothing else saved (the other fields given are not: see the tool's description).
  if (changes.enabled === false) return saveSyncConfig(ctx, { enabled: false });
  // The fields given that differ from the saved settings, laid over those in force when it applies.
  return saveSyncConfig(ctx, { ...(readSyncConfig(ctx) ?? defaultSyncConfig()), ...changes }, { confirm });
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
    if (remove) return { ...sync, strips: others };
    const existing = sync.strips.find((s) => s.kind === kind && s.a === a);
    const entry: WingSyncStrip = { ...(existing ?? { direction: "inherit", scopes: "inherit" }), kind, a, ...fields };
    if (b === null) delete entry.b;
    else if (b !== undefined) entry.b = b;
    if (enabled === null) delete entry.enabled;
    else if (enabled !== undefined) entry.enabled = enabled;
    return { ...sync, strips: existing ? sync.strips.map((s) => (s === existing ? entry : s)) : [...sync.strips, entry] };
  };
  return saveSyncEdit(ctx, edit, { confirm });
}
