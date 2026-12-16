/** The Patch tab's rows (its draft, see patch-draft.ts) and the boxes of the saved map they edit. */

export interface BoxRow {
  /** Stable key of the row: its position changes when rows are moved. */
  id: number;
  group: string;
  first: number;
  last: number;
  device: string;
  model: string;
  /** The box this one is plugged into: a hub (DL8 on a HUB4) or the host of a personal mixer (P16-M). */
  via: string;
  feedFirst: number;
  feedLast: number;
  /** Group the played ports are on; empty = the host's own. */
  feedGroup: string;
  /** The feed was set or changed here: otherwise a mixer keeps the server's default for its host. */
  feedTouched: boolean;
  /** DL16 / S16 modes: the XLR outputs follow AES50 ch 1-8 (0), 9-16 (8) or 17-24 (16); splitter = the Ultranet carries the box's own inputs. */
  outOffset: 0 | 8 | 16;
  splitter: boolean;
  /** On the patch sheet (false = kept in the map, but no page for it). */
  inPdf: boolean;
  /** The box as it was saved: fields this editor does not show (localPorts...) are kept as they were. */
  orig?: WireBox;
}

export interface WireBox {
  range: [number, number];
  device: string;
  model?: string;
  localPorts?: [number, number];
  via?: string;
  hub?: string;
  outOffset?: 0 | 8 | 16;
  splitter?: boolean;
  pdf?: boolean;
  feed?: { group?: string; range: [number, number] };
}

/** The box a row hangs under (its hub, or the host of a personal mixer), when that box is in the list. */
export function parentOf(rows: BoxRow[], r: BoxRow): BoxRow | undefined {
  const name = r.via.trim();
  if (!name) {
    return undefined;
  }
  const host = rows.find((h) => h !== r && h.device.trim() === name);
  return host;
}

/** Rows with every box directly under the one it hangs off (and what hangs off that, in turn), order otherwise kept. */
export function nestedOrder(rows: BoxRow[]): BoxRow[] {
  const out: BoxRow[] = [];
  const seen = new Set<BoxRow>();
  const place = (r: BoxRow): void => {
    if (seen.has(r)) {
      return;
    }
    seen.add(r);
    out.push(r);
    for (const c of rows) {
      if (parentOf(rows, c) === r) {
        place(c);
      }
    }
  };
  for (const r of rows) {
    if (!parentOf(rows, r)) {
      place(r);
    }
  }
  for (const r of rows) {
    place(r); // a loop of links: keep them all
  }
  return out;
}

/**
 * The rows without the box `id` (what was plugged into it goes back to the console ports: its `via`
 * cleared), from `rows` as they are now: read after the Remove dialog, not before it, so an edit made
 * meanwhile (the catalogue tidying the ranges, the saved map reloaded) is kept. null: that box is gone.
 */
export function withoutBox(rows: BoxRow[], id: number): { next: BoxRow[]; removed: BoxRow; index: number } | null {
  const index = rows.findIndex((x) => x.id === id);
  const removed = rows[index];
  if (removed === undefined) {
    return null;
  }
  const kids = rows.filter((x) => parentOf(rows, x) === removed);
  const next = nestedOrder(rows.filter((x) => x !== removed).map((x) => (kids.includes(x) ? { ...x, via: "" } : x)));
  return { next, removed, index };
}

/**
 * A box's range once its first port is set to `first`: as many channels as before, moved; when they
 * would go past the group's last port (`limit`), the range ends there, its first port as close to the
 * one asked as fits, and `note` says so. (Before, the channels shrank to what was left between the new
 * first port and the old last one: an 8-channel box set to start at 17 became 17-17.)
 */
/** A range of ports as the notes say it: "A 1-8", one port "A 48" (not "A 48-48"). */
export function portRange(group: string, first: number | string, last: number | string): string {
  return String(first) === String(last) ? `${group} ${String(first)}` : `${group} ${String(first)}-${String(last)}`;
}

export function movedFirstPort(r: Pick<BoxRow, "group" | "first" | "last">, first: number, limit: number): { first: number; last: number; note: string | null } {
  const length = Math.min(Math.max(1, r.last - r.first + 1), Math.max(1, limit));
  const asked = Math.max(1, Math.round(first));
  if (asked + length - 1 <= limit) {
    return { first: asked, last: asked + length - 1, note: null };
  }
  const start = Math.max(1, limit - length + 1);
  return {
    first: start,
    last: start + length - 1,
    note: `${length} channel${length === 1 ? "" : "s"} from port ${asked} would go past port ${limit}, the last of ${r.group}: the box starts at ${start} (${portRange(r.group, start, start + length - 1)}).`,
  };
}

/** "the 3 boxes", "these 3 boxes"; one: "the box", "this box"; none: "no box". */
export function boxCount(n: number, determiner: "the" | "these"): string {
  if (n === 0) {
    return "no box";
  }
  if (n === 1) {
    return determiner === "these" ? "this box" : "the box";
  }
  return `${determiner} ${n} boxes`;
}

/** The fields of a row that decide its range (its channels, port group, model, the box it is plugged into). */
export const KEYS_THAT_RESIZE = ["model", "group", "first", "last", "via"] as const satisfies readonly (keyof BoxRow)[];

/**
 * Whether `change` to a row decides its range again (the row is then tidied to its model's size, and
 * the note of a first port moved goes): one of KEYS_THAT_RESIZE, or a rename that changes what the box
 * is (`modelChanged`: with no model typed, its name decides it). The one rule for both.
 */
export function changeResizes(change: Partial<BoxRow>, modelChanged = false): boolean {
  return KEYS_THAT_RESIZE.some((key) => key in change) || ("device" in change && modelChanged);
}

/**
 * The note under a box's row after its first port was moved (movedFirstPort), once the row `id` is
 * changed by `change`: it stays for a change of the name that leaves the box what it is, and for the
 * first-port change that made it (`fromFirstPort`); any change that decides the range again
 * (changeResizes: a rename that makes it another model included, `modelChanged`) makes it stale: gone.
 * A change to another row leaves it.
 */
export function portNoteAfter<N extends { id: number }>(note: N | null, id: number, change: Partial<BoxRow>, fromFirstPort = false, modelChanged = false): N | null {
  if (note === null || note.id !== id || fromFirstPort) {
    return note;
  }
  return changeResizes(change, modelChanged) ? null : note;
}

/**
 * The problems of the boxes' names: none, or one used twice. Read with the name being typed in a row
 * (`typing`, not committed until the field is left) in place of its saved one: "A box has no name"
 * goes as soon as one is typed, and Save boxes is offered then, not only once the field is left.
 */
export function boxNameProblems(rows: readonly BoxRow[], typing: { id: number; text: string } | null = null): { text: string; id: number }[] {
  const nameOf = (r: BoxRow): string => (typing !== null && typing.id === r.id ? typing.text : r.device).trim();
  const counts = new Map<string, number>();
  for (const r of rows) {
    if (nameOf(r)) {
      counts.set(nameOf(r), (counts.get(nameOf(r)) ?? 0) + 1);
    }
  }
  const problems: { text: string; id: number }[] = [];
  for (const r of rows) {
    const name = nameOf(r);
    const n = counts.get(name) ?? 0;
    if (!name) {
      problems.push({ text: "A box has no name: give it one.", id: r.id });
    } else if (n > 1) {
      problems.push({ text: `The name "${name}" is used by ${n} boxes: give each its own name.`, id: r.id });
    }
  }
  return problems;
}
