// Two consoles on the bridge ("tables"), as the Bridge tab names them. No DOM and no import of the
// API layer, so unit tests (and the server's typecheck) load it alone; the shapes are the parts of
// BridgeStatus (api/queries.ts) it reads.

export type Table = "A" | "B";

interface TableSide {
  configured: boolean;
  host: string;
}

/** "Table A · 192.168.1.20" — the console a device is served by, named for the operator. */
export function tableLabel(status: { consoles?: Record<Table, TableSide> }, id: Table): string {
  const side = status.consoles?.[id];
  if (!side) return `Table ${id}`;
  if (!side.configured) return id === "B" ? "Table B · not set (Sync tab, second console)" : "Table A · no console host";
  return `Table ${id} · ${side.host}`;
}

/** Whether two tables are in play: console B is configured, or something is routed to it. */
export function twoTables(status: { consoles?: Record<Table, TableSide>; defaultConsole?: Table; profiles: readonly { console?: Table }[] }): boolean {
  if (!status.consoles) return false;
  return status.consoles.B.configured || status.defaultConsole === "B" || status.profiles.some((p) => p.console === "B");
}
