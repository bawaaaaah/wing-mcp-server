// What the sync MCP tools and the dashboard's /sync routes share: reading the sync settings, saving
// them through the plugin config (validated by WingSyncConfigSchema) and running an initial sync.
// None of this touches wing-sync.ts's logic; the engine is reached only through `ctx.sync`.

import { z } from "zod";
import { SYNC_STRIP_COUNTS, SYNC_STRIP_KINDS, WingSyncConfigSchema, WingSyncStripSchema, defaultSyncConfig, peerHostFormatProblem, syncPeerHostClash } from "./wing-config.js";
import type { WingSyncConfig, WingSyncStrip } from "./wing-config.js";
import { formatZodIssues, shownReasons, WingConfirmRequiredError, WingValueError } from "./wing-errors.js";
import type { WingPluginContext } from "./wing-plugin.js";
import { listSyncedStrips, type WingSyncReport, type WingSyncStatus } from "./wing-sync.js";
import { assertShowModeAllows } from "./wing-write.js";
import { bridgeRoutingChangesNeedingConfirm } from "./wing-bridge.js";

/** The stored sync settings, or null when none were ever saved. */
export function readSyncConfig(ctx: WingPluginContext): WingSyncConfig | null {
  return ctx.getConfig().sync ?? null;
}

export function describeSyncIssues(error: z.ZodError): string {
  return formatZodIssues(error.issues, "sync");
}

const peerAddress = (sync: WingSyncConfig): string => `${sync.peerHost.toLowerCase()}:${sync.peerOscPort}`;

/**
 * What going from `previous` to `next` would newly carry between the consoles, live: sync turned
 * on, master, global direction or peer console (host or port) changed while on, a strip that starts
 * syncing (or maps to another strip of B), a strip gaining an edge or any scope (processing and
 * cosmetic ones too: a scope gained on a running strip rewrites that section of the other console
 * at the next move), or, with `hosts`, console A replaced (its host changed) while sync stays on.
 * Empty when the change only narrows sync (or leaves it off). In show mode each of these needs
 * `confirm: true`.
 */
export function syncChangesNeedingConfirm(
  previous: WingSyncConfig | null | undefined,
  next: WingSyncConfig,
  hosts?: { before: string; after: string },
): string[] {
  if (!next.enabled) return [];
  const before = previous ?? defaultSyncConfig();
  const reasons: string[] = [];
  if (!before.enabled) reasons.push("turns sync on");
  else {
    if (hosts && hosts.before.trim().toLowerCase() !== hosts.after.trim().toLowerCase()) reasons.push("console A host changed");
    if (before.master !== next.master) reasons.push(`master ${before.master} -> ${next.master}`);
    if (before.direction !== next.direction) reasons.push(`direction ${before.direction} -> ${next.direction}`);
    if (peerAddress(before) !== peerAddress(next)) {
      reasons.push(`peer changed (${before.peerHost}:${before.peerOscPort} -> ${next.peerHost}:${next.peerOscPort})`);
    }
  }
  const old = new Map(listSyncedStrips(before.enabled ? before : undefined).map((s) => [`${s.kind}:${s.a}`, s]));
  for (const s of listSyncedStrips(next)) {
    const label = `${s.kind} ${s.a}`;
    const was = old.get(`${s.kind}:${s.a}`);
    if (!was || was.b !== s.b) {
      reasons.push(`${label} starts syncing to ${s.kind} ${s.b}`);
      continue;
    }
    const edges = s.edges.filter((e) => !was.edges.includes(e));
    if (edges.length > 0) reasons.push(`${label} gains ${edges.join(", ")}`);
    const scopes = s.scopes.filter((sc) => !was.scopes.includes(sc));
    if (scopes.length > 0) reasons.push(`${label} gains ${scopes.join(", ")}`);
  }
  return reasons;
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
 * The generic plugin config route (PUT /api/plugins/wing/config) refusing, in show mode, a change
 * that makes one console follow the other live: that route has no `confirm`; the sync route does.
 */
export class WingSyncShowModeGateError extends WingValueError {
  constructor(readonly reasons: string[]) {
    const shown = shownReasons(reasons);
    const hostOnly = reasons.every((r) => r === "console A host changed");
    super(
      `Show mode is on and this config change makes one console follow the other live (${shown}). ` +
        (hostOnly
          ? "Turn sync off (Sync tab, or PUT /api/plugins/wing/sync/config with enabled: false) or show mode off before changing console A's host."
          : "Change sync settings through the Sync tab (PUT /api/plugins/wing/sync/config with confirm: true), not the plugin config."),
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
 * of the settings; anything but `true` is false). A body turning sync off (`enabled: false`) is laid
 * over the saved settings, so a bare `{ "enabled": false }` panic-off keeps the peer and the strips.
 * Any other body replaces the whole settings and must name every one (`SYNC_CONFIG_REQUIRED_FIELDS`):
 * a missing one would silently fall back to its schema default and overwrite the saved value (master
 * B / both / custom scopes back to A / toSlave / defaults). A body that is not a JSON object is
 * refused (WingValueError).
 */
export function syncConfigFromBody(ctx: WingPluginContext, body: unknown): { config: unknown; confirm: boolean } {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new WingValueError("sync: the body must be a JSON object with the sync settings (Content-Type: application/json).");
  }
  const { confirm, ...fields } = body as Record<string, unknown>;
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
 * Validates and persists a whole sync config. In show mode a change that newly carries anything
 * between the consoles (see `syncChangesNeedingConfirm`) is refused unless `confirm`.
 */
export async function saveSyncConfig(ctx: WingPluginContext, candidate: unknown, opts: { confirm?: boolean | undefined } = {}): Promise<WingSyncConfig> {
  const next = validateSyncConfig(ctx, candidate);
  if (ctx.getConfig().showMode && opts.confirm !== true) {
    // Console B moving also re-points the bridge's devices routed to it.
    const reasons = [...syncChangesNeedingConfirm(readSyncConfig(ctx), next), ...bridgeRoutingChangesNeedingConfirm(ctx.getConfig(), { ...ctx.getConfig(), sync: next }, () => ctx.bridge.routingGate())];
    if (reasons.length > 0) throw new WingSyncConfirmRequiredError(reasons);
  }
  try {
    await ctx.updateConfig({ sync: next }, { bridgeConfirmed: true });
  } catch (err) {
    // The whole plugin config refusing it (a rule across sections): a value error, like the bridge's.
    if (err instanceof z.ZodError) throw new WingValueError(describeSyncIssues(err));
    throw err;
  }
  return next;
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
  const next: WingSyncConfig = { ...(readSyncConfig(ctx) ?? defaultSyncConfig()), ...changes };
  return saveSyncConfig(ctx, next, { confirm });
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
  const current = readSyncConfig(ctx) ?? defaultSyncConfig();
  const others = current.strips.filter((s) => !(s.kind === kind && s.a === a));
  if (remove) return saveSyncConfig(ctx, { ...current, strips: others }, { confirm });
  const existing = current.strips.find((s) => s.kind === kind && s.a === a);
  const entry: WingSyncStrip = { ...(existing ?? { direction: "inherit", scopes: "inherit" }), kind, a, ...definedFields(rest) };
  if (b === null) delete entry.b;
  else if (b !== undefined) entry.b = b;
  if (enabled === null) delete entry.enabled;
  else if (enabled !== undefined) entry.enabled = enabled;
  const strips = existing ? current.strips.map((s) => (s === existing ? entry : s)) : [...current.strips, entry];
  return saveSyncConfig(ctx, { ...current, strips }, { confirm });
}
