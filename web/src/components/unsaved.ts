import { useEffect } from "react";

/**
 * Unsaved edits anywhere in the app (the Sync tab's draft, the Config tab's, the patch table): what
 * would be lost by leaving the app (a reload, closing the tab, signing out). Each holder registers
 * while it has edits (useUnsavedWarning); "Sign out" asks first when any is registered.
 */
const pending = new Map<symbol, string>();
/** Set once the operator chose to leave in the app's own dialog: the browser's prompt is not shown again. */
let leaveConfirmed = false;

/** Registers `what` ("Sync settings") as unsaved until the returned function is called. */
export function markUnsaved(what: string): () => void {
  const id = Symbol(what);
  pending.set(id, what);
  return () => void pending.delete(id);
}

/** What is unsaved now, each once. */
export function unsavedEdits(): string[] {
  return [...new Set(pending.values())];
}

/**
 * The operator chose to leave in the app's dialog (Sign out with unsaved edits, answered Leave):
 * from then on the page is leaving, and the beforeunload prompt would ask the same question again,
 * with Stay then keeping a page whose sign-out is already under way.
 */
export function confirmLeaving(): void {
  leaveConfirmed = true;
}

export function leavingConfirmed(): boolean {
  return leaveConfirmed;
}

/** For tests: back to nothing unsaved, nothing confirmed. */
export function resetUnsaved(): void {
  pending.clear();
  leaveConfirmed = false;
}

/** A beforeunload handler: asks (the browser's own prompt) unless leaving was confirmed in the app. */
export function warnBeforeUnload(event: { preventDefault(): void }): void {
  if (!leaveConfirmed) event.preventDefault();
}

/**
 * While `dirty`: `what` is registered as unsaved (Sign out asks first) and leaving the page (reload,
 * close, address bar) asks the browser's question.
 */
export function useUnsavedWarning(dirty: boolean, what: string): void {
  useEffect(() => {
    if (!dirty) return;
    const unmark = markUnsaved(what);
    window.addEventListener("beforeunload", warnBeforeUnload);
    return () => {
      unmark();
      window.removeEventListener("beforeunload", warnBeforeUnload);
    };
  }, [dirty, what]);
}
