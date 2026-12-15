// `npm run dev`'s server half: `tsx watch src/index.ts` with NODE_ENV=development, on every platform
// (a `NODE_ENV=development tsx ...` prefix is POSIX shell only: cmd.exe and PowerShell refuse it).
// Extra arguments are passed on to tsx watch. Exits with tsx's code (128+n when it dies of signal n).
// Ctrl+C in the terminal reaches tsx directly (same process group): it is not relayed, so tsx sees it
// once. SIGTERM (concurrently -k) is relayed.

import { spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import { fileURLToPath } from "node:url";

/** The environment the server runs in: the caller's, with NODE_ENV=development. */
export function devEnv(env = process.env) {
  return { ...env, NODE_ENV: "development" };
}

/** tsx's command line, run with this very node (no shell, no .cmd shim on Windows). */
export function devCommand(args = process.argv.slice(2)) {
  const cli = createRequire(import.meta.url).resolve("tsx/cli");
  return [process.execPath, [cli, "watch", "src/index.ts", ...args]];
}

/**
 * Whether the module at `moduleUrl` is the script node was started with (`argv1`), through a symlink
 * or a relative path too. import.meta.main would say it, but only from Node 24.2; engines allows 24.0.
 */
export function isMainModule(moduleUrl, argv1) {
  if (argv1 === undefined) return false;
  try {
    return fs.realpathSync(fileURLToPath(moduleUrl)) === fs.realpathSync(argv1);
  } catch {
    return false;
  }
}

/** Signals passed on to tsx. Not SIGINT: the terminal sends Ctrl+C to tsx itself. */
export const RELAYED_SIGNALS = Object.freeze(["SIGTERM"]);

/** This wrapper's exit code for tsx's exit: its code, or 128+n when signal n ended it. */
export function exitCode(code, signal) {
  if (code !== null) return code;
  const number = signal ? os.constants.signals[signal] : undefined;
  return number === undefined ? 1 : 128 + number;
}

if (isMainModule(import.meta.url, process.argv[1])) {
  const [command, args] = devCommand();
  const child = spawn(command, args, { stdio: "inherit", env: devEnv() });
  for (const signal of RELAYED_SIGNALS) process.on(signal, () => child.kill(signal));
  // Ctrl+C: tsx got it too and stops; this wrapper waits for it rather than dying first.
  process.on("SIGINT", () => undefined);
  child.on("error", (err) => {
    console.error(`dev-server: could not start tsx: ${err.message}`);
    process.exit(1);
  });
  child.on("exit", (code, signal) => process.exit(exitCode(code, signal)));
}
