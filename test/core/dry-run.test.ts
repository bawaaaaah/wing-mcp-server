import { expect } from "chai";
import express, { type Request, type Response } from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { jsonBody, namesDryRun, refuseDryRunBesideBody } from "../../src/core/dry-run.js";

describe("namesDryRun: how a client spells a dry run", () => {
  for (const key of ["dryRun", "dryrun", "dry_run", "dry-run", "DRY RUN", "dryRun ", "dryRun[]", "dryRun[0]", "_dryRun", "isDryRun", "x-dry-run", "dryRunOnly", "DRYRUN", "DRYRun", "dRyRuN", "isdryrun", "dry.run", "[dryRun]", "a[dryRun]", "opts[dryRun]", "a[b][dry_run]", "a[dryRun][0]", "[0]dryRun", "opts.dryRun", "value[dryRun]", "\uff44\uff52\uff59\uff32\uff55\uff4e", "dry\u0301Run", "dr\u00fdRun", "dryruns", "dry_runs", "dryRuns", "usedryrun", "useDryRun", "nodryrun", "no_dry_run", "withdryrun", "dryrunenabled", "dryRunEnabled"]) {
    it(`${JSON.stringify(key)}: one`, () => expect(namesDryRun(key)).to.equal(true));
  }
  // The last: a Cyrillic letter that looks like one of its own, the known limit.
  for (const key of ["drywall", "dry", "run", "wetRun", "enabled", "", "laundryRunner", "laundryRun", "laundryruns", "foundryRun", "foundry_run", "foundryrunenabled", "dryRunner", "dryrunner", "dryRunning", "mydryrun", "laundry[run]", "a[laundryRunner]", "dr\u0443Run"]) {
    it(`${JSON.stringify(key)}: none`, () => expect(namesDryRun(key)).to.equal(false));
  }
});

describe("a write route that takes no dry run", () => {
  it("refuses one in brackets or beside them, in the query or the body, named by a query value or a header; a longer word holding its letters is a key like any other", async () => {
    const app = express();
    app.use(refuseDryRunBesideBody);
    app.post("/", jsonBody(), (req: Request, res: Response) => {
      res.json(req.body);
    });
    const server = app.listen(0, "127.0.0.1");
    try {
      await new Promise((resolve) => server.once("listening", resolve));
      const post = async (query: string, body: object, headers: Record<string, string> = {}): Promise<{ status: number; body: unknown }> => {
        const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/${query}`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
        return { status: res.status, body: await res.json() };
      };
      for (const key of ["a[dryRun]", "[dryRun]", "[0]dryRun", "opts[dryRun]"]) {
        expect((await post(`?${key}=1`, {})).status, `?${key}`).to.equal(400);
        expect((await post("", { enabled: false, [key]: true })).body, key).to.deep.equal({ error: `${key}: this route takes no dry run, and nothing was changed.` });
      }
      for (const query of ["?mode=dryRun", "?mode=live&mode=dry-run"]) {
        expect((await post(query, {})).status, query).to.equal(400);
      }
      for (const [name, value] of [["X-Dry-Run", "true"], ["Dry-Run", "1"], ["dryrun", "false"], ["X-DryRun", ""], ["Prefer", "dry-run"], ["Prefer", "handling=strict, dryRun=true"]] as const) {
        expect(await post("", {}, { [name]: value }), `${name}: ${value}`).to.deep.equal({
          status: 400,
          body: { error: "dryRun: not taken in a header, and nothing was changed. Where a route takes it, send dryRun: true in the JSON body." },
        });
      }
      const twice = await new Promise<number | undefined>((resolve, reject) => {
        const { port } = server.address() as AddressInfo;
        http.request({ host: "127.0.0.1", port, method: "POST", headers: { Prefer: ["return=minimal", "dry-run"] } }, (res) => resolve(res.resume().statusCode)).on("error", reject).end();
      });
      expect(twice, "Prefer given twice").to.equal(400);
      expect((await post("?confirm=1&mode=laundryRunner", {}, { Prefer: "return=minimal", "X-Laundry-Runner": "1" })).status).to.equal(200);
      const read = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, { headers: { "X-Dry-Run": "1" } });
      expect(read.status, "a read changes nothing: no such route here, not refused").to.equal(404);
      expect(await post("?laundryRunner=1", { laundryRunner: true })).to.deep.equal({ status: 200, body: { laundryRunner: true } });
    } finally {
      server.close();
    }
  });
});
