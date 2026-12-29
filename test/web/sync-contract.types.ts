// Compile-time contract between the server's sync payloads and the dashboard's. Checked by `npm run
// typecheck` (root tsconfig includes test/**); nothing here runs. The bridge's are checked in
// bridge-contract.types.ts. The settings are declared twice (the server's inferred from its zod schema,
// the dashboard's in shared/sync-dto.ts): a server field the dashboard's type does not accept, or a
// request it builds that the server's type refuses, fails the build. The status and the report are one
// declaration: checked here is that the engine still answers that one.

import type { WingSyncConfig as ServerSyncConfig } from "../../src/plugins/wing/wing-config.js";
import type { WingSyncEngine } from "../../src/plugins/wing/wing-sync.js";
import type { WingSyncConfig as WebSyncConfig, WingSyncReport as WebSyncReport, WingSyncStatus as WebSyncStatus } from "../../shared/sync-dto.js";

/** Compiles only when `From` is assignable to `To`. */
type Assignable<From extends To, To> = [From, To];

type ServerSyncStatus = Awaited<ReturnType<WingSyncEngine["status"]>>;
type ServerSyncReport = Awaited<ReturnType<WingSyncEngine["initialSync"]>>;

// What the server sends fits what the dashboard reads.
export type SyncConfigToWeb = Assignable<ServerSyncConfig, WebSyncConfig>;
export type SyncStatusToWeb = Assignable<ServerSyncStatus, WebSyncStatus>;
export type SyncReportToWeb = Assignable<ServerSyncReport, WebSyncReport>;

// What the dashboard sends back (PUT /sync/config) fits the server's settings, and the other way.
export type SyncConfigToServer = Assignable<WebSyncConfig, ServerSyncConfig>;
export type SyncStatusToServer = Assignable<WebSyncStatus, ServerSyncStatus>;
export type SyncReportToServer = Assignable<WebSyncReport, ServerSyncReport>;
