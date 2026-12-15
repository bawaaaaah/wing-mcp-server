// `npm run dev`'s server half: `tsx watch src/index.ts` with NODE_ENV=development, on every platform
// (a `NODE_ENV=development tsx ...` prefix is POSIX shell only: cmd.exe and PowerShell refuse it).
// Extra arguments are passed on to tsx watch. Exits with tsx's code (128+n when it dies of signal n).
// tsx runs in its own process group (POSIX), so the terminal's Ctrl+C reaches this wrapper only, which
// relays the first stop signal (SIGINT, SIGTERM from concurrently -k, SIGHUP) to tsx exactly once:
// tsx force-kills the server on a second signal, which would skip its graceful stop (saveOffAtStop,
// bridge.close). Later signals are ignored; tsx's group is SIGKILLed only after KILL_GRACE_MS.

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

/** The signals that stop the server, and the one tsx is sent for each (tsx handles SIGINT and SIGTERM only). */
export const STOP_SIGNALS = Object.freeze({ SIGINT: "SIGINT", SIGTERM: "SIGTERM", SIGHUP: "SIGTERM" });

/** How long tsx (and the server's own shutdown) is given after the relayed signal before its group is SIGKILLed. */
export const KILL_GRACE_MS = 10_000;

/**
 * How tsx is spawned on `platform`. POSIX: in its own process group (detached), so the terminal's
 * Ctrl+C does not reach it besides the relay; its stdin is then a pipe fed from this wrapper's (a
 * background group reading the terminal would be stopped by SIGTTIN; tsx reruns on Return).
 * Windows: detached would open a new console; tsx stays on the terminal, which signals it itself.
 */
export function spawnOptions(platform = process.platform) {
  const detached = platform !== "win32";
  return { detached, stdio: [detached ? "pipe" : "inherit", "inherit", "inherit"] };
}

/**
 * This wrapper's handler for the STOP_SIGNALS, for `child` (tsx). The first one is relayed to tsx
 * (unless tsx got it from the terminal itself: `childGotTerminalSignals`), and `forceKill` is armed
 * for KILL_GRACE_MS later if tsx is still running then. Later signals are not relayed: tsx would
 * SIGKILL the server at once; `notice` tells the operator to wait.
 */
export function stopHandler(
  child,
  {
    childGotTerminalSignals,
    graceMs = KILL_GRACE_MS,
    schedule = (run, ms) => setTimeout(run, ms).unref(),
    forceKill = () => child.kill("SIGKILL"),
    notice = (text) => console.error(text),
  },
) {
  const running = () => child.exitCode === null && child.signalCode === null;
  let stopping = false;
  let noticed = false;
  return (signal) => {
    if (stopping) {
      if (noticed) return;
      noticed = true;
      notice(`dev-server: the server is stopping; it is forced to stop ${Math.round(graceMs / 1000)} s after the first signal.`);
      return;
    }
    stopping = true;
    if (!running()) return;
    if (!childGotTerminalSignals) child.kill(STOP_SIGNALS[signal] ?? "SIGTERM");
    schedule(() => {
      if (running()) forceKill();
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
  const options = spawnOptions();
  const child = spawn(command, args, { ...options, env: devEnv() });
  if (child.stdin) {
    process.stdin.pipe(child.stdin);
    child.stdin.on("error", () => {}); // tsx gone: its stdin closed under the pipe
  }
  const stop = stopHandler(child, {
    childGotTerminalSignals: !options.detached && process.stdin.isTTY === true,
    // The whole group: the server tsx runs, not tsx alone.
    forceKill: () => {
      try {
        if (options.detached && child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        // already gone
      }
    },
  });
  for (const signal of Object.keys(STOP_SIGNALS)) process.on(signal, stop);
  child.on("error", (err) => {
    console.error(`dev-server: could not start tsx: ${err.message}`);
    process.exit(1);
  });
  child.on("exit", (code, signal) => process.exit(exitCode(code, signal)));
}
