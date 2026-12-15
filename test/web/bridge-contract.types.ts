// Compile-time contract between the server's bridge payloads and the dashboard's copies of their
// types (web/src/api/bridge-types.ts; web/src cannot import from src/), as sync-contract.types.ts is
// for sync. Checked by `npm run typecheck` (root tsconfig includes test/**); nothing here runs.

import type { z } from "zod";
import type { BRIDGE_CONFIGURE_SHAPE, BRIDGE_SAFES_SHAPE, BridgeStatus as ServerBridgeStatus } from "../../src/plugins/wing/wing-bridge.js";
import type { BridgeProfileSchema } from "../../src/plugins/wing/wing-config.js";
import type {
  BridgeConfigureRequest as WebConfigureRequest,
  BridgeProfile as WebBridgeProfile,
  BridgeSafesRequest as WebSafesRequest,
  BridgeStatus as WebBridgeStatus,
} from "../../web/src/api/bridge-types.js";

/** Compiles only when `From` is assignable to `To`. */
type Assignable<From extends To, To> = [From, To];

// What the server sends (GET /bridge, and every bridge route's answer) fits what the dashboard reads.
// One way only: the dashboard reads a part of the status (not the native proxy's per-console detail,
// for one), so its type is narrower; a field it reads that the server drops or retypes fails here.
export type BridgeStatusToWeb = Assignable<ServerBridgeStatus, WebBridgeStatus>;

// What the dashboard sends fits what the routes parse.
export type ConfigureToServer = Assignable<WebConfigureRequest, z.input<z.ZodObject<typeof BRIDGE_CONFIGURE_SHAPE>>>;
export type SafesToServer = Assignable<WebSafesRequest, z.input<z.ZodObject<typeof BRIDGE_SAFES_SHAPE>>>;
export type ProfileToServer = Assignable<WebBridgeProfile & { confirm?: boolean }, z.input<typeof BridgeProfileSchema>>;
// A profile as the server lists it is one the dashboard can edit and send back.
export type ProfileToWeb = Assignable<z.output<typeof BridgeProfileSchema>, WebBridgeProfile>;
