#!/usr/bin/env node
// `npm run typecheck:strict`: compiles tsconfig.strict.json and fails only on errors in the files
// it lists. tsc also checks everything those files import, which is not clean under the stricter
// flags yet; those errors are counted, not fatal.
//
// Fatal as well (never a false green): a listed file that does not exist, a problem in the config
// itself (an error with no source file, or in the tsconfig), a syntax error (TS1xxx) anywhere, tsc
// killed by a signal, and a non-zero tsc exit with no error line we recognise.
//
// Usage: node tools/typecheck-strict.mjs [path/to/tsconfig.strict.json]

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const configPath = path.resolve(process.argv[2] ?? path.join(repoRoot, "tsconfig.strict.json"));
const configDir = path.dirname(configPath);
// The file is JSON with comments: strip whole-line // comments before parsing.
const config = JSON.parse(
  fs
    .readFileSync(configPath, "utf8")
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"))
    .join("\n"),
);
const listed = config.include.map((file) => path.resolve(configDir, file));
const missing = listed.filter((file) => !fs.existsSync(file));
if (missing.length > 0) {
  console.error(`typecheck:strict: listed file(s) not found (renamed or deleted?): ${missing.join(", ")}`);
  process.exit(1);
}
const checked = new Set(listed);

// TYPECHECK_STRICT_TSC replaces the compiler (the tests use it to simulate a killed or silent tsc).
const tsc = process.env.TYPECHECK_STRICT_TSC ?? path.join(repoRoot, "node_modules", ".bin", process.platform === "win32" ? "tsc.cmd" : "tsc");
const result = spawnSync(tsc, ["--noEmit", "--pretty", "false", "-p", configPath], {
  cwd: repoRoot,
  encoding: "utf8",
  shell: process.platform === "win32",
});
if (result.error) {
  console.error(result.error);
  process.exit(1);
}
if (result.status === null) {
  console.error(`typecheck:strict: tsc did not finish (killed by ${result.signal ?? "a signal"}).`);
  process.exit(1);
}

const errorLine = /^(.+?)\(\d+,\d+\): error (TS\d+):/;
const anyError = /\berror TS\d+:/;
const ours = [];
const fatal = [];
let others = 0;
for (const line of `${result.stdout}${result.stderr}`.split("\n")) {
  if (!anyError.test(line)) continue;
  const match = errorLine.exec(line);
  if (!match) {
    fatal.push(line); // no source file: a config or command-line problem
    continue;
  }
  const file = path.resolve(repoRoot, match[1]);
  if (file === configPath || /^TS1\d{3}$/.test(match[2])) fatal.push(line);
  else if (checked.has(file)) ours.push(line);
  else others += 1;
}
if (fatal.length > 0) {
  console.error(fatal.join("\n"));
  console.error(`typecheck:strict: ${fatal.length} configuration or syntax error(s).`);
  process.exit(1);
}
if (ours.length > 0) {
  console.error(ours.join("\n"));
  console.error(`typecheck:strict: ${ours.length} error(s) in the files tsconfig.strict.json lists.`);
  process.exit(1);
}
if (result.status !== 0 && others === 0) {
  console.error(`${result.stdout}${result.stderr}`);
  console.error(`typecheck:strict: tsc exited with ${result.status} but reported no error we recognise.`);
  process.exit(1);
}
console.log(`typecheck:strict: ${checked.size} file(s) clean (${others} error(s) in files they import, not checked).`);
