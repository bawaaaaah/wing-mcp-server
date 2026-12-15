import { createDraftStore, type DraftStore } from "../components/draft-store.js";
import { configDraftStore } from "./config-edits.js";
import type { BoxRow } from "./patch-rows.js";

/**
 * The Patch tab's unsaved box map: its rows, and the saved map they were loaded from (`base`, absent:
 * none). Resumed, the rows still expect that map on Save, not the one saved since: a map changed
 * elsewhere meanwhile is then a conflict, not overwritten unseen.
 */
export interface PatchDraft {
  rows: BoxRow[];
  base: unknown;
}

/**
 * The Patch tab's draft, held outside the tab and the page (see DraftStore): leaving the tab keeps it
 * (the tab picks it up again, with its base), and the Wing page reads whether one is pending to mark
 * the tab ("Patch •") and ask before leaving the page. Set by the tab while its rows differ from the
 * map they were loaded from, null once they do not.
 */
export const patchDraftStore: DraftStore<PatchDraft> = createDraftStore<PatchDraft>("Patch");

/**
 * "Save boxes" done with `savedRows`: the draft is over now, without waiting for the tab to see the
 * saved map (it may be gone already: another tab picked right after Save). Rows edited during the save
 * (another array by then) are kept.
 */
export function clearSavedPatchDraft(savedRows: BoxRow[] | null): void {
  if (patchDraftStore.get()?.rows === savedRows) patchDraftStore.set(null);
}

/**
 * Where the tab's rows stand when it mounts: the draft's rows and the map they were loaded from, else
 * none yet (loaded from the saved map once it is read). `key`: that map compared (stableKey).
 */
export function patchRowsAtMount(draft: PatchDraft | null, stableKey: (map: unknown) => string): { rows: BoxRow[] | null; source: { base: unknown; key: string } | null } {
  if (draft === null) return { rows: null, source: null };
  return { rows: draft.rows, source: { base: draft.base, key: stableKey(draft.base ?? {}) } };
}

/**
 * The box map saved since the rows were loaded (`sourceKey`), while they hold edits: a conflict to
 * settle (keep the edits over the new map, or take the new map) before Save. Untouched rows simply
 * follow the new map.
 */
export function patchMapConflict(dirty: boolean, sourceKey: string | null, savedKey: string): boolean {
  return dirty && sourceKey !== null && sourceKey !== savedKey;
}

/** The Wing page's drafts dropped: the operator chose to leave the page (its leave dialog answered Leave). */
export function discardWingDrafts(): void {
  patchDraftStore.discard();
  configDraftStore.discard();
}

/** One setting a Patch tab save sends (PATCH /api/plugins/wing/config, see ConfigLeafEdit on the server). */
export interface PatchTabEdit {
  path: string[];
  value: unknown;
  expect: unknown;
}

/**
 * "Save boxes": the box map alone, `expect` the map the rows were loaded from (`base`, null: none).
 * The server lays it over the config in force, so a setting changed since the page read the config
 * (show mode, sync) is never put back from the page's copy; the map itself changed elsewhere since
 * the rows were loaded is refused (409) rather than overwritten.
 */
export function boxMapEdits(map: unknown, base: unknown): PatchTabEdit[] {
  return [{ path: ["boxMap"], value: map, expect: base ?? null }];
}

/** "Save as preset" (`map`) or "Delete" (null): that preset alone, `expect` it as the page shows it (null: none). */
export function presetEdits(name: string, map: unknown, shown: unknown): PatchTabEdit[] {
  return [{ path: ["boxPresets", name], value: map, expect: shown ?? null }];
}
