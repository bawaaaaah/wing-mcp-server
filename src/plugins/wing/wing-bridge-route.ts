// Where a bridged client goes, as one discriminated union shared by the bridge and both transports.
// Every consumer switches on `kind` with an exhaustive default (`assertNever` where a throw is safe,
// `exhaustive` from wing-errors in socket and timer handlers), so a new state does not compile until
// each of them says what it does with it. Fail closed: only `routed` reaches a console, only a
// `routed` decision whose policy is `global` or `profile` lets a write through, and a value of no
// known kind at run time (a cast, a test double, plain JS) is refused, never served.

import type { RouteRefusal } from "#shared/route-refusal.js";
import { CONSOLE_IDS, unconfiguredConsoleRefusal, type ConsoleId } from "./wing-config.js";
import { errorMessage } from "./wing-errors.js";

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
  /** No console may serve it; `reason` is shown to the operator, `refusal` says it by a code. */
  | { readonly kind: "refused"; readonly reason: string; readonly refusal: RouteRefusal }
  | { readonly kind: "routed"; readonly console: ConsoleId };

/** The bridge's full decision: a TransportRoute whose routed case also says which policy judges writes. */
export type RouteDecision =
  | Exclude<TransportRoute, { kind: "routed" }>
  | { readonly kind: "routed"; readonly console: ConsoleId; readonly policy: RoutePolicy };

export const ROUTE_IDENTIFYING: { readonly kind: "identifying" } = Object.freeze({ kind: "identifying" });
export const POLICY_PENDING: RoutePolicy = Object.freeze({ kind: "pending" });
export const POLICY_GLOBAL: RoutePolicy = Object.freeze({ kind: "global" });

export function refusedRoute(refusal: RouteRefusal, reason: string): Extract<TransportRoute, { kind: "refused" }> {
  return { kind: "refused", reason, refusal };
}

/** `route`, of no known kind, refused (see invalidRouteRefusal). */
export function invalidRoute(route: unknown): Extract<TransportRoute, { kind: "refused" }> {
  return refusedRoute({ code: "route_invalid" }, invalidRouteRefusal(route));
}

/** A lookup that threw refuses the client: `err` is why. */
export function failedRouteLookup(err: unknown): Extract<TransportRoute, { kind: "refused" }> {
  return refusedRoute({ code: "route_lookup_failed" }, `route lookup failed: ${errorMessage(err)}`);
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

/**
 * What a provided `routeFor` returned, for a client already tied to a console (a recheck): nullish
 * is refused, not held. "Identifying" keeps a bound client where it is, and a lookup that found
 * nothing for it is no reason to keep serving it.
 */
export function providedRouteForBound(route: TransportRoute | null | undefined): TransportRoute {
  return route ?? invalidRoute(route);
}

/** Why a route of no known kind is refused (the default branch of a transport's switch). */
export function invalidRouteRefusal(route: unknown): string {
  return `invalid route ${describeValue(route)}: refused, never served by a console`;
}

/** The longest description of a value put in a refusal (it is shown in the status and logs). */
const MAX_DESCRIBED_LENGTH = 200;

/** `value` as text for a message: JSON when it can be, bounded, and never throwing. */
function describeValue(value: unknown): string {
  let text: string;
  try {
    text = JSON.stringify(value) ?? String(value);
  } catch {
    try {
      text = String(value);
    } catch {
      // A value with no usable toString (Object.create(null), a throwing proxy).
      text = "[a value that cannot be shown]";
    }
  }
  return text.length > MAX_DESCRIBED_LENGTH ? `${text.slice(0, MAX_DESCRIBED_LENGTH)}...` : text;
}

/**
 * True for "A" and "B" only: never a key every object has ("constructor", "__proto__", "toString"),
 * so a console id read from outside the type system cannot reach a prototype member.
 */
export function isConsoleId(value: unknown): value is ConsoleId {
  return (CONSOLE_IDS as readonly unknown[]).includes(value);
}

/**
 * A route to a console that has no endpoint is a refusal, never the other console. A console that is
 * neither A nor B (a cast, plain JS) has none: `configured` is asked only about A and B.
 */
export function requireConfigured(route: TransportRoute, configured: (consoleId: ConsoleId) => boolean): TransportRoute {
  if (route.kind !== "routed") {
    return route;
  }
  const consoleId: unknown = route.console;
  if (!isConsoleId(consoleId)) {
    return typeof consoleId === "string" ? refusedRoute({ code: "route_invalid" }, unconfiguredConsoleRefusal(consoleId.slice(0, 40) as ConsoleId)) : invalidRoute(route);
  }
  return configured(consoleId) ? route : refusedRoute({ code: "console_unset", console: consoleId }, unconfiguredConsoleRefusal(consoleId));
}

/**
 * The default branch of an exhaustive switch: a value no case handled; `what` names it in the error
 * ("route", "route policy"). Throws: only where a throw is caught or harmless, never in a socket or
 * timer handler (there, `exhaustive` from wing-errors and a fail-closed default).
 */
export function assertNever(value: never, what = "value"): never {
  throw new Error(`unexpected ${what}: ${describeValue(value)}`);
}
