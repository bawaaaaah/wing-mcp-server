import { useEffect, useRef, type JSX, type KeyboardEvent } from "react";

/** How far a tab's focus ring reaches around it (:focus-visible in styles.css: 2px, 2px away). */
const RING_PX = 4;

interface TabListProps<T extends string> {
  /** [id, text shown, accessible name when it differs from the text (a mark such as "Sync •")]. */
  tabs: readonly (readonly [T, string, string?])[];
  value: T;
  onChange: (next: T) => void;
  className?: string;
  label?: string;
  /**
   * Ties the tabs to the panel they switch (`aria-controls`): pass the same base to tabPanelProps()
   * on the element that holds the selected tab's content.
   */
  idBase?: string;
}

/** The attributes for the element showing the selected tab's content: role, id and its tab's name. */
export function tabPanelProps(idBase: string, value: string): { id: string; role: "tabpanel"; "aria-labelledby": string } {
  return { id: `${idBase}-panel`, role: "tabpanel", "aria-labelledby": `${idBase}-tab-${value}` };
}

/**
 * A row of tabs that behaves like one control from the keyboard: Tab enters it on the selected
 * tab, the arrow keys (and Home/End) move and select, as in the WAI-ARIA tabs pattern.
 */
export function TabList<T extends string>({ tabs, value, onChange, className = "tabs", label, idBase }: TabListProps<T>): JSX.Element {
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);

  const activeIndex = tabs.findIndex(([id]) => id === value);
  const activeText = tabs[activeIndex]?.[1];
  // Another tab selected from further down the page (a link to another section): the page comes back to the
  // strip. Not as the page opens: a strip under the fold (Connect, on a phone) hid the page's title.
  const shownIndex = useRef(activeIndex);
  useEffect(() => {
    const active = buttons.current[activeIndex];
    if (shownIndex.current !== activeIndex && active && typeof active.scrollIntoView === "function") {
      active.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
    shownIndex.current = activeIndex;
  }, [activeIndex]);
  // A strip that scrolls sideways (4+ tabs on a 712px tablet): the selected tab is always in view, again
  // when its label grows ("Sync" -> "Sync •" once it holds a draft): it would end past the edge.
  // The strip alone, sideways: the operator is editing further down, and the page must not move. Inside
  // its border, with room for the tab's focus ring, which the strip cuts off too.
  useEffect(() => {
    const active = buttons.current[activeIndex];
    const strip = active?.parentElement;
    if (!active || !strip || typeof active.getBoundingClientRect !== "function") {
      return;
    }
    const tab = active.getBoundingClientRect();
    const left = strip.getBoundingClientRect().left + strip.clientLeft + RING_PX;
    const right = left + strip.clientWidth - 2 * RING_PX;
    if (tab.right > right) {
      strip.scrollLeft += tab.right - right;
    } else if (tab.left < left) {
      strip.scrollLeft -= left - tab.left;
    }
  }, [activeIndex, activeText]);

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    // From the focused tab, not `value`: two quick presses must not both start from a selection
    // that hasn't re-rendered yet.
    const focused = buttons.current.indexOf(event.target as HTMLButtonElement);
    const current = focused >= 0 ? focused : tabs.findIndex(([id]) => id === value);
    const last = tabs.length - 1;
    const next =
      event.key === "ArrowRight" ? (current + 1) % tabs.length
      : event.key === "ArrowLeft" ? (current - 1 + tabs.length) % tabs.length
      : event.key === "Home" ? 0
      : event.key === "End" ? last
      : -1;
    if (next < 0) {
      return;
    }
    event.preventDefault();
    const target = tabs[next];
    if (!target) {
      return;
    }
    onChange(target[0]);
    buttons.current[next]?.focus();
  }

  return (
    <div className={className} role="tablist" aria-label={label} onKeyDown={onKeyDown}>
      {tabs.map(([id, text, spoken], i) => (
        <button
          key={id}
          ref={(el) => {
            buttons.current[i] = el;
          }}
          type="button"
          role="tab"
          id={idBase ? `${idBase}-tab-${id}` : undefined}
          aria-controls={idBase && id === value ? `${idBase}-panel` : undefined}
          aria-selected={id === value}
          aria-label={spoken}
          tabIndex={id === value ? 0 : -1}
          className={id === value ? "tabs__button tabs__button--active" : "tabs__button"}
          onClick={() => onChange(id)}
        >
          {text}
        </button>
      ))}
    </div>
  );
}
