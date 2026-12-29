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
      if (killed.length > 1) {
        child.forced = true;
      }
      return true;
    },
  };
  return child;
}

const root = path.resolve(import.meta.dirname, "..", "..");
const script = path.join(root, "scripts", "dev-server.mjs");
const load = async () => (await import(pathToFileURL(script).href)) as DevServer;


describe("npm run dev", () => {
  it("sets NODE_ENV through a node wrapper, not a shell prefix; no concurrently (it killed the tree on top of Ctrl+C)", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as { scripts: Record<string, string>; devDependencies: Record<string, string> };
    expect(pkg.scripts.dev).to.equal("node scripts/dev.mjs");
    expect(pkg.devDependencies, "unused since").to.not.have.property("concurrently");
    expect(fs.readFileSync(path.join(root, "scripts", "dev.mjs"), "utf8")).to.include("dev-server.mjs");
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
    // tsx's own force-kill comes first (5 s): the notice says so, not only this wrapper's backstop.
    expect(notices[0]).to.match(/tsx forces it to stop 5 s after/);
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

  it("relays STOP_SIGNALS as tsx understands them (SIGHUP and SIGQUIT as SIGTERM)", async () => {
    const { STOP_SIGNALS } = await load();
    expect({ ...STOP_SIGNALS }).to.deep.equal({ SIGINT: "SIGINT", SIGTERM: "SIGTERM", SIGHUP: "SIGTERM", SIGQUIT: "SIGTERM" });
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

interface DevLauncher {
  devParts: (args: string[], env: Record<string, string | undefined>, detached: boolean) => { name: string; env: Record<string, string | undefined> }[];
  devExitCode: (server: { code: number; afterStop: boolean }, web: { code: number; afterStop: boolean }) => number;
  startDev: (opts: {
    parts: { name: string; command: string; args: string[]; env: Record<string, string | undefined> }[];
    spawn: (command: string, args: string[], options: object) => LauncherChild;
    detached: boolean;
    input?: NodeJS.ReadableStream & { isTTY?: boolean };
    exit: (code: number) => void;
    notice?: (text: string) => void;
    on: (event: string, handler: (...args: unknown[]) => void) => void;
  }) => unknown;
}

type LauncherChild = import("node:events").EventEmitter & {
  pid: number | undefined;
  exitCode: number | null;
  signalCode: string | null;
  stdin: import("node:stream").PassThrough | null;
  killed: string[];
  kill: (signal: string) => boolean;
};

// Review of e919178..5d5afe7: scripts/dev.mjs.
describe("npm run dev: the launcher (scripts/dev.mjs)", () => {
  const loadDev = async () => (await import(pathToFileURL(path.join(root, "scripts", "dev.mjs")).href)) as DevLauncher;

  async function launch(spawnFails: string[] = [], input?: NodeJS.ReadableStream & { isTTY?: boolean }) {
    const { startDev } = await loadDev();
    const { EventEmitter } = await import("node:events");
    const { PassThrough } = await import("node:stream");
    const children: Record<string, LauncherChild> = {};
    const exits: number[] = [];
    const parts = ["server", "web"].map((name) => ({ name, command: name, args: [], env: {} }));
    const started = startDev({
      parts,
      detached: true,
      input,
      exit: (code) => void exits.push(code),
      notice: () => undefined,
      on: () => undefined,
      spawn: (command) => {
        const child = Object.assign(new EventEmitter(), {
          pid: spawnFails.includes(command) ? undefined : 1000 + Object.keys(children).length,
          exitCode: null as number | null,
          signalCode: null as string | null,
          stdin: new PassThrough(),
          killed: [] as string[],
          kill: (signal: string) => {
            child.killed.push(signal);
            return true;
          },
        });
        children[command] = child;
        if (spawnFails.includes(command)) {
          setImmediate(() => child.emit("error", new Error("spawn EAGAIN")));
        }
        return child;
      },
    });
    return { children, exits, stopAll: (started as { stopAll: unknown }).stopAll };
  }

  it("a half that could not start is done with 1 and stops the other; the exit code says it", async () => {
    const { children, exits } = await launch(["web"]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(children.server?.killed, "the server is stopped").to.deep.equal(["SIGTERM"]);
    expect(exits, "not before the server is done").to.deep.equal([]);
    children.server?.emit("exit", 0, null);
    expect(exits).to.deep.equal([1]);
  });

  it("exits with the server's code when it failed, else the dashboard's", async () => {
    const { devExitCode } = await loadDev();
    const own = (code: number) => ({ code, afterStop: false });
    expect(devExitCode(own(0), own(0))).to.equal(0);
    expect(devExitCode(own(3), own(0))).to.equal(3);
    expect(devExitCode(own(0), own(1))).to.equal(1);
    expect(devExitCode(own(130), own(1))).to.equal(130);
    const { children, exits } = await launch();
    children.web?.emit("exit", 1, null);
    children.server?.emit("exit", 0, null);
    expect(exits).to.deep.equal([1]);
  });

  // Review of 5d5afe7..6e471ee: Vite dies of the relayed SIGINT/SIGTERM (130/143): a normal
  // stop made `npm run dev` exit 130.
  it("a half killed by the stop that was asked for is not a failure: Ctrl+C exits 0", async () => {
    const { devExitCode } = await loadDev();
    const stopped = (code: number) => ({ code, afterStop: true });
    expect(devExitCode(stopped(0), stopped(130))).to.equal(0);
    expect(devExitCode({ code: 1, afterStop: false }, stopped(143)), "the server failed first").to.equal(1);
    expect(devExitCode(stopped(1), stopped(130)), "the server failed while stopping").to.equal(1);
    // Windows: a console process stopped by Ctrl+C exits with STATUS_CONTROL_C_EXIT.
    expect(devExitCode(stopped(0), stopped(3221225786)), "Windows' Ctrl+C").to.equal(0);
    expect(devExitCode(stopped(3221225786), stopped(0))).to.equal(0);
    expect(devExitCode({ code: 3221225786, afterStop: false }, stopped(0)), "not after a stop: a failure").to.equal(3221225786);
    const ctrlC = await launch();
    const stopAll = ctrlC.stopAll as (signal: string) => void;
    stopAll("SIGINT");
    ctrlC.children.web?.emit("exit", null, "SIGINT");
    ctrlC.children.server?.emit("exit", 0, null);
    expect(ctrlC.exits).to.deep.equal([0]);
    const webDied = await launch();
    webDied.children.web?.emit("exit", 143, null);
    webDied.children.server?.emit("exit", 143, null);
    expect(webDied.exits, "the dashboard ended on its own first").to.deep.equal([143]);
  });

  // Review of 6e471ee..c543a94: after a stop every code of 128 or more read as the stop itself:
  // a server killed (SIGKILL, 137: its state not saved) or crashed (139) during the stop exited 0.
  it("after a stop, only the stop signal's own codes are no failure: killed or crashed still is", async () => {
    const { devExitCode } = await loadDev();
    const stopped = (code: number) => ({ code, afterStop: true });
    for (const code of [129, 130, 131, 143]) {
      expect(devExitCode(stopped(0), stopped(code)), String(code)).to.equal(0);
    }
    expect(devExitCode(stopped(137), stopped(130)), "the server killed").to.equal(137);
    expect(devExitCode(stopped(139), stopped(0)), "the server crashed").to.equal(139);
    expect(devExitCode(stopped(0), stopped(137)), "the dashboard killed").to.equal(137);
    const ctrlC = await launch();
    (ctrlC.stopAll as (signal: string) => void)("SIGINT");
    ctrlC.children.web?.emit("exit", null, "SIGINT");
    ctrlC.children.server?.emit("exit", null, "SIGKILL");
    expect(ctrlC.exits).to.deep.equal([137]);
  });

  it("Ctrl+D at the terminal does not end the server's stdin (its wrapper would stop it)", async () => {
    const { PassThrough } = await import("node:stream");
    const terminal = Object.assign(new PassThrough(), { isTTY: true });
    const { children } = await launch([], terminal);
    const server = children.server as LauncherChild;
    let ended = false;
    server.stdin?.on("finish", () => (ended = true));
    const got: string[] = [];
    server.stdin?.on("data", (chunk: Buffer) => got.push(String(chunk)));
    terminal.write("rs\n");
    terminal.end();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(got.join("")).to.equal("rs\n");
    expect(ended).to.equal(false);
  });

  it("tells the wrappers their stdin is its pipe only when it is (not on Windows, where it is the terminal)", async () => {
    const { devParts } = await loadDev();
    for (const part of devParts([], { PATH: "/bin" }, true)) {
      expect(part.env.DEV_STDIN_IS_PARENT, part.name).to.equal("1");
    }
    for (const part of devParts([], { PATH: "/bin", DEV_STDIN_IS_PARENT: "1" }, false)) {
      expect(part.env, part.name).to.not.have.property("DEV_STDIN_IS_PARENT");
    }
  });
});

// Review: under `npm run dev`, concurrently -k killed the tree (tree-kill) on top of the
// terminal's Ctrl+C: the server got SIGINT, SIGINT, SIGTERM and tsx force-killed it before its
// graceful stop finished; a SIGKILLed wrapper left the server running. Real processes here: dev.mjs,
// its two wrappers, and a stand-in for each child that logs its signals and takes 1.5 s to stop.
describe("npm run dev: stopping, with real processes", function () {
  this.timeout(30000);
  if (process.platform === "win32") {
    return;
  }

  const dev = path.join(root, "scripts", "dev.mjs");
  const fake = path.join(root, "test", "core", "fixtures", "dev-fake-child.mjs");
  interface Event {
    name: string;
    pid: number;
    ppid: number;
    event: string;
  }
  let dir: string;
  // Every process a test started (dev.mjs's group, and the stand-ins it logged): a failed test must not
  // leave them running into the next ones.
  let groups: number[] = [];
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "dev-stop-"));
    groups = [];
  });
  afterEach(() => {
    const log = path.join(dir, "events.jsonl");
    const pids = [...groups, ...events(log).flatMap((e) => (e.event === "start" ? [e.pid, e.ppid] : []))];
    for (const pid of pids) {
      for (const target of [-pid, pid]) {
        try {
          process.kill(target, "SIGKILL");
        } catch {
          // gone already
        }
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const events = (log: string): Event[] => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Event) : []);
  const until = async (check: () => boolean, ms: number): Promise<boolean> => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (check()) {
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return check();
  };
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  async function start(viaNpm = false): Promise<{ child: import("node:child_process").ChildProcess; log: string; exited: Promise<number | null> }> {
    const { spawn } = await import("node:child_process");
    const log = path.join(dir, "events.jsonl");
    const env = {
      ...process.env,
      DEV_SERVER_COMMAND: JSON.stringify([process.execPath, fake, "server", log]),
      // Vite dies of the stop signal it is relayed (130/143), as the real one does.
      DEV_WEB_COMMAND: JSON.stringify([process.execPath, fake, "web", log, "by-signal"]),
    };
    // Its own group, as a terminal's foreground job: a signal to the group is the terminal's Ctrl+C.
    const npm = process.env.npm_execpath;
    const [command, args] = viaNpm && npm ? [process.execPath, [npm, "run", "--silent", "dev"]] : [process.execPath, [dev]];
    const child = spawn(command, args, { cwd: root, env, detached: true, stdio: ["pipe", "ignore", "ignore"] });
    if (child.pid !== undefined) {
      groups.push(child.pid);
    }
    const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
    expect(await until(() => events(log).filter((e) => e.event === "start").length === 2, 10000), "both children started").to.equal(true);
    return { child, log, exited };
  }

  function stoppedOnce(log: string): void {
    for (const name of ["server", "web"]) {
      const mine = events(log).filter((e) => e.name === name);
      expect(mine.filter((e) => e.event.startsWith("signal")), `${name}: one signal`).to.have.length(1);
      expect(mine.map((e) => e.event), `${name}: graceful stop finished`).to.include("stopped");
    }
  }

  it("Ctrl+C (SIGINT to the group), twice: each child gets one signal and finishes its graceful stop", async () => {
    const { child, log, exited } = await start();
    process.kill(-(child.pid as number), "SIGINT");
    await new Promise((resolve) => setTimeout(resolve, 200));
    process.kill(-(child.pid as number), "SIGINT");
    expect(await Promise.race([exited, new Promise((resolve) => setTimeout(() => resolve("timeout"), 10000))])).to.equal(0);
    stoppedOnce(log);
    expect(events(log).find((e) => e.name === "server" && e.event.startsWith("signal"))?.event).to.equal("signal SIGINT");
  });

  // npm forwards the terminal's SIGINT to dev.mjs too: dev.mjs gets it twice, relays it once.
  it("through npm run dev (when the suite runs under npm): Ctrl+C still one signal each, graceful stop finished", async function () {
    if (!process.env.npm_execpath) {
      this.skip();
    }
    const { child, log, exited } = await start(true);
    process.kill(-(child.pid as number), "SIGINT");
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 10000))]);
    expect(await until(() => events(log).filter((e) => e.event === "stopped").length === 2, 5000)).to.equal(true);
    stoppedOnce(log);
  });

  it("SIGINT, or SIGQUIT, to the wrapper alone: the same graceful stop", async () => {
    for (const signal of ["SIGINT", "SIGQUIT"] as const) {
      const { child, log, exited } = await start();
      child.kill(signal);
      expect(await Promise.race([exited, new Promise((resolve) => setTimeout(() => resolve("timeout"), 10000))]), signal).to.equal(0);
      stoppedOnce(log);
      fs.rmSync(log);
    }
  });

  it("the wrapper SIGKILLed: its children stop gracefully, nothing is left running", async () => {
    const { child, log } = await start();
    const started = events(log).filter((e) => e.event === "start");
    child.kill("SIGKILL");
    const pids = [...started.map((e) => e.pid), ...started.map((e) => e.ppid)];
    expect(await until(() => pids.every((pid) => !alive(pid)), 10000), "no orphan").to.equal(true);
    stoppedOnce(log);
  });
});
