// The dashboard API's error and what it reads of an error body, apart from the transport (client.ts,
// which needs a browser) so that Node tests can load them.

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
  /** The response's body, parsed (null: none, or not JSON): a 409's `conflicts`, for one. */
  readonly body: unknown;

  constructor(message: string, status: number, reasons: readonly string[] | null = null, code: string | null = null, body: unknown = null) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.reasons = reasons;
    this.code = code;
    this.body = body;
  }
}

/**
 * A server error as it reads to someone at the desk: without the exception's class name the route
 * stringified ("WingTimeoutError: …"), and an OSC timeout said plainly.
 */
export function readableError(message: string): string {
  const text = message.replace(/^(?:Wing\w*Error|Error):\s*/, "");
  return /OSC request timed out/i.test(text) ? "The console did not answer in time." : text;
}

/** The `error` a route answered with, when its body carries one. */
export function errorMessage(body: unknown): string {
  return body && typeof body === "object" && typeof (body as { error?: unknown }).error === "string" ? (body as { error: string }).error : "";
}

/** The `reasons` strings of an error body; null when it carries no such list (show mode's 403 always does). */
export function errorReasons(body: unknown): string[] | null {
  const reasons = body && typeof body === "object" ? (body as { reasons?: unknown }).reasons : undefined;
  return Array.isArray(reasons) ? reasons.filter((r): r is string => typeof r === "string") : null;
}

/** The `code` of an error body, when it carries one as a string; null otherwise. */
export function errorCode(body: unknown): string | null {
  const code = body && typeof body === "object" ? (body as { code?: unknown }).code : undefined;
  return typeof code === "string" ? code : null;
}
