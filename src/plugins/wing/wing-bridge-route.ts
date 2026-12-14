// Where a bridged client goes, as one discriminated union shared by the bridge and both transports.
// Every consumer switches on `kind` with an exhaustive default (`assertNever` where a throw is safe,
// `exhaustive` from wing-errors in socket and timer handlers), so a new state does not compile until
// each of them says what it does with it. Fail closed: only `routed` reaches a console, only a
// `routed` decision whose policy is `global` or `profile` lets a write through, and a value of no
// known kind at run time (a cast, a test double, plain JS) is refused, never served.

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

/** A transport's route to `consoleId`. */
export function routedTo(consoleId: ConsoleId): { readonly kind: "routed"; readonly console: ConsoleId };
/** The bridge's decision to route to `consoleId`, its writes judged by `policy`. */
export function routedTo(consoleId: ConsoleId, policy: RoutePolicy): Extract<RouteDecision, { kind: "routed" }>;
export function routedTo(consoleId: ConsoleId, ...policy: [] | [RoutePolicy]): TransportRoute | RouteDecision {
  // The shape follows the overload called (how many arguments), never the policy's value: a policy
  // passed as undefined (plain JS) is the pending one, its writes refused, not a route without one.
  return policy.length === 0 ? { kind: "routed", console: consoleId } : { kind: "routed", console: consoleId, policy: policy[0] ?? POLICY_PENDING };
}

/**
 * What a provided `routeFor` returned, as a route. Nullish (a test double, a cast, a lookup that
 * found nothing) is held as identifying, as null meant before: never a fallback to console A. Any
 * other shape goes on to the consumer's switch, whose default refuses it (`invalidRouteRefusal`).
 */
export function providedRoute(route: TransportRoute | null | undefined): TransportRoute {
  return route ?? ROUTE_IDENTIFYING;
}

/** Why a route of no known kind is refused (the default branch of a transport's switch). */
export function invalidRouteRefusal(route: unknown): string {
  return `invalid route ${describeValue(route)}: refused, never served by a console`;
}

function describeValue(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/** A route to a console that has no endpoint is a refusal, never the other console. */
export function requireConfigured(route: TransportRoute, configured: (consoleId: ConsoleId) => boolean): TransportRoute {
  return route.kind === "routed" && !configured(route.console) ? refusedRoute(unconfiguredConsoleRefusal(route.console)) : route;
}

/**
 * The default branch of an exhaustive switch: a value no case handled; `what` names it in the error
 * ("route", "route policy"). Throws: only where a throw is caught or harmless, never in a socket or
 * timer handler (there, `exhaustive` from wing-errors and a fail-closed default).
 */
export function assertNever(value: never, what = "value"): never {
  throw new Error(`unexpected ${what}: ${describeValue(value)}`);
}
