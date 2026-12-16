import { expect } from "chai";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { ConfigFileUnreadableError, ConfigStore, WholeStateWriter } from "../../src/core/config-store.js";

describe("ConfigStore", () => {
  let dir: string;
  let filePath: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "wing-mcp-test-"));
    filePath = path.join(dir, "config.json");
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("starts with in-memory defaults and does not create a file when missing", async () => {
    const store = new ConfigStore({ filePath });
    await store.load();

    expect(store.getServerAuthToken()).to.be.undefined;
    expect(store.getPluginConfig("wing")).to.be.undefined;
    expect(fs.existsSync(filePath)).to.equal(false);
  });

  it("removes its temp file (which holds every secret) when the final rename fails, and reports the failure", async () => {
    const store = new ConfigStore({ filePath });
    await store.load();
    // A non-empty directory where the config file should be: the write succeeds, the rename can't.
    fs.mkdirSync(filePath);
    fs.writeFileSync(path.join(filePath, "occupant"), "x");

    let caught: unknown;
    try {
      await store.setServerAuthToken("a-secret-that-must-not-linger");
    } catch (err) {
      caught = err;
    }
    expect(caught).to.be.instanceOf(Error);
    expect(fs.readdirSync(dir).filter((name) => name.includes(".tmp-"))).to.deep.equal([]);
  });

  it("creates the parent directory recursively if missing", async () => {
    const nestedPath = path.join(dir, "nested", "deeper", "config.json");
    const store = new ConfigStore({ filePath: nestedPath });
    await store.load();

    expect(fs.existsSync(path.dirname(nestedPath))).to.equal(true);
  });

  it("round-trips persisted config across store instances", async () => {
    const store = new ConfigStore({ filePath });
    await store.load();
    await store.setServerAuthToken("abc123");
    await store.setPluginConfig("wing", { host: "1.2.3.4" });

    const reloaded = new ConfigStore({ filePath });
    await reloaded.load();

    expect(reloaded.getServerAuthToken()).to.equal("abc123");
    expect(reloaded.getPluginConfig("wing")).to.deep.equal({ host: "1.2.3.4" });
  });

  it("recovers from a corrupt config file by renaming it and using defaults", async () => {
    fs.writeFileSync(filePath, "{ this is not valid json");

    const store = new ConfigStore({ filePath });
    await store.load();

    expect(store.getServerAuthToken()).to.be.undefined;
    expect(fs.existsSync(filePath)).to.equal(false);

    const corruptFiles = fs.readdirSync(dir).filter((name) => name.includes(".corrupt-"));
    expect(corruptFiles).to.have.lengthOf(1);
    const corruptContents = fs.readFileSync(path.join(dir, corruptFiles[0]), "utf8");
    expect(corruptContents).to.equal("{ this is not valid json");
  });

  it("refuses to start from defaults when the file exists but cannot be read, and leaves it alone", async () => {
    // A directory where the file should be: readFile fails with EISDIR, the same path an EACCES
    // takes, without depending on the test running as a non-root user.
    fs.mkdirSync(filePath);
    const store = new ConfigStore({ filePath });
    const err = await store.load().catch((e: unknown) => e);
    expect(err).to.be.instanceOf(ConfigFileUnreadableError);
    expect((err as Error).message).to.include("EISDIR");
    expect(fs.statSync(filePath).isDirectory(), "nothing may have been written over it").to.equal(true);
  });

  it("recovers from syntactically valid JSON with an unexpected shape", async () => {
    fs.writeFileSync(filePath, "{}");

    const store = new ConfigStore({ filePath });
    await store.load();

    expect(store.getServerAuthToken()).to.be.undefined;
    expect(store.getPluginConfig("wing")).to.be.undefined;
    expect(fs.existsSync(filePath)).to.equal(false);

    const corruptFiles = fs.readdirSync(dir).filter((name) => name.includes(".corrupt-"));
    expect(corruptFiles).to.have.lengthOf(1);
  });

  it("serializes concurrent writes into a single valid JSON file", async () => {
    const store = new ConfigStore({ filePath });
    await store.load();

    const writes = Array.from({ length: 25 }, (_, i) => store.setPluginConfig("plugin" + i, { i }));
    await Promise.all(writes);

    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as { version: number; plugins: Record<string, { i: number }> };

    expect(parsed.version).to.equal(1);
    for (let i = 0; i < 25; i++) {
      expect(parsed.plugins["plugin" + i]).to.deep.equal({ i });
    }

    const leftoverTmpFiles = fs.readdirSync(dir).filter((name) => name.includes(".tmp-"));
    expect(leftoverTmpFiles).to.have.lengthOf(0);
  });

  it("removeOrphanedTempFiles(): the temp files a write left when its process died before the rename (each a copy of every secret), only its own, last changed over a minute before this process started", async () => {
    const processStart = Date.now() - process.uptime() * 1_000;
    const longBefore = new Date(processStart - 120_000);
    const files = {
      orphan: "config.json.tmp-0123456789abcdef",
      // A newer one may be another process's write still on its way (a slow disk): within the minute...
      justBefore: "config.json.tmp-aaaaaaaaaaaaaaaa",
      // ...or since this process started.
      changedSince: "config.json.tmp-fedcba9876543210",
      anotherStore: "backup.json.tmp-0123456789abcdef",
      notAWrite: "config.json.tmp-notes",
      corrupt: "config.json.corrupt-1700000000000",
    };
    for (const name of Object.values(files)) {
      fs.writeFileSync(path.join(dir, name), "{}");
    }
    const [aDirectory, aLink] = ["config.json.tmp-00000000000000aa", "config.json.tmp-00000000000000bb"];
    fs.mkdirSync(path.join(dir, aDirectory));
    fs.symlinkSync(path.join(dir, files.corrupt), path.join(dir, aLink));
    for (const name of [files.orphan, files.anotherStore, files.notAWrite, files.corrupt, aDirectory]) {
      fs.utimesSync(path.join(dir, name), longBefore, longBefore);
    }
    const withinTheMinute = new Date(processStart - 30_000);
    fs.utimesSync(path.join(dir, files.justBefore), withinTheMinute, withinTheMinute);
    fs.lutimesSync(path.join(dir, aLink), longBefore, longBefore);
    fs.writeFileSync(filePath, JSON.stringify({ version: 1, server: { authToken: "kept" }, plugins: {} }));

    // Not by load(): a process that runs beside the server (stdio only, --print-token) loads too.
    const store = new ConfigStore({ filePath });
    await store.load();
    expect(store.getServerAuthToken()).to.equal("kept");
    expect(fs.existsSync(path.join(dir, files.orphan)), "kept by load()").to.equal(true);

    await store.removeOrphanedTempFiles();
    expect(fs.readdirSync(dir).sort(), "only regular files are removed").to.deep.equal(
      ["config.json", files.justBefore, files.changedSince, files.anotherStore, files.notAWrite, files.corrupt, aDirectory, aLink].sort(),
    );
  });

  describe("makes a write that landed survive a power cut", () => {
    /**
     * Records the steps of the writes from now: each sync and close of a file opened, each rename.
     * `refuse` may throw in place of an open or a sync. restore() puts fs back.
     */
    function watchWrites(refuse: (step: "open" | "sync", opened: string) => void = () => undefined): { steps: string[]; restore: () => void } {
      const { open, rename } = fs.promises;
      const steps: string[] = [];
      const shown = (opened: string): string => (opened === dir ? "the directory" : path.basename(opened).replace(/[0-9a-f]{16}$/, "<hex>"));
      fs.promises.open = async (...args: Parameters<typeof open>) => {
        const opened = String(args[0]);
        refuse("open", opened);
        const handle = await open(...args);
        const [sync, close] = [handle.sync.bind(handle), handle.close.bind(handle)];
        handle.sync = async () => {
          refuse("sync", opened);
          steps.push(`sync ${shown(opened)}`);
          return sync();
        };
        handle.close = async () => {
          steps.push(`close ${shown(opened)}`);
          return close();
        };
        return handle;
      };
      fs.promises.rename = async (from, to) => {
        steps.push("rename");
        return rename(from, to);
      };
      return {
        steps,
        restore: () => {
          fs.promises.open = open;
          fs.promises.rename = rename;
        },
      };
    }

    it("syncs the directory once the temp file is renamed over the config: the rename itself is then on disk", async () => {
      const store = new ConfigStore({ filePath });
      await store.load();
      const watched = watchWrites();
      try {
        await store.setServerAuthToken("abc123");
      } finally {
        watched.restore();
      }
      expect(watched.steps).to.deep.equal([
        "sync config.json.tmp-<hex>",
        "close config.json.tmp-<hex>",
        "rename",
        "sync the directory",
        "close the directory",
      ]);
    });

    it("a directory that cannot be opened or synced (Windows, some filesystems) does not fail the write, and is closed", async () => {
      const store = new ConfigStore({ filePath });
      await store.load();
      const refusal = (step: string) => Object.assign(new Error(`EPERM: operation not permitted, ${step}`), { code: "EPERM" });
      let refused: "open" | "sync" = "open";
      const watched = watchWrites((step, opened) => {
        if (opened === dir && step === refused) {
          throw refusal(step);
        }
      });
      try {
        await store.setServerAuthToken("first");
        refused = "sync";
        await store.setServerAuthToken("second");
      } finally {
        watched.restore();
      }
      expect(watched.steps.filter((step) => !step.includes("config.json.tmp-"))).to.deep.equal(["rename", "rename", "close the directory"]);
      const reloaded = new ConfigStore({ filePath });
      await reloaded.load();
      expect(reloaded.getServerAuthToken()).to.equal("second");
    });
  });

  // A setter that rejects has not saved its change: a later write (of anything) must not save it
  // either. The Wing plugin reports a sync ON whose write failed as not saved, and keeps the OFF in
  // force; an OAuth token written a moment later must not put that ON on disk for the next start.
  describe("a write that fails", () => {
    /** Makes the `n`-th rename from now (the last step of a write) fail; restore() puts it back. */
    function failRename(n: number): { restore: () => void } {
      const rename = fs.promises.rename;
      let calls = 0;
      fs.promises.rename = async (from, to) => {
        calls += 1;
        if (calls === n) {
          throw new Error("disk full");
        }
        return rename(from, to);
      };
      return { restore: () => (fs.promises.rename = rename) };
    }

    async function reloaded(): Promise<ConfigStore> {
      const store = new ConfigStore({ filePath });
      await store.load();
      return store;
    }

    it("takes its change back: the getter reads what is saved, and a later write of another setting does not save it", async () => {
      await (await reloaded()).setPluginConfig("wing", { sync: "off" });
      const store = await reloaded(); // its first write fails
      const failing = failRename(1);
      try {
        expect(await store.setPluginConfig("wing", { sync: "on" }).catch((e: unknown) => e)).to.be.instanceOf(Error);
      } finally {
        failing.restore();
      }
      expect(store.getPluginConfig("wing")).to.deep.equal({ sync: "off" });
      await store.setServerAuthToken("t");
      expect((await reloaded()).getPluginConfig("wing")).to.deep.equal({ sync: "off" });
    });

    it("is not saved by a write queued before it either: each write saves its own change over what is saved", async () => {
      const store = await reloaded();
      await store.setPluginConfig("wing", { sync: "off" });
      const failing = failRename(2);
      try {
        const token = store.setServerAuthToken("t");
        const wing = store.setPluginConfig("wing", { sync: "on" });
        expect(store.getPluginConfig("wing"), "read at once, before its write").to.deep.equal({ sync: "on" });
        await token;
        expect(await wing.catch((e: unknown) => e)).to.be.instanceOf(Error);
      } finally {
        failing.restore();
      }
      expect(store.getPluginConfig("wing")).to.deep.equal({ sync: "off" });
      const onDisk = await reloaded();
      expect(onDisk.getPluginConfig("wing")).to.deep.equal({ sync: "off" });
      expect(onDisk.getServerAuthToken()).to.equal("t");
    });

    it("the same for the server's own settings: OAuth tokens whose write failed are not saved by a later plugin write", async () => {
      await (await reloaded()).setOAuthTokens(["a"]);
      const store = await reloaded();
      const failing = failRename(1);
      try {
        expect(await store.setOAuthTokens(["a", "b"]).catch((e: unknown) => e)).to.be.instanceOf(Error);
      } finally {
        failing.restore();
      }
      expect(store.getOAuthTokens()).to.deep.equal(["a"]);
      await store.setPluginConfig("wing", { host: "a" });
      expect((await reloaded()).getOAuthTokens()).to.deep.equal(["a"]);
    });

    it("does not take back a change queued behind it", async () => {
      const store = await reloaded();
      await store.setPluginConfig("wing", { sync: "off" });
      const failing = failRename(1);
      try {
        const first = store.setPluginConfig("wing", { sync: "on" });
        const second = store.setPluginConfig("wing", { sync: "on", peerHost: "b" });
        expect(await first.catch((e: unknown) => e)).to.be.instanceOf(Error);
        expect(store.getPluginConfig("wing"), "the second still waiting for its write").to.deep.equal({ sync: "on", peerHost: "b" });
        await second;
      } finally {
        failing.restore();
      }
      expect((await reloaded()).getPluginConfig("wing")).to.deep.equal({ sync: "on", peerHost: "b" });
    });
  });

  // What a setter is given stays the caller's: the store keeps a copy of it, so changing that
  // object in place afterwards (even before its write's turn) changes nothing stored or saved.
  describe("keeps its own copy of what it is given", () => {
    async function reloaded(): Promise<ConfigStore> {
      const store = new ConfigStore({ filePath });
      await store.load();
      return store;
    }

    it("a value changed in place after set() is neither read nor saved by a later write", async () => {
      const store = await reloaded();
      const wing = { sync: { enabled: false } };
      await store.setPluginConfig("wing", wing);
      wing.sync.enabled = true;
      expect(store.getPluginConfig("wing")).to.deep.equal({ sync: { enabled: false } });
      await store.setServerPublicUrl("http://x");
      expect((await reloaded()).getPluginConfig("wing")).to.deep.equal({ sync: { enabled: false } });
    });

    it("nor by its own write, when changed while the write waits for its turn", async () => {
      const store = await reloaded();
      const first = store.setServerAuthToken("t");
      const tokens = [{ hash: "a" }];
      const second = store.setOAuthTokens(tokens);
      tokens.push({ hash: "b" });
      await Promise.all([first, second]);
      expect(store.getOAuthTokens()).to.deep.equal([{ hash: "a" }]);
      expect((await reloaded()).getOAuthTokens()).to.deep.equal([{ hash: "a" }]);
    });

    it("a value it cannot copy is refused with a rejection, not a throw, and changes nothing", async () => {
      const store = await reloaded();
      await store.setPluginConfig("wing", { a: 1 });
      let set: Promise<void> | undefined;
      expect(() => (set = store.setPluginConfig("wing", { a: 2, f: () => 1 }))).to.not.throw();
      expect(await set?.catch((e: unknown) => e)).to.be.instanceOf(Error);
      expect(store.getPluginConfig("wing")).to.deep.equal({ a: 1 });
      await store.setServerAuthToken("t");
      expect((await reloaded()).getPluginConfig("wing")).to.deep.equal({ a: 1 });
    });
  });

  // OAuth clients and tokens, passkeys and their sessions live in memory first and are written whole:
  // a revocation is in force at once, so a write that failed must be tried again, or a restart would
  // bring the revoked credential back.
  describe("WholeStateWriter", () => {
    /** A write that fails its first `failures` calls, then lands; each call's time is kept. */
    function flakyWrite(failures: number): { calls: number[]; write: () => Promise<void> } {
      const calls: number[] = [];
      const start = Date.now();
      return {
        calls,
        write: async () => {
          calls.push(Date.now() - start);
          if (calls.length <= failures) {
            throw new Error("disk full");
          }
        },
      };
    }

    const gaps = (calls: number[]): number[] => calls.slice(1).map((at, i) => at - calls[i]);

    let originalError: typeof console.error;
    let logged: unknown[][];
    beforeEach(() => {
      originalError = console.error;
      logged = [];
      console.error = (...args: unknown[]) => void logged.push(args);
    });
    afterEach(() => {
      console.error = originalError;
    });

    it("tells the caller its write failed, then tries again in the background until one lands, the last pause repeating", async () => {
      const flaky = flakyWrite(4);
      const writer = new WholeStateWriter(flaky.write, "test state", [40, 80]);
      const err = await writer.save().catch((e: unknown) => e);
      expect(err).to.be.instanceOf(Error).with.property("message", "disk full");
      for (let i = 0; i < 100 && flaky.calls.length < 5; i++) {
        await sleep(10);
      }
      await sleep(250);
      expect(flaky.calls, "the foreground write, three background tries that failed, the one that landed").to.have.lengthOf(5);
      const [first, ...rest] = gaps(flaky.calls);
      expect(first).to.be.within(35, 140);
      for (const gap of rest) {
        expect(gap).to.be.within(75, 180);
      }
      expect(logged.map((args) => String(args[0])).join("\n")).to.include("test state");
      await writer.close();
    });

    it("a write that lands ends the retries: the caller's next one carries the state", async () => {
      const flaky = flakyWrite(1);
      const writer = new WholeStateWriter(flaky.write, "test state", [100]);
      await writer.save().catch(() => undefined);
      await writer.save();
      await sleep(250);
      await writer.close();
      expect(flaky.calls, "no background try, and nothing left for close() to try").to.have.lengthOf(2);
    });

    it("a write that lands starts the pauses over: the next failure is tried again after the first pause, not the one reached before", async () => {
      const fails = [true, true, false, true, false];
      const calls: number[] = [];
      const start = Date.now();
      const writer = new WholeStateWriter(
        async () => {
          calls.push(Date.now() - start);
          if (fails[calls.length - 1]) {
            throw new Error("disk full");
          }
        },
        "test state",
        [40, 300],
      );
      await writer.save().catch(() => undefined);
      for (let i = 0; i < 100 && calls.length < 3; i++) {
        await sleep(10);
      }
      expect(calls, "the caller's failed write, a background try that failed, the one that landed").to.have.lengthOf(3);
      expect(calls[2] - calls[1], "the second pause").to.be.at.least(290);
      await writer.save().catch(() => undefined);
      for (let i = 0; i < 100 && calls.length < 5; i++) {
        await sleep(10);
      }
      expect(calls, "a new failure of the caller, the background try that landed").to.have.lengthOf(5);
      expect(calls[4] - calls[3], "the first pause again").to.be.below(200);
      await writer.close();
    });

    it("only the background tries lengthen the pause; a caller's failed write neither lengthens nor pushes it back", async () => {
      const flaky = flakyWrite(3);
      const writer = new WholeStateWriter(flaky.write, "test state", [200, 300, 1_000]);
      await writer.save().catch(() => undefined);
      await sleep(100);
      await writer.save().catch(() => undefined);
      for (let i = 0; i < 150 && flaky.calls.length < 4; i++) {
        await sleep(10);
      }
      expect(flaky.calls, "two failed writes of the caller, a background try that failed, the one that landed").to.have.lengthOf(4);
      const [first, second, background, landed] = flaky.calls;
      expect(second - first).to.be.below(190);
      expect(background - first, "the first pause, counted from the first failure").to.be.within(190, 260);
      expect(landed - background, "the second pause, after one background try").to.be.within(290, 600);
      await writer.close();
    });

    it("close(): one last try of a write still failing, then no more tries", async () => {
      const flaky = flakyWrite(1);
      const writer = new WholeStateWriter(flaky.write, "test state", [10_000]);
      await writer.save().catch(() => undefined);
      await writer.close();
      expect(flaky.calls, "the failed write, the last try that landed").to.have.lengthOf(2);

      const failing = flakyWrite(9);
      const stopped = new WholeStateWriter(failing.write, "test state", [20]);
      await stopped.save().catch(() => undefined);
      await stopped.close();
      await stopped.save().catch(() => undefined);
      await sleep(120);
      expect(failing.calls, "the failed write, the last try, a write after close: no retry of any").to.have.lengthOf(3);
    });

    it("close() writes nothing when nothing failed, and waits at most lastTryMs for the last try", async () => {
      const flaky = flakyWrite(0);
      const writer = new WholeStateWriter(flaky.write, "test state", [20]);
      await writer.save();
      await writer.close();
      expect(flaky.calls).to.have.lengthOf(1);

      let calls = 0;
      const hanging = new WholeStateWriter(
        () => (++calls === 1 ? Promise.reject(new Error("disk full")) : new Promise<void>(() => undefined)),
        "test state",
        [10_000],
      );
      await hanging.save().catch(() => undefined);
      const start = Date.now();
      await hanging.close(100);
      expect(Date.now() - start).to.be.within(90, 600);
      expect(calls).to.equal(2);
    });

    it("close() waits for a write still in flight and, when it then fails, gives it the last try", async () => {
      let state = "before";
      let disk = "before";
      let calls = 0;
      const writer = new WholeStateWriter(
        async () => {
          const written = state;
          calls += 1;
          await sleep(50);
          if (calls === 1) {
            throw new Error("disk full");
          }
          disk = written;
        },
        "test state",
        [10_000],
      );
      state = "revoked";
      const saving = writer.save().catch((err: unknown) => err);
      await writer.close();
      expect(await saving, "the caller is still told its write failed").to.be.instanceOf(Error);
      expect(disk, "written by the last try, made once the write in flight had failed").to.equal("revoked");
      expect(calls).to.equal(2);
    });

    it("close() waits for every write in flight: an earlier one that lands does not stand for a later one that fails", async () => {
      let state = 1;
      let disk = 0;
      let calls = 0;
      const writer = new WholeStateWriter(
        async () => {
          const written = state;
          const call = ++calls;
          await sleep(call * 30);
          if (call === 2) {
            throw new Error("disk full");
          }
          disk = written;
        },
        "test state",
        [10_000],
      );
      const first = writer.save();
      state = 2;
      const second = writer.save().catch((err: unknown) => err);
      await writer.close();
      await first;
      expect(await second).to.be.instanceOf(Error);
      expect(disk, "the later state, written by the last try").to.equal(2);
      expect(calls).to.equal(3);
    });

    it("close() waits at most lastTryMs in all, for a write in flight too, and queues no last try behind one that never ends", async () => {
      let calls = 0;
      const stuck = new WholeStateWriter(
        () => {
          calls += 1;
          return new Promise<void>(() => undefined);
        },
        "test state",
        [10_000],
      );
      void stuck.save();
      const start = Date.now();
      await stuck.close(100);
      expect(Date.now() - start).to.be.within(90, 600);
      expect(calls).to.equal(1);
    });

    it("needs at least one pause: an empty list (a try after another without any) does not compile", async () => {
      // @ts-expect-error -- no pause to wait before the next try
      const writer = new WholeStateWriter(async () => undefined, "test state", []);
      await writer.close();
    });

    it("logs a write that keeps failing once, then at most every logEveryMs, and its landing: the error's message, nothing it carries", async () => {
      let calls = 0;
      let failing = true;
      const writer = new WholeStateWriter(
        async () => {
          calls += 1;
          if (failing) {
            throw Object.assign(new Error("disk full"), { state: "SECRET-TOKEN-HASH" });
          }
        },
        "test state",
        [5],
        300,
      );
      await writer.save().catch(() => undefined);
      for (let i = 0; i < 100 && calls < 10; i++) {
        await sleep(5);
      }
      expect(calls).to.be.at.least(10);
      expect(logged, "the first failure in the background only").to.have.lengthOf(1);
      for (let i = 0; i < 100 && logged.length < 2; i++) {
        await sleep(10);
      }
      expect(logged, "once more after logEveryMs").to.have.lengthOf(2);
      failing = false;
      for (let i = 0; i < 100 && logged.length < 3; i++) {
        await sleep(5);
      }
      failing = true;
      const before = calls;
      await writer.save().catch(() => undefined);
      for (let i = 0; i < 100 && calls < before + 3; i++) {
        await sleep(5);
      }
      expect(logged, "a failure after a landing is logged at once, however recent the last log").to.have.lengthOf(4);
      failing = false;
      for (let i = 0; i < 100 && logged.length < 5; i++) {
        await sleep(5);
      }
      await writer.close();
      const lines = logged.map((args) => args.map(String).join(" "));
      expect(lines).to.have.lengthOf(5);
      expect(lines[0]).to.include("test state").and.include("disk full");
      expect(lines[2]).to.include("test state").and.include("saved now");
      expect(lines[3]).to.include("still not saved");
      expect(logged.flat().every((arg) => typeof arg === "string")).to.equal(true);
      expect(lines.join("\n")).to.not.include("SECRET-TOKEN-HASH");
    });
  });

  it("scoped() reads and writes through the parent store", async () => {
    const store = new ConfigStore({ filePath });
    await store.load();
    const scoped = store.scoped("wing");

    expect(scoped.get()).to.be.undefined;
    await scoped.set({ host: "wing.local" });

    expect(scoped.get()).to.deep.equal({ host: "wing.local" });
    expect(store.getPluginConfig("wing")).to.deep.equal({ host: "wing.local" });
  });

  // This file holds the master auth token, every dynamically-registered OAuth client's secret, and
  // the passkey state. Node defaults new files to 0o666 & ~umask — 0644 under the usual umask 022
  // — so any local account could read the lot.
  describe("file permissions", () => {
    // eslint-disable-next-line no-bitwise -- the permission bits of a file mode
    const modeOf = (target: string): number => fs.statSync(target).mode & 0o777;

    it("writes the config file readable only by its owner", async function () {
      if (process.platform === "win32") {
        this.skip();
      }
      const store = new ConfigStore({ filePath });
      await store.load();
      await store.setServerAuthToken("s3cret");

      expect(modeOf(filePath).toString(8)).to.equal("600");
    });

    it("creates the parent directory accessible only by its owner", async function () {
      if (process.platform === "win32") {
        this.skip();
      }
      const nestedPath = path.join(dir, "fresh", "config.json");
      const store = new ConfigStore({ filePath: nestedPath });
      await store.load();

      expect(modeOf(path.dirname(nestedPath)).toString(8)).to.equal("700");
    });

    it("tightens a config file written before the server enforced permissions", async function () {
      if (process.platform === "win32") {
        this.skip();
      }
      // What an install upgraded from an earlier version actually looks like on disk.
      fs.writeFileSync(filePath, JSON.stringify({ version: 1, server: { authToken: "old" }, plugins: {} }));
      fs.chmodSync(filePath, 0o644);

      const store = new ConfigStore({ filePath });
      await store.load();

      expect(modeOf(filePath).toString(8)).to.equal("600");
      expect(store.getServerAuthToken(), "the contents must survive the chmod").to.equal("old");
    });
  });
});
