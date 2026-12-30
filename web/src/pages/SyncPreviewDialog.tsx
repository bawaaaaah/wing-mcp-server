import { useEffect, useId, useRef, useState, type JSX } from "react";
import {
  useShowMode,
  useWingSyncNow,
  type SyncEdge,
  type WingSyncReport,
  type WingSyncStripReport,
} from "../api/queries.js";
import { failureOf } from "../api/api-error.js";
import { plural } from "./bridge-tables.js";
import { diffKeyLabel, diffValueText, refusalText } from "./sync-diff.js";
import { keepArrows } from "./show-mode-confirm.js";
import { differPhrase, friendlyError, humaniseSyncText, NO_STRIP_TO_SYNC, reportSummary, stripLabel } from "./sync-model.js";

export interface SyncPreviewRequest {
  /** Only these strips (index on A); every synced strip when absent. */
  strips?: { kind: WingSyncStripReport["kind"]; a: number }[];
}

/**
 * How the dialog ended: an apply was answered (`applied`), every strip of it written or left as it was (`ok`)
 * or not; the last apply failed (some may be written); or neither.
 */
export interface SyncPreviewOutcome {
  applied: boolean;
  ok: boolean;
  failed: boolean;
}

interface Props {
  request: SyncPreviewRequest;
  onClose: (outcome: SyncPreviewOutcome) => void;
}

type EdgeChoice = "default" | SyncEdge;

/**
 * Dry run first, then apply: the dialog shows what would change on the target consoles, and only the
 * confirm button writes. The preview (dry run) and the apply are separate mutations, so the diff stays
 * on screen while the apply runs or after it fails (Retry). While an apply is pending the dialog cannot
 * be closed (Escape, backdrop and Cancel are ignored): a live write must not be walked away from.
 * Chrome stops honouring preventDefault on a repeated Escape / Android back, so the dialog also
 * carries closedby="none" while applying, and re-opens itself if the browser closes it anyway.
 * Built on <dialog>.showModal() like ConfirmDialog (focus trap, Escape).
 */
/** A Close right after the apply settled is most likely the second half of a double tap on Apply. */
const CLOSE_GRACE_MS = 500;

