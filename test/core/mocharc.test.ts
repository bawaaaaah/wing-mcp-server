// The test setup lives in .mocharc.cjs, so every way of running mocha loads it: `npm test`, an IDE's
// runner, `npx mocha test/some.test.ts`. Before, only package.json's script passed the --require
// flags: a file run on its own judged "this machine" by the developer's own interfaces, and an
// unhandled error did not fail it.

import { expect } from "chai";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { syncPeerHostClash, WingSyncConfigSchema } from "../../src/plugins/wing/wing-config.js";

const root = path.resolve(import.meta.dirname, "..", "..");

describe("mocha's settings", () => {
  it("load both setup files and tsx from .mocharc.cjs, not from npm test's flags alone", () => {
    const rc = createRequire(import.meta.url)(path.join(root, ".mocharc.cjs")) as { require?: string[]; "node-option"?: string[] };
    const slashes = (file: string) => file.split(path.sep).join("/");
    expect(rc.require).to.deep.equal([slashes(path.join(root, "test/setup/no-unhandled-errors.ts")), slashes(path.join(root, "test/setup/machine-identity.ts"))]);
    expect(rc["node-option"]).to.include("import=tsx");
    for (const file of rc.require ?? []) expect(path.isAbsolute(file) && fs.existsSync(file), file).to.equal(true);
    // Said once: the script does not repeat them.
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as { scripts: Record<string, string> };
    expect(pkg.scripts.test).to.not.match(/--require|--import/);
  });

  it("this run has the test machine identity (machine-identity.ts loaded)", () => {
    const peer = WingSyncConfigSchema.parse({ enabled: true, peerHost: "wing-test-machine.invalid", peerOscPort: 2223 });
    expect(syncPeerHostClash("127.0.0.1", peer, 2223)).to.match(/must differ/);
  });

  // Before, `npx mocha` with no file named looked for ./test/*.{js,cjs,mjs} (none), and a run from a
  // subfolder found neither the setup files nor the tests.
  describe("which tests a run takes", function () {
    this.timeout(60000);
    const count = (cwd: string, ...args: string[]): number => {
      const out = execFileSync(process.execPath, [path.join(root, "node_modules", "mocha", "bin", "mocha.js"), "--dry-run", "--reporter", "json", ...args], { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
      return (JSON.parse(out) as { stats: { tests: number } }).stats.tests;
    };
    // In a hook, not the describe's body: a dry run still calls describe bodies (it would spawn itself).
    let fromScript = 0;
    before(() => {
      fromScript = count(root, "test/**/*.test.ts");
    });

    it("no file named: the whole suite, from the root or a subfolder, as npm test runs it", () => {
      expect(fromScript).to.be.above(1000);
      expect(count(root)).to.equal(fromScript);
      expect(count(path.join(root, "test", "core"))).to.equal(fromScript);
    });

    it("a file named, or a --grep's value: that file alone, not the suite added to it", () => {
      expect(count(root, "test/core/mocharc.test.ts")).to.equal(4);
      expect(count(root, "--grep", "which tests a run takes", "test/core/mocharc.test.ts")).to.equal(2);
    });
  });
});
