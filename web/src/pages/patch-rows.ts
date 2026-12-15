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
  if (!name) return undefined;
  const host = rows.find((h) => h !== r && h.device.trim() === name);
  return host;
}

/** Rows with every box directly under the one it hangs off (and what hangs off that, in turn), order otherwise kept. */
export function nestedOrder(rows: BoxRow[]): BoxRow[] {
  const out: BoxRow[] = [];
  const seen = new Set<BoxRow>();
  const place = (r: BoxRow): void => {
    if (seen.has(r)) return;
    seen.add(r);
    out.push(r);
    for (const c of rows) if (parentOf(rows, c) === r) place(c);
  };
  for (const r of rows) if (!parentOf(rows, r)) place(r);
  for (const r of rows) place(r); // a loop of links: keep them all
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
  if (removed === undefined) return null;
  const kids = rows.filter((x) => parentOf(rows, x) === removed);
  const next = nestedOrder(rows.filter((x) => x !== removed).map((x) => (kids.includes(x) ? { ...x, via: "" } : x)));
  return { next, removed, index };
}
