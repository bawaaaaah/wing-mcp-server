import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { namesDryRun } from "../../../core/dry-run.js";
import type { WingSyncConfig } from "../wing-config.js";
import type { WingPluginContext } from "../wing-plugin.js";
import type { WingSyncResyncReason, WingSyncReport, WingSyncStatus } from "../wing-sync.js";
import {
  configureSync,
  configureSyncNotes,
  readSyncConfig,
  readSyncStatus,
  runSyncNow,
  SYNC_CONFIGURE_SHAPE,
  SYNC_NOW_SHAPE,
  SYNC_STRIP_SET_SHAPE,
  setSyncStrip,
} from "../wing-sync-ops.js";
import { textResult, wrapWingTool } from "./generic.js";

const DIRECTION_HELP =
  '"toSlave" = master -> slave (default), "toMaster" = slave -> master, "both" = either way (a key moved on both consoles at once: the master wins).';

/**
 * A key this tool does not take is refused, as on the routes: the SDK would drop it, and a dryRun asked for would be the
 * change made. Not in the way of an OFF (enabled: false), but for a dry run: the schema published names no other key all the same.
 */
const SYNC_CONFIGURE_INPUT = z
  .looseObject({ ...SYNC_CONFIGURE_SHAPE, direction: SYNC_CONFIGURE_SHAPE.direction.describe(DIRECTION_HELP) })
  .superRefine((input, issues) => {
    const unknown = Object.keys(input).filter((key) => !Object.hasOwn(SYNC_CONFIGURE_SHAPE, key) && (input.enabled !== false || namesDryRun(key)));
    if (unknown.length > 0) {
      issues.addIssue({ code: "unrecognized_keys", keys: unknown, message: `${unknown.join(", ")}: not taken by this tool, and nothing was changed` });
    }
  })
  .meta({ additionalProperties: false });

function describeConfig(sync: WingSyncConfig | null): string {
  if (!sync) {
    return "Sync is not configured (off).";
  }
  const lines = [
    `Sync ${sync.enabled ? "ON" : "off"}: master console ${sync.master}, peer ${sync.peerHost || "(no host)"}:${sync.peerOscPort}`,
    `Global: direction ${sync.direction}, scopes [${sync.scopes.join(", ")}], syncAll ${sync.syncAll}`,
  ];
  for (const s of sync.strips) {
    lines.push(
      `  ${s.kind} ${s.a}${s.b && s.b !== s.a ? ` -> ${s.b}` : ""}: ${s.enabled === false ? "disabled" : "on"}, ` +
        `direction ${s.direction}, scopes ${Array.isArray(s.scopes) ? `[${s.scopes.join(", ")}]` : s.scopes}`,
    );
  }
  return lines.join("\n");
}

/** Why a resync is needed, by `status.resyncReason`. */
const RESYNC_REASON_TEXT: Record<WingSyncResyncReason, string> = {
  "console-replaced": "another console took one side's place",
  "peer-outage": "a console came back after being unreachable",
  "not-compared": "sync was just turned on or restarted, the consoles have not been compared",
  "write-failed": "a sync write failed or got no answer",
  "paused-key": "the loop breaker paused a key",
  conflict: "a move was dropped as a conflict",
};

function describeStatus(st: WingSyncStatus): string {
  const lines = [
    `Sync ${st.enabled ? "ON" : "off"}, master ${st.master}; peer ${st.peer.host}:${st.peer.port} ${st.peer.state}` +
      `${st.peer.error ? ` (${st.peer.error})` : ""}; consoles attached: A ${st.consoleAttached}, B ${st.peerAttached}` +
      `${st.needsResync ? `\nResync needed: ${RESYNC_REASON_TEXT[st.resyncReason ?? "not-compared"]}; run wing_sync_now (dryRun first).` : ""}`,
    `Counters: ${st.counters.changesSeen} seen, ${st.counters.writes} writes, ${st.counters.keysWritten} keys, ` +
      `${st.counters.echoesIgnored} echoes ignored, ${st.counters.dropped} dropped, ${st.counters.conflicts} conflicts, ${st.counters.errors} errors`,
  ];
  const echo = (c: WingSyncStatus["consoles"]["A"]) =>
    `${c.pushesBack ? "pushes back" : "not seen to push back"}${c.silent ? ", left a write unanswered" : ""}` +
    `${c.lastEchoLagMs === null ? "" : `, last echo ${c.lastEchoLagMs} ms ${c.lastEchoBeforeAck ? "after send, before the ack" : "after the ack"}`}`;
  lines.push(`Echo: A ${echo(st.consoles.A)}; B ${echo(st.consoles.B)}`);
  if (st.configIssue) {
    lines.push(`Settings issue: ${st.configIssue}`);
  }
  if (st.offNotSaved) {
    lines.push(
      `OFF not saved (${st.offNotSaved}): sync is off, but the saved settings still say on (a restart would turn it back on). ` +
        "The server keeps trying to save it; call wing_sync_configure with enabled: false again to try now.",
    );
  }
  if (st.configWarning) {
    lines.push(`Settings warning: ${st.configWarning}`);
  }
  if (st.lastError) {
    lines.push(`Last error: ${st.lastError.message}${st.lastError.repeated ? ` (+${st.lastError.repeated} more)` : ""}`);
  }
  for (const p of st.pausedKeys) {
    lines.push(`Loop breaker: ${p.strip} ${p.key} paused until ${p.until}`);
  }
  for (const s of st.strips) {
    const cmp = s.outOfSync === undefined ? "" : `, ${s.inSync} in sync / ${s.outOfSync} differ`;
    lines.push(`  ${s.kind} ${s.a} <-> ${s.b}: ${s.direction} [${s.scopes.join(", ")}]${cmp}${s.error ? ` ERROR ${s.error}` : ""}`);
    for (const k of (s.differing ?? []).slice(0, 10)) {
      lines.push(`    differs: ${k}`);
    }
  }
  return lines.join("\n");
}

