// `npm run dev` starts the server with NODE_ENV=development on every platform: no POSIX-only
// `NAME=value command` prefix in package.json, a small node wrapper instead.

import { expect } from "chai";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

interface DevServer {
  devEnv: (env?: Record<string, string | undefined>) => Record<string, string | undefined>;
  devCommand: (args?: string[]) => [string, string[]];
  isMainModule: (moduleUrl: string, argv1: string | undefined) => boolean;
  exitCode: (code: number | null, signal: NodeJS.Signals | null) => number;
  RELAYED_SIGNALS: readonly string[];
  SIGINT_GRACE_MS: number;
  sigintHandler: (
    child: FakeChild,
    opts: { stdinIsTTY: boolean; graceMs?: number; schedule?: (run: () => void, ms: number) => void },
  ) => () => void;
}

interface FakeChild {
  exitCode: number | null;
  signalCode: string | null;
  kill: (signal: string) => boolean;
}

function fakeChild(): FakeChild & { killed: string[] } {
  const killed: string[] = [];
  return { exitCode: null, signalCode: null, killed, kill: (signal) => (killed.push(signal), true) };
}

const root = path.resolve(import.meta.dirname, "..", "..");
const script = path.join(root, "scripts", "dev-server.mjs");
const load = async () => (await import(pathToFileURL(script).href)) as DevServer;


describe("npm run dev", () => {
  it("sets NODE_ENV through a node wrapper, not a shell prefix", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as { scripts: Record<string, string> };
    expect(pkg.scripts.dev).to.include("node scripts/dev-server.mjs");
    expect(pkg.scripts.dev).to.not.match(/\b[A-Z_]+=\S/);
  });

  it("runs tsx watch on the server with NODE_ENV=development, the rest of the environment kept", async () => {
    const { devEnv, devCommand } = await load();
    expect(devEnv({ PATH: "/bin", NODE_ENV: "production" })).to.deep.equal({ PATH: "/bin", NODE_ENV: "development" });
    const [command, args] = devCommand(["--clear-screen=false"]);
    expect(command).to.equal(process.execPath);
    expect(args.slice(1)).to.deep.equal(["watch", "src/index.ts", "--clear-screen=false"]);
    expect(fs.existsSync(args[0] ?? "")).to.equal(true);
  });

  it("knows it is run as a script through a symlink too (realpath), not when imported", async () => {
    const { isMainModule } = await load();
    const url = pathToFileURL(script).href;
    expect(isMainModule(url, script)).to.equal(true);
    expect(isMainModule(url, undefined)).to.equal(false);
    expect(isMainModule(url, path.join(root, "package.json"))).to.equal(false);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dev-script-"));
    try {
      const link = path.join(dir, "dev-server.mjs");
      fs.symlinkSync(script, link);
      expect(isMainModule(url, link), "through a symlink").to.equal(true);
      expect(isMainModule(url, path.join(dir, "missing.mjs"))).to.equal(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("relays SIGTERM always (SIGINT: see below) and exits 128+n when tsx dies of a signal", async () => {
    const { RELAYED_SIGNALS, exitCode } = await load();
    expect([...RELAYED_SIGNALS]).to.deep.equal(["SIGTERM"]);
    expect(exitCode(0, null)).to.equal(0);
    expect(exitCode(3, null)).to.equal(3);
    expect(exitCode(null, "SIGTERM")).to.equal(128 + os.constants.signals.SIGTERM);
    expect(exitCode(null, "SIGINT")).to.equal(130);
  });

  // Before, SIGINT was never relayed: when the wrapper alone got it (no terminal: concurrently, an IDE,
  // `kill -INT <pid>`), tsx kept running, and the wrapper with it.
  it("relays SIGINT at once when stdin is not a terminal (the terminal's group did not get it)", async () => {
    const { sigintHandler } = await load();
    const child = fakeChild();
    const timers: number[] = [];
    sigintHandler(child, { stdinIsTTY: false, schedule: (_run, ms) => void timers.push(ms) })();
    expect(child.killed).to.deep.equal(["SIGINT"]);
    expect(timers).to.deep.equal([]);
  });

  it("from a terminal, relays SIGINT only if tsx is still running after a grace period", async () => {
    const { sigintHandler, SIGINT_GRACE_MS } = await load();
    expect(SIGINT_GRACE_MS).to.be.within(300, 1000);
    const pending: (() => void)[] = [];
    const schedule = (run: () => void, ms: number): void => {
      expect(ms).to.equal(SIGINT_GRACE_MS);
      pending.push(run);
    };
    const stuck = fakeChild();
    sigintHandler(stuck, { stdinIsTTY: true, schedule })();
    expect(stuck.killed, "tsx got Ctrl+C itself: not twice at once").to.deep.equal([]);
    pending.shift()?.();
    expect(stuck.killed).to.deep.equal(["SIGINT"]);
    const gone = fakeChild();
    sigintHandler(gone, { stdinIsTTY: true, schedule })();
    gone.exitCode = 130;
    pending.shift()?.();
    expect(gone.killed).to.deep.equal([]);
  });
});
