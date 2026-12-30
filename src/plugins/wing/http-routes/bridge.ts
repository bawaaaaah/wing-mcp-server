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
    const body = parseBodyOr400(BRIDGE_CONFIGURE_SHAPE, req, res);
    if (!body) {
      return;
    }
    await respond(res, () => configureBridge(ctx, body));
  });

  /**
   * PUT replaces the whole set (kinds left out are cleared); POST adds or removes, per `mode`. 403 in show
   * mode without `confirm: true` when a strip that bridged apps could change becomes read-only.
   */
  const safesRoute = (defaultMode: BridgeSafesMode) => async (req: Request, res: Response) => {
    const body = parseBodyOr400(BRIDGE_SAFES_SHAPE, req, res);
    if (!body) {
      return;
    }
    const { mode, confirm, ...change } = body;
    await respond(res, () => setBridgeSafes(ctx, mode ?? defaultMode, change, { confirm }));
  };
  router.put("/bridge/safes", express.json(), safesRoute("replace"));
  router.post("/bridge/safes", express.json(), safesRoute("add"));

  /**
   * Device profiles: PUT replaces the list (or applies `mode`), POST adds or updates one, DELETE removes one.
   * A change that moves devices to another console (a profile's `console`), or lets them change less, answers 403 in show mode
   * without `confirm: true` (DELETE: `?confirm=1`; 404 for an id no profile has). POST with `dryRun: true` saves
   * nothing: the refusals of a save, else the status with `asks`, what show mode asks about the change, on or off. Console B needs sync.peerHost while the bridge is on (422).
   */
  router.put("/bridge/profiles", express.json(), async (req: Request, res: Response) => {
    const body = parseBodyOr400(BRIDGE_PROFILES_SHAPE, req, res);
    if (!body) {
      return;
    }
    await respond(res, () => setBridgeProfiles(ctx, (body.mode ?? "replace") as BridgeProfilesMode, body.profiles, body.ids, { confirm: body.confirm }));
  });
  router.post("/bridge/profiles", express.json(), async (req: Request, res: Response) => {
    const parsed = BridgeProfileSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: formatZodIssues(parsed.error.issues, "profile") });
      return;
    }
    await respond(res, () => setBridgeProfiles(ctx, "upsert", [parsed.data], undefined, { confirm: confirmed(req), dryRun: (req.body as Record<string, unknown>).dryRun === true }));
  });
  router.delete("/bridge/profiles/:id", async (req: Request, res: Response) => {
    const id = String(req.params.id);
    // Nothing to remove: not a save (which also starts the bridge's listeners again) answered 200.
    if (!ctx.getConfig().bridgeProfiles.some((profile) => profile.id === id)) {
      res.status(404).json({ error: `No device profile with the id "${id}" exists.` });
      return;
    }
    await respond(res, () => setBridgeProfiles(ctx, "remove", undefined, [id], { confirm: confirmed(req) }));
  });
}
