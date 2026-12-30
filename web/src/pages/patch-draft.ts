import { ApiError, refusalParts } from "../api/api-error.js";
import { createDraftStore, type DraftStore } from "../components/draft-store.js";
import { configDraftStore } from "./config-edits.js";
import { portRange, type BoxRow } from "./patch-rows.js";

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
  if (patchDraftStore.get()?.rows === savedRows) {
    patchDraftStore.set(null);
  }
}

/**
 * Where the tab's rows stand when it mounts: the draft's rows and the map they were loaded from, else
 * none yet (loaded from the saved map once it is read). `key`: that map compared (stableKey).
 */
export function patchRowsAtMount(draft: PatchDraft | null, stableKey: (map: unknown) => string): { rows: BoxRow[] | null; source: { base: unknown; key: string } | null } {
  if (draft === null) {
    return { rows: null, source: null };
  }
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
  if (!s.rowsLoaded) {
    return "load";
  }
  if (s.sourceKey === null) {
    return "adopt";
  }
  if (!s.dirty && s.catalogueReady && s.sourceKey !== s.savedKey) {
    return "load";
  }
  return "keep";
}

/**
 * What the draft store holds once the tab rendered: its rows and their base while they differ from the
 * map they came from; none once they do not, but only once the catalogue is read (see patchRowsFollow):
 * before, the draft held (`held`) stays.
 */
export function patchDraftHeld(dirty: boolean, rows: BoxRow[] | null, base: unknown, catalogueReady: boolean, held: PatchDraft | null): PatchDraft | null {
  if (dirty && rows !== null) {
    return held !== null && held.rows === rows && held.base === base ? held : { rows, base };
  }
  return catalogueReady ? null : held;
}

/**
 * How a 409 on "Save boxes" is said: by the conflict note (the map in force, from the answer, differs
 * from the one the rows came from, `sourceKey`), else by a note of its own ("fallback"): no map in the
 * answer, or one that compares as the rows' own (a stored map the server cannot read as boxes is
 * refused as changed whatever is sent). Never silently.
 */
export function boxSaveRefusal(refused: Record<string, unknown>, dirty: boolean, sourceKey: string | null, stableKey: (map: unknown) => string): "conflict-note" | "fallback" {
  if (!Object.hasOwn(refused, "boxMap")) {
    return "fallback";
  }
  return patchMapConflict(dirty, sourceKey, stableKey(refused.boxMap ?? {})) ? "conflict-note" : "fallback";
}

/** A preset by name, its own only: "toString" or "constructor" is no preset of an object's prototype. */
export function ownPreset<T>(presets: Record<string, T>, name: string): T | undefined {
  return Object.hasOwn(presets, name) ? presets[name] : undefined;
}

/** Why a save of boxes or a preset failed, in words: a refusal's reasons without the settings' own names ("boxMap: ..."), each a sentence. */
export function boxSaveErrorText(error: unknown): string {
  if (error instanceof ApiError && error.problems && error.problems.length > 0) {
    return refusalParts(error.message, error.problems)
      .map(({ message }) => message.charAt(0).toUpperCase() + message.slice(1))
      .join(" ");
  }
  return error instanceof Error ? error.message : String(error);
}

/** A preset's name, at most (the server's bound). */
export const PRESET_NAME_MAX = 60;

