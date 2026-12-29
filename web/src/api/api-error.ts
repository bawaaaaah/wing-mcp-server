// The dashboard API's error and what it reads of an error body, apart from the transport (client.ts,
// which needs a browser) so that Node tests can load them.

import { failureInBody, OSC_TIMEOUT, type ConsoleFailure } from "../../../shared/console-failure.js";
import { bodyField, errorProblems, type FieldProblem } from "../../../shared/field-problem.js";

export { errorProblems, type FieldProblem };

/** One thing a refusal says: the setting it names (null: none), and the words about it. */
export interface RefusalPart {
  readonly field: string | null;
  readonly message: string;
}

export class ApiError extends Error {
  readonly status: number;
  /**
   * The `reasons` list a route answered with (show mode's 403 names why it needs a confirmation);
   * null when the body carried none (any other error, a 403 from anything but show mode included).
   */
  readonly reasons: readonly string[] | null;
  /**
   * The machine-readable `code` a route answered with (PUT /sync/config's "sync_off_not_saved": the
   * OFF is in force but could not be saved); null when the body carried none.
   */
  readonly code: string | null;
  /** The settings a 422 refuses (its `errors`), null when the body lists none: see refusalParts. */
  readonly problems: readonly FieldProblem[] | null;
  /** The response's body, parsed (null: none, or not JSON): a 409's `conflicts`, for one. */
  readonly body: unknown;

  constructor(message: string, status: number, reasons: readonly string[] | null = null, code: string | null = null, body: unknown = null) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.reasons = reasons;
    this.code = code;
    this.body = body;
    this.problems = errorProblems(body);
  }
}

/**
 * A server error as it reads to someone at the desk: without the exception's class name the route
 * stringified ("WingTimeoutError: …"), and an OSC timeout (`failure`: what its body says) said plainly.
 */
export function readableError(message: string, failure: ConsoleFailure | null): string {
  return failure?.code === OSC_TIMEOUT ? "The console did not answer in time." : message.replace(/^(?:Wing\w*Error|Error):\s*/, "");
}

/** Why the console could not be asked, when that is what `error` is; null for any other error. */
export function failureOf(error: unknown): ConsoleFailure | null {
  return error instanceof ApiError ? failureInBody(error.body) : null;
}

/** The `error` a route answered with, when its body carries one. */
export function errorMessage(body: unknown): string {
  const error = bodyField(body, "error");
  return typeof error === "string" ? error : "";
}

/** The `reasons` strings of an error body; null when it carries no such list (show mode's 403 always does). */
export function errorReasons(body: unknown): string[] | null {
  const reasons = bodyField(body, "reasons");
  return Array.isArray(reasons) ? reasons.filter((r): r is string => typeof r === "string") : null;
}

/** The `code` of an error body, when it carries one as a string; null otherwise. */
export function errorCode(body: unknown): string | null {
  const code = bodyField(body, "code");
  return typeof code === "string" ? code : null;
}

/** A part of a message that names a setting ("oscPort: ...", "sync.peerHost: ..."). */
const NAMED_PART = /^([A-Za-z]\w*(?:\.[\w.]+)?):\s*(.*)$/s;

/**
 * What a refusal says, setting by setting: the server's own list when it answered one (`problems`,
 * ApiError.problems), else its message cut at "; ", each part's setting read off its start ("oscPort:
 * ..."): a refusal with no list (a rule about no one setting), or a server from before it sent one.
 */
export function refusalParts(message: string, problems?: readonly FieldProblem[] | null): RefusalPart[] {
  if (problems && problems.length > 0) {
    return problems.map(({ field, message: said }) => ({ field, message: said.startsWith(`${field}:`) ? said.slice(field.length + 1).trim() : said.trim() }));
  }
  return message.split(/;\s+/).map((part) => {
    const named = NAMED_PART.exec(part.trim());
    return named?.[1] === undefined ? { field: null, message: part.trim() } : { field: named[1], message: (named[2] ?? "").trim() };
  });
}

/** A part as the server's message spells it ("field: why"). */
export function partText(part: RefusalPart): string {
  return part.field === null ? part.message : `${part.field}: ${part.message}`;
}

/** The words about `key`, not naming it again ("oscPort must be..." reads "must be..."). */
export function withoutKey(message: string, key: string): string {
  return message.startsWith(`${key} `) ? message.slice(key.length + 1) : message;
}
