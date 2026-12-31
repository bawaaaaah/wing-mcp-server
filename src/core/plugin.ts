import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Router } from "express";
import type { ChangeAsks, Confirmation } from "#shared/change-asks.js";
import type { PluginToolCatalogue } from "./tool-catalogue.js";

export interface PluginHealth {
  status: "HEALTHY" | "DEGRADED" | "ERROR";
  detail?: Record<string, unknown>;
  errorMessage?: string;
}

/** Which WebSocket connection kind carries a live topic — see docs/websocket-protocol.md. */
export type LiveChannel = "control" | "stream";

/**
 * One topic a plugin offers over the WebSocket hub (core/ws-hub.ts), addressed by clients as
 * `"<pluginId>:<name>"`. The hub owns the sockets; a topic only says what a subscriber gets.
 */
export interface LiveTopic {
  /**
   * `control` topics are never dropped and share the connection with REST-over-WS replies;
   * `stream` topics are high-rate, superseded by the next frame, and dropped under backpressure.
   */
  channel: LiveChannel;
  /** The EventBus event type this topic is built from. Defaults to the topic's own name. */
  source?: string;
  /** Whether the frame is worth handing to permessage-deflate. Default true. */
  compress?: boolean;
  /**
   * Validates a subscription's params (throw to refuse them, with a message the client sees) and
   * returns what the hub needs: `key` groups subscribers whose params are equivalent, so each
   * frame is built and serialized once per group rather than once per socket; `ack` is returned
   * to the subscriber. Absent: the topic takes no params and every subscriber shares one group.
   */
  subscribe?(params: unknown): { key: string; params: unknown; ack?: unknown };
  /**
   * Builds a group's frame from the bus event's payload, or returns null to send nothing. Absent:
   * the payload as-is. Runs on the EventBus publisher's stack: it must be synchronous and cheap.
   */
  encode?(payload: unknown, params: unknown): unknown;
}

/**
 * One setting set by PATCH /api/plugins/:id/config: its path from the config's root, its new value
 * (null: back to its default), and optionally `expect`, the value the client read there (null:
 * absent). With `expect`, the edit is refused (ConfigConflictError) if the setting is no longer that
 * when the change is applied: it changed elsewhere since, and would otherwise be overwritten unseen;
 * unless it already holds `value` (a save sent again after its answer was lost: nothing to overwrite).
 */
export interface ConfigLeafEdit {
  path: string[];
  value: unknown;
  expect?: unknown;
}

/**
 * Whether two values of a setting are the same as a client sees them: as JSON carries them (-0 is 0;
 * absent and undefined are null). PATCH's conflict check compares with this, as the dashboard does
 * (web/src/pages/config-edits.ts, checked equal by test/web/config-edits.test.ts): a value one side
 * reads as unchanged is never a conflict to the other.
 */
export function sameSettingValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/** A setting whose value is not what the client expected (ConfigLeafEdit.expect). */
export interface ConfigConflict {
  path: string[];
  expected: unknown;
  actual: unknown;
}

/** patchConfig refusing edits whose settings changed since the client read them (HTTP 409); nothing saved. */
export class ConfigConflictError extends Error {
  constructor(readonly conflicts: ConfigConflict[]) {
    super(`Changed since it was read: ${conflicts.map((c) => c.path.join(".")).join(", ")}. Nothing was saved; read the config again.`);
    this.name = "ConfigConflictError";
  }
}

/**
 * A config save refused with a status of its own (PUT and PATCH /api/plugins/:id/config answer it,
 * with `details` in the body), as every route of the gateway uses them: 400 a request that cannot be
 * read as a change; 422 a well-formed change with a value refused; 403 a change show mode asks the
 * operator about (`details.reasons`, `details.devices` when it cuts connected ones off, and `details.told`, sent back as `confirmedAsks`; sent again with `confirm: true`, as the Sync and Bridge routes
 * take it) or refuses on a route without a confirm (no `reasons` then); 413 a change that would grow
 * the config past what a whole-config save takes; 500 the config could not be written (a message
 * that says nothing of the server's internals); 502 the device could not be reached; 503 the plugin
 * is stopping. (409, a conflict, is ConfigConflictError.)
 */
export class ConfigPatchError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 413 | 422 | 500 | 502 | 503,
    readonly details: Readonly<Record<string, unknown>> = {},
  ) {
    super(message);
    this.name = "ConfigPatchError";
  }
}

export interface McpPlugin {
  readonly id: string;
  readonly name: string;
  start(): Promise<void>;
  stop(): Promise<void>;
  getHealth(): Promise<PluginHealth>;
  registerTools(server: McpServer): void;
  /**
   * Guidance returned to the client in `initialize`, telling a model how this plugin's tools are
   * meant to be used before it has called any of them. Optional, and composed with the other
   * plugins' by the gateway — the gateway itself knows nothing about any particular console.
   */
  getInstructions?(): string;
  getConfigSchema(): object;
  getConfig(): unknown;
  /**
   * Replaces the whole config (PUT /api/plugins/:id/config). Refusals: ConfigConflictError (409),
   * ConfigPatchError (its status), the plugin's own errors as configRefusal reads them. Anything else,
   * a plain Error included (from a plugin without configRefusal, or one returning undefined for it),
   * is the server's failure: the route answers 500 with the generic message (INTERNAL_ERROR_MESSAGE),
   * the error logged, never shown. A plugin whose refusals the client should read (a value refused:
   * 422) throws a ConfigPatchError or implements configRefusal.
   */
  setConfig(config: unknown): Promise<void>;
  /**
   * Sets only the settings named (PATCH /api/plugins/:id/config), each over the config in force when
   * the change is applied, every other field left as it is then. The plugin decides which settings
   * this may edit and checks the result as setConfig does. `confirm`: the operator confirmed what a
   * 403 (ConfigPatchError) asked about, for `confirmedDevices` connected devices cut off (its `devices`). Refusals: ConfigConflictError (409), ConfigPatchError (its
   * status), anything else as configRefusal reads it. Absent: the route answers 405.
   */
  patchConfig?(edits: readonly ConfigLeafEdit[], opts?: Confirmation): Promise<void>;
  /**
   * The same edits only looked at (`dryRun: true` in that body), nothing saved: what the change would do live, show
   * mode on or off, or patchConfig's refusals but show mode's question. Absent: the route refuses the dry run (400).
   */
  dryRunPatch?(edits: readonly ConfigLeafEdit[]): Promise<ChangeAsks>;
  /**
   * How the config routes (PUT and PATCH /api/plugins/:id/config) answer an error setConfig or
   * patchConfig threw that is neither a ConfigConflictError nor a ConfigPatchError: the plugin's own
   * errors as a ConfigPatchError with their status. Undefined (or absent): the route answers 500 with
   * a generic message, the error itself logged, never shown.
   */
  configRefusal?(err: unknown): ConfigPatchError | undefined;
  registerHttpRoutes?(router: Router): void;
  /**
   * Static description of this plugin's tool surface, for the dashboard's tool-visibility page
   * and for `GET /api/tools`. Must not touch a device or a live connection — it describes what
   * the code registers, not the state of any console — so the gateway can build it once at boot
   * and reuse it for every session. A plugin that omits this still gets per-tool toggling; its
   * tools are reported under the synthetic "other" group with no named profiles.
   */
  getToolCatalogue?(): Promise<PluginToolCatalogue>;
  /**
   * The topics this plugin offers over the WebSocket hub, keyed by topic name. Read once when the
   * gateway starts. A plugin that omits this offers none.
   */
  liveTopics?(): Record<string, LiveTopic>;
}
