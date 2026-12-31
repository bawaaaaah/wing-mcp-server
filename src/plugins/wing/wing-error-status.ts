// One reading of an error as an HTTP status, for every way the Wing plugin answers one: the dashboard
// routes (sendRouteError, http-routes/shared.ts) and a config save's refusal (patchRefusal,
// wing-plugin.ts). They used to keep a scale each, and a raw socket error was a 502 on a route but a
// 500 on a config save.

import { z } from "zod";
import type { MovingDevices, ToldAsk } from "#shared/change-asks.js";
import { consoleFailure, isNetworkErrorCode, OSC_TIMEOUT, type ConsoleFailure } from "#shared/console-failure.js";
import { INTERNAL_ERROR_MESSAGE } from "../../core/http-errors.js";
import { errorMessage, formatZodIssues, WingConfigValueError, WingConfirmRequiredError, zodIssueProblem, type FieldProblem, WingError, WingNotFoundError, WingPluginStoppingError, WingRequestError, WingShowModeGateError, WingValueError } from "./wing-errors.js";

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/** `err` and, for an AggregateError (a dual-stack connect: one error per address tried), the errors it holds. */
function errorAndCauses(err: unknown): Record<string, unknown>[] {
  if (!isRecord(err)) {
    return [];
  }
  const inner = Array.isArray(err.errors) ? err.errors.filter(isRecord) : [];
  return [err, ...inner];
}

/**
 * A system error's code (EADDRINUSE, ECONNREFUSED...): its own, else the first of the errors an
 * AggregateError holds (a dual-stack connect sets one on each address tried). Null when none.
 */
export function errnoCode(err: unknown): string | null {
  for (const e of errorAndCauses(err)) {
    if (typeof e.code === "string") {
      return e.code;
    }
  }
  return null;
}

/** The system calls that open a socket on this machine's side: what fails there is no console's doing. */
const LOCAL_SOCKET_SYSCALLS = new Set(["bind", "listen"]);

/** The codes a socket of this server's own fails with on its side (an interface, a port, a family it cannot have). */
const LOCAL_SOCKET_CODES = new Set(["EADDRNOTAVAIL", "EAFNOSUPPORT", "EADDRINUSE", "EACCES"]);

/**
 * `err` is this server failing to open a socket of its own (a bind or listen: an interface address
 * that is not this machine's, a family it lacks, a port taken or not allowed), on it or on one it holds:
 * the server's setting, not the console. EADDRNOTAVAIL and EAFNOSUPPORT are network codes on a connect
 * or a send (the console out of reach); on a bind they are local.
 */
export function isLocalSocketError(err: unknown): err is Error {
  return err instanceof Error && errorAndCauses(err).some((e) => typeof e.syscall === "string" && LOCAL_SOCKET_SYSCALLS.has(e.syscall) && typeof e.code === "string" && LOCAL_SOCKET_CODES.has(e.code));
}

/** The system calls that reach for the console from a socket already open. */
const REMOTE_SOCKET_SYSCALLS = new Set(["connect", "send", "sendmsg"]);

/**
 * An error whose code says the network, or the console, could not be reached. EACCES is one only on a
 * connect or a send (an address this machine may not send to, a broadcast one): elsewhere it is a file's.
 */
function hasNetworkCode(e: Record<string, unknown>): boolean {
  return isNetworkErrorCode(e.code) && (e.code !== "EACCES" || (typeof e.syscall === "string" && REMOTE_SOCKET_SYSCALLS.has(e.syscall)));
}

/**
 * `err` is a socket error towards the console (see NETWORK_ERROR_CODES): 502, as a WingUnavailableError.
 * A system error (a `syscall` on it or on one it holds), with a network code on it or on one it holds:
 * a dual-stack connect's AggregateError carries a code but its syscalls are on the errors inside.
 * Never this server's own socket failing on its side (isLocalSocketError).
 */
export function isNetworkError(err: unknown): err is Error {
  if (!(err instanceof Error) || isLocalSocketError(err)) {
    return false;
  }
  const all = errorAndCauses(err);
  return all.some((e) => typeof e.syscall === "string") && all.some(hasNetworkCode);
}

/**
 * Why the console could not be asked, as a code: a socket error towards it (its errno code, and the
 * name not found), itself or as the cause of a WingError, or a request it did not answer in time
 * (WingOscTimeoutError; its cause's code when the socket said why). Null for any other error.
 */