function describeReport(r: WingSyncReport): string {
  const lines = [`${r.dryRun ? "Dry run: " : ""}${r.totalChanged} key(s) ${r.dryRun ? "would change" : "written"}${r.ok ? "" : " — with errors"}`];
  for (const s of r.strips) {
    lines.push(`${s.kind} ${s.a} -> ${s.kind} ${s.b} (${s.edge ?? "no edge"}): ${s.status}, ${s.changed.length} key(s)${s.error ? ` — ${s.error}` : ""}`);
    for (const k of s.changed.slice(0, 20)) {
      lines.push(`  ${k.key}: ${JSON.stringify(k.current)} -> ${JSON.stringify(k.next)}`);
    }
    if (s.changed.length > 20) {
      lines.push(`  … ${s.changed.length - 20} more (see structuredContent)`);
    }
  }
  return lines.join("\n");
}

export function registerSyncTools(server: McpServer, ctx: WingPluginContext): void {
  server.registerTool(
    "wing_sync_status",
    {
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      title: "Wing: Two-console sync status",
      description:
        "Status of the two-console sync (this server's console A and a second console B kept in step): settings, " +
        "peer connection, live counters, last error and the synced strips. With `compare: true`, also reads both " +
        "consoles and lists, per strip, how many keys already match and which differ (slower: dumps every synced strip).",
      inputSchema: { compare: z.boolean().optional().describe("Also compare the consoles key by key. Default false.") },
    },
    ({ compare }) =>
      wrapWingTool(async () => {
        const status = await readSyncStatus(ctx, !!compare);
        return {
          content: [textResult(describeStatus(status))],
          structuredContent: { config: readSyncConfig(ctx), status: { ...status } },
        };
      }),
  );

  server.registerTool(
    "wing_sync_configure",
    {
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      title: "Wing: Configure two-console sync",
      description:
        "Changes the global sync settings (only the fields given; strips are kept) and persists them. Passing no field at all is an error (\"Nothing to change\"), not a no-op. " +
        "`enabled: false` turns sync off, whatever it was when sent: the settings in force when the call applies are turned off as they are (never refused). " +
        "The other fields of that call are not saved: to change a setting and keep sync off, leave `enabled` out. `master` is the " +
        `console (A = this server's, B = the peer) whose settings win. \`direction\`: ${DIRECTION_HELP} ` +
        "`scopes`: which sections follow (default eq, dyn, gate, filters; preamp/gain only if you add it). " +
        "`syncAll`: every channel and aux follows the globals. Per-strip exceptions: wing_sync_strip_set. " +
        "Turning sync on needs `peerHost` (not this server's own console). Does not copy anything by itself (see " +
        "wing_sync_now), but from then on live changes follow: in show mode, a change that turns sync on, changes " +
        "master, direction or the peer console (host/port) while on, makes a strip start syncing or adds any scope to a " +
        "syncing strip needs `confirm: true`, and so does moving the peer console while the bridge routes devices to it " +
        "(console B is where those devices go).",
      inputSchema: SYNC_CONFIGURE_INPUT,
    },
    (input) =>
      wrapWingTool(async () => {
        const config = await configureSync(ctx, input);
        // What the settings shown do not say: a field given and not saved, an enabled: true not applied.
        const text = [describeConfig(config), ...configureSyncNotes(input, config)].join("\n");
        return { content: [textResult(text)], structuredContent: { config } };
      }),
  );

  server.registerTool(
    "wing_sync_strip_set",
    {
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      title: "Wing: Set a per-strip sync override",
      description:
        "Adds, updates or (`remove: true`) deletes the override of one strip, identified by `kind` and `a` (its index " +
        "on console A). A listed strip syncs even without syncAll; `enabled: false` excludes it. `b` is the index on " +
        "console B (default: same). `direction`: inherit (global), toSlave (master -> slave), toMaster (slave -> master), " +
        "both (master wins a simultaneous move) or off. `scopes`: \"inherit\" or a list. Fields not given keep their value; " +
        "`b` or `enabled` null clears it. Persisted. " +
        "In show mode, a change that makes the strip start syncing, gain a direction or any scope needs `confirm: true`.",
      inputSchema: z.strictObject(SYNC_STRIP_SET_SHAPE),
    },
    (input) =>
      wrapWingTool(async () => {
        const config = await setSyncStrip(ctx, input);
        return { content: [textResult(describeConfig(config))], structuredContent: { config } };
      }),
  );

  server.registerTool(
    "wing_sync_now",
    {
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      title: "Wing: Sync the consoles now",
      description:
        "Brings the synced strips of one console to the other's values for their scopes, writing only the keys that " +
        "differ (the initial sync; live sync then keeps them in step). Default edge: the strip's own direction, " +
        "master -> slave for \"both\". `edge` \"A->B\" or \"B->A\" forces one way (strips not allowing it are skipped). " +
        "`strips` limits to [{kind, a}]. `dryRun: true` returns the diff without writing: do it first. " +
        "Needs `confirm: true` when show mode is on (the writes are audible).",
      inputSchema: z.strictObject(SYNC_NOW_SHAPE),
    },
    (input) =>
      wrapWingTool(async () => {
        const report = await runSyncNow(ctx, input, true);
        return {
          content: [textResult(describeReport(report))],
          structuredContent: { ...report },
          isError: report.ok ? undefined : true,
        };
      }),
  );
}
