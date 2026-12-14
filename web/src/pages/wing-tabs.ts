/** The tabs of the Wing page, in display order. The page keeps them in `?tab=`. */
export const WING_TAB_IDS = ["mixer", "identity", "config", "meters", "autoeq", "scenes", "media", "presets", "bridge", "sync", "patch"] as const;

export type WingTabId = (typeof WING_TAB_IDS)[number];

export function isWingTab(value: string): value is WingTabId {
  return (WING_TAB_IDS as readonly string[]).includes(value);
}

/** Where a path-style address such as /wing/sync leads: the tab in the query form, or the page itself. */
export function wingTabRedirect(tab: string | undefined): string {
  return tab !== undefined && isWingTab(tab) ? `/wing?tab=${tab}` : "/wing";
}
