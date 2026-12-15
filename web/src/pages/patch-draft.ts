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

/**
 * What the Patch tab's rows do when the saved map (`savedKey`) or the catalogue changes: "load" them
 * from the saved map (none yet; or untouched while the map they came from was replaced elsewhere),
 * "adopt" the saved map as their source (rows from a draft, no source known), else "keep". Rows
 * resumed from a draft are not replaced before the catalogue is read (`catalogueReady`, or it failed):
 * until then an edit only it tells apart (an output mode) does not make them dirty, and the draft
 * would be lost without the conflict note.
 */
export function patchRowsFollow(s: { rowsLoaded: boolean; dirty: boolean; sourceKey: string | null; savedKey: string; catalogueReady: boolean }): "load" | "adopt" | "keep" {
  if (!s.rowsLoaded) return "load";
  if (s.sourceKey === null) return "adopt";
  if (!s.dirty && s.catalogueReady && s.sourceKey !== s.savedKey) return "load";
  return "keep";
}

/**
 * What the draft store holds once the tab rendered: its rows and their base while they differ from the
 * map they came from; none once they do not, but only once the catalogue is read (see patchRowsFollow):
 * before, the draft held (`held`) stays.
 */
export function patchDraftHeld(dirty: boolean, rows: BoxRow[] | null, base: unknown, catalogueReady: boolean, held: PatchDraft | null): PatchDraft | null {
  if (dirty && rows !== null) return held !== null && held.rows === rows && held.base === base ? held : { rows, base };
  return catalogueReady ? null : held;
}

/**
 * How a 409 on "Save boxes" is said: by the conflict note (the map in force, from the answer, differs
 * from the one the rows came from, `sourceKey`), else by a note of its own ("fallback"): no map in the
 * answer, or one that compares as the rows' own (a stored map the server cannot read as boxes is
 * refused as changed whatever is sent). Never silently.
 */
export function boxSaveRefusal(refused: Record<string, unknown>, dirty: boolean, sourceKey: string | null, stableKey: (map: unknown) => string): "conflict-note" | "fallback" {
  if (!Object.hasOwn(refused, "boxMap")) return "fallback";
  return patchMapConflict(dirty, sourceKey, stableKey(refused.boxMap ?? {})) ? "conflict-note" : "fallback";
}

/** A preset by name, its own only: "toString" or "constructor" is no preset of an object's prototype. */
export function ownPreset<T>(presets: Record<string, T>, name: string): T | undefined {
  return Object.hasOwn(presets, name) ? presets[name] : undefined;
}

/** A preset's name, at most (the server's bound). */
export const PRESET_NAME_MAX = 60;

/** The name a preset is saved under (typed, spaces around it dropped), or why it cannot be. */
export function presetNameChecked(typed: string): { name: string } | { problem: string } {
  const name = typed.trim();
  if (!name) return { problem: "Give the setup a name first." };
  if (name.length > PRESET_NAME_MAX) return { problem: `A preset's name is at most ${PRESET_NAME_MAX} characters (this one has ${name.length}).` };
  return { name };
}

/** A box of a map as the conflict note reads it: anything else in the map is skipped. */
interface NamedBox {
  range?: unknown;
  device: string;
  model?: unknown;
  via?: unknown;
  hub?: unknown;
}

const isNamedBox = (box: unknown): box is NamedBox => typeof box === "object" && box !== null && typeof (box as { device?: unknown }).device === "string";

/** Each box of a map by its name: how the conflict note says it ("A 1-8, Midas DL8, on HUB4"), and as compared. */
function boxesByName(map: unknown): Map<string, { said: string; key: string }> {
  const out = new Map<string, { said: string; key: string }>();
  if (map === null || typeof map !== "object") return out;
  for (const [group, boxes] of Object.entries(map as Record<string, unknown>)) {
    if (!Array.isArray(boxes)) continue;
    for (const box of boxes as unknown[]) {
      if (!isNamedBox(box)) continue;
      const range: unknown[] = Array.isArray(box.range) ? (box.range as unknown[]) : [];
      const parts = [`${group} ${String(range[0])}-${String(range[1])}`];
      if (typeof box.model === "string" && box.model) parts.push(box.model);
      const on = typeof box.via === "string" && box.via ? box.via : typeof box.hub === "string" ? box.hub : "";
      if (on) parts.push(`on ${on}`);
      out.set(box.device.trim(), { said: parts.join(", "), key: JSON.stringify([group, box]) });
    }
  }
  return out;
}

/**
 * What the Patch tab's conflict note lists, as the Config tab's does ("now X (it was Y); yours: Z"):
 * each box (by name) the map saved elsewhere (`now`) holds otherwise than the map the rows came from
 * (`base`), with what the rows have for it (`mine`). At most `max` lines; `more`: how many are left out.
 */
export function boxMapChanges(base: unknown, now: unknown, mine: unknown, max = 8): { lines: string[]; more: number } {
  const was = boxesByName(base);
  const is = boxesByName(now);
  const yours = boxesByName(mine);
  const lines: string[] = [];
  for (const name of new Set([...was.keys(), ...is.keys()])) {
    const before = was.get(name);
    const after = is.get(name);
    if (before?.key === after?.key) continue;
    const label = name || "(unnamed box)";
    const mineSaid = yours.get(name)?.said ?? "not in your boxes";
    lines.push(`${label}: ${after ? `now ${after.said}` : "removed"} (${before ? `it was ${before.said}` : "new"}); yours: ${mineSaid}`);
  }
  return { lines: lines.slice(0, max), more: Math.max(0, lines.length - max) };
}
