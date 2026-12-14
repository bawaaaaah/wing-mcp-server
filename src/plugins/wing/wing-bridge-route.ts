// Where a bridged client goes, as one discriminated union shared by the bridge and both transports.
// Every consumer switches on `kind` with an `assertNever` default, so a new state does not compile
// until each of them says what it does with it. Fail closed: only `routed` reaches a console, and
// only a `routed` decision whose policy is `global` or `profile` lets a write through.

import { unconfiguredConsoleRefusal, type ConsoleId } from "./wing-config.js";

/** Which safes judge a routed client's writes. */
export type RoutePolicy =
  /** Routed, but its profile is not known yet (identity pending): its writes are refused meanwhile. */
  | { readonly kind: "pending" }
  /** No profile applies: the console's global safes. */
  | { readonly kind: "global" }
  /** That profile's rules, on the console it is routed to. */
  | { readonly kind: "profile"; readonly id: string };

/** What a transport needs: where the client goes, or why nowhere. Never a fallback to the other console. */
export type TransportRoute =
  /** Held while it is being identified: nothing of it goes upstream, its writes are refused. */
  | { readonly kind: "identifying" }
  /** No console may serve it; `reason` is shown to the operator. */
  | { readonly kind: "refused"; readonly reason: string }
  | { readonly kind: "routed"; readonly console: ConsoleId };

/** The bridge's full decision: a TransportRoute whose routed case also says which policy judges writes. */
export type RouteDecision =
  | Exclude<TransportRoute, { kind: "routed" }>
  | { readonly kind: "routed"; readonly console: ConsoleId; readonly policy: RoutePolicy };

export const ROUTE_IDENTIFYING: { readonly kind: "identifying" } = Object.freeze({ kind: "identifying" });
export const POLICY_PENDING: RoutePolicy = Object.freeze({ kind: "pending" });
export const POLICY_GLOBAL: RoutePolicy = Object.freeze({ kind: "global" });

export function refusedRoute(reason: string): { readonly kind: "refused"; readonly reason: string } {
  return { kind: "refused", reason };
}

export function routedTo(consoleId: ConsoleId): { readonly kind: "routed"; readonly console: ConsoleId };
export function routedTo(consoleId: ConsoleId, policy: RoutePolicy): Extract<RouteDecision, { kind: "routed" }>;
export function routedTo(consoleId: ConsoleId, policy?: RoutePolicy): TransportRoute | RouteDecision {
  return policy ? { kind: "routed", console: consoleId, policy } : { kind: "routed", console: consoleId };
}

/** A route to a console that has no endpoint is a refusal, never the other console. */
export function requireConfigured(route: TransportRoute, configured: (consoleId: ConsoleId) => boolean): TransportRoute {
  return route.kind === "routed" && !configured(route.console) ? refusedRoute(unconfiguredConsoleRefusal(route.console)) : route;
}

/** The default branch of an exhaustive switch: a value no case handled. */
export function assertNever(value: never): never {
  throw new Error(`unexpected route: ${JSON.stringify(value)}`);
}

/**
 * The shape transports were handed before RouteDecision: `null` while identifying, `{console}` or
 * `{refuse}`. Still accepted from a transport's `routeFor` until the tests pass TransportRoute.
 */
export type LegacyTransportRoute = { console: ConsoleId } | { refuse: string } | null;

/** Reads a route handed to a transport in either shape. */
export function transportRouteOf(route: TransportRoute | LegacyTransportRoute): TransportRoute {
  if (route === null) return ROUTE_IDENTIFYING;
  if ("kind" in route) return route;
  return "refuse" in route ? refusedRoute(route.refuse) : routedTo(route.console);
}
