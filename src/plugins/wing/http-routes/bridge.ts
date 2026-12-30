// The bridge: tablets and OSC apps connected through this server, and the strips they may not
// change. Same logic as the wing_bridge_* tools (wing-bridge.ts), persisted the same way.
// Part of the dashboard's REST API — see ./index.ts for how the modules are mounted.

import type { Request, Response, Router } from "express";
import { z } from "zod";
import { CONFIRMED_ASKS } from "../../../core/confirmed-asks.js";
import { jsonBodyOnly } from "../../../core/dry-run.js";
import {
  BRIDGE_CONFIGURE_SHAPE,
  BRIDGE_PROFILES_SHAPE,
  BRIDGE_SAFES_SHAPE,
  configureBridge,
  setBridgeProfiles,
  setBridgeSafes,
  type BridgeProfilesMode,
  type BridgeSafesMode,
} from "../wing-bridge.js";
import { BridgeProfileSchema } from "../wing-config.js";
import type { WingPluginContext } from "../wing-plugin.js";
import { formatZodIssues } from "../wing-errors.js";
import { HOW_KEYS, HOW_SHAPE } from "../wing-show-mode.js";
import { parseStrictBodyOr400, respond } from "./shared.js";

/** `confirm` for show mode: in the body (`confirm: true`) or the query (`?confirm=1`). */
function confirmed(req: Request): boolean {
  const body = req.body as Record<string, unknown> | undefined;
  return body?.confirm === true || req.query.confirm === "1" || req.query.confirm === "true";
}

export function registerBridgeRoutes(router: Router, ctx: WingPluginContext): void {
  router.get("/bridge", (_req: Request, res: Response) => {
    res.json(ctx.bridge.getStatus());
  });

  router.post("/bridge", ...jsonBodyOnly, async (req: Request, res: Response) => {
    const body = parseStrictBodyOr400({ ...BRIDGE_CONFIGURE_SHAPE, confirmedAsks: CONFIRMED_ASKS }, req.body, res);
    if (!body) {
      return;
    }
    const { confirmedAsks, ...change } = body;
    await respond(res, () => configureBridge(ctx, change, { confirmedAsks }));
  });

  /**
   * PUT replaces the whole set (kinds left out are cleared); POST adds or removes, per `mode`. 403 in show
   * mode without `confirm: true` when a strip that bridged apps could change becomes read-only. `dryRun: true` as for a profile.
   */
  const safesRoute = (defaultMode: BridgeSafesMode) => async (req: Request, res: Response) => {
    const body = parseStrictBodyOr400({ ...BRIDGE_SAFES_SHAPE, ...HOW_SHAPE }, req.body, res);
    if (!body) {
      return;
    }
    const { mode, confirm, dryRun, confirmedDevices, confirmedAsks, ...change } = body;
    await respond(res, () => setBridgeSafes(ctx, mode ?? defaultMode, change, { confirm, dryRun, confirmedDevices, confirmedAsks }));
  };
  router.put("/bridge/safes", ...jsonBodyOnly, safesRoute("replace"));
  router.post("/bridge/safes", ...jsonBodyOnly, safesRoute("add"));

  /**
   * Device profiles: PUT replaces the list (or applies `mode`), POST adds or updates one, DELETE removes one.
   * A change that moves devices to another console (a profile's `console`), or lets them change less, answers 403 in show mode
   * without `confirm: true` (DELETE: `?confirm=1` or the body; 404 for an id no profile has). PUT or POST with `dryRun: true` saves
   * nothing: the refusals of a save, else the status with `asks`, what show mode asks about the change, on or off. With
   * `confirm: true`, `confirmedAsks` (its `told`, or a 403's) and `confirmedDevices` say what the operator agreed to: more by then, 403 again. Console B needs sync.peerHost while the bridge is on (422).
   */
  router.put("/bridge/profiles", ...jsonBodyOnly, async (req: Request, res: Response) => {
    const body = parseStrictBodyOr400({ ...BRIDGE_PROFILES_SHAPE, ...HOW_SHAPE }, req.body, res);
    if (!body) {
      return;
    }
    const { mode, profiles, ids, ...how } = body;
    await respond(res, () => setBridgeProfiles(ctx, (mode ?? "replace") as BridgeProfilesMode, profiles, ids, how));
  });
  router.post("/bridge/profiles", ...jsonBodyOnly, async (req: Request, res: Response) => {
    // The body is the profile, with how to save it beside its fields: a key that is neither is refused.
    const entries = Object.entries((req.body ?? {}) as Record<string, unknown>);
    const parsed = BridgeProfileSchema.strict().safeParse(Object.fromEntries(entries.filter(([key]) => !HOW_KEYS.has(key))));
    if (!parsed.success) {
      res.status(400).json({ error: formatZodIssues(parsed.error.issues, "profile") });
      return;
    }
    const how = parseStrictBodyOr400({ ...HOW_SHAPE, confirm: z.unknown().optional() }, Object.fromEntries(entries.filter(([key]) => HOW_KEYS.has(key))), res);
    if (!how) {
      return;
    }
    await respond(res, () => setBridgeProfiles(ctx, "upsert", [parsed.data], undefined, { ...how, confirm: confirmed(req) }));
  });
  router.delete("/bridge/profiles/:id", ...jsonBodyOnly, async (req: Request, res: Response) => {
    // A body is read only to refuse what it asks for beyond the yes: a dry run ignored would remove the profile.
    if (Object.keys((req.body ?? {}) as Record<string, unknown>).some((key) => key !== "confirm")) {
      res.status(400).json({ error: "DELETE takes confirm alone, and nothing was removed. To look at it first, PUT the profiles with mode \"remove\", ids and dryRun: true instead." });
      return;
    }
    await respond(res, () => setBridgeProfiles(ctx, "remove", undefined, [String(req.params.id)], { confirm: confirmed(req) }));
  });
}
