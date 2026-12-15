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
  STOP_SIGNALS: Readonly<Record<string, string>>;
  KILL_GRACE_MS: number;
  spawnOptions: (platform: NodeJS.Platform) => { detached: boolean; stdio: unknown[] };
  stopHandler: (
    child: FakeChild,
    opts: {
      childGotTerminalSignals: boolean;
      graceMs?: number;
      schedule?: (run: () => void, ms: number) => void;
      forceKill?: () => void;
      notice?: (text: string) => void;
    },
  ) => (signal: string) => void;
}

interface FakeChild {
  exitCode: number | null;
  signalCode: string | null;
  kill: (signal: string) => boolean;
}

/**
 * A stand-in for tsx watch: the first SIGINT/SIGTERM starts a graceful stop of the server; a second
 * one while it is stopping makes tsx SIGKILL the server ("Previous process hasn't exited yet. Force
 * killing..."), which skips the server's own shutdown (saveOffAtStop, bridge.close).
 */
function fakeChild(): FakeChild & { killed: string[]; forced: boolean } {
  const killed: string[] = [];
  const child = {
    exitCode: null as number | null,
    signalCode: null as string | null,
    killed,
    forced: false,
    kill: (signal: string) => {
      killed.push(signal);
      if (killed.length > 1) child.forced = true;
      return true;
    },
  };
  return child;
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

  it("exits 128+n when tsx dies of a signal", async () => {
    const { exitCode } = await load();
    expect(exitCode(0, null)).to.equal(0);
    expect(exitCode(3, null)).to.equal(3);
    expect(exitCode(null, "SIGTERM")).to.equal(128 + os.constants.signals.SIGTERM);
    expect(exitCode(null, "SIGINT")).to.equal(130);
  });

  // Before, the terminal's Ctrl+C reached tsx (same process group) and the wrapper relayed it 500 ms
  // later when tsx was still running: a server still saving its state got a second SIGINT, and tsx
  // then SIGKILLed it. tsx now runs in its own process group: only the wrapper's relay reaches it.
  it("runs tsx in its own process group (not on Windows), stdin passed through a pipe", async () => {
    const { spawnOptions } = await load();
    expect(spawnOptions("linux")).to.deep.equal({ detached: true, stdio: ["pipe", "inherit", "inherit"] });
    expect(spawnOptions("darwin").detached).to.equal(true);
    // detached on Windows opens a new console; stdin stays the terminal there.
    expect(spawnOptions("win32")).to.deep.equal({ detached: false, stdio: ["inherit", "inherit", "inherit"] });
  });

  it("relays the first SIGINT/SIGTERM once: a second Ctrl+C does not make tsx force-kill the server", async () => {
    const { stopHandler, KILL_GRACE_MS } = await load();
    const pending: [() => void, number][] = [];
    const notices: string[] = [];
    let forceKills = 0;
    const child = fakeChild();
    const stop = stopHandler(child, {
      childGotTerminalSignals: false,
      schedule: (run, ms) => void pending.push([run, ms]),
      forceKill: () => void forceKills++,
      notice: (text) => void notices.push(text),
    });
    stop("SIGINT");
    expect(child.killed).to.deep.equal(["SIGINT"]);
    stop("SIGINT");
    stop("SIGTERM");
    expect(child.forced, "the server is given its graceful stop").to.equal(false);
    expect(child.killed).to.deep.equal(["SIGINT"]);
    expect(notices).to.have.length(1);
    expect(notices[0]).to.match(/stopping/i);
    // Escalation only after a long grace, and only when tsx is still there.
    expect(pending).to.have.length(1);
    expect(KILL_GRACE_MS).to.be.at.least(10_000);
    expect(pending[0]?.[1]).to.equal(KILL_GRACE_MS);
    pending[0]?.[0]();
    expect(forceKills).to.equal(1);
    const gone = fakeChild();
    const stopGone = stopHandler(gone, { childGotTerminalSignals: false, schedule: (run) => void pending.push([run, 0]), forceKill: () => void forceKills++ });
    stopGone("SIGTERM");
    expect(gone.killed).to.deep.equal(["SIGTERM"]);
    gone.exitCode = 0;
    pending[1]?.[0]();
    expect(forceKills, "tsx had stopped: nothing to force").to.equal(1);
  });

  it("relays STOP_SIGNALS as tsx understands them (SIGHUP as SIGTERM)", async () => {
    const { STOP_SIGNALS } = await load();
    expect({ ...STOP_SIGNALS }).to.deep.equal({ SIGINT: "SIGINT", SIGTERM: "SIGTERM", SIGHUP: "SIGTERM" });
  });

  it("does not relay a signal tsx got from the terminal itself (Windows), the escalation still armed", async () => {
    const { stopHandler, KILL_GRACE_MS } = await load();
    const pending: number[] = [];
    const child = fakeChild();
    stopHandler(child, { childGotTerminalSignals: true, schedule: (_run, ms) => void pending.push(ms), forceKill: () => undefined })("SIGINT");
    expect(child.killed).to.deep.equal([]);
    expect(pending).to.deep.equal([KILL_GRACE_MS]);
  });
});
