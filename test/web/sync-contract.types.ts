// Compile-time contract between the server's sync payloads and the dashboard's copies of
// their types (web/src cannot import from src/). Checked by `npm run typecheck` (root tsconfig
// includes test/**); nothing here runs. The bridge's types live in web/src/api/queries.ts, which
// needs the DOM library the root config leaves out, so they are not checked here. A server field the dashboard's type does not accept, or a
// request the dashboard builds that the server's type refuses, fails the build.

import type { WingSyncConfig as ServerSyncConfig } from "../../src/plugins/wing/wing-config.js";
import type { WingSyncReport as ServerSyncReport, WingSyncStatus as ServerSyncStatus } from "../../src/plugins/wing/wing-sync.js";
import type { WingSyncConfig as WebSyncConfig, WingSyncReport as WebSyncReport, WingSyncStatus as WebSyncStatus } from "../../web/src/api/sync-types.js";

/** Compiles only when `From` is assignable to `To`. */
type Assignable<From extends To, To> = [From, To];

// What the server sends fits what the dashboard reads.
export type SyncConfigToWeb = Assignable<ServerSyncConfig, WebSyncConfig>;
export type SyncStatusToWeb = Assignable<ServerSyncStatus, WebSyncStatus>;
export type SyncReportToWeb = Assignable<ServerSyncReport, WebSyncReport>;

// What the dashboard sends back (PUT /sync/config) fits the server's settings, and the other way.
export type SyncConfigToServer = Assignable<WebSyncConfig, ServerSyncConfig>;
export type SyncStatusToServer = Assignable<WebSyncStatus, ServerSyncStatus>;
export type SyncReportToServer = Assignable<WebSyncReport, ServerSyncReport>;
