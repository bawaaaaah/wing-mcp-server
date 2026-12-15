import { createDraftStore, type DraftStore } from "../components/draft-store.js";
import { configDraftStore } from "./config-edits.js";
import type { BoxRow } from "./patch-rows.js";

/**
 * The Patch tab's unsaved box map, held outside the tab and the page (see DraftStore): leaving the
 * tab keeps it (the tab picks it up again), and the Wing page reads whether one is pending to mark the
 * tab ("Patch •") and ask before leaving the page. Set by the tab while its rows differ from the saved
 * map, null once they do not.
 */
export const patchDraftStore: DraftStore<BoxRow[]> = createDraftStore<BoxRow[]>("Patch");

/**
 * "Save boxes" done with `savedRows`: the draft is over now, without waiting for the tab to see the
 * saved map (it may be gone already: another tab picked right after Save). Rows edited during the save
 * (another array by then) are kept.
 */
export function clearSavedPatchDraft(savedRows: BoxRow[] | null): void {
  if (patchDraftStore.get() === savedRows) patchDraftStore.set(null);
}

/** The Wing page's drafts dropped: the operator chose to leave the page (its leave dialog answered Leave). */
export function discardWingDrafts(): void {
  patchDraftStore.discard();
  configDraftStore.discard();
}
