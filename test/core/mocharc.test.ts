// The test setup lives in .mocharc.cjs, so every way of running mocha loads it: `npm test`, an IDE's
// runner, `npx mocha test/some.test.ts`. Before, only package.json's script passed the --require
// flags: a file run on its own judged "this machine" by the developer's own interfaces, and an
// unhandled error did not fail it.

import { expect } from "chai";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { syncPeerHostClash, WingSyncConfigSchema } from "../../src/plugins/wing/wing-config.js";

const root = path.resolve(import.meta.dirname, "..", "..");

describe("mocha's settings", () => {
  it("load both setup files and tsx from .mocharc.cjs, not from npm test's flags alone", () => {
    const rc = createRequire(import.meta.url)(path.join(root, ".mocharc.cjs")) as { require?: string[]; "node-option"?: string[] };
    expect(rc.require).to.deep.equal(["test/setup/no-unhandled-errors.ts", "test/setup/machine-identity.ts"]);
    expect(rc["node-option"]).to.include("import=tsx");
    for (const file of rc.require ?? []) expect(fs.existsSync(path.join(root, file)), file).to.equal(true);
    // Said once: the script does not repeat them.
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as { scripts: Record<string, string> };
    expect(pkg.scripts.test).to.not.match(/--require|--import/);
  });

  it("this run has the test machine identity (machine-identity.ts loaded)", () => {
    const peer = WingSyncConfigSchema.parse({ enabled: true, peerHost: "wing-test-machine.invalid", peerOscPort: 2223 });
    expect(syncPeerHostClash("127.0.0.1", peer, 2223)).to.match(/must differ/);
  });
});