export function SyncPreviewDialog({ request, onClose }: Props): JSX.Element {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const preview = useWingSyncNow();
  const apply = useWingSyncNow();
  // Apply always sends confirm: true (this dialog is the operator's confirmation), so show mode never
  // refuses it: the operator is told so here instead.
  const showMode = useShowMode();
  const [edge, setEdge] = useState<EdgeChoice>("default");
  const runPreview = preview.mutate;
  const resetApply = apply.reset;
  const applying = apply.isPending;
  const written = apply.data ?? null;
  // Set at the click, not at the next render: a close event can land in between.
  const applyingRef = useRef(false);
  const doneRef = useRef(false);
  const failedRef = useRef(false);
  const writtenRef = useRef<WingSyncReport | null>(null);
  const settledAtRef = useRef(0);
  const reportRef = useRef<HTMLDivElement>(null);
  const summaryRef = useRef<HTMLParagraphElement>(null);
  const failureRef = useRef<HTMLParagraphElement>(null);
  failedRef.current = apply.isError;
  writtenRef.current = written;

  // (Re)open whenever a request arrives: a new "Sync now…" must show the dialog even if the
  // previous one was closed behind our back.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) {
      dialog.showModal();
    }
    cancelRef.current?.focus();
  }, [request]);

  useEffect(() => {
    resetApply();
    runPreview({ dryRun: true, edge: edge === "default" ? undefined : edge, strips: request.strips });
  }, [edge, request.strips, runPreview, resetApply]);

  // The Apply button has just gone away (or failed): put the focus on what happened, not on <body>.
  const settledKind = written !== null ? "done" : apply.isError ? "failed" : null;
  useEffect(() => {
    if (settledKind === "done") {
      (summaryRef.current ?? reportRef.current)?.focus({ preventScroll: true });
    } else if (settledKind === "failed") {
      failureRef.current?.focus({ preventScroll: true });
    }
  }, [settledKind]);

  const report = written ?? preview.data;
  const changing = !written && preview.data !== undefined && preview.data.totalChanged > 0;
  const reading = preview.isPending;

  function finish(): void {
    if (doneRef.current) {
      return;
    }
    doneRef.current = true;
    onClose({ applied: writtenRef.current !== null, ok: writtenRef.current?.ok === true, failed: failedRef.current });
  }

  function close(): void {
    if (applyingRef.current || applying) {
      return;
    }
    if (Date.now() - settledAtRef.current < CLOSE_GRACE_MS) {
      return;
    }
    finish();
  }

  function doApply(): void {
    if (applyingRef.current || applying) {
      return;
    }
    applyingRef.current = true;
    apply.mutate(
      { dryRun: false, confirm: true, edge: edge === "default" ? undefined : edge, strips: request.strips },
      {
        onSettled: () => {
          applyingRef.current = false;
          settledAtRef.current = Date.now();
        },
      },
    );
  }

  const applyLabel = applying
    ? "Applying…"
    : apply.isError
      ? "Retry apply"
      : preview.data && preview.data.totalChanged > 0
        ? `Apply ${preview.data.totalChanged} change${preview.data.totalChanged === 1 ? "" : "s"}`
        : "Nothing to apply";

  return (
    <dialog
      ref={dialogRef}
      className="confirm-dialog sync-dialog"
      aria-labelledby={titleId}
      // React does not know closedby yet; "none" stops the browser's own Escape / back-button close.
      {...(applying ? ({ closedby: "none" } as Record<string, string>) : {})}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
      onClose={(event) => {
        // Closed by the browser although an apply is pending (a repeated Escape, Android back): put it back.
        if (applyingRef.current) {
          if (!event.currentTarget.open) {
            event.currentTarget.showModal();
          }
          return;
        }
        // Closed behind our back with nothing running: tidy the parent's state too.
        finish();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          close();
        }
      }}
    >
      <div className="confirm-dialog__body">
        <h2 id={titleId} className="confirm-dialog__title">
          {written ? doneText(written).title : "Sync now: preview"}
        </h2>

        {!written && showMode && (
          <p className="sync-dialog__show-mode" role="note">
            <strong>Show mode is on.</strong> Apply is your confirmation: it writes to the console(s) during the show.
          </p>
        )}

        {!written && <p className="card-hint sync-dialog__note">While an apply is running this dialog cannot be closed; Live sync OFF is available right after.</p>}

        {!written && (
          <label className="sync-field">
            <span>Direction for this run</span>
            <select value={edge} disabled={applying} onChange={(event) => setEdge(event.target.value as EdgeChoice)}>
              <option value="default">Each strip's own direction</option>
              <option value="A->B">A → B only</option>
              <option value="B->A">B → A only</option>
            </select>
          </label>
        )}

        {/* The full diff is a plain, focusable region (no aria-live: it is long). Only this short line is announced. */}
        <p className="sr-only" role="status">
          {reading ? "Reading both consoles…" : applying ? "Applying…" : report && report.strips.length > 0 ? `${reportSummary(report, written !== null)}${report.ok ? "" : `, ${failuresText(report, written !== null)}`}` : ""}
        </p>

        <div ref={reportRef} className="sync-dialog__report" aria-busy={reading || applying} tabIndex={0} role="region" aria-label="Changes to be written">
          {reading && <p>Reading both consoles…</p>}
          {preview.isError && (
            <p className="error" title={friendlyError(preview.error.message, failureOf(preview.error)).raw ?? undefined}>
              {friendlyError(preview.error.message, failureOf(preview.error)).text}{" "}
              <button type="button" onClick={() => runPreview({ dryRun: true, edge: edge === "default" ? undefined : edge, strips: request.strips })}>
                Retry preview
              </button>
            </p>
          )}
          {apply.isError && (
            <p ref={failureRef} tabIndex={-1} className="error" role="alert" title={friendlyError(apply.error.message, failureOf(apply.error)).raw ?? undefined}>
              Apply failed: {friendlyError(apply.error.message, failureOf(apply.error)).text} Some values may already be written on the target console(s): retry, or close and run Compare.
            </p>
          )}
          {applying && <p>Applying…</p>}
          {report && !reading && <ReportView report={report} applied={written !== null} summaryRef={summaryRef} />}
        </div>

        {changing && !applying && preview.data && (
          <p className="card-hint">
            Applying overwrites {preview.data.totalChanged} value{preview.data.totalChanged === 1 ? "" : "s"} on the target console(s), live. Nothing is written until you confirm.
          </p>
        )}

        <div className="confirm-dialog__actions">
          {/* aria-disabled while applying: the focus must not fall to <body> when the tap lands. */}
          <button type="button" ref={cancelRef} aria-disabled={applying} onClick={close}>
            {written ? "Close" : apply.isError ? "Close (run Compare)" : "Cancel"}
          </button>
          {/* The slot of Apply stays, disabled, once it is done: a second tap hits nothing instead of Close. */}
          {written ? (
            <button type="button" className="button--danger" disabled>
              {doneText(written).button}
            </button>
          ) : (
            <button
              type="button"
              className="button--danger"
              aria-disabled={applying || reading || !changing}
              disabled={reading || !changing}
              onClick={doApply}
            >
              {applyLabel}
            </button>
          )}
        </div>
      </div>
    </dialog>
  );
}

/** An apply that was answered, in the dialog's title and in the slot of its Apply button. */
function doneText(written: WingSyncReport): { title: string; button: string } {
  if (written.ok) {
    return { title: "Sync done", button: "Applied" };
  }
  // A strip refused may be written in part all the same, and one whose answer was lost: neither is said not to be
  // (each one's line says which it is), but with no value confirmed, "in part" would say that some was.
  return written.totalChanged === 0
    ? { title: "Nothing confirmed written", button: "Not confirmed" }
    : { title: "Sync done, with failures", button: "Applied in part" };
}

