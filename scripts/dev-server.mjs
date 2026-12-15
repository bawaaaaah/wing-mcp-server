// One half of `npm run dev` (scripts/dev.mjs starts both): the server, `tsx watch src/index.ts` with
// NODE_ENV=development on every platform (a `NODE_ENV=development tsx ...` prefix is POSIX shell only:
// cmd.exe and PowerShell refuse it), or with --web the dashboard's Vite dev server. Extra arguments are
// passed on to tsx watch. Exits with the child's code (128+n when it dies of signal n).
//
// The child runs in its own process group (POSIX), so a signal sent to this wrapper's group (the
// terminal's Ctrl+C) reaches this wrapper only, which relays the first stop signal (SIGINT, SIGTERM,
// SIGHUP, SIGQUIT) to the child exactly once: tsx force-kills the server on a second signal, which
// would skip its graceful stop (saveOffAtStop, bridge.close). Later signals are ignored. tsx itself
// SIGKILLs the server 5 s after the signal it relays if the server has not exited by then; this
// wrapper SIGKILLs the child's whole group only after KILL_GRACE_MS, a backstop for a tsx that hangs.
//
// Orphans: started by scripts/dev.mjs (DEV_STDIN_IS_PARENT=1, stdin a pipe from it), the end of that
// pipe means dev.mjs is gone (even SIGKILLed): the child is stopped as for SIGTERM. When this wrapper
// exits by itself (its child ended, an error, a relayed stop), the child's group is SIGKILLed if
// anything of it is still running. Not when the wrapper itself is SIGKILLed: no code runs then, and
// the child, in a group of its own, keeps running (an orphan to stop by hand: `kill -- -<its pid>`).
// dev.mjs never does that; only someone killing the wrapper's own pid with SIGKILL does.
//
// Windows: no process groups (detached opens a new console), so the child stays on the terminal,
// which signals it itself; the stdin-pipe orphan check works only when stdin is a pipe there too.
// Not checked on Windows by the tests.

import { spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** The environment the server runs in: the caller's, with NODE_ENV=development. */
export function devEnv(env = process.env) {
  return { ...env, NODE_ENV: "development" };
}

/** tsx's command line, run with this very node (no shell, no .cmd shim on Windows). */
export function devCommand(args = process.argv.slice(2)) {
  const cli = createRequire(import.meta.url).resolve("tsx/cli");
  return [process.execPath, [cli, "watch", "src/index.ts", ...args]];
}

/** Vite's command line for the dashboard (run in web/), with this very node. */
export function webCommand(args = []) {
  const pkg = createRequire(path.join(root, "web", "package.json")).resolve("vite/package.json");
  return [process.execPath, [path.join(path.dirname(pkg), "bin", "vite.js"), ...args]];
}

/**
 * The command this wrapper runs: `[command, args, cwd]`. `--web` first: Vite in web/, else tsx on the
 * server. `override` (DEV_CHILD_COMMAND, a JSON array: command then arguments) replaces it: the
 * integration test runs a stand-in that logs the signals it gets.
 */
export function childCommand(argv = process.argv.slice(2), override = process.env.DEV_CHILD_COMMAND) {
  const web = argv[0] === "--web";
  const rest = web ? argv.slice(1) : argv;
  if (override) {
    const [command, ...args] = JSON.parse(override);
    return { command, args, cwd: root, web };
  }
  const [command, args] = web ? webCommand(rest) : devCommand(rest);
  return { command, args, cwd: web ? path.join(root, "web") : root, web };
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

/** The signals that stop the child, and the one it is sent for each (tsx handles SIGINT and SIGTERM only). */
export const STOP_SIGNALS = Object.freeze({ SIGINT: "SIGINT", SIGTERM: "SIGTERM", SIGHUP: "SIGTERM", SIGQUIT: "SIGTERM" });

/** tsx's own wait before it SIGKILLs the server it relayed a stop signal to (its watch mode, 5 s). */
export const TSX_FORCE_KILL_MS = 5_000;

/** How long the child is given after the relayed signal before its group is SIGKILLed: a backstop beyond tsx's own 5 s. */
export const KILL_GRACE_MS = 10_000;

/**
 * How the child is spawned on `platform`. POSIX: in its own process group (detached), so the terminal's
 * Ctrl+C does not reach it besides the relay; its stdin is then a pipe fed from this wrapper's (a
 * background group reading the terminal would be stopped by SIGTTIN; tsx reruns on Return).
 * Windows: detached would open a new console; the child stays on the terminal, which signals it itself.
 */
export function spawnOptions(platform = process.platform) {
  const detached = platform !== "win32";
  return { detached, stdio: [detached ? "pipe" : "inherit", "inherit", "inherit"] };
}

/**
 * This wrapper's handler for the STOP_SIGNALS, for `child`. The first one is relayed to it (unless it
 * got it from the terminal itself: `childGotTerminalSignals`), and `forceKill` is armed for
 * KILL_GRACE_MS later if it is still running then. Later signals are not relayed: tsx would SIGKILL the
 * server at once; `notice` tells the operator to wait.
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
      notice(
        `dev-server: the server is stopping (saving its state); tsx forces it to stop ${TSX_FORCE_KILL_MS / 1000} s after the first signal, ` +
          `this wrapper ${Math.round(graceMs / 1000)} s after. Another Ctrl+C is not needed.`,
      );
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

/**
 * Calls `gone` once when `input` (this wrapper's stdin, a pipe from whoever started it) ends: that
 * process exited or was killed, the pipe's last writer with it. Nothing for a terminal (a TTY's end is
 * the operator's Ctrl+D) or no stream.
 */
export function onParentGone(input, gone) {
  if (!input || input.isTTY) return;
  let called = false;
  const once = () => {
    if (called) return;
    called = true;
    gone();
  };
  input.on("end", once);
  input.on("close", once);
  input.on("error", once);
}

/** This wrapper's exit code for the child's exit: its code, or 128+n when signal n ended it. */
export function exitCode(code, signal) {
  if (code !== null) return code;
  const number = signal ? os.constants.signals[signal] : undefined;
  return number === undefined ? 1 : 128 + number;
}

if (isMainModule(import.meta.url, process.argv[1])) {
  const { command, args, cwd, web } = childCommand();
  const options = spawnOptions();
  const env = { ...process.env };
  delete env.DEV_STDIN_IS_PARENT;
  delete env.DEV_CHILD_COMMAND;
  const child = spawn(command, args, { ...options, cwd, env: web ? env : devEnv(env) });
  // Only when dev.mjs says so: a plain `node scripts/dev-server.mjs < /dev/null` must keep running.
  const parentPipe = process.env.DEV_STDIN_IS_PARENT === "1" && !process.stdin.isTTY;
  if (child.stdin) {
    process.stdin.pipe(child.stdin);
    child.stdin.on("error", () => {}); // the child gone: its stdin closed under the pipe
  }
  // The whole group: the server tsx runs, not tsx alone.
  const killGroup = () => {
    try {
      if (options.detached && child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
      else child.kill("SIGKILL");
    } catch {
      // already gone
    }
  };
  const stop = stopHandler(child, {
    childGotTerminalSignals: !options.detached && process.stdin.isTTY === true,
    forceKill: killGroup,
  });
  for (const signal of Object.keys(STOP_SIGNALS)) process.on(signal, stop);
  if (parentPipe) onParentGone(process.stdin, () => stop("SIGTERM"));
  // Never leave the child's group behind, whatever ends this wrapper (an error included).
  process.on("exit", () => {
    if (child.exitCode === null && child.signalCode === null) killGroup();
    else if (options.detached && child.pid !== undefined) {
      try {
        process.kill(-child.pid, "SIGKILL"); // what the child left in its group, if anything
      } catch {
        // nothing left
      }
    }
  });
  child.on("error", (err) => {
    console.error(`dev-server: could not start ${web ? "vite" : "tsx"}: ${err.message}`);
    process.exit(1);
  });
  child.on("exit", (code, signal) => process.exit(exitCode(code, signal)));
}
