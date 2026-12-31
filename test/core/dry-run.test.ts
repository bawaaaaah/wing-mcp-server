import { expect } from "chai";
import { namesDryRun } from "../../src/core/dry-run.js";

describe("namesDryRun: how a client spells a dry run", () => {
  for (const key of ["dryRun", "dryrun", "dry_run", "dry-run", "DRY RUN", "dryRun ", "dryRun[]", "dryRun[0]", "_dryRun", "isDryRun", "x-dry-run", "dryRunOnly", "\uff44\uff52\uff59\uff32\uff55\uff4e", "dry\u0301Run", "dr\u00fdRun"]) {
    it(`${JSON.stringify(key)}: one`, () => expect(namesDryRun(key)).to.equal(true));
  }
  // The last: a Cyrillic letter that looks like one of its own, the known limit.
  for (const key of ["drywall", "dry", "run", "wetRun", "enabled", "", "value[dryRun]", "dr\u0443Run"]) {
    it(`${JSON.stringify(key)}: none`, () => expect(namesDryRun(key)).to.equal(false));
  }
});
