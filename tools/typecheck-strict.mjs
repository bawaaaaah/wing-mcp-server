#!/usr/bin/env node
// `npm run typecheck:strict`: compiles tsconfig.strict.json and fails only on errors in the files
// it lists. tsc also checks everything those files import, which is not clean under the stricter
// flags yet; those errors are counted, not fatal.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const configPath = path.join(repoRoot, "tsconfig.strict.json");
// The file is JSON with comments: strip whole-line // comments before parsing.
const config = JSON.parse(
  fs
    .readFileSync(configPath, "utf8")
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"))
    .join("\n"),
);
const checked = new Set(config.include.map((file) => path.normalize(file)));

const tsc = path.join(repoRoot, "node_modules", ".bin", process.platform === "win32" ? "tsc.cmd" : "tsc");
const result = spawnSync(tsc, ["--noEmit", "--pretty", "false", "-p", configPath], {
  cwd: repoRoot,
  encoding: "utf8",
  shell: process.platform === "win32",
});
if (result.error) {
  console.error(result.error);
  process.exit(1);
}

const errorLine = /^(.+?)\(\d+,\d+\): error TS\d+:/;
const ours = [];
let others = 0;
for (const line of `${result.stdout}${result.stderr}`.split("\n")) {
  const match = errorLine.exec(line);
  if (!match) continue;
  if (checked.has(path.normalize(match[1]))) ours.push(line);
  else others += 1;
}
if (ours.length > 0) {
  console.error(ours.join("\n"));
  console.error(`typecheck:strict: ${ours.length} error(s) in the files tsconfig.strict.json lists.`);
  process.exit(1);
}
console.log(`typecheck:strict: ${checked.size} file(s) clean (${others} error(s) in files they import, not checked).`);
