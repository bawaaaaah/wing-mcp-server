import { bodyField } from "./field-problem.js";

/** The socket errors (Node's `code`) that mean the console, or the network to it, could not be reached. */
export const NETWORK_ERROR_CODES = [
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
  "EAFNOSUPPORT",
  /** On a connect or a send only (an address this machine may not send to); on a file it is not the network's. */
  "EACCES",
] as const;
export type NetworkErrorCode = (typeof NETWORK_ERROR_CODES)[number];

/** Those of a name that no resolver answers: they come with the name (`host`). */
type NameErrorCode = Extract<NetworkErrorCode, "ENOTFOUND" | "EAI_AGAIN">;

/** The code of a request the console did not answer in the OSC client's own time. */
export const OSC_TIMEOUT = "osc_timeout";

/**
 * Why a console could not be asked, for a client to act on; the message beside it says it in words. In
 * an error body its fields are the body's own (`{ error, code, host }`: failureInBody).
 */
export type ConsoleFailure =
  | { readonly code: NameErrorCode; readonly host: string | null }
  | { readonly code: Exclude<NetworkErrorCode, NameErrorCode> }
  | { readonly code: typeof OSC_TIMEOUT };

export function isNetworkErrorCode(code: unknown): code is NetworkErrorCode {
  return (NETWORK_ERROR_CODES as readonly unknown[]).includes(code);
}

/** The failure `code` names (`host`: the name not found), null when it names none. */
export function consoleFailure(code: unknown, host?: unknown): ConsoleFailure | null {
  if (code === OSC_TIMEOUT) {
    return { code };
  }
  if (!isNetworkErrorCode(code)) {
    return null;
  }
  return code === "ENOTFOUND" || code === "EAI_AGAIN" ? { code, host: typeof host === "string" ? host : null } : { code };
}

/** The console failure an error body carries, null when its `code` is another one, or none. */
export function failureInBody(body: unknown): ConsoleFailure | null {
  return consoleFailure(bodyField(body, "code"), bodyField(body, "host"));
}