export function consoleFailureOf(err: unknown): ConsoleFailure | null {
  if (err instanceof WingError) {
    const own = consoleFailure(err.code);
    // Not answered in time, the socket having said why: that is the failure.
    return own === null || own.code === OSC_TIMEOUT ? (consoleFailureOf(err.cause) ?? own) : own;
  }
  const cause = isNetworkError(err) ? errorAndCauses(err).find(hasNetworkCode) : undefined;
  return cause ? consoleFailure(cause.code, cause.hostname) : null;
}

/** What an error is answered with: its status, the body's message and what it adds; `internal`: the server's own failure (log it, show INTERNAL_ERROR_MESSAGE). */
export interface ErrorStatus {
  status: 400 | 403 | 404 | 422 | 500 | 502 | 503;
  message: string;
  /** Show mode's reasons (403 with a confirm to send). */
  reasons?: readonly string[];
  /** With them: how many connected devices the change cuts off, for the confirmation to name (`confirmedDevices`). */
  devices?: number;
  /** With them: what a yes to them is sent back with (`confirmedAsks`), where the route takes it. */
  told?: readonly ToldAsk[];
  /** With them: how many connected devices go to each console, when some do. */
  moving?: MovingDevices;
  /** With them, only when show mode is off: the question is asked again for the devices alone. */
  showMode?: false;
  /** WingError.code when the error names its case (AskedAgain with `reasons`), or a socket error's own (consoleFailureOf). */
  code?: string;
  /** With a name that no resolver answers (`code` ENOTFOUND, EAI_AGAIN): that name. */
  host?: string | null;
  /** A 422's settings refused, each with why (a ZodError's issues, a WingConfigValueError's problems); `message` lists them too. */
  errors?: readonly FieldProblem[];
  internal: boolean;
}

/**
 * The one scale: 403 and `reasons` for a show-mode confirmation (WingConfirmRequiredError), 403 without
 * them for show mode's refusal on a path with no confirm (WingShowModeGateError); 400 a request that
 * cannot be read (WingRequestError); 404 a named thing that does not exist (WingNotFoundError); 422 a value refused (WingValueError, a ZodError); 503 the plugin
 * stopping; 500 with its own words this server's socket failing on its side (isLocalSocketError: a
 * bind address that is not this machine's, not "the console did not answer"); 502 a socket error
 * towards the console (isNetworkError); `otherStatus` for any other
 * WingError (502 by default: the console could not be reached or did not answer in time); 500 with a
 * generic message for anything else (`internal`: logged, never shown).
 */
export function statusOf(err: unknown, otherStatus: 500 | 502 = 502): ErrorStatus {
  if (err instanceof WingConfirmRequiredError) {
    const { message, reasons, devices, moving, told, code, showMode } = err;
    return { status: 403, message, reasons, ...(devices === undefined ? {} : { devices }), ...(moving === undefined ? {} : { moving }), ...(told === undefined ? {} : { told }), ...(code === undefined ? {} : { code }), ...(showMode ? {} : { showMode }), internal: false };
  }
  if (err instanceof WingShowModeGateError) {
    return { status: 403, message: err.message, internal: false };
  }
  if (err instanceof z.ZodError) {
    return { status: 422, message: formatZodIssues(err.issues, "config"), errors: err.issues.map((issue) => zodIssueProblem(issue, "config")), internal: false };
  }
  if (err instanceof WingPluginStoppingError) {
    return { status: 503, message: err.message, internal: false };
  }
  if (isLocalSocketError(err)) {
    return { status: 500, message: `This server could not open its own socket (check its interface and port settings): ${err.message}`, internal: false };
  }
  if (isNetworkError(err)) {
    return { status: 502, message: err.message, ...consoleFailureOf(err), internal: false };
  }
  if (!(err instanceof WingError)) {
    return { status: 500, message: INTERNAL_ERROR_MESSAGE, internal: true };
  }
  const status = err instanceof WingRequestError ? 400 : err instanceof WingNotFoundError ? 404 : err instanceof WingValueError ? 422 : otherStatus;
  return {
    status,
    message: errorMessage(err),
    ...(err.code === undefined || err.code === OSC_TIMEOUT ? consoleFailureOf(err) : { code: err.code }),
    ...(err instanceof WingConfigValueError ? { errors: err.problems } : {}),
    internal: false,
  };
}
