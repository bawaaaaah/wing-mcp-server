import { expect } from "chai";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ConfigFileUnreadableError, ConfigStore } from "../../src/core/config-store.js";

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
        if (calls === n) throw new Error("disk full");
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
      if (process.platform === "win32") this.skip();
      const store = new ConfigStore({ filePath });
      await store.load();
      await store.setServerAuthToken("s3cret");

      expect(modeOf(filePath).toString(8)).to.equal("600");
    });

    it("creates the parent directory accessible only by its owner", async function () {
      if (process.platform === "win32") this.skip();
      const nestedPath = path.join(dir, "fresh", "config.json");
      const store = new ConfigStore({ filePath: nestedPath });
      await store.load();

      expect(modeOf(path.dirname(nestedPath)).toString(8)).to.equal("700");
    });

    it("tightens a config file written before the server enforced permissions", async function () {
      if (process.platform === "win32") this.skip();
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