/** The statuses of a strip that did not fail (WingSyncStripReport.status): any other is a failure, the console's own refusal included. */
const NOT_FAILED: ReadonlySet<string> = new Set(["OK", "DRY RUN", "SKIPPED"]);

const hasFailed = (strip: WingSyncStripReport): boolean => !NOT_FAILED.has(strip.status);

/** Refused by its console, in whole or part (an older server's report says it by the status alone). */
const wasRefused = (strip: WingSyncStripReport): boolean => hasFailed(strip) && (strip.refused !== undefined || !strip.error);

/** How many strips of a report that is not ok failed. */
function failuresText({ strips, totalChanged }: WingSyncReport, applied: boolean): string {
  if (!strips.every(hasFailed)) {
    return "some strips failed";
  }
  // Beside "Written: 3 values": "it failed" would contradict it.
  if (applied && totalChanged > 0) {
    return strips.length === 1 ? "not all written" : "no strip fully written";
  }
  return strips.length === 1 ? "it failed" : "all strips failed";
}

/** What a strip's line says it came to: in the report of a run (`applied`) or of a preview. */
function stripOutcome(strip: WingSyncStripReport, applied: boolean): string {
  const count = strip.changed.length;
  if (hasFailed(strip)) {
    return !applied ? "error" : count > 0 ? `${count} written, not all` : wasRefused(strip) ? "refused" : "not confirmed";
  }
  if (strip.status === "SKIPPED") {
    return "skipped";
  }
  return count === 0 ? "identical" : applied ? `${count} written` : differPhrase(count);
}

/** A value that is a number (a level's bottom, "-oo", or none, included): kept on one line. */
const isNumber = (value: number | string | null): boolean => typeof value !== "string" || value === "-oo";

function ReportView({ report, applied, summaryRef }: { report: WingSyncReport; applied: boolean; summaryRef: React.Ref<HTMLParagraphElement> }): JSX.Element {
  if (report.strips.length === 0) {
    return <p>{NO_STRIP_TO_SYNC}</p>;
  }
  return (
    <>
      <p ref={summaryRef} tabIndex={-1} className="sync-dialog__summary">
        {applied ? "Written" : "Would change"}: <strong>{report.totalChanged}</strong> value{report.totalChanged === 1 ? "" : "s"} on{" "}
        {report.strips.filter((s) => s.changed.length > 0).length} of {plural(report.strips.length, "strip")}
        {!report.ok && <span className="error"> — {failuresText(report, applied)}</span>}.
        {report.strips.length > 6 && <span className="sync-dialog__hint"> Open a strip to see its values.</span>}
      </p>
      <ul className="sync-diff">
        {report.strips.map((strip) => {
          // The edge's destination is the console that changes: "A->B" rewrites B.
          const target = strip.edge ? strip.edge.split("->")[1] : null;
          const failed = hasFailed(strip);
          return (
          <li key={`${strip.kind}:${strip.a}`}>
            <details open={failed || (strip.changed.length > 0 && report.strips.length <= 6)}>
              <summary>
                <span className="sync-diff__name">
                  {stripLabel(strip.kind, strip.a)}
                  {strip.b !== strip.a ? `\u00a0→\u00a0${strip.b}` : ""}
                </span>
                <span className="sync-diff__edge">{strip.edge ? keepArrows(humaniseSyncText(strip.edge)) : "—"}</span>
                <span className={failed ? "sync-diff__count error" : "sync-diff__count"}>
                  {stripOutcome(strip, applied)}
                </span>
              </summary>
              {strip.error && (
                <p className={failed ? "error" : "card-hint"}>
                  {strip.status === "SKIPPED" ? "Skipped: " : ""}
                  {friendlyError(strip.error, strip.failure).text}
                </p>
              )}
              {/* Refused writes, with an error beside them when a later one was not answered: `status` is that one's then. */}
              {wasRefused(strip) && <p className="error">{refusalText(target ?? null, strip.error ? null : strip.status, strip.refused)}</p>}
              {strip.changed.length > 0 && (
                <table className="sync-diff__table">
                  <thead>
                    <tr>
                      <th scope="col">Setting</th>
                      <th scope="col">{target ? `${target} ${applied ? "before" : "now"}` : applied ? "Before" : "Now"}</th>
                      <th scope="col">{target ? `${target} after` : "After"}{applied ? " (written)" : ""}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {strip.changed.map((diff) => (
                      <tr key={diff.key}>
                        <th scope="row" title={diff.key}>
                          {diffKeyLabel(diff.key)}
                        </th>
                        <td className={isNumber(diff.current) ? "sync-diff__number" : undefined}>{diffValueText(diff.key, diff.current)}</td>
                        <td className={isNumber(diff.next) ? "sync-diff__number" : undefined}>{diffValueText(diff.key, diff.next)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </details>
          </li>
          );
        })}
      </ul>
    </>
  );
}
