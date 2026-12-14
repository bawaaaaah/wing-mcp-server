// What the sync MCP tools and the dashboard's /sync routes share: reading the sync settings, saving
// them through the plugin config (validated by WingSyncConfigSchema) and running an initial sync.
// None of this touches wing-sync.ts's logic; the engine is reached only through `ctx.sync`.

import { z } from "zod";
import { SYNC_STRIP_COUNTS, SYNC_STRIP_KINDS, WingSyncConfigSchema, defaultSyncConfig, syncPeerHostClash } from "./wing-config.js";
import type { SyncDirection, SyncScope, SyncStripKind, WingSyncConfig, WingSyncStrip } from "./wing-config.js";
import { WingValueError } from "./wing-errors.js";
import type { WingPluginContext } from "./wing-plugin.js";
import { listSyncedStrips, type SyncEdge, type WingSyncReport, type WingSyncStatus } from "./wing-sync.js";
import { assertShowModeAllows } from "./wing-write.js";
import { bridgeRoutingChangesNeedingConfirm } from "./wing-bridge.js";

/** The stored sync settings, or null when none were ever saved. */
export function readSyncConfig(ctx: WingPluginContext): WingSyncConfig | null {
  return ctx.getConfig().sync ?? null;
}

export function describeSyncIssues(error: z.ZodError): string {
  return error.issues.map((i) => `${i.path.join(".") || "sync"}: ${i.message}`).join("; ");
}

const peerAddress = (sync: WingSyncConfig): string => `${sync.peerHost.trim().toLowerCase()}:${sync.peerOscPort}`;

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
      reasons.push(`peer changed (${before.peerHost.trim()}:${before.peerOscPort} -> ${next.peerHost.trim()}:${next.peerOscPort})`);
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
export class WingSyncConfirmRequiredError extends WingValueError {
  constructor(readonly reasons: string[]) {
    const shown = reasons.slice(0, 5).join("; ") + (reasons.length > 5 ? `; … ${reasons.length - 5} more` : "");
    super(
      `Show mode is on and this sync change makes one console follow the other live (${shown}). ` +
        "Confirm with the operator, then send it again with confirm: true.",
    );
  }
}

/**
 * The generic plugin config route (PUT /api/plugins/wing/config) refusing, in show mode, a change
 * that makes one console follow the other live: that route has no `confirm`; the sync route does.
 */
export class WingSyncShowModeGateError extends WingValueError {
  constructor(readonly reasons: string[]) {
    const shown = reasons.slice(0, 5).join("; ") + (reasons.length > 5 ? `; … ${reasons.length - 5} more` : "");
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
  const clash = syncPeerHostClash(ctx.getConfig().host, parsed.data);
  if (clash) throw new WingValueError(`peerHost: ${clash}`);
  return parsed.data;
}

/** The fields PUT /sync/config needs in a body that does not turn sync off (the others have defaults). */
const SYNC_CONFIG_REQUIRED_FIELDS = ["peerHost", "strips"] as const;

/**
 * What PUT /sync/config saves for a request body (`confirm` already taken out). A body turning sync
 * off (`enabled: false`) is laid over the saved settings, so a bare `{ "enabled": false }` panic-off
 * keeps the peer and the strips. Any other body replaces the whole settings and must name `peerHost`
 * and `strips`: without them every schema default would silently erase the saved ones. A body that
 * is not a JSON object is refused (WingValueError).
 */
export function syncConfigFromBody(ctx: WingPluginContext, body: unknown): unknown {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new WingValueError("sync: the body must be a JSON object with the sync settings (Content-Type: application/json).");
  }
  const fields = body as Record<string, unknown>;
  if (fields.enabled === false) return { ...(readSyncConfig(ctx) ?? defaultSyncConfig()), ...fields };
  const missing = SYNC_CONFIG_REQUIRED_FIELDS.filter((key) => !Object.hasOwn(fields, key));
  if (missing.length > 0) {
    throw new WingValueError(
      `${missing.join(", ")}: required (the body replaces the whole sync settings; send { "enabled": false } alone to turn sync off and keep them).`,
    );
  }
  return fields;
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
  await ctx.updateConfig({ sync: next }, { bridgeConfirmed: true });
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
  if (ref.a > max) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["a"], message: `${ref.kind} index must be 1..${max} (got ${ref.a}).` });
});

export const SYNC_NOW_SHAPE = {
  edge: z.enum(SYNC_EDGES).optional(),
  dryRun: z.boolean().optional(),
  strips: z.array(SyncStripRefSchema).optional(),
  confirm: z.boolean().optional(),
};

export interface SyncNowInput {
  edge?: SyncEdge | undefined;
  dryRun?: boolean | undefined;
  strips?: { kind: SyncStripKind; a: number }[] | undefined;
  confirm?: boolean | undefined;
}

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

export interface SyncConfigureInput {
  enabled?: boolean | undefined;
  peerHost?: string | undefined;
  peerOscPort?: number | undefined;
  master?: "A" | "B" | undefined;
  direction?: SyncDirection | undefined;
  scopes?: SyncScope[] | undefined;
  syncAll?: boolean | undefined;
  confirm?: boolean | undefined;
}

export async function configureSync(ctx: WingPluginContext, input: SyncConfigureInput): Promise<WingSyncConfig> {
  const { confirm, ...fields } = input;
  const next: Record<string, unknown> = { ...(readSyncConfig(ctx) ?? defaultSyncConfig()) };
  for (const [k, v] of Object.entries(fields)) if (v !== undefined) next[k] = v;
  return saveSyncConfig(ctx, next, { confirm });
}

export interface SyncStripSetInput {
  kind: SyncStripKind;
  a: number;
  b?: number | undefined;
  enabled?: boolean | undefined;
  direction?: WingSyncStrip["direction"] | undefined;
  scopes?: WingSyncStrip["scopes"] | undefined;
  remove?: boolean | undefined;
  confirm?: boolean | undefined;
}

export async function setSyncStrip(ctx: WingPluginContext, input: SyncStripSetInput): Promise<WingSyncConfig> {
  const current = readSyncConfig(ctx) ?? defaultSyncConfig();
  const others = current.strips.filter((s) => !(s.kind === input.kind && s.a === input.a));
  if (input.remove) return saveSyncConfig(ctx, { ...current, strips: others }, { confirm: input.confirm });
  const existing = current.strips.find((s) => s.kind === input.kind && s.a === input.a);
  const entry: Record<string, unknown> = { ...(existing ?? { direction: "inherit", scopes: "inherit" }), kind: input.kind, a: input.a };
  for (const k of ["b", "enabled", "direction", "scopes"] as const) if (input[k] !== undefined) entry[k] = input[k];
  const strips = existing ? current.strips.map((s) => (s === existing ? entry : s)) : [...current.strips, entry];
  return saveSyncConfig(ctx, { ...current, strips }, { confirm: input.confirm });
}
