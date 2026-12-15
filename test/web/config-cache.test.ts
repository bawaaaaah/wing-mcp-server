// The config query's cache after a Config tab Save: the config the server answered with goes in at
// once, and no read the page started earlier (an older copy) can land over it afterwards.

import { expect } from "chai";
import { loadDashboard } from "./render-dashboard.js";

interface QueryClientLike {
  fetchQuery(opts: { queryKey: readonly unknown[]; queryFn: () => Promise<unknown> }): Promise<unknown>;
  setQueryData(key: readonly unknown[], data: unknown): void;
  getQueryData(key: readonly unknown[]): unknown;
}
interface Queries {
  storeSavedConfig: (client: QueryClientLike, id: string, config: unknown) => Promise<void>;
}

async function client(): Promise<QueryClientLike> {
  // By a computed path, as render-dashboard.ts loads it (the dashboard's dependency).
  const { QueryClient } = (await import(["@tanstack", "react-query"].join("/"))) as { QueryClient: new (opts?: object) => QueryClientLike };
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

describe("Config tab: the cache after Save", () => {
  // Before, a GET sent before the save (a refetch on focus, the Sync tab's read) answering after it
  // put the older config back in the cache: the form showed the setting as it was before the save.
  it("a read started before the save cannot overwrite the config it answered with", async () => {
    const { storeSavedConfig } = await loadDashboard<Queries>("api/queries.js");
    const queries = await client();
    const key = ["plugin-config", "wing"];
    queries.setQueryData(key, { schema: {}, config: { bridgeName: "old" } });
    let answer = (_value: unknown): void => undefined;
    const older = queries.fetchQuery({ queryKey: key, queryFn: () => new Promise((resolve) => (answer = resolve)) }).catch(() => undefined);
    await storeSavedConfig(queries, "wing", { bridgeName: "saved" });
    answer({ schema: {}, config: { bridgeName: "old" } });
    await older;
    expect(queries.getQueryData(key)).to.deep.equal({ schema: {}, config: { bridgeName: "saved" } });
  });
});
