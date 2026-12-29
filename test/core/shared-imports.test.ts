// Where "#shared/*" leads: the sources for src/, the built files for dist/, whatever folder the server is
// started from. It led to dist/shared for both, tsx redirecting it through the tsconfig.json of the
// current folder: `tsx src/cli.ts` run from another folder loaded a dist/ of some earlier build, or
// failed (ERR_MODULE_NOT_FOUND) without one.

import { expect } from "chai";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PROBE = `console.log(import.meta.resolve("#shared/console-host.js"));\n`;

describe("#shared/* (package.json imports)", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wing-shared-imports-")));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** What a module at `file` of a package laid out as this one (sources, and a build) resolves it to. */
  async function resolvedFrom(file: string): Promise<string> {
    fs.mkdirSync(path.join(dir, "dist"), { recursive: true });
    fs.copyFileSync(path.join(root, "package.json"), path.join(dir, "package.json"));
    fs.copyFileSync(path.join(root, "shared/dist-package.json"), path.join(dir, "dist/package.json"));
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), PROBE);
    const { stdout } = await execFileAsync(process.execPath, [path.join(dir, file)], { cwd: os.tmpdir() });
    return stdout.trim();
  }

  it("from src/: the sources, never a dist/ built earlier; from dist/: what was built with it", async () => {
    expect(await resolvedFrom("src/plugins/wing/probe.mjs")).to.equal(pathToFileURL(path.join(dir, "shared/console-host.ts")).href);
    expect(await resolvedFrom("dist/plugins/wing/probe.mjs")).to.equal(pathToFileURL(path.join(dir, "dist/shared/console-host.js")).href);
  });

  it("the build puts dist/package.json in place, and the tarball carries it with dist/", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as { scripts: Record<string, string>; files: string[] };
    expect(pkg.scripts.build).to.include("shared/dist-package.json").and.include("dist/package.json");
    expect(pkg.files).to.include("dist/");
  });

  it("the CLI's sources run from a folder outside the repository, told nothing of its tsconfig.json", async () => {
    const { stdout } = await execFileAsync(
      process.execPath,
      ["--import", pathToFileURL(path.join(root, "node_modules/tsx/dist/loader.mjs")).href, path.join(root, "src/cli.ts"), "--print-token", "--config", path.join(dir, "config.json")],
      { cwd: dir, env: { PATH: process.env.PATH ?? "" } },
    );
    expect(stdout).to.match(/^[A-Za-z0-9_-]{32}\n$/);
  });
});
