// Two-console sync (wing-sync.ts): settings, status and the initial sync, for the dashboard's Sync
// tab. Same logic as the wing_sync_* tools (wing-sync-ops.ts).
// Part of the dashboard's REST API — see ./index.ts for how the modules are mounted.
//
// Like the other dashboard writes, these routes bypass show mode (see the note in docs/bridge.md),
// with one exception: POST /sync/now with `dryRun` false requires `confirm: true` in the body when
// showMode is on, because it rewrites whole strips on a console.

import express, { type Request, type Response, type Router } from "express";
import { z } from "zod";
import { WingValueError } from "../wing-errors.js";
import type { WingPluginContext } from "../wing-plugin.js";
import { describeSyncIssues, readSyncConfig, readSyncStatus, runSyncNow, saveSyncConfig, SYNC_NOW_SHAPE } from "../wing-sync-ops.js";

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
    try {
      res.json({ config: await saveSyncConfig(ctx, req.body ?? {}) });
    } catch (err) {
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
