// `npm run dev`'s server half: `tsx watch src/index.ts` with NODE_ENV=development, on every platform
// (a `NODE_ENV=development tsx ...` prefix is POSIX shell only: cmd.exe and PowerShell refuse it).
// Extra arguments are passed on to tsx watch. Exits with tsx's code (128+n when it dies of signal n).
// Ctrl+C in the terminal reaches tsx directly (same process group), so SIGINT is relayed only when tsx
// is still running a moment later, or at once when stdin is not a terminal (concurrently, an IDE,
// `kill -INT` on this wrapper: tsx got nothing). SIGTERM (concurrently -k) is relayed.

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

/** Signals always passed on to tsx. Not SIGINT: the terminal sends Ctrl+C to tsx itself (see sigintHandler). */
export const RELAYED_SIGNALS = Object.freeze(["SIGTERM"]);

/** How long tsx is given to stop on the terminal's own Ctrl+C before SIGINT is relayed to it. */
export const SIGINT_GRACE_MS = 500;

/**
 * This wrapper's SIGINT handler for `child` (tsx). With stdin a terminal, Ctrl+C reached tsx too
 * (same process group): it is relayed only if tsx is still running SIGINT_GRACE_MS later (it did not
 * get it, or ignored it once), so tsx does not see it twice at once. Without a terminal the signal
 * was this wrapper's alone: relayed at once.
 */
export function sigintHandler(child, { stdinIsTTY, graceMs = SIGINT_GRACE_MS, schedule = (run, ms) => setTimeout(run, ms).unref() }) {
  const running = () => child.exitCode === null && child.signalCode === null;
  return () => {
    if (!stdinIsTTY) {
      if (running()) child.kill("SIGINT");
      return;
    }
    schedule(() => {
      if (running()) child.kill("SIGINT");
    }, graceMs);
  };
}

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
  // Ctrl+C: tsx got it too and stops; this wrapper waits for it rather than dying first, and passes
  // it on if tsx did not get it (see sigintHandler).
  process.on("SIGINT", sigintHandler(child, { stdinIsTTY: process.stdin.isTTY === true }));
  child.on("error", (err) => {
    console.error(`dev-server: could not start tsx: ${err.message}`);
    process.exit(1);
  });
  child.on("exit", (code, signal) => process.exit(exitCode(code, signal)));
}
