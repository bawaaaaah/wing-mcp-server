// `npm run dev`: the server (tsx watch) and the dashboard (Vite), each through scripts/dev-server.mjs,
// which relays one stop signal to its child and lets the server finish its graceful stop. Replaces
// `concurrently -k`, which killed the whole tree (tree-kill) with a signal of its own on top of the
// terminal's: the server got SIGINT, SIGINT, SIGTERM, and tsx force-killed it on the second one.
//
// Each wrapper runs in its own process group (POSIX), so the terminal's Ctrl+C reaches this script
// only, which relays the first stop signal to each wrapper exactly once (later ones are ignored),
// waits for both to finish and exits with the server's code when it failed, else the dashboard's (a half that died of the stop signal relayed, Vite of SIGINT, is not a failure; one killed or crashed is). One
// of them exiting (or failing to start) stops the other (as concurrently -k did). The wrappers' stdin
// is a pipe from this script: if it is killed (SIGKILL included), the pipe closes and each wrapper
// stops its child as for SIGTERM: nothing is left behind.
// Whenever this script exits, it signals the wrappers still running.
//
// Windows: no process groups (detached opens a new console): the wrappers stay on the terminal, which
// signals them itself, and their stdin is the terminal (no pipe from this script, no
// DEV_STDIN_IS_PARENT): killing this script alone there leaves them running. Not checked by the tests.

import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { exitCode, isMainModule, spawnOptions, STOP_SIGNALS } from "./dev-server.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * The two wrappers this script starts: the server's (extra arguments for tsx watch) and the dashboard's.
 * `detached` (spawnOptions: POSIX): their stdin is then a pipe from this script, and DEV_STDIN_IS_PARENT
 * tells them its end means this script is gone. Not on Windows: their stdin is the terminal there.
 */
export function devParts(args = process.argv.slice(2), env = process.env, detached = spawnOptions().detached) {
  const wrapper = path.join(here, "dev-server.mjs");
  const part = (name, wrapperArgs, override) => {
    const partEnv = { ...env, ...(override ? { DEV_CHILD_COMMAND: override } : {}) };
    if (detached) partEnv.DEV_STDIN_IS_PARENT = "1";
    else delete partEnv.DEV_STDIN_IS_PARENT;
    return { name, command: process.execPath, args: [wrapper, ...wrapperArgs], env: partEnv };
  };
  // DEV_SERVER_COMMAND / DEV_WEB_COMMAND (JSON arrays): stand-ins for the integration test.
  return [part("server", args, env.DEV_SERVER_COMMAND), part("web", ["--web"], env.DEV_WEB_COMMAND)];
}

/**
 * The codes of a half that died of a stop signal this script relays (SIGINT: 130, SIGTERM: 143; SIGHUP
 * and SIGQUIT are relayed as SIGTERM) or that a terminal sends a process itself (SIGHUP: 129, SIGQUIT:
 * 131). On Windows, a console process stopped by Ctrl+C or Ctrl+Break ends with
 * STATUS_CONTROL_C_EXIT (0xC000013A: 3221225786); not tried on Windows, read from its documentation.
 * Any other code of 128 or more is no stop: SIGKILL (137: the wrapper's backstop, or the system out of
 * memory), SIGSEGV (139), SIGABRT (134).
 */
export const STOP_EXIT_CODES = Object.freeze(new Set([129, 130, 131, 143, 0xc000013a]));

/**
 * This script's exit code once both halves are done (each `{ code, afterStop }`): the server's when it
 * failed, else the dashboard's. A half that ended after a stop was asked for (Ctrl+C, or the other half
 * gone) counts only when it failed on its own: dying of the stop signal itself (STOP_EXIT_CODES: Vite
 * dies of SIGINT, 130) is the normal end of `npm run dev`, not a failure; killed (137) or crashed
 * (139) is one, after a stop too.
 */
export function devExitCode(server, web) {
  const counted = (half) => (!half || (half.afterStop && STOP_EXIT_CODES.has(half.code)) ? 0 : half.code);
  return counted(server) || counted(web) || 0;
}

/**
 * Starts both halves (`parts`, see devParts) with `spawn`, and stops both when one ends or a stop
 * signal comes; `exit` is called once, when both are done, with devExitCode. A half that could not be
 * started at all (spawn's "error", no pid) is done with 1 and stops the other. `input`: the terminal,
 * piped to the server (tsx reruns on Return) without ending its stdin: Ctrl+D at the terminal is not
 * this script gone. `on`: where the stop signals and this script's own exit are listened to.
 */
export function startDev({
  parts: specs,
  spawn: spawnChild = spawn,
  detached = spawnOptions().detached,
  input = process.stdin,
  exit = (code) => process.exit(code),
  notice = (text) => console.error(text),
  on = (event, handler) => process.on(event, handler),
}) {
  const parts = specs.map((part) => {
    // Output straight to the terminal (colours kept); stdin a pipe from here (see above).
    const child = spawnChild(part.command, part.args, { detached, env: part.env, stdio: [detached ? "pipe" : "inherit", "inherit", "inherit"] });
    child.stdin?.on("error", () => {});
    return { ...part, child, done: null, afterStop: false };
  });
  // The terminal's input goes to the server (tsx reruns on Return); the dashboard's pipe stays open
  // (its end would tell it this script is gone). Not ended with the terminal's input (Ctrl+D): the
  // server's wrapper would take that for this script gone and stop the server.
  const server = parts[0];
  if (detached && server.child.stdin && input?.isTTY) input.pipe(server.child.stdin, { end: false });

  let stopping = false;
  let noticed = false;
  let exited = false;
  const running = (part) => part.done === null && part.child.exitCode === null && part.child.signalCode === null;
  const stopAll = (signal) => {
    if (stopping) {
      if (!noticed) {
        noticed = true;
        notice("dev: stopping (the server saves its state first); another Ctrl+C is not needed.");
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
  const finish = (part, code) => {
    if (part.done !== null) return;
    part.done = code;
    part.afterStop = stopping;
    // One gone, the other is stopped (concurrently -k).
    if (!stopping) stopAll("SIGTERM");
    if (!exited && parts.every((p) => p.done !== null)) {
      exited = true;
      exit(devExitCode(...parts.map((p) => ({ code: p.done, afterStop: p.afterStop }))));
    }
  };
  for (const signal of Object.keys(STOP_SIGNALS)) on(signal, stopAll);
  for (const part of parts) {
    part.child.on("error", (err) => {
      notice(`dev: could not start the ${part.name}: ${err.message}`);
      // Never started: no "exit" follows. (An error on a running child, a failed kill, is not its end.)
      if (part.child.pid === undefined) finish(part, 1);
    });
    part.child.on("exit", (code, signal) => finish(part, exitCode(code, signal)));
  }
  // Whatever ends this script, the wrappers still running are told to stop (they stop their children).
  on("exit", () => {
    for (const part of parts) {
      if (!running(part)) continue;
      try {
        part.child.kill("SIGTERM");
      } catch {
        // gone
      }
    }
  });
  return { parts, stopAll };
}

if (isMainModule(import.meta.url, process.argv[1])) {
  const { detached } = spawnOptions();
  startDev({ parts: devParts(process.argv.slice(2), process.env, detached), detached });
}
