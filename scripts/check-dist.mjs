// `npm start`'s first step: dist/ is what `npm run build` made of these sources. After a `git pull`
// without a build, a dist/ of an earlier version may not even load: without its own package.json, its
// "#shared/*" imports lead to the sources (the root's `imports`) and node says ERR_MODULE_NOT_FOUND on
// a file nobody knows. That is refused here, in words. One that is only older than the sources runs,
// with a warning (a branch checked out and back dates the files as well), as does a server without its
// dashboard: not built, or not in the folder MCP_DASHBOARD_DIST names. Shipped with what it imports (package.json's `files`, the Docker image):
// `npm start` runs there too, without sources to compare with.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isMainModule } from "./dev-server.mjs";

/** What a build leaves, each file the last of its step: without one of them the server does not start. */
const BUILT = ["dist/index.js", "dist/package.json"];
/** The dashboard's page, unless the environment has the server take it from elsewhere (MCP_DASHBOARD_DIST). */
const DASHBOARD = "web/dist/index.html";
/** What a build reads, and the file it writes from it. */
const STEPS = [
  { sources: ["src", "shared"], built: "dist/index.js" },
  { sources: ["web/src", "shared"], built: DASHBOARD },
];

const mtime = (file) => fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? null;

/** The latest change to a file under `dir`, 0 when there is none. */
function latestIn(dir) {
  if (!fs.existsSync(dir)) {
    return 0;
  }
  const files = fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
  return files.reduce((latest, entry) => Math.max(latest, mtime(path.join(entry.parentPath, entry.name)) ?? 0), 0);
}

/** What is wrong with `root`'s build: `error`, it cannot be started; `warning`, it is older than the sources or has no dashboard. */
export function distProblem(root, env = process.env) {
  const missing = BUILT.filter((file) => mtime(path.join(root, file)) === null);
  if (missing.length > 0) {
    return { error: `The server is not built, or was built by an earlier version (${missing.join(", ")} missing): run "npm run build", then start it again.` };
  }
  const warnings = [];
  const elsewhere = env.MCP_DASHBOARD_DIST;
  if (elsewhere) {
    // Relative to where the server is started, as the server reads it.
    if (mtime(path.resolve(elsewhere, "index.html")) === null) {
      warnings.push(`The dashboard is not in the folder MCP_DASHBOARD_DIST names (${path.resolve(elsewhere)}: no index.html), so the server starts without it: correct it, or leave it unset for the one built here.`);
    }
  } else if (mtime(path.join(root, DASHBOARD)) === null) {
    warnings.push(`The dashboard is not built (${DASHBOARD} missing), so the server starts without it: run "npm run build" to have it.`);
  }
  const older = STEPS.filter(({ sources, built }) => {
    const at = mtime(path.join(root, built));
    return at !== null && sources.some((dir) => latestIn(path.join(root, dir)) > at);
  });
  if (older.length > 0) {
    warnings.push(`The build is older than the sources (${older.map((step) => step.built).join(", ")}): run "npm run build" to start what is in this folder now.`);
  }
  return warnings.length > 0 ? { warning: warnings.join(" ") } : {};
}

if (isMainModule(import.meta.url, process.argv[1])) {
  const { error, warning } = distProblem(path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."));
  if (error ?? warning) {
    console.error(`check-dist: ${error ?? warning}`);
  }
  process.exitCode = error ? 1 : 0;
}
