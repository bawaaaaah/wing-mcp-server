// What the sync MCP tools and the dashboard's /sync routes share: reading the sync settings, saving
// them through the plugin config (validated by WingSyncConfigSchema) and running an initial sync.
// None of this touches wing-sync.ts's logic; the engine is reached only through `ctx.sync`.

import { z } from "zod";
import { SYNC_STRIP_KINDS, WingSyncConfigSchema, defaultSyncConfig } from "./wing-config.js";
import type { SyncDirection, SyncScope, SyncStripKind, WingSyncConfig, WingSyncStrip } from "./wing-config.js";
import { WingValueError } from "./wing-errors.js";
import type { WingPluginContext } from "./wing-plugin.js";
import type { SyncEdge, WingSyncReport, WingSyncStatus } from "./wing-sync.js";
import { assertShowModeAllows } from "./wing-write.js";

/** The stored sync settings, or null when none were ever saved. */
export function readSyncConfig(ctx: WingPluginContext): WingSyncConfig | null {
  return ctx.getConfig().sync ?? null;
}

export function describeSyncIssues(error: z.ZodError): string {
  return error.issues.map((i) => `${i.path.join(".") || "sync"}: ${i.message}`).join("; ");
}

/** Validates a whole sync config (WingValueError naming each problem) and persists it. */
export async function saveSyncConfig(ctx: WingPluginContext, candidate: unknown): Promise<WingSyncConfig> {
  const parsed = WingSyncConfigSchema.safeParse(candidate);
  if (!parsed.success) throw new WingValueError(describeSyncIssues(parsed.error));
  await ctx.updateConfig({ sync: parsed.data });
  return parsed.data;
}

export const SYNC_EDGES = ["A->B", "B->A"] as const;

export const SYNC_STRIP_REF_SHAPE = {
  kind: z.enum(SYNC_STRIP_KINDS),
  a: z.number().int().min(1),
};

export const SYNC_NOW_SHAPE = {
  edge: z.enum(SYNC_EDGES).optional(),
  dryRun: z.boolean().optional(),
  strips: z.array(z.object(SYNC_STRIP_REF_SHAPE)).optional(),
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
}

export async function configureSync(ctx: WingPluginContext, input: SyncConfigureInput): Promise<WingSyncConfig> {
  const next: Record<string, unknown> = { ...(readSyncConfig(ctx) ?? defaultSyncConfig()) };
  for (const [k, v] of Object.entries(input)) if (v !== undefined) next[k] = v;
  return saveSyncConfig(ctx, next);
}

export interface SyncStripSetInput {
  kind: SyncStripKind;
  a: number;
  b?: number | undefined;
  enabled?: boolean | undefined;
  direction?: WingSyncStrip["direction"] | undefined;
  scopes?: WingSyncStrip["scopes"] | undefined;
  remove?: boolean | undefined;
}

export async function setSyncStrip(ctx: WingPluginContext, input: SyncStripSetInput): Promise<WingSyncConfig> {
  const current = readSyncConfig(ctx) ?? defaultSyncConfig();
  const others = current.strips.filter((s) => !(s.kind === input.kind && s.a === input.a));
  if (input.remove) return saveSyncConfig(ctx, { ...current, strips: others });
  const existing = current.strips.find((s) => s.kind === input.kind && s.a === input.a);
  const entry: Record<string, unknown> = { ...(existing ?? { direction: "inherit", scopes: "inherit" }), kind: input.kind, a: input.a };
  for (const k of ["b", "enabled", "direction", "scopes"] as const) if (input[k] !== undefined) entry[k] = input[k];
  const strips = existing ? current.strips.map((s) => (s === existing ? entry : s)) : [...current.strips, entry];
  return saveSyncConfig(ctx, { ...current, strips });
}
