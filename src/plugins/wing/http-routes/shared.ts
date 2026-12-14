// Request-parsing helpers shared by several route modules. None of them touches the console.
// Part of the dashboard's REST API — see ./index.ts for how the modules are mounted.

import type { Request, Response } from "express";
import { z } from "zod";
import { errorMessage, formatZodIssues, WingConfirmRequiredError, WingError, WingValueError } from "../wing-errors.js";
import { AUX_COUNT, CHANNEL_COUNT, resolveBusMainMatrixPath } from "../wing-node-paths.js";

/** Number formatting helper for values pulled out of a `dump()` flat map. */
export function asNumber(value: string | number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export function auxIndexOrNull(req: Request): number | null {
  const n = Number(req.params.index);
  return Number.isInteger(n) && n >= 1 && n <= AUX_COUNT ? n : null;
}

/**
 * Physical I/O group name, as returned live by `GET /io/in` / `GET /io/out` (LCL, AUX, A, B, C,
 * SC, USB, CRD, MOD, PLAY, AES, USR, OSC, or a "$"-prefixed internal tap group). Validated against
 * a permissive charset rather than a hardcoded list, since group availability varies by console
 * model — an unknown group simply gets a timeout/VALUE ERROR from the console itself.
 */
export function ioGroupOrNull(req: Request): string | null {
  const group = req.params.group;
  return typeof group === "string" && /^\$?[A-Za-z0-9]+$/.test(group) ? group : null;
}

export function ioIndexOrNull(req: Request): number | null {
  const n = Number(req.params.index);
  return Number.isInteger(n) && n >= 1 ? n : null;
}

export function channelIndexOrNull(req: Request): number | null {
  const n = Number(req.params.index);
  return Number.isInteger(n) && n >= 1 && n <= CHANNEL_COUNT ? n : null;
}

export function stripPathOrNull(req: Request, suffix: string): string | null {
  const type = req.params.type;
  if (type !== "bus" && type !== "main" && type !== "mtx") {
    return null;
  }
  const n = Number(req.params.index);
  if (!Number.isInteger(n)) {
    return null;
  }
  try {
    return resolveBusMainMatrixPath(type, n, suffix);
  } catch {
    return null;
  }
}

/**
 * Parses a JSON body with the same zod shape the matching MCP tool uses (see wing-input-schemas.ts),
 * so the dashboard and the tools refuse the same values. A body that doesn't fit gets a 400 naming
 * each offending field, and `null` comes back; the route just returns. No body at all is `{}`, so a
 * route whose fields are all optional still runs with its defaults.
 */
export function parseBodyOr400<Shape extends z.ZodRawShape>(
  shape: Shape,
  req: Request,
  res: Response,
): z.infer<z.ZodObject<Shape>> | null {
  const parsed = z.object(shape).safeParse(req.body ?? {});
  if (parsed.success) return parsed.data;
  const error = formatZodIssues(parsed.error.issues, "body");
  res.status(400).json({ error });
  return null;
}

/**
 * Answers a route with what `run` returns, or with its error: 403 and `reasons` for a show-mode
 * confirmation, `valueStatus` for a WingValueError, `otherStatus` for anything else, with the
 * error's `code` when it has one (WingError.code: PUT /sync/config's OFF in force but not saved).
 * The defaults are the bridge's and POST /sync/now's (422, 502); PUT /sync/config passes its own.
 */
export async function respond(
  res: Response,
  run: () => Promise<unknown>,
  statuses: { valueStatus?: 400 | 422; otherStatus?: 500 | 502 } = {},
): Promise<void> {
  try {
    res.json(await run());
  } catch (err) {
    if (err instanceof WingConfirmRequiredError) {
      res.status(403).json({ error: err.message, reasons: err.reasons });
      return;
    }
    const status = err instanceof WingValueError ? (statuses.valueStatus ?? 422) : (statuses.otherStatus ?? 502);
    const code = err instanceof WingError ? err.code : undefined;
    res.status(status).json(code === undefined ? { error: errorMessage(err) } : { error: errorMessage(err), code });
  }
}
