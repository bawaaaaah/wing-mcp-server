import type { ConsoleId } from "./console-id.js";

/**
 * Why the bridge serves a device from no console, for a client to act on; the words for a person ride
 * along beside it (BridgeClient.routeError). `code`:
 * - "mac_unknown": a profile keyed on MAC decides its console, and its MAC cannot be read here.
 * - "mac_not_looked_up": the same, its MAC not looked up yet (too many lookups waiting).
 * - "console_unset": it is routed to `console`, which has no address.
 * - "route_lookup_failed", "route_invalid": the server's own fault, never the operator's settings.
 */
export type RouteRefusal =
  | { readonly code: "mac_unknown" }
  | { readonly code: "mac_not_looked_up" }
  | { readonly code: "console_unset"; readonly console: ConsoleId }
  | { readonly code: "route_lookup_failed" }
  | { readonly code: "route_invalid" };
