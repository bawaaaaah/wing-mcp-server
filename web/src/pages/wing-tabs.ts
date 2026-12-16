/**
 * The tabs of the Wing page, in display order, with their labels: the one list the tab strip, the
 * address checks and the redirects read. The page keeps the tab in `?tab=` (none: the mixer).
 */
export const WING_TAB_LABELS = {
  mixer: "Mixer",
  identity: "Identity",
  config: "Config",
  meters: "Meters",
  autoeq: "Auto EQ",
  scenes: "Scenes",
  media: "Media",
  presets: "Presets",
  bridge: "Bridge",
  sync: "Sync",
  patch: "Patch",
} as const satisfies Record<string, string>;

export type WingTabId = keyof typeof WING_TAB_LABELS;

export const WING_TAB_IDS = Object.keys(WING_TAB_LABELS) as readonly WingTabId[];

/** [id, label] pairs for the tab strip. */
export const WING_TABS: readonly [WingTabId, string][] = WING_TAB_IDS.map((id) => [id, WING_TAB_LABELS[id]]);

/** The mark a tab's label carries while it holds unsaved edits ("Sync •"). */
export const UNSAVED_MARK = " \u2022";

/** What a screen reader says for a tab marked with UNSAVED_MARK ("Sync, unsaved changes"). */
export const UNSAVED_SPOKEN = ", unsaved changes";

/**
 * WING_TABS as the strip shows them: each tab in `unsaved` (holding a draft not saved: Sync, Config, Patch)
 * marked "Sync •", with an accessible name that says it in words ("Sync, unsaved changes").
 */
export function wingTabsShown(unsaved: ReadonlySet<WingTabId>): readonly (readonly [WingTabId, string, string?])[] {
  if (unsaved.size === 0) {
    return WING_TABS;
  }
  return WING_TABS.map(([id, label]) => (unsaved.has(id) ? [id, `${label}${UNSAVED_MARK}`, `${label}${UNSAVED_SPOKEN}`] : [id, label]));
}

/** The tab shown when the address names none. */
export const DEFAULT_WING_TAB: WingTabId = "mixer";

export function isWingTab(value: string): value is WingTabId {
  return Object.prototype.hasOwnProperty.call(WING_TAB_LABELS, value);
}

/** A tab as typed in an address: any case ("Sync" is the sync tab); null when it names no tab. */
export function wingTabFromAddress(value: string | null | undefined): WingTabId | null {
  if (value === null || value === undefined) {
    return null;
  }
  const lower = value.toLowerCase();
  return isWingTab(lower) ? lower : null;
}

/**
 * The query string as the page writes it: `tab` in lower case, left out for the default tab or when
 * it names no tab; every other parameter kept as it is. Returns it with its "?" (or "" when empty).
 */
export function canonicalWingSearch(search: string): string {
  const params = new URLSearchParams(search);
  const tab = wingTabFromAddress(params.get("tab"));
  if (tab === null || tab === DEFAULT_WING_TAB) {
    params.delete("tab");
  } else {
    params.set("tab", tab);
  }
  const text = params.toString();
  return text === "" ? "" : `?${text}`;
}

/**
 * Where a path-style address such as /wing/sync leads: the tab in the query form, or the page itself,
 * with the rest of the query string kept (/wing/Mixer?section=eq -> /wing?section=eq).
 */
export function wingTabRedirect(tab: string | undefined, search = ""): string {
  const params = new URLSearchParams(search);
  params.delete("tab");
  const id = wingTabFromAddress(tab);
  if (id !== null) {
    params.set("tab", id);
  }
  return `/wing${canonicalWingSearch(params.toString())}`;
}
