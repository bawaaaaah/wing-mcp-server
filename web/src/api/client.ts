import { failureInBody } from "../../../shared/console-failure.js";
import { clearToken, getToken } from "../auth/token-store.js";
import { ApiError, errorCode, errorMessage, errorReasons, readableError } from "./api-error.js";
import { liveConnection, LiveRequestError, type LiveResponse } from "./liveSocket.js";

export { ApiError, readableError };

/**
 * Every dashboard API call goes through here. While the live control connection is open, a JSON
 * call travels over it (REST over WebSocket, docs/websocket-protocol.md) and runs through the very
 * same server route; otherwise — or for anything that is not plain JSON — it is a normal fetch.
 * Callers cannot tell the two apart: same result, same ApiError, same 401 handling.
 */
export async function apiFetch<T>(path: string, opts: RequestInit = {}): Promise<T> {
  const live = await tryOverLiveConnection(path, opts);
  if (live) {
    return handleResponse<T>(live.status, live.body);
  }
  return httpFetch<T>(path, opts);
}

/** Auth routes stay on HTTP: they mint the very tickets the socket is opened with. */
function liveEligible(path: string, opts: RequestInit): boolean {
  if (!path.startsWith("/api/") || path.startsWith("/api/auth/")) {
    return false;
  }
  if (opts.body !== undefined && opts.body !== null && typeof opts.body !== "string") {
    return false;
  }
  const headers = new Headers(opts.headers);
  const type = headers.get("Content-Type");
  if (type !== null && !type.includes("json")) {
    return false;
  }
  if (opts.signal) {
    return false;
  }
  return liveConnection("control").getStatus() === "open";
}

async function tryOverLiveConnection(path: string, opts: RequestInit): Promise<LiveResponse | undefined> {
  if (!liveEligible(path, opts)) {
    return undefined;
  }
  const url = new URL(path, location.origin);
  const query = url.search ? Object.fromEntries(url.searchParams) : undefined;
  let body: unknown;
  if (typeof opts.body === "string" && opts.body.length > 0) {
    try {
      body = JSON.parse(opts.body) as unknown;
    } catch {
      return undefined;
    }
  }
  const method = (opts.method ?? "GET").toUpperCase();
  try {
    return await liveConnection("control").request(method, url.pathname, query, body);
  } catch (err) {
    // Refused before it ran, or a read that can simply be asked again: fall back to HTTP. A write
    // whose fate is unknown must not be sent twice.
    if (err instanceof LiveRequestError && (err.notSent || method === "GET")) {
      return undefined;
    }
    throw new ApiError(err instanceof Error ? err.message : String(err), 0);
  }
}

/** A failed response as an ApiError, from its body (null: none, or not JSON); a 401 also signs the browser out (the token is no longer good). */
function failure(status: number, body: unknown, fallback = ""): ApiError {
  if (status === 401) {
    clearToken();
  }
  const message = errorMessage(body) || fallback;
  return new ApiError(message ? readableError(message, failureInBody(body)) : `Request failed with status ${status}`, status, errorReasons(body), errorCode(body), body ?? null);
}

function handleResponse<T>(status: number, body: unknown): T {
  if (status < 200 || status >= 300) {
    throw failure(status, body);
  }
  return (status === 204 ? undefined : body) as T;
}

async function authorizedFetch(path: string, opts: RequestInit): Promise<Response> {
  const headers = new Headers(opts.headers);
  headers.set("Authorization", "Bearer " + (getToken() ?? ""));
  if (opts.body !== undefined && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const response = await fetch(path, { ...opts, headers });
  if (!response.ok) {
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      // response body wasn't JSON — fall back to statusText
    }
    throw failure(response.status, body, response.statusText);
  }
  return response;
}

async function httpFetch<T>(path: string, opts: RequestInit): Promise<T> {
  const response = await authorizedFetch(path, opts);
  if (response.status === 204) {
    return undefined as T;
  }
  return (await response.json()) as T;
}

/** A binary download (a PDF, an export) over HTTP, with the same auth, ApiError and 401 handling as apiFetch. */
export async function apiFetchBlob(path: string, opts: RequestInit = {}): Promise<Blob> {
  const response = await authorizedFetch(path, opts);
  return response.blob();
}
