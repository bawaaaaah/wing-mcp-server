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
