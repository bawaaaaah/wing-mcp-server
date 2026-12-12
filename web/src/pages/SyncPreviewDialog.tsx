import { useEffect, useId, useRef, useState, type JSX } from "react";
import {
  useWingSyncNow,
  type SyncEdge,
  type WingSyncReport,
  type WingSyncStripReport,
} from "../api/queries.js";
import { formatDiffValue, stripLabel } from "./sync-model.js";

export interface SyncPreviewRequest {
  /** Only these strips (index on A); every synced strip when absent. */
  strips?: { kind: WingSyncStripReport["kind"]; a: number }[];
}

interface Props {
  request: SyncPreviewRequest;
  onClose: (applied: boolean) => void;
}

type EdgeChoice = "default" | SyncEdge;

/**
 * Dry run first, then apply: the dialog shows what would change on the target consoles, and only the
 * confirm button writes. Built on <dialog>.showModal() like ConfirmDialog (focus trap, Escape).
 */
export function SyncPreviewDialog({ request, onClose }: Props): JSX.Element {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const sync = useWingSyncNow();
  const [edge, setEdge] = useState<EdgeChoice>("default");
  const [applied, setApplied] = useState<WingSyncReport | null>(null);
  const run = sync.mutate;

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
    cancelRef.current?.focus();
  }, []);

  useEffect(() => {
    run({ dryRun: true, edge: edge === "default" ? undefined : edge, strips: request.strips });
  }, [edge, request.strips, run]);

  const report = applied ?? sync.data;
  const changing = !applied && report && report.totalChanged > 0;
  const busy = sync.isPending;

  function apply(): void {
    sync.mutate(
      { dryRun: false, confirm: true, edge: edge === "default" ? undefined : edge, strips: request.strips },
      { onSuccess: (done) => setApplied(done) },
    );
  }

  return (
    <dialog
      ref={dialogRef}
      className="confirm-dialog sync-dialog"
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        onClose(applied !== null);
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose(applied !== null);
      }}
    >
      <div className="confirm-dialog__body">
        <h2 id={titleId} className="confirm-dialog__title">
          {applied ? "Sync done" : "Sync now: preview"}
        </h2>

        {!applied && (
          <label className="sync-field">
            <span>Direction for this run</span>
            <select value={edge} disabled={busy} onChange={(event) => setEdge(event.target.value as EdgeChoice)}>
              <option value="default">Each strip's own direction</option>
              <option value="A->B">A → B only</option>
              <option value="B->A">B → A only</option>
            </select>
          </label>
        )}

        <div className="sync-dialog__report" aria-live="polite" aria-busy={busy}>
          {busy && !report && <p>Reading both consoles…</p>}
          {sync.isError && <p className="error">{sync.error.message}</p>}
          {report && <ReportView report={report} applied={applied !== null} />}
        </div>

        {changing && (
          <p className="card-hint">
            Applying overwrites {report.totalChanged} value{report.totalChanged === 1 ? "" : "s"} on the target console(s), live. Nothing is written until you confirm.
          </p>
        )}

        <div className="confirm-dialog__actions">
          <button type="button" ref={cancelRef} onClick={() => onClose(applied !== null)}>
            {applied ? "Close" : "Cancel"}
          </button>
          {!applied && (
            <button type="button" className="button--danger" disabled={busy || !changing} onClick={apply}>
              {busy && report ? "Applying…" : report && report.totalChanged > 0 ? `Apply ${report.totalChanged} change${report.totalChanged === 1 ? "" : "s"}` : "Nothing to apply"}
            </button>
          )}
        </div>
      </div>
    </dialog>
  );
}

function ReportView({ report, applied }: { report: WingSyncReport; applied: boolean }): JSX.Element {
  if (report.strips.length === 0) return <p>No strip is set to sync. Add strips or turn on “Sync all channels and aux”.</p>;
  return (
    <>
      <p className="sync-dialog__summary">
        {applied ? "Written" : "Would change"}: <strong>{report.totalChanged}</strong> value{report.totalChanged === 1 ? "" : "s"} on{" "}
        {report.strips.filter((s) => s.changed.length > 0).length} of {report.strips.length} strips
        {!report.ok && <span className="error"> — some strips failed</span>}
      </p>
      <ul className="sync-diff">
        {report.strips.map((strip) => (
          <li key={`${strip.kind}:${strip.a}`}>
            <details open={strip.changed.length > 0 && report.strips.length <= 6}>
              <summary>
                <span className="sync-diff__name">
                  {stripLabel(strip.kind, strip.a)}
                  {strip.b !== strip.a ? ` → ${strip.b}` : ""}
                </span>
                <span className="sync-diff__edge">{strip.edge ? strip.edge.replace("->", " → ") : "—"}</span>
                <span className={strip.error || strip.status === "ERROR" ? "sync-diff__count error" : "sync-diff__count"}>
                  {strip.error ? "error" : strip.changed.length === 0 ? "identical" : `${strip.changed.length} differ`}
                </span>
              </summary>
              {strip.error && <p className="error">{strip.error}</p>}
              {strip.changed.length > 0 && (
                <table className="sync-diff__table">
                  <thead>
                    <tr>
                      <th scope="col">Key</th>
                      <th scope="col">Now</th>
                      <th scope="col">After</th>
                    </tr>
                  </thead>
                  <tbody>
                    {strip.changed.map((diff) => (
                      <tr key={diff.key}>
                        <th scope="row">{diff.key}</th>
                        <td>{formatDiffValue(diff.current)}</td>
                        <td>{formatDiffValue(diff.next)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </details>
          </li>
        ))}
      </ul>
    </>
  );
}
