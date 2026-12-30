// Two-console sync (wing-sync.ts): settings, status and the initial sync, for the dashboard's Sync
// tab. Same logic as the wing_sync_* tools (wing-sync-ops.ts).
// Part of the dashboard's REST API — see ./index.ts for how the modules are mounted.
//
// Like the other dashboard writes, these routes bypass show mode (see the note in docs/bridge.md),
// with two exceptions, both answered 403 with `reasons` without `confirm: true` in the body while showMode is on:
// - POST /sync/now with `dryRun` false: it rewrites whole strips on a console;
// - PUT /sync/config when the change makes more follow live (sync turned on, master, direction or
//   peer console changed, a strip starting to sync, a new edge or any new scope on a syncing strip;
//   see syncChangesNeedingConfirm).
//   `confirm` rides in the config body itself and is never persisted; so does `dryRun: true`: the
//   refusals of a save, else the settings in force with `asks`, what show mode asks about the change,
//   on or off. Nothing is saved, nor turned off.
//
// PUT /sync/config replaces the whole settings (every field required but `enabled`: left out, sync
// stays as it is), except `{ "enabled": false }` alone, the OFF: it turns off the settings in force
// when it applies, whatever the state when it arrived, is never refused and saves nothing else. The
// whole settings turning sync off are an OFF too when that is all they change; with other changes
// they are refused (422): send the OFF alone, and the settings without `enabled`. With
// `confirm: true` (an older Sync tab's OFF button), `enabled: false` is the OFF while sync is on,
// whole settings or not, and its answer names the changes it did not save (`ignored`, `note`); while
// sync is off, the whole settings are an edit unless an ON queued before them lands first, checked as
// if sent without `confirm`: what the checks find answers 403 again, saying to send the settings
// without `enabled` with `confirm: true` (the confirm was the OFF's) or to reload the tab.

import express, { type Request, type Response, type Router } from "express";
import { z } from "zod";
import { jsonBodyOnly } from "../../../core/dry-run.js";
import { WingConfirmRequiredError } from "../wing-errors.js";
import type { WingPluginContext } from "../wing-plugin.js";
import { listSyncedStrips } from "../wing-sync.js";
import { describeSyncIssues, putSyncConfig, readSyncConfig, readSyncStatus, runSyncNow, SYNC_NOW_SHAPE } from "../wing-sync-ops.js";
import { respond, sendRouteError } from "./shared.js";

/** Strict: a misspelled `dryRun` would be a real run. */
const SyncNowBody = z.strictObject(SYNC_NOW_SHAPE);

/**
 * What a run rewrites, for show mode's question: of the strips asked for, those not synced (or not in
 * the direction asked for) are skipped, so their count is only the most it can be ("up to").
 */
function rewrittenStrips(ctx: WingPluginContext, { strips, edge }: z.infer<typeof SyncNowBody>): string {
  if (strips === undefined) {
    return "every synced strip";
  }
  const synced = listSyncedStrips(ctx.getConfig().sync);
  const all = strips.every((ref) => synced.some((s) => s.kind === ref.kind && s.a === ref.a && (edge === undefined || s.edges.includes(edge))));
  return `${all ? "" : "up to "}${strips.length} strip${strips.length === 1 ? "" : "s"}`;
}

export function registerSyncRoutes(router: Router, ctx: WingPluginContext): void {
  router.get("/sync", async (req: Request, res: Response) => {
    try {
      const compare = req.query.compare === "1" || req.query.compare === "true";
      res.json({ config: readSyncConfig(ctx), status: await readSyncStatus(ctx, compare) });
    } catch (err) {
      sendRouteError(res, err);
    }
  });

  router.put("/sync/config", express.json(), async (req: Request, res: Response) => {
    await respond(res, () => putSyncConfig(ctx, req.body), { otherStatus: 500 });
  });

  router.post("/sync/now", ...jsonBodyOnly, async (req: Request, res: Response) => {
    const parsed = SyncNowBody.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: describeSyncIssues(parsed.error) });
      return;
    }
    const body = parsed.data;
    if (!body.dryRun && ctx.getConfig().showMode && body.confirm !== true) {
      const target = body.edge === undefined ? "the console its direction targets" : `console ${body.edge === "A->B" ? "B" : "A"}`;
      const which = rewrittenStrips(ctx, body);
      sendRouteError(
        res,
        new WingConfirmRequiredError("Show mode is on: a real sync rewrites strips. Send confirm: true to proceed (or dryRun: true).", [`${which} will be rewritten on ${target}`]),
      );
      return;
    }
    await respond(res, () => runSyncNow(ctx, body, false));
  });
}
