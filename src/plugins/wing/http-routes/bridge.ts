// The bridge: tablets and OSC apps connected through this server, and the strips they may not
// change. Same logic as the wing_bridge_* tools (wing-bridge.ts), persisted the same way.
// Part of the dashboard's REST API — see ./index.ts for how the modules are mounted.

import express, { type Request, type Response, type Router } from "express";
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
import { CONFIRMED_ASKS, HOW_SHAPE } from "../wing-show-mode.js";
import { parseBodyOr400, respond } from "./shared.js";

/** `confirm` for show mode: in the body (`confirm: true`) or the query (`?confirm=1`). */
function confirmed(req: Request): boolean {
  const body = req.body as Record<string, unknown> | undefined;
  return body?.confirm === true || req.query.confirm === "1" || req.query.confirm === "true";
}

export function registerBridgeRoutes(router: Router, ctx: WingPluginContext): void {
  router.get("/bridge", (_req: Request, res: Response) => {
    res.json(ctx.bridge.getStatus());
  });

  router.post("/bridge", express.json(), async (req: Request, res: Response) => {
    const body = parseBodyOr400({ ...BRIDGE_CONFIGURE_SHAPE, confirmedAsks: CONFIRMED_ASKS }, req, res);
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
    const body = parseBodyOr400({ ...BRIDGE_SAFES_SHAPE, ...HOW_SHAPE }, req, res);
    if (!body) {
      return;
    }
    const { mode, confirm, dryRun, confirmedDevices, confirmedAsks, ...change } = body;
    await respond(res, () => setBridgeSafes(ctx, mode ?? defaultMode, change, { confirm, dryRun, confirmedDevices, confirmedAsks }));
  };
  router.put("/bridge/safes", express.json(), safesRoute("replace"));
  router.post("/bridge/safes", express.json(), safesRoute("add"));

  /**
   * Device profiles: PUT replaces the list (or applies `mode`), POST adds or updates one, DELETE removes one.
   * A change that moves devices to another console (a profile's `console`), or lets them change less, answers 403 in show mode
   * without `confirm: true` (DELETE: `?confirm=1`; 404 for an id no profile has). PUT or POST with `dryRun: true` saves
   * nothing: the refusals of a save, else the status with `asks`, what show mode asks about the change, on or off. With
   * `confirm: true`, `confirmedAsks` (its `told`, or a 403's) and `confirmedDevices` say what the operator agreed to: more by then, 403 again. Console B needs sync.peerHost while the bridge is on (422).
   */
  router.put("/bridge/profiles", express.json(), async (req: Request, res: Response) => {
    const body = parseBodyOr400({ ...BRIDGE_PROFILES_SHAPE, ...HOW_SHAPE }, req, res);
    if (!body) {
      return;
    }
    const { mode, profiles, ids, ...how } = body;
    await respond(res, () => setBridgeProfiles(ctx, (mode ?? "replace") as BridgeProfilesMode, profiles, ids, how));
  });
  router.post("/bridge/profiles", express.json(), async (req: Request, res: Response) => {
    const parsed = BridgeProfileSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: formatZodIssues(parsed.error.issues, "profile") });
      return;
    }
    const how = parseBodyOr400(HOW_SHAPE, req, res);
    if (!how) {
      return;
    }
    await respond(res, () => setBridgeProfiles(ctx, "upsert", [parsed.data], undefined, { ...how, confirm: confirmed(req) }));
  });
  router.delete("/bridge/profiles/:id", async (req: Request, res: Response) => {
    if (req.query.dryRun !== undefined) {
      res.status(400).json({ error: "dryRun: not taken here, and nothing was removed. PUT the profiles with mode \"remove\", ids and dryRun: true instead." });
      return;
    }
    await respond(res, () => setBridgeProfiles(ctx, "remove", undefined, [String(req.params.id)], { confirm: confirmed(req) }));
  });
}
