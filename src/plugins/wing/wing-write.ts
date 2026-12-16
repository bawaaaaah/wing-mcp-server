import { WingValueError } from "./wing-errors.js";
import { joinNodePath } from "./wing-osc-client.js";
import type { WingPluginContext } from "./wing-plugin.js";
import { findParamMeta, pathToTemplate } from "./wing-param-catalog.js";
import { assertBulkSetKey, parseDumpNumber, validateNodeValue } from "./wing-value-codec.js";
import { cancelFade } from "./wing-fade.js";
import { isAudibleWrite } from "./wing-write-journal.js";

/** What happened to one key of a verified write. */
export interface WingWriteKeyResult {
  key: string;
  path: string;
  /** What the caller asked for. */
  requested: number | string;
  /** What was actually sent, after catalog validation/clamping. */
  sent: number | string;
  /** The value before the write (`null` if it could not be read). */
  previous: number | string | null;
  /** Read back after the write; absent on a dry run or with `verify: false`. */
  stored?: number | string | null;
  /** `stored` equals `sent` (numbers within the console's quantization). Absent when not verified. */
  match?: boolean;
  audible: boolean;
}

export interface WingWriteResult {
  /** "OK", "MISMATCH", "DRY RUN", or the console's own error ack ("NODE NOT FOUND", ...). */
  status: string;
  ok: boolean;
  dryRun: boolean;
  /** True if any written key changes the sound (see `isAudibleWrite`). */
  audible: boolean;
  /** Journal batch the write was recorded in — pass it to `wing_undo`. */
  batchId?: string;
  /**
   * On a write the console rejected: the paths it stored anyway, read back and journaled. A rejected
   * bulk-set is not all-or-nothing (see `writeAssignments`).
   */
  applied?: string[];
  results: WingWriteKeyResult[];
  raw?: string;
}

export interface WingWriteOptions {
  /** Read every key back after writing and compare. Default true. */
  verify?: boolean;
  /** Report current vs target for every key without writing anything. */
  dryRun?: boolean;
  /** Required for an audible write while `showMode` is on. */
  confirm?: boolean;
}

/**
 * Whether a value read back matches what was sent. Strings must match exactly (that is the whole
 * point: "TBSamuel" is not "TB Samuel"). Numbers are compared within the console's quantization —
 * a low-cut sent as 100 Hz is stored as 100.2, a fader as the nearest of its 1024 steps — so the
 * tolerance is 2% of the value or 0.06 absolute, whichever is larger. A numeric string ("1", "1k50",
 * "-oo") and the number it stands for are the same value.
 *
 * With a `path` the catalog types, an integer parameter (an input number, a mute, a color, an icon)
 * must match exactly: 2% of 50 is a whole step, so input 50 stored as 51 used to pass.
 */
export function valuesMatch(
  sent: number | string,
  stored: number | string | null | undefined,
  path?: string,
): boolean {
  if (stored === null || stored === undefined) {
    return false;
  }
  if (String(sent) === String(stored)) {
    return true;
  }
  // Dumps use the console's shorthand ("1k50", "-oo"), GETs plain numbers — compare as numbers
  // whenever both sides read as one.
  const sentNum = parseDumpNumber(sent);
  const storedNum = parseDumpNumber(stored);
  if (sentNum !== null && storedNum !== null) {
    if (path !== undefined && findParamMeta(pathToTemplate(path))?.type === "int") {
      return sentNum === storedNum;
    }
    return Math.abs(sentNum - storedNum) <= Math.max(0.06, Math.abs(sentNum) * 0.02);
  }
  return String(sent) === String(stored);
}

async function readLeaf(ctx: WingPluginContext, path: string): Promise<number | string | null> {
  try {
    const result = await ctx.client.get(path);
    return result.kind === "leaf" ? result.value : null;
  } catch {
    return null;
  }
}

export function assertShowModeAllows(ctx: WingPluginContext, audiblePaths: string[], confirm: boolean | undefined): void {
  if (!ctx.getConfig().showMode || confirm || audiblePaths.length === 0) {
    return;
  }
  throw new WingValueError(
    `Show mode is on and this write is audible (${audiblePaths.slice(0, 5).join(", ")}` +
      `${audiblePaths.length > 5 ? ", …" : ""}). Confirm with the operator, then call again with confirm: true.`,
  );
}

/**
 * The verified write every generic and identity tool goes through: validate, refuse an unconfirmed
 * audible write in show mode, read the current values, write in one ACK'd bulk-set, then read every
 * key back. The console's "OK" ack is not trusted on its own — verified against real hardware that
 * it acks values it then stores differently (see `encodeBulkSetValue`).
 */
