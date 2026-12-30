// `npm start`'s check of dist/ (scripts/check-dist.mjs): a dist/ left by an earlier version after a
// `git pull` failed with node's ERR_MODULE_NOT_FOUND on shared/*.js, which says nothing of a build.

import { expect } from "chai";
import { execFileSync, spawnSync } from "node:child_process";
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
  function check(env: NodeJS.ProcessEnv = {}): { status: number | null; said: string } {
    const { status, stderr } = spawnSync(process.execPath, [path.join(dir, "scripts/check-dist.mjs")], { cwd: os.tmpdir(), encoding: "utf8", env: { ...process.env, MCP_DASHBOARD_DIST: "", ...env } });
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
    write("web/dist/index.html", "", 200);
    expect(check()).to.deep.equal({ status: 0, said: "" });
    write("shared/console-host.ts", "", 300);
    expect(check()).to.include({ status: 0 }).and.have.property("said").match(/^check-dist: The build is older than the sources \(dist\/index\.js, web\/dist\/index\.html\): run "npm run build"/);
  });

  it("the server built without the dashboard: a warning, unless it is served from elsewhere, and it starts", () => {
    write("dist/index.js", "", 200);
    write("dist/package.json", "{}", 200);
    expect(check()).to.include({ status: 0 }).and.have.property("said").match(/^check-dist: The dashboard is not built \(web\/dist\/index\.html missing\).*npm run build/);
    const elsewhere = path.join(dir, "srv");
    // The folder missing, then there without the page (its parent, one of another program).
    for (const make of [() => undefined, () => write("srv/dashboard/index.html", "", 200)]) {
      make();
      expect(check({ MCP_DASHBOARD_DIST: elsewhere })).to.include({ status: 0 }).and.have.property("said").match(/^check-dist: The dashboard is not in the folder MCP_DASHBOARD_DIST names \(.*srv: no index\.html\)/);
    }
    expect(check({ MCP_DASHBOARD_DIST: path.join(elsewhere, "dashboard") })).to.deep.equal({ status: 0, said: "" });
    // Older than the sources as well: both are said.
    write("src/plugins/wing.ts", "", 300);
    expect(check().said).to.match(/dashboard is not built.*older than the sources \(dist\/index\.js\)/);
  });

  it("npm start runs it first, wherever it is installed: shipped with what it imports, in the npm package and the Docker image", function () {
    this.timeout(60000);
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as { scripts: Record<string, string> };
    expect(pkg.scripts).to.include({ prestart: "node scripts/check-dist.mjs", start: "node dist/index.js" });
    const [script, imported] = ["scripts/check-dist.mjs", "scripts/dev-server.mjs"];
    const imports = [...fs.readFileSync(path.join(root, script!), "utf8").matchAll(/from "(\.[^"]+)"/g)].map((m) => path.posix.join("scripts", m[1]!));
    expect(imports, "what it imports").to.deep.equal([imported]);
    expect(fs.readFileSync(path.join(root, imported!), "utf8"), "which imports nothing more of ours").to.not.match(/from "\./);
    const [pack] = JSON.parse(execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: root, encoding: "utf8" })) as { files: { path: string }[] }[];
    expect(pack!.files.map((file) => file.path)).to.include.members([script, imported]);
    const dockerfile = fs.readFileSync(path.join(root, "Dockerfile"), "utf8");
    expect(dockerfile.slice(dockerfile.lastIndexOf("\nFROM "))).to.match(/^COPY scripts\/check-dist\.mjs scripts\/dev-server\.mjs \.\/scripts\/$/m);
    // Let back into the build context, after the line that leaves `scripts` out (the last match wins).
    const ignored = fs.readFileSync(path.join(root, ".dockerignore"), "utf8").split("\n");
    for (const file of [script, imported]) {
      expect(ignored.indexOf(`!${file}`), file).to.be.greaterThan(ignored.indexOf("scripts"));
    }
  });
});
