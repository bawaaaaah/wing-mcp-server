// Request-parsing helpers shared by several route modules. None of them touches the console.
// Part of the dashboard's REST API — see ./index.ts for how the modules are mounted.

import type { Request, Response } from "express";
import { z } from "zod";
import { INTERNAL_ERROR_MESSAGE } from "../../../core/http-errors.js";
import {
  errorMessage,
  formatZodIssues,
  WingConfirmRequiredError,
  WingError,
  WingPluginStoppingError,
  WingRequestError,
  WingShowModeGateError,
  WingValueError,
} from "../wing-errors.js";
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

export { INTERNAL_ERROR_MESSAGE };

/**
 * The socket errors that mean the console (or the network to it) could not be reached: Node's own
 * system errors (they carry a `syscall`), never a file's (EACCES, ENOENT: the server's failure).
 */
const NETWORK_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "EHOSTUNREACH",
  "EHOSTDOWN",
  "ENETUNREACH",
  "ENETDOWN",
  "ETIMEDOUT",
  "EPIPE",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EADDRNOTAVAIL",
]);

/** `err` is a socket error towards the console (see NETWORK_ERROR_CODES): 502, as a WingUnavailableError. */
export function isNetworkError(err: unknown): err is NodeJS.ErrnoException {
  if (!(err instanceof Error)) return false;
  const { code, syscall } = err as NodeJS.ErrnoException;
  return typeof code === "string" && typeof syscall === "string" && NETWORK_ERROR_CODES.has(code);
}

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
 * A route's error, with the statuses every dashboard route uses: 403 and `reasons` for a show-mode
 * confirmation (WingConfirmRequiredError), 403 without them for show mode's refusal on a path with no
 * confirm (WingShowModeGateError); 400 a request that cannot be read (WingRequestError); 422 a value
 * refused (WingValueError, a config's ZodError); 503 the plugin stopping (WingPluginStoppingError,
 * whatever the route); `otherStatus` for any other WingError (502 by default: the console could not
 * be reached or did not answer in time; PUT /sync/config passes 500, its other failures being the
 * server's); 502 a socket error towards the console (isNetworkError); 500 with a generic message for
 * anything else (logged, never shown). The error's `code` rides along when it has one
 * (WingError.code: PUT /sync/config's OFF in force but not saved).
 */
export function sendRouteError(res: Response, err: unknown, otherStatus: 500 | 502 = 502): void {
  if (err instanceof WingConfirmRequiredError) {
    res.status(403).json({ error: err.message, reasons: err.reasons });
    return;
  }
  if (err instanceof WingShowModeGateError) {
    res.status(403).json({ error: err.message });
    return;
  }
  if (err instanceof z.ZodError) {
    res.status(422).json({ error: formatZodIssues(err.issues, "config") });
    return;
  }
  if (err instanceof WingPluginStoppingError) {
    res.status(503).json({ error: err.message });
    return;
  }
  if (isNetworkError(err)) {
    res.status(502).json({ error: err.message });
    return;
  }
  if (!(err instanceof WingError)) {
    console.error("[wing-routes] request failed:", err);
    res.status(500).json({ error: INTERNAL_ERROR_MESSAGE });
    return;
  }
  const status = err instanceof WingRequestError ? 400 : err instanceof WingValueError ? 422 : otherStatus;
  res.status(status).json(err.code === undefined ? { error: errorMessage(err) } : { error: errorMessage(err), code: err.code });
}
