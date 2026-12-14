// Two-console sync (wing-sync.ts): settings, status and the initial sync, for the dashboard's Sync
// tab. Same logic as the wing_sync_* tools (wing-sync-ops.ts).
// Part of the dashboard's REST API — see ./index.ts for how the modules are mounted.
//
// Like the other dashboard writes, these routes bypass show mode (see the note in docs/bridge.md),
// with two exceptions, both answered 403 without `confirm: true` in the body while showMode is on:
// - POST /sync/now with `dryRun` false: it rewrites whole strips on a console;
// - PUT /sync/config when the change makes more follow live (sync turned on, master, direction or
//   peer console changed, a strip starting to sync, a new edge or any new scope on a syncing strip;
//   see syncChangesNeedingConfirm).
//   `confirm` rides in the config body itself and is never persisted.
//
// PUT /sync/config replaces the whole settings (peerHost and strips required), except a body with
// `enabled: false`, laid over the saved settings so a bare `{ "enabled": false }` keeps them.

import express, { type Request, type Response, type Router } from "express";
import { z } from "zod";
import { WingValueError } from "../wing-errors.js";
import type { WingPluginContext } from "../wing-plugin.js";
import {
  describeSyncIssues,
  readSyncConfig,
  readSyncStatus,
  runSyncNow,
  saveSyncConfig,
  SYNC_NOW_SHAPE,
  syncConfigFromBody,
  WingSyncConfirmRequiredError,
} from "../wing-sync-ops.js";

const SyncNowBody = z.object(SYNC_NOW_SHAPE);

export function registerSyncRoutes(router: Router, ctx: WingPluginContext): void {
  router.get("/sync", async (req: Request, res: Response) => {
    try {
      const compare = req.query.compare === "1" || req.query.compare === "true";
      res.json({ config: readSyncConfig(ctx), status: await readSyncStatus(ctx, compare) });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.put("/sync/config", express.json(), async (req: Request, res: Response) => {
    const body: unknown = req.body;
    const isObject = typeof body === "object" && body !== null && !Array.isArray(body);
    const { confirm, ...fields } = isObject ? (body as Record<string, unknown>) : {};
    try {
      const candidate = syncConfigFromBody(ctx, isObject ? fields : body);
      res.json({ config: await saveSyncConfig(ctx, candidate, { confirm: confirm === true }) });
    } catch (err) {
      if (err instanceof WingSyncConfirmRequiredError) {
        res.status(403).json({ error: err.message, reasons: err.reasons });
        return;
      }
      res.status(err instanceof WingValueError ? 400 : 500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post("/sync/now", express.json(), async (req: Request, res: Response) => {
    const parsed = SyncNowBody.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: describeSyncIssues(parsed.error) });
      return;
    }
    const body = parsed.data;
    if (!body.dryRun && ctx.getConfig().showMode && body.confirm !== true) {
      res.status(403).json({ error: "Show mode is on: a real sync rewrites strips. Send confirm: true to proceed (or dryRun: true)." });
      return;
    }
    try {
      res.json(await runSyncNow(ctx, body, false));
    } catch (err) {
      res.status(err instanceof WingValueError ? 422 : 502).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });
}
