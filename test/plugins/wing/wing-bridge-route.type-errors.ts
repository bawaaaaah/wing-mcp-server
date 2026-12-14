// Compile-time contract of the bridge's route types. Checked by `npm run typecheck` (the root
// tsconfig includes test/**); nothing here runs. Each `@ts-expect-error` is a mistake the types must
// refuse: if one compiles, the directive itself fails the build.

import { POLICY_GLOBAL, assertNever, routedTo, type RouteDecision, type TransportRoute } from "../../../src/plugins/wing/wing-bridge-route.js";

// A routed decision says which policy judges its writes.
// @ts-expect-error -- routed without a policy is not a RouteDecision
export const routedWithoutPolicy: RouteDecision = { kind: "routed", console: "A" };
// @ts-expect-error -- routedTo(console) alone is a TransportRoute, not a RouteDecision
export const routedToWithoutPolicy: RouteDecision = routedTo("A");

// "Identifying" is a value of its own, never null; the old shapes are gone.
// @ts-expect-error -- null is not a route
export const nullRoute: TransportRoute = null;
// @ts-expect-error -- the old {console} shape
export const legacyRouted: TransportRoute = { console: "A" };
// @ts-expect-error -- the old {refuse} shape
export const legacyRefused: TransportRoute = { refuse: "no" };

// A consumer that forgets a kind does not compile.
export function missingKind(route: TransportRoute): string {
  switch (route.kind) {
    case "identifying":
      return "identifying";
    case "routed":
      return route.console;
    default:
      // @ts-expect-error -- "refused" is not handled
      return assertNever(route);
  }
}

// Every kind and every policy handled: compiles.
export function everyKind(route: RouteDecision): string {
  switch (route.kind) {
    case "identifying":
      return "identifying";
    case "refused":
      return route.reason;
    case "routed":
      switch (route.policy.kind) {
        case "pending":
          return `${route.console} pending`;
        case "global":
          return `${route.console} global`;
        case "profile":
          return `${route.console} ${route.policy.id}`;
        default:
          return assertNever(route.policy);
      }
    default:
      return assertNever(route);
  }
}

// The bridge hands its decision to the transports as is.
export const decisionIsTransport = (route: RouteDecision): TransportRoute => route;
export const routedGlobal: RouteDecision = routedTo("B", POLICY_GLOBAL);

// A policy argument is a policy: undefined is not one (at run time it is the pending policy).
// @ts-expect-error -- routedTo(console, undefined)
export const routedWithUndefinedPolicy = routedTo("A", undefined);
