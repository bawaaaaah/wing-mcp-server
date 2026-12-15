/**
 * The Patch tab's unsaved box map, held outside the tab: leaving the tab keeps it (the tab picks it up
 * again), and the Wing page reads whether one is pending to mark the tab ("Patch •"), ask before
 * leaving the page and register it as unsaved (Sign out, reload) while the tab is not shown.
 */
let draftRows: unknown = null;
const listeners = new Set<() => void>();

/** The rows being edited, as the tab left them (null: none). */
export function patchDraft<T>(): T | null {
  return draftRows as T | null;
}

/** The tab's rows while they differ from the saved map, null once they do not. */
export function setPatchDraft(rows: unknown): void {
  const was = draftRows !== null;
  draftRows = rows;
  if (was !== (rows !== null)) for (const listener of listeners) listener();
}

/** Whether a draft is pending (for useSyncExternalStore). */
export function patchDraftPending(): boolean {
  return draftRows !== null;
}

export function subscribePatchDraft(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** The draft dropped: the Wing page was left (its own leave dialog answered). */
export function discardPatchDraft(): void {
  setPatchDraft(null);
}