export async function writeAssignments(
  ctx: WingPluginContext,
  baseNode: string,
  assignments: Record<string, number | string>,
  opts: WingWriteOptions = {},
): Promise<WingWriteResult> {
  const keys = Object.keys(assignments);
  if (keys.length === 0) {
    throw new WingValueError("Nothing to write: assignments is empty.");
  }
  const planned = keys.map((key) => {
    assertBulkSetKey(key);
    const path = joinNodePath(baseNode, key);
    const requested = assignments[key] as number | string;
    return { key, path, requested, sent: validateNodeValue(path, requested) };
  });

  // Read before the show-mode check: whether a `tags` write is heard depends on what it replaces.
  const results: WingWriteKeyResult[] = [];
  for (const p of planned) {
    const previous = await readLeaf(ctx, p.path);
    results.push({ ...p, previous, audible: isAudibleWrite(p.path, previous, p.sent) });
  }
  const audiblePaths = results.filter((r) => r.audible).map((r) => r.path);
  if (!opts.dryRun) {
    assertShowModeAllows(ctx, audiblePaths, opts.confirm);
  }
  const audible = audiblePaths.length > 0;
  if (!opts.dryRun) {
    // A direct fader/send-level write supersedes a running fade on that path, which would
    // otherwise overwrite it within a step or two.
    for (const p of planned) {
      if (/(?:^|\/)(?:fdr|lvl)$/.test(p.path)) {
        cancelFade(p.path);
      }
    }
  }
  if (opts.dryRun) {
    return { status: "DRY RUN", ok: true, dryRun: true, audible, results };
  }

  const sent = Object.fromEntries(planned.map((p) => [p.key, p.sent]));
  const knownPrevious = Object.fromEntries(results.map((r) => [r.key, r.previous]));
  // Text keys are re-read below with everything else, so the client's own text check is redundant.
  const ack = await ctx.client.bulkSet(baseNode, sent, { verifyText: false, knownPrevious });
  const batchId = ctx.journal.currentBatch()?.batchId;
  if (!ack.ok) {
    return { ...(await recordRejectedWrite(ctx, results)), status: ack.status, ok: false, dryRun: false, audible, raw: ack.raw };
  }
  if (opts.verify === false) {
    return { status: ack.status, ok: true, dryRun: false, audible, batchId, results, raw: ack.raw };
  }
  for (const r of results) {
    r.stored = await readLeaf(ctx, r.path);
    r.match = valuesMatch(r.sent, r.stored, r.path);
  }
  const allMatch = results.every((r) => r.match);
  return {
    status: allMatch ? "OK" : "MISMATCH",
    ok: allMatch,
    dryRun: false,
    audible,
    batchId,
    results,
    raw: ack.raw,
  };
}

/**
 * Verified on a WING Rack (fw 3.1.1, 2026-10-28): the console works through a bulk-set key by key,
 * so when it rejects one (`pan` on a send that has none: NODE NOT FOUND) the keys before it are
 * already stored, and the error ack is all it says. `bulkSet` journals an OK ack only, so without
 * this such a write was neither reported nor undoable. Every key that could be read before the write
 * is read again; the ones that changed are journaled, so `wing_undo` puts them back. A key that could
 * not be read before (most likely the one the console did not find) is not re-read — it would only
 * time out again.
 */
async function recordRejectedWrite(
  ctx: WingPluginContext,
  results: WingWriteKeyResult[],
): Promise<Pick<WingWriteResult, "results" | "applied" | "batchId">> {
  const changed: WingWriteKeyResult[] = [];
  for (const r of results) {
    if (r.previous === null) {
      continue;
    }
    r.stored = await readLeaf(ctx, r.path);
    r.match = valuesMatch(r.sent, r.stored, r.path);
    if (r.stored !== null && !valuesMatch(r.previous, r.stored, r.path)) {
      changed.push(r);
    }
  }
  ctx.journal.record(changed.map((r) => ({ path: r.path, previous: r.previous, next: r.sent, audible: r.audible })));
  const batchId = changed.length > 0 ? ctx.journal.currentBatch()?.batchId : undefined;
  return { results, applied: changed.map((r) => r.path), batchId };
}

/** One line per key, for a tool's text content. */
export function describeWriteResult(result: WingWriteResult): string {
  const lines = result.results.map((r) => {
    const fmt = (v: number | string | null | undefined) => (v === undefined ? "?" : JSON.stringify(v));
    if (result.dryRun) {
      return `  ${r.path}: ${fmt(r.previous)} -> ${fmt(r.sent)}${r.audible ? " (audible)" : ""}`;
    }
    const check = r.match === undefined ? "" : r.match ? " ✓" : ` ✗ stored ${fmt(r.stored)}`;
    return `  ${r.path}: ${fmt(r.previous)} -> ${fmt(r.sent)}${check}`;
  });
  const batch = result.batchId ? ` [batch ${result.batchId}]` : "";
  let rejected = "";
  if (result.applied?.length) {
    rejected =
      `\nThe console rejected this write but had already stored ${result.applied.join(", ")} — it applies the keys ` +
      `before the one it refuses.${result.batchId ? " Journaled: wing_undo reverts them." : ""}`;
  } else if (result.applied) {
    rejected = "\nThe console rejected this write; no key that could be read back changed.";
  }
  return `${result.status}${batch}\n${lines.join("\n")}${rejected}`;
}
