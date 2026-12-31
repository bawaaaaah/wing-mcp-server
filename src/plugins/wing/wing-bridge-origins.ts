// Which web origins may open the native bridge's WebSocket (bridgeAllowedOrigins, and WING-Q's own).

/**
 * Origins WING-Q's WebView may send: `http://localhost` (A1 in docs/bridge.md), and
 * `https://localhost`, the default of newer Android WebView app shells. No remote page can hold
 * either: a browser gives a page its own origin.
 */
const BUILT_IN_ORIGINS = ["http://localhost", "https://localhost"];

/** The longest Origin header read at all (a real one is a scheme and a host name); longer is refused. */
export const MAX_ORIGIN_LENGTH = 200;

/**
 * "HTTP://LocalHost:80/" -> "http://localhost": how two origins are compared (case, trailing
 * slashes and the scheme's default port do not count). Linear: the trailing slashes are stripped by
 * a loop, never a backtracking regex.
 */
export function normalizeOrigin(origin: string): string {
  const lower = origin.trim().toLowerCase();
  let end = lower.length;
  // Down to the scheme's own "://" at most ("file://" stays a scheme).
  while (end > 0 && lower.charCodeAt(end - 1) === 0x2f && !(end >= 3 && lower.startsWith("://", end - 3))) {
    end -= 1;
  }
  const bare = lower.slice(0, end);
  if (bare.startsWith("http://") && bare.endsWith(":80")) {
    return bare.slice(0, -3);
  }
  if (bare.startsWith("https://") && bare.endsWith(":443")) {
    return bare.slice(0, -4);
  }
  return bare;
}

/**
 * May a WebSocket with this Origin header open? A browser sets Origin to the page that opens the
 * socket and a page cannot change it, so an http(s) origin is a web page: refused unless it is
 * WING-Q's own or listed in `allowed`. "null" is what a sandboxed iframe on any web page sends:
 * refused unless `allowed` lists "null". No Origin (native clients) and non-web schemes (file://,
 * app schemes) are not a page someone could be lured to. Anything that is not an origin at all
 * (two joined headers, no scheme) or is longer than MAX_ORIGIN_LENGTH is refused.
 */
export function originAllowed(origin: string | undefined, allowed: readonly string[] = []): boolean {
  if (origin === undefined) {
    return true;
  }
  if (origin.length > MAX_ORIGIN_LENGTH) {
    return false;
  }
  const normalized = normalizeOrigin(origin);
  if (normalized === "") {
    return true;
  }
  const listed = (candidates: readonly string[]): boolean => candidates.some((entry) => entry.length <= MAX_ORIGIN_LENGTH && normalizeOrigin(entry) === normalized);
  if (normalized === "null") {
    return listed(allowed);
  }
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//.exec(normalized)?.[1];
  if (scheme === undefined) {
    return false;
  }
  if (scheme !== "http" && scheme !== "https") {
    return true;
  }
  return listed(BUILT_IN_ORIGINS) || listed(allowed);
}
