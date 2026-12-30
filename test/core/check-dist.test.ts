// `npm start`'s check of dist/ (scripts/check-dist.mjs): a dist/ left by an earlier version after a
// `git pull` failed with node's ERR_MODULE_NOT_FOUND on shared/*.js, which says nothing of a build.

import { expect } from "chai";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

describe("npm start's check of dist/", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "wing-check-dist-"));
    for (const script of ["check-dist.mjs", "dev-server.mjs"]) {
      write(`scripts/${script}`, fs.readFileSync(path.join(root, "scripts", script), "utf8"), 100);
    }
    write("src/plugins/wing.ts", "", 100);
    write("shared/console-host.ts", "", 100);
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** A file of the checkout, last written at `time` (seconds). */
  function write(file: string, text: string, time: number): void {
    const at = path.join(dir, file);
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.writeFileSync(at, text);
    fs.utimesSync(at, time, time);
  }
  function check(): { status: number | null; said: string } {
    const { status, stderr } = spawnSync(process.execPath, [path.join(dir, "scripts/check-dist.mjs")], { cwd: os.tmpdir(), encoding: "utf8" });
    return { status, said: stderr };
  }

  it("not built, or built before dist/ had its own package.json: refused, saying to run the build", () => {
    expect(check()).to.include({ status: 1 }).and.have.property("said").match(/dist\/index\.js, dist\/package\.json missing\): run "npm run build"/);
    write("dist/index.js", "", 200);
    expect(check()).to.include({ status: 1 }).and.have.property("said").match(/earlier version \(dist\/package\.json missing\): run "npm run build"/);
  });

  it("built from these sources: nothing said; sources newer than the build: a warning, and it starts", () => {
    write("dist/index.js", "", 200);
    write("dist/package.json", "{}", 200);
    expect(check()).to.deep.equal({ status: 0, said: "" });
    write("shared/console-host.ts", "", 300);
    expect(check()).to.include({ status: 0 }).and.have.property("said").match(/^check-dist: The build is older than the sources \(dist\/index\.js\): run "npm run build"/);
  });

  it("npm start runs it first", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as { scripts: Record<string, string> };
    expect(pkg.scripts).to.include({ prestart: "node scripts/check-dist.mjs", start: "node dist/index.js" });
  });
});
