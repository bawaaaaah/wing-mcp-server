import { expect } from "chai";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const script = path.join(repoRoot, "tools", "typecheck-strict.mjs");

describe("tools/typecheck-strict.mjs", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "typecheck-strict-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const write = (name: string, content: string): string => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, content);
    return file;
  };
  /** Runs the script on a temp tsconfig that extends the repo's and lists `include`. */
  const run = (include: string[], options: Record<string, unknown> = {}): { status: number | null; out: string } => {
    const config = write(
      "tsconfig.strict.json",
      JSON.stringify({ extends: path.join(repoRoot, "tsconfig.json"), compilerOptions: { noUncheckedIndexedAccess: true, typeRoots: [path.join(repoRoot, "node_modules", "@types")], ...options }, include }),
    );
    const result = spawnSync(process.execPath, [script, config], { cwd: repoRoot, encoding: "utf8" });
    return { status: result.status, out: `${result.stdout}${result.stderr}` };
  };

  it("passes on clean listed files", () => {
    const ok = write("ok.ts", "export const a: number = 1;\n");
    const res = run([ok]);
    expect(res.status, res.out).to.equal(0);
  });

  it("fails on an error in a listed file, ignores one in an unlisted file it imports", () => {
    const bad = write("bad.ts", "export const a: number = 'x';\n");
    const res = run([bad]);
    expect(res.status).to.equal(1);
    expect(res.out).to.match(/bad\.ts.*TS2322/);
    write("unlisted.ts", "export const b: number = 'x';\n");
    const importer = write("importer.ts", "import { b } from './unlisted.js';\nexport const c: number = b;\n");
    expect(run([importer]).status).to.equal(0);
  });

  it("fails when a listed file does not exist", () => {
    const ok = write("ok.ts", "export const a = 1;\n");
    const res = run([ok, path.join(dir, "renamed.ts")]);
    expect(res.status).to.equal(1);
    expect(res.out).to.match(/not found/);
  });

  it("fails on a mistyped compiler option in the tsconfig", () => {
    const ok = write("ok.ts", "export const a = 1;\n");
    const res = run([ok], { noUncheckedIndexAccess: true, strict: "yes" });
    expect(res.status).to.equal(1);
    expect(res.out).to.match(/TS5023|TS5024|TS5025|TS5102|TS6046|TS5/);
  });

  it("fails on a syntax error in an unlisted imported file", () => {
    write("broken.ts", "export const = ;\n");
    const importer = write("importer.ts", "import './broken.js';\nexport const c = 1;\n");
    const res = run([importer]);
    expect(res.status).to.equal(1);
    expect(res.out).to.match(/broken\.ts.*TS1\d{3}/);
  });

  const runFakeTsc = (body: string): { status: number | null; out: string } => {
    const ok = write("ok.ts", "export const a = 1;\n");
    const config = write("tsconfig.strict.json", JSON.stringify({ extends: path.join(repoRoot, "tsconfig.json"), include: [ok] }));
    const fake = write("fake-tsc.sh", `#!/bin/sh\n${body}\n`);
    fs.chmodSync(fake, 0o755);
    const result = spawnSync(process.execPath, [script, config], { cwd: repoRoot, encoding: "utf8", env: { ...process.env, TYPECHECK_STRICT_TSC: fake } });
    return { status: result.status, out: `${result.stdout}${result.stderr}` };
  };

  it("fails when tsc is killed", () => {
    expect(runFakeTsc("kill -9 $$").status).to.equal(1);
  });

  it("fails when tsc exits non-zero without any error line, passes when it exits 0", () => {
    expect(runFakeTsc("echo 'something odd'; exit 2").status).to.equal(1);
    expect(runFakeTsc("exit 0").status).to.equal(0);
  });
});
