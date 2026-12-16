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
    for (const file of rc.require ?? []) {
      expect(path.isAbsolute(file) && fs.existsSync(file), file).to.equal(true);
    }
    // Said once: the script does not repeat them.
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as { scripts: Record<string, string> };
    expect(pkg.scripts.test).to.not.match(/--require|--import/);
  });

  it("this run has the test machine identity (machine-identity.ts loaded)", () => {
    const peer = WingSyncConfigSchema.parse({ enabled: true, peerHost: "wing-test-machine.invalid", peerOscPort: 2223 });
    expect(syncPeerHostClash("127.0.0.1", peer, 2223)).to.match(/must differ/);
  });

  // Review of e919178..5d5afe7: .mocharc.cjs required mocha's internal run-option-metadata.cjs
  // (not part of its API): a mocha that moves it would fail every run before any test.
  describe("without mocha's internal list of options", () => {
    const named = createRequire(import.meta.url)(path.join(root, "test", "setup", "files-named.cjs")) as {
      filesNamed: (argv: string[], valued?: Set<string>) => boolean;
      valuedOptions: (load?: () => unknown) => Set<string>;
      FALLBACK_VALUED: readonly string[];
    };

    it("falls back on a copy of it, which matches mocha's own", () => {
      const fallback = named.valuedOptions(() => {
        throw new Error("Cannot find module 'mocha/lib/cli/run-option-metadata.cjs'");
      });
      expect([...fallback]).to.have.members([...named.FALLBACK_VALUED]);
      expect([...named.valuedOptions(() => ({ types: {} }))]).to.have.members([...named.FALLBACK_VALUED]);
      expect([...named.valuedOptions()]).to.have.members([...named.FALLBACK_VALUED]);
      expect(named.filesNamed(["--grep", "x"], fallback)).to.equal(false);
      expect(named.filesNamed(["-g", "x", "--reporter", "json"], fallback)).to.equal(false);
      expect(named.filesNamed(["--grep", "x", "test/a.test.ts"], fallback)).to.equal(true);
      expect(named.filesNamed(["--spec=test/a.test.ts"], fallback)).to.equal(true);
    });

    it(".mocharc.cjs still loads, the whole suite given when no file is named", () => {
      const preload = path.join(root, "test", "core", "fixtures", "hide-mocha-metadata.cjs");
      const out = execFileSync(
        process.execPath,
        [
          "--require",
          preload,
          "-e",
          `process.argv = [process.argv[0], "mocha", "--grep", "x"]; const rc = require(${JSON.stringify(path.join(root, ".mocharc.cjs"))}); console.log(JSON.stringify(rc.spec ?? null))`,
        ],
        { cwd: root, encoding: "utf8" },
      );
      expect(JSON.parse(out.trim())).to.deep.equal([path.join(root, "test", "**", "*.test.ts").split(path.sep).join("/")]);
    });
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
      // This file's own tests, counted by mocha over the whole suite (its describe's title), not a number
      // written here that goes stale with each test added.
      const mine = count(root, "--grep", "^mocha's settings ");
      expect(mine).to.be.above(0).and.below(fromScript);
      expect(count(root, "test/core/mocharc.test.ts")).to.equal(mine);
      const grepped = count(root, "--grep", "which tests a run takes");
      expect(grepped).to.be.above(0).and.below(mine);
      expect(count(root, "--grep", "which tests a run takes", "test/core/mocharc.test.ts")).to.equal(grepped);
    });
  });
});
