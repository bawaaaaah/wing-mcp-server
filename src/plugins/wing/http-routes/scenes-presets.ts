// Scenes and channel presets.
// Part of the dashboard's REST API — see ./index.ts for how the modules are mounted.

import type { Request, Response, Router } from "express";
import { jsonBody } from "../../../core/dry-run.js";
import { getCurrentScene, getSceneList, recallScene, stepScene } from "../wing-scenes.js";
import type { WingPluginContext } from "../wing-plugin.js";
import {
  performPresetDelete,
  performPresetLoad,
  performPresetSave,
  summarizeSlot,
  PRESET_SECTION_KEYS,
  type PresetSectionKey,
} from "../wing-preset-engine.js";
import { STRIP_TYPES, type StripType } from "../wing-node-paths.js";
import { statusOf } from "../wing-error-status.js";
import { WingUnavailableError } from "../wing-errors.js";
import { sendRouteError } from "./shared.js";

export function registerScenesPresetsRoutes(router: Router, ctx: WingPluginContext): void {
  /** Mirrors the `wing_scene_list`/`wing_scene_get_current`/`wing_scene_recall`/`wing_scene_next`/
   * `wing_scene_prev` MCP tools — see wing-scenes.ts for the scene-enumeration quirk this wraps. */
  router.get("/scenes", async (_req: Request, res: Response) => {
    // Each read may fail alone (the other is still answered); both failing is answered as the first
    // failure reads (statusOf): the console out of reach 502, a server bug a 500, logged, never a
    // "console not answering". A bug in one read alone is logged too.
    const failures: unknown[] = [];
    const failed = (err: unknown): null => {
      failures.push(err);
      return null;
    };
    const [scenes, current] = await Promise.all([getSceneList(ctx).catch(failed), getCurrentScene(ctx).catch(failed)]);
    if (scenes === null && current === null) {
      sendRouteError(res, failures[0] ?? new WingUnavailableError("Failed to reach the console for scene/library state."));
      return;
    }
    for (const err of failures) {
      if (statusOf(err).internal) {
        console.error("[wing-routes] scenes: a read failed:", err);
      }
    }
    res.json({
      scenes: scenes ?? [],
      current: current ?? { index: null, name: "", show: "", tagId: null },
    });
  });

  router.post("/scenes/step", jsonBody(), async (req: Request, res: Response) => {
    const { direction } = (req.body ?? {}) as { direction?: "next" | "prev" };
    if (direction !== "next" && direction !== "prev") {
      res.status(400).json({ error: "expected { direction: 'next' | 'prev' }" });
      return;
    }
    try {
      res.json(await stepScene(ctx, direction));
    } catch (err) {
      sendRouteError(res, err);
    }
  });

  router.post("/scenes/recall", jsonBody(), async (req: Request, res: Response) => {
    const { target, byTag } = (req.body ?? {}) as { target?: number | string; byTag?: boolean };
    try {
      res.json(await recallScene(ctx, target as number | string, Boolean(byTag)));
    } catch (err) {
      sendRouteError(res, err);
    }
  });

  // Presets: thin REST wrappers around the same performPresetSave/Load/Delete orchestration used by
  // the wing_preset_* MCP tools (tools/presets.ts), so the dashboard and an LLM client behave
  // identically — same split already used by wing-autogain.ts's runCombinedAutoGain.
  router.get("/presets", async (_req: Request, res: Response) => {
    try {
      res.json({ presets: await ctx.presetStore.list() });
    } catch (err) {
      sendRouteError(res, err);
    }
  });

  router.get("/presets/:name", async (req: Request, res: Response) => {
    try {
      const file = await ctx.presetStore.get(String(req.params.name));
      if (!file) {
        res.status(404).json({ error: `No preset named "${String(req.params.name)}" exists.` });
        return;
      }
      res.json({
        name: file.name,
        type: file.type,
        createdAt: file.createdAt,
        updatedAt: file.updatedAt,
        slots: file.slots.map(summarizeSlot),
      });
    } catch (err) {
      sendRouteError(res, err);
    }
  });

  router.post("/presets", jsonBody(), async (req: Request, res: Response) => {
    try {
      const { name, type, indices, overwrite } = (req.body ?? {}) as {
        name?: string;
        type?: StripType;
        indices?: number[];
        overwrite?: boolean;
      };
      if (!name || !Array.isArray(indices) || indices.length === 0) {
        res.status(400).json({ error: "expected { name: string, indices: number[], type?, overwrite? }" });
        return;
      }
      if (type !== undefined && !STRIP_TYPES.includes(type)) {
        res.status(400).json({ error: `type must be one of ${STRIP_TYPES.join(", ")}` });
        return;
      }
      if (overwrite !== undefined && typeof overwrite !== "boolean") {
        res.status(400).json({ error: "overwrite must be a boolean" });
        return;
      }
      const result = await performPresetSave(ctx, { name, type: type ?? "channel", indices, overwrite });
      res.json(result);
    } catch (err) {
      sendRouteError(res, err);
    }
  });

  router.post("/presets/:name/load", jsonBody(), async (req: Request, res: Response) => {
    try {
      const { targetIndex, targetIndices, sections } = (req.body ?? {}) as {
        targetIndex?: number;
        targetIndices?: number[];
        sections?: PresetSectionKey[];
      };
      if (sections !== undefined && (!Array.isArray(sections) || !sections.every((s) => (PRESET_SECTION_KEYS as readonly string[]).includes(s)))) {
        res.status(400).json({ error: `sections must be an array whose entries are each one of ${PRESET_SECTION_KEYS.join(", ")}` });
        return;
      }
      const result = await performPresetLoad(ctx, { name: String(req.params.name), targetIndex, targetIndices, sections });
      res.json(result);
    } catch (err) {
      sendRouteError(res, err);
    }
  });

  router.delete("/presets/:name", jsonBody(), async (req: Request, res: Response) => {
    try {
      const result = await performPresetDelete(ctx, String(req.params.name));
      res.json(result);
    } catch (err) {
      sendRouteError(res, err);
    }
  });
}
