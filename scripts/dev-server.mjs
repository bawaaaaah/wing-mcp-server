// `npm run dev`'s server half: `tsx watch src/index.ts` with NODE_ENV=development, on every platform
// (a `NODE_ENV=development tsx ...` prefix is POSIX shell only: cmd.exe and PowerShell refuse it).
// Extra arguments are passed on to tsx watch. Exits with tsx's code; Ctrl+C (or concurrently -k)
// reaches tsx too.

import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

/** The environment the server runs in: the caller's, with NODE_ENV=development. */
export function devEnv(env = process.env) {
  return { ...env, NODE_ENV: "development" };
}

/** tsx's command line, run with this very node (no shell, no .cmd shim on Windows). */
export function devCommand(args = process.argv.slice(2)) {
  const cli = createRequire(import.meta.url).resolve("tsx/cli");
  return [process.execPath, [cli, "watch", "src/index.ts", ...args]];
}

// Run as a script (not imported by a test).
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, args] = devCommand();
  const child = spawn(command, args, { stdio: "inherit", env: devEnv() });
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
  child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
}
