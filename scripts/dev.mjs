// `npm run dev`: the server (tsx watch) and the dashboard (Vite), each through scripts/dev-server.mjs,
// which relays one stop signal to its child and lets the server finish its graceful stop. Replaces
// `concurrently -k`, which killed the whole tree (tree-kill) with a signal of its own on top of the
// terminal's: the server got SIGINT, SIGINT, SIGTERM, and tsx force-killed it on the second one.
//
// Each wrapper runs in its own process group (POSIX), so the terminal's Ctrl+C reaches this script
// only, which relays the first stop signal to each wrapper exactly once (later ones are ignored),
// waits for both to finish and exits with the server's code. One of them exiting stops the other (as
// concurrently -k did). The wrappers' stdin is a pipe from this script: if it is killed (SIGKILL
// included), the pipe closes and each wrapper stops its child as for SIGTERM: nothing is left behind.
// Whenever this script exits, it signals the wrappers still running.
//
// Windows: no process groups (detached opens a new console): the wrappers stay on the terminal, which
// signals them itself; not checked by the tests.

import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { exitCode, isMainModule, spawnOptions, STOP_SIGNALS } from "./dev-server.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));

/** The two wrappers this script starts: the server's (extra arguments for tsx watch) and the dashboard's. */
export function devParts(args = process.argv.slice(2), env = process.env) {
  const wrapper = path.join(here, "dev-server.mjs");
  const part = (name, wrapperArgs, override) => ({
    name,
    command: process.execPath,
    args: [wrapper, ...wrapperArgs],
    env: { ...env, DEV_STDIN_IS_PARENT: "1", ...(override ? { DEV_CHILD_COMMAND: override } : {}) },
  });
  // DEV_SERVER_COMMAND / DEV_WEB_COMMAND (JSON arrays): stand-ins for the integration test.
  return [part("server", args, env.DEV_SERVER_COMMAND), part("web", ["--web"], env.DEV_WEB_COMMAND)];
}

if (isMainModule(import.meta.url, process.argv[1])) {
  const { detached } = spawnOptions();
  const parts = devParts().map((part) => {
    // Output straight to the terminal (colours kept); stdin a pipe from here (see above).
    const child = spawn(part.command, part.args, { detached, env: part.env, stdio: [detached ? "pipe" : "inherit", "inherit", "inherit"] });
    child.stdin?.on("error", () => {});
    return { ...part, child, done: null };
  });
  // The terminal's input goes to the server (tsx reruns on Return); the dashboard's pipe stays open
  // (its end would tell it this script is gone).
  const server = parts[0];
  if (detached && server.child.stdin && process.stdin.isTTY) process.stdin.pipe(server.child.stdin);

  let stopping = false;
  let noticed = false;
  const running = (part) => part.child.exitCode === null && part.child.signalCode === null;
  const stopAll = (signal) => {
    if (stopping) {
      if (!noticed) {
        noticed = true;
        console.error("dev: stopping (the server saves its state first); another Ctrl+C is not needed.");
      }
      return;
    }
    stopping = true;
    for (const part of parts) {
      if (!running(part)) continue;
      try {
        part.child.kill(STOP_SIGNALS[signal] ?? "SIGTERM");
      } catch {
        // gone meanwhile
      }
    }
  };
  for (const signal of Object.keys(STOP_SIGNALS)) process.on(signal, stopAll);
  for (const part of parts) {
    part.child.on("error", (err) => console.error(`dev: could not start the ${part.name}: ${err.message}`));
    part.child.on("exit", (code, signal) => {
      part.done = exitCode(code, signal);
      // One gone, the other is stopped (concurrently -k).
      if (!stopping) stopAll("SIGTERM");
      if (parts.every((p) => p.done !== null)) process.exit(server.done ?? 1);
    });
  }
  // Whatever ends this script, the wrappers still running are told to stop (they stop their children).
  process.on("exit", () => {
    for (const part of parts) {
      if (!running(part)) continue;
      try {
        part.child.kill("SIGTERM");
      } catch {
        // gone
      }
    }
  });
}