/** The name a preset is saved under (typed, spaces around it dropped), or why it cannot be. */
export function presetNameChecked(typed: string): { name: string } | { problem: string } {
  const name = typed.trim();
  if (!name) {
    return { problem: "Give the setup a name first." };
  }
  // The server refuses it (the presets are stored in an object, whose prototype it would name): said
  // here in the operator's words, not as the server's "boxPresets: ..." path.
  if (name === "__proto__") {
    return { problem: "“__proto__” cannot name a preset: choose another name." };
  }
  if (name.length > PRESET_NAME_MAX) {
    return { problem: `A preset's name is at most ${PRESET_NAME_MAX} characters (this one has ${name.length}).` };
  }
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

/** A box of a map as the conflict note compares it: where it is (its group, its range), its name, how it is said. */
interface ListedBox {
  group: string;
  name: string;
  range: string;
  said: string;
  key: string;
}

/** The boxes of a map, in order: "A 1-8, Midas DL8, on HUB4" is how one is said. */
function listBoxes(map: unknown): ListedBox[] {
  const out: ListedBox[] = [];
  if (map === null || typeof map !== "object") {
    return out;
  }
  for (const [group, boxes] of Object.entries(map as Record<string, unknown>)) {
    if (!Array.isArray(boxes)) {
      continue;
    }
    for (const box of boxes as unknown[]) {
      if (!isNamedBox(box)) {
        continue;
      }
      const bounds: unknown[] = Array.isArray(box.range) ? (box.range as unknown[]) : [];
      const range = portRange(group, String(bounds[0]), String(bounds[1]));
      const parts = [range];
      if (typeof box.model === "string" && box.model) {
        parts.push(box.model);
      }
      const on = typeof box.via === "string" && box.via ? box.via : typeof box.hub === "string" ? box.hub : "";
      if (on) {
        parts.push(`on ${on}`);
      }
      out.push({ group, name: box.device.trim(), range, said: parts.join(", "), key: JSON.stringify([group, box]) });
    }
  }
  return out;
}

/**
 * The boxes of `from` paired with those of `to`: the same box is the one of the same name in the same
 * group (two groups may hold a box of the same name: not the same box), else, moved to another group,
 * the one of the same name there when that name is left once on each side (the same name twice is two
 * boxes, neither followed), else, renamed, the one on the same ports of that group. What is left of
 * `from` is gone, of `to` new.
 *
 * Its name before its ports: "DL16" on A 1-8 that is now "DL16" on B 1-8, another box "Stage" now on
 * A 1-8, was moved (the name is how the operator knows a box; the ports it left are free for another
 * one), not renamed "Stage" with a new "DL16" added.
 *
 * Except when both ends of such a pairing are renames in place: "Stage" on A 9-16 now on A 1-8, where
 * "DL16" was, while A 9-16 now holds "FOH", a name `from` does not have, and "DL16" is a name `to`
 * does not have. That is two boxes renamed on their ports ("DL16" -> "Stage", "Stage" -> "FOH"), not
 * a move, a removal and a new box: followed by their ports.
 */
function pairBoxes(from: ListedBox[], to: ListedBox[]): { pairs: [ListedBox, ListedBox][]; gone: ListedBox[]; added: ListedBox[] } {
  const left = new Set(to);
  const pairs: [ListedBox, ListedBox][] = [];
  let unmatched: ListedBox[] = [...from];
  const pass = (same: (box: ListedBox, other: ListedBox) => boolean): void => {
    const still: ListedBox[] = [];
    for (const box of unmatched) {
      const found = [...left].find((other) => same(box, other));
      if (found) {
        left.delete(found);
        pairs.push([box, found]);
      } else {
        still.push(box);
      }
    }
    unmatched = still;
  };
  pass((box, other) => other.group === box.group && other.name === box.name);
  const once = (boxes: Iterable<ListedBox>, name: string): boolean => [...boxes].filter((b) => b.name === name).length === 1;
  pass((box, other) => box.name !== "" && other.name === box.name && once(unmatched, box.name) && once(left, box.name));
  // Renames in place mistaken for a move (see above): the pair undone, each box paired on its ports.
  const fromNames = new Set(from.map((box) => box.name));
  const toNames = new Set(to.map((box) => box.name));
  const samePorts = (a: ListedBox, b: ListedBox): boolean => a.group === b.group && a.range === b.range;
  for (const pair of [...pairs]) {
    const [box, other] = pair;
    if (samePorts(box, other)) {
      continue;
    }
    // What was on the ports it moved to (renamed away), and what is now on those it left (renamed to).
    const was = unmatched.find((x) => samePorts(x, other) && !toNames.has(x.name));
    const now = [...left].find((y) => samePorts(y, box) && !fromNames.has(y.name));
    if (!was || !now) {
      continue;
    }
    // In the order of `from`, where the pair was: the note lists the boxes as the map had them.
    const renames: [ListedBox, ListedBox][] = [
      [box, now],
      [was, other],
    ];
    renames.sort(([a], [b]) => from.indexOf(a) - from.indexOf(b));
    pairs.splice(pairs.indexOf(pair), 1, ...renames);
    left.delete(now);
    unmatched = unmatched.filter((x) => x !== was);
  }
  pass((box, other) => other.group === box.group && other.range === box.range);
  return { pairs, gone: unmatched, added: [...left] };
}

/** How a box is named in the note: "DL16", or "(unnamed box)". */
const named = (box: ListedBox): string => box.name || "(unnamed box)";

/** What the rows have for `box` (`own`, paired with it), as the note says it: renamed in the rows, their name first. */
const yoursSaid = (box: ListedBox, own: ListedBox | undefined): string => {
  if (!own) {
    return "not in your boxes";
  }
  return own.name === box.name ? own.said : `“${named(own)}”, ${own.said}`;
};

/**
 * What the Patch tab's conflict note lists, as the Config tab's does ("now X (it was Y); yours: Z"):
 * each box the map saved elsewhere (`now`) holds otherwise than the map the rows came from (`base`),
 * with what the rows have for it (`mine`). A box is followed by its name within its group, or by its
 * ports when it was renamed (said as such); a map whose boxes only changed order says so. At most
 * `max` lines; `more`: how many are left out.
 */
export function boxMapChanges(base: unknown, now: unknown, mine: unknown, max = 8): { lines: string[]; more: number } {
  const was = listBoxes(base);
  const is = listBoxes(now);
  const yours = listBoxes(mine);
  // The rows came from `base`: a box of theirs is the one paired with it there.
  const fromBase = pairBoxes(was, yours);
  const fromNow = pairBoxes(is, yours);
  const yoursOf = (box: ListedBox, side: "base" | "now"): string => yoursSaid(box, (side === "base" ? fromBase : fromNow).pairs.find(([own]) => own === box)?.[1]);
  const { pairs, gone, added } = pairBoxes(was, is);
  const lines: string[] = [];
  for (const [before, after] of pairs) {
    if (before.key === after.key) {
      continue;
    }
    // Only renamed (the same ports, model, host): said once, not as "now X (it was X); yours: X".
    if (before.said === after.said && before.name !== after.name) {
      const own = fromBase.pairs.find(([box]) => box === before)?.[1];
      const ownSaid = own && own.key === before.key ? "as it was" : yoursOf(before, "base");
      lines.push(`${named(before)} renamed “${named(after)}” (${after.said}); yours: ${ownSaid}`);
      continue;
    }
    const label = before.name === after.name ? named(after) : `${named(before)}, renamed “${named(after)}”`;
    lines.push(`${label}: now ${after.said} (it was ${before.said}); yours: ${yoursOf(before, "base")}`);
  }
  for (const box of gone) {
    lines.push(`${named(box)}: removed (it was ${box.said}); yours: ${yoursOf(box, "base")}`);
  }
  for (const box of added) {
    lines.push(`${named(box)}: now ${box.said} (new); yours: ${yoursOf(box, "now")}`);
  }
  // The same boxes, in another order (it is the order of the box pages in the PDF).
  if (lines.length === 0 && was.map((box) => box.key).join("\n") !== is.map((box) => box.key).join("\n")) {
    lines.push(`The same boxes in another order: now ${is.map(named).join(", ")} (it was ${was.map(named).join(", ")}).`);
  }
  return { lines: lines.slice(0, max), more: Math.max(0, lines.length - max) };
}
