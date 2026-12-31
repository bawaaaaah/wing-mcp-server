// Request-parsing helpers shared by several route modules. None of them touches the console.
// Part of the dashboard's REST API — see ./index.ts for how the modules are mounted.

import type { Request, Response } from "express";
import { z } from "zod";
import { INTERNAL_ERROR_MESSAGE } from "../../../core/http-errors.js";
import { isNetworkError, statusOf } from "../wing-error-status.js";
import { formatZodIssues } from "../wing-errors.js";
import { AUX_COUNT, CHANNEL_COUNT, resolveBusMainMatrixPath } from "../wing-node-paths.js";

/** Number formatting helper for values pulled out of a `dump()` flat map. */
export function asNumber(value: string | number | undefined, fallback: number): number {
  if (value === undefined) {
    return fallback;
  }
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
  return parsedOr400(z.object(shape), req.body, res);
}

/**
 * As parseBodyOr400, a key the shape does not name refused too: for a route that takes `dryRun` or `confirm`, where
 * a misspelled one ("dryrun") would make the change its client asked to look at. `body`: what of the request's is read.
 */
export function parseStrictBodyOr400<Shape extends z.ZodRawShape>(shape: Shape, body: unknown, res: Response): z.infer<z.ZodObject<Shape, z.core.$strict>> | null {
  return parsedOr400(z.strictObject(shape), body, res);
}

function parsedOr400<Schema extends z.ZodType>(schema: Schema, body: unknown, res: Response): z.infer<Schema> | null {
  const parsed = schema.safeParse(body ?? {});
  if (parsed.success) {
    return parsed.data;
  }
  const error = formatZodIssues(parsed.error.issues, "body");
  res.status(400).json({ error });
  return null;
}

export { INTERNAL_ERROR_MESSAGE };

export { isNetworkError };

/**
 * Answers a route with what `run` returns, or with its error (sendRouteError).
 */
export async function respond(res: Response, run: () => Promise<unknown>, statuses: { otherStatus?: 500 | 502 } = {}): Promise<void> {
  try {
    res.json(await run());
  } catch (err) {
    sendRouteError(res, err, statuses.otherStatus);
  }
}

/**
 * A route's error, with the statuses every dashboard route uses (statusOf, wing-error-status.ts: the
 * same scale as a config save's refusal). `otherStatus` for a WingError of no other kind: 502 by
 * default (the console could not be reached or did not answer in time); PUT /sync/config passes 500,
 * its other failures being the server's. A 500 says a generic message, the error going to the log.
 * The error's `code` rides along when it has one (WingError.code: PUT /sync/config's OFF in force but
 * not saved; a ConsoleFailure's: the console out of reach, or not answering in time).
 */
export function sendRouteError(res: Response, err: unknown, otherStatus: 500 | 502 = 502): void {
  const answer = statusOf(err, otherStatus);
  if (answer.internal) {
    console.error("[wing-routes] request failed:", err);
  }
  res.status(answer.status).json({
    error: answer.message,
    ...(answer.reasons === undefined ? {} : { reasons: answer.reasons }),
    ...(answer.devices === undefined ? {} : { devices: answer.devices }),
    ...(answer.moving === undefined ? {} : { moving: answer.moving }),
    ...(answer.told === undefined ? {} : { told: answer.told }),
    ...(answer.code === undefined ? {} : { code: answer.code }),
    ...(answer.showMode === undefined ? {} : { showMode: answer.showMode }),
    ...(answer.host === undefined ? {} : { host: answer.host }),
    ...(answer.errors === undefined ? {} : { errors: answer.errors }),
  });
}
