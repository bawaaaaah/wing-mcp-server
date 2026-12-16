import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";

export interface ScopedConfigStore {
  get(): unknown;
  set(config: unknown): Promise<void>;
}

export interface PersistedConfigFile {
  version: 1;
  server: {
    authToken?: string;
    publicUrl?: string;
    oauthClients?: Record<string, unknown>;
    oauthTokens?: unknown;
    passkeys?: unknown;
    security?: unknown;
    transports?: unknown;
    tools?: unknown;
  };
  plugins: Record<string, unknown>;
}

// Validates the parsed JSON has the shape callers rely on (server.authToken as a
// string, plugins as a plain object), so a syntactically valid but malformed file
// (e.g. `{}`) falls back to defaults instead of crashing later — e.g.
// resolveAuthToken() dereferencing `server.authToken` on a config with no `server`.
const persistedConfigSchema: z.ZodType<PersistedConfigFile> = z.object({
  version: z.literal(1),
  server: z.object({
    authToken: z.string().optional(),
    publicUrl: z.string().optional(),
    // Dynamically-registered OAuth clients (core/oauth.ts) — kept loosely typed rather than
    // mirroring the SDK's OAuthClientInformationFull shape here, same rationale as `plugins` below.
    oauthClients: z.record(z.string(), z.unknown()).optional(),
    // Access and refresh tokens issued to those clients (core/oauth.ts), stored hashed. Validated
    // entry by entry over there, for the same reason as `passkeys` below.
    oauthTokens: z.unknown().optional(),
    // Registered passkeys + the web sessions they opened (core/passkeys.ts). Validated entry by
    // entry over there instead: one malformed entry must not make this whole file look corrupt and
    // get reset to defaults — that would also throw away the auth token above.
    passkeys: z.unknown().optional(),
    // Opt-in hardening (core/security-config.ts). Kept loosely typed here for the same reason as
    // `passkeys` above: a block that fails its own validation must be reported and skipped, not
    // make this whole file look corrupt and take the auth token down with it.
    security: z.unknown().optional(),
    // Which transports to serve MCP over (core/transport-config.ts). Loosely typed for the same
    // reason as the two above.
    transports: z.unknown().optional(),
    // Which tools are advertised to MCP clients (core/tool-visibility.ts). Same rationale as
    // `security` above: absent means every tool is exposed, and a block that fails its own
    // validation is reported and skipped rather than condemning the whole file.
    tools: z.unknown().optional(),
  }),
  plugins: z.record(z.string(), z.unknown()),
});

/**
 * The config file exists but cannot be read (permissions, a directory in its place, an I/O error).
 * Refusing to start is the only safe answer: carrying on with defaults would generate a new token
 * and then write it over the unreadable file — silently discarding the real token, every OAuth
 * client and every passkey the moment the underlying problem is fixed.
 */
export class ConfigFileUnreadableError extends Error {
  constructor(filePath: string, cause: unknown) {
    const code = (cause as NodeJS.ErrnoException | undefined)?.code;
    super(
      `cannot read the config file ${filePath}${code ? ` (${code})` : ""}. Refusing to start rather than ` +
        "overwrite it with defaults — fix its permissions (the server must be able to read and write it), " +
        "or point MCP_CONFIG_PATH / --config somewhere else.",
      { cause },
    );
    this.name = "ConfigFileUnreadableError";
  }
}

function defaultConfig(): PersistedConfigFile {
  return { version: 1, server: {}, plugins: {} };
}

/** A copy whose `server` and `plugins` fields can be set (what every change sets) without touching `data`'s. */
function copyOf(data: PersistedConfigFile): PersistedConfigFile {
  return { ...data, server: { ...data.server }, plugins: { ...data.plugins } };
}

/**
 * This file holds the master auth token, the client secrets of every dynamically-registered OAuth
 * client, and the passkey/session state — i.e. everything needed to take over the console. Node
 * defaults new files to 0o666 & ~umask, which is 0644 under the usual umask 022, so any local
 * account could read it. Not configurable: no deployment legitimately wants a world-readable
 * secrets file. Both are no-ops on Windows, where the file inherits the directory's ACL instead.
 */
const SECRET_FILE_MODE = 0o600;
const SECRET_DIR_MODE = 0o700;

/** What a write's temp file adds to the config file's name: `.tmp-` and 8 random bytes in hex. */
const TEMP_FILE_SUFFIX = /^\.tmp-[0-9a-f]{16}$/;
/**
 * How long before this process started a temp file must have last changed to be taken for one a
 * dead process left: a newer one may be another process's write still on its way (a slow disk).
 */
const ORPHANED_TEMP_FILE_MIN_AGE_MS = 60_000;

/**
 * Puts a rename made in `dir` on disk: until the directory itself is synced, a power cut can bring
 * back the file the rename replaced, although the write was reported done. Best effort: Windows
 * cannot open a directory, and some filesystems refuse to sync one; the write stands without it.
 */
async function syncDirectory(dir: string): Promise<void> {
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(dir, "r");
    await handle.sync();
  } catch {
    // Not supported here: the rename is made, only not yet sure to outlive a power cut.
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

// JSON-file-backed config store. Writes are atomic (write to a temp file in
// the same directory, fsync, rename, then fsync the directory) and serialized
// through a single write queue so concurrent callers never interleave writes.
export class ConfigStore {
  /** Where this store persists — named in messages that send an operator to the file. */
  readonly filePath: string;
  /** What the getters read: `saved` with the changes still waiting for their write (see update). */
  private data: PersistedConfigFile = defaultConfig();
  /** What the file holds as far as this store knows: what load() read, then each write that succeeded. */
  private saved: PersistedConfigFile = defaultConfig();
  /** The changes in `data` not written yet, in the order of their writes. */
  private readonly waiting: ((data: PersistedConfigFile) => void)[] = [];
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(opts: { filePath: string }) {
    this.filePath = opts.filePath;
  }

  /**
   * Reads the file (defaults when there is none). Leaves the temp files of writes whose process died:
   * a process that runs beside the server loads too; the server removes them (removeOrphanedTempFiles).
   */
  async load(): Promise<void> {
    await fs.promises.mkdir(path.dirname(this.filePath), { recursive: true, mode: SECRET_DIR_MODE });

    let raw: string;
    try {
      raw = await fs.promises.readFile(this.filePath, "utf8");
      await this.restrictExistingFileMode();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new ConfigFileUnreadableError(this.filePath, err);
      }
      this.loaded(defaultConfig());
      return;
    }

    try {
      this.loaded(persistedConfigSchema.parse(JSON.parse(raw)));
    } catch (err) {
      const corruptPath = this.filePath + ".corrupt-" + Date.now();
      try {
        await fs.promises.rename(this.filePath, corruptPath);
      } catch (renameErr) {
        console.error("Failed to rename corrupt config file:", renameErr);
      }
      console.error("Config file contained invalid JSON or an unexpected shape, resetting to defaults:", err);
      this.loaded(defaultConfig());
    }
  }

  private loaded(data: PersistedConfigFile): void {
    this.saved = data;
    this.data = copyOf(data);
  }

  /**
   * Removes the temp files of writes whose process died before their rename (killed, a power cut):
   * each holds a whole copy of the config, secrets included, and nothing else would ever remove it.
   * Only this file's (its name, `.tmp-` and 16 hex digits, in its directory), regular files, last
   * changed over a minute before this process started (ORPHANED_TEMP_FILE_MIN_AGE_MS). For the
   * server alone, as it starts: a process that runs beside it (stdio only, --print-token) could take
   * one of its writes on their way for one. Best effort: what cannot be listed or removed is left.
   */
  async removeOrphanedTempFiles(): Promise<void> {
    const dir = path.dirname(this.filePath);
    const base = path.basename(this.filePath);
    const changedBefore = Date.now() - process.uptime() * 1_000 - ORPHANED_TEMP_FILE_MIN_AGE_MS;
    let names: string[];
    try {
      names = await fs.promises.readdir(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (!name.startsWith(base) || !TEMP_FILE_SUFFIX.test(name.slice(base.length))) {
        continue;
      }
      const tempPath = path.join(dir, name);
      try {
        const stats = await fs.promises.lstat(tempPath);
        if (stats.isFile() && stats.mtimeMs < changedBefore) {
          await fs.promises.unlink(tempPath);
        }
      } catch {
        // Gone meanwhile, or not ours to remove: left as it is.
      }
    }
  }

  /**
   * Tightens the permissions of a config file written before this server enforced them, so an
   * upgrade actually protects existing installs rather than only new ones. Best-effort: a
   * filesystem that does not support chmod (a Windows share, some bind mounts) must not stop the
   * server from starting over a permission bit.
   */
  private async restrictExistingFileMode(): Promise<void> {
    try {
      const stats = await fs.promises.stat(this.filePath);
      // eslint-disable-next-line no-bitwise -- the permission bits of a file mode
      if ((stats.mode & 0o777) !== SECRET_FILE_MODE) {
        await fs.promises.chmod(this.filePath, SECRET_FILE_MODE);
      }
    } catch (err) {
      console.error("Could not restrict the config file's permissions (it holds the auth token):", err);
    }
  }

  // The getters return the stored value itself, not a copy (a setter stores a copy of what it is
  // given, and the store keeps no other): read it, never change it in place. A change made there
  // skips the write queue, so a failed write does not take it back and any later write saves it.
  // Nor build a value to set from a getter (read-modify-write) while a write may still be waiting:
  // the getters already read the changes waiting for their write, so the value built carries them,
  // and its write saves them even if theirs then fails.
  getServerAuthToken(): string | undefined {
    return this.data.server.authToken;
  }

  setServerAuthToken(token: string): Promise<void> {
    return this.update(token, (data, value) => {
      data.server.authToken = value;
    });
  }

  getServerPublicUrl(): string | undefined {
    return this.data.server.publicUrl;
  }

  setServerPublicUrl(url: string): Promise<void> {
    return this.update(url, (data, value) => {
      data.server.publicUrl = value;
    });
  }

  // Survives restarts so a remote OAuth client (e.g. claude.ai's connector) that already completed
  // dynamic client registration doesn't get an InvalidClientError — and get treated as fully
  // unauthorized, forcing the user to redo the connect/approve dance — just because the process
  // restarted and an in-memory-only registry would otherwise have forgotten its client_id.
  getOAuthClients(): Record<string, unknown> {
    return this.data.server.oauthClients ?? {};
  }

  setOAuthClients(clients: Record<string, unknown>): Promise<void> {
    return this.update(clients, (data, value) => {
      data.server.oauthClients = value;
    });
  }

  getOAuthTokens(): unknown {
    return this.data.server.oauthTokens;
  }

  setOAuthTokens(tokens: unknown): Promise<void> {
    return this.update(tokens, (data, value) => {
      data.server.oauthTokens = value;
    });
  }

  getServerSecurity(): unknown {
    return this.data.server.security;
  }

  setServerSecurity(security: unknown): Promise<void> {
    return this.update(security, (data, value) => {
      data.server.security = value;
    });
  }

  /**
   * Read-only on purpose: nothing in this server writes `server.transports`, and a setter would
   * invite persisting a choice that belongs to a single invocation. A stored `stdio: true` would
   * make every later `node dist/index.js` — the container's CMD — start reading stdin, which is the
   * failure `resolveTransportConfig`'s environment-wins precedence exists to prevent. Editing the
   * file by hand is the supported way to set a default, and a flag still overrides it.
   */
  getServerTransports(): unknown {
    return this.data.server.transports;
  }

  getServerTools(): unknown {
    return this.data.server.tools;
  }

  setServerTools(tools: unknown): Promise<void> {
    return this.update(tools, (data, value) => {
      data.server.tools = value;
    });
  }

  getPasskeyState(): unknown {
    return this.data.server.passkeys;
  }

  setPasskeyState(state: unknown): Promise<void> {
    return this.update(state, (data, value) => {
      data.server.passkeys = value;
    });
  }

  getPluginConfig(id: string): unknown {
    return this.data.plugins[id];
  }

  setPluginConfig(id: string, config: unknown): Promise<void> {
    return this.update(config, (data, value) => {
      data.plugins[id] = value;
    });
  }

  scoped(id: string): ScopedConfigStore {
    return {
      get: () => this.getPluginConfig(id),
      set: (config: unknown) => this.setPluginConfig(id, config),
    };
  }

  /**
   * Puts a copy of `value` in place now (the getters read it at once) and writes it at its turn in the
   * write queue: what is saved with this change, not with the changes still waiting behind it. A
   * write that fails takes its change back, so that no later write saves what its caller was told is
   * not saved (the changes waiting behind it stay). That holds for what this store keeps: a caller
   * that keeps its own state and writes it whole (OAuth clients and tokens, passkeys) still has the
   * change, and its next write saves it, which is what WholeStateWriter relies on.
   *
   * The copy (structuredClone, taken at the call) is the store's own: what the caller changes in
   * place afterwards, even before this write's turn, is neither read nor saved. A value it cannot
   * copy (a function, a class with internal state) is refused as a failed write is, by a rejection,
   * before any getter reads it.
   */
  private update<T>(value: T, put: (data: PersistedConfigFile, value: T) => void): Promise<void> {
    let copy: T;
    try {
      copy = structuredClone(value);
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }
    const change = (data: PersistedConfigFile): void => put(data, copy);
    change(this.data);
    this.waiting.push(change);
    const result = this.writeQueue.then(async () => {
      const next = copyOf(this.saved);
      change(next);
      try {
        await this.writeNow(next);
      } catch (err) {
        this.waiting.shift();
        this.data = copyOf(this.saved);
        for (const later of this.waiting) {
          later(this.data);
        }
        throw err;
      }
      this.waiting.shift();
      this.saved = next;
    });
    // Keep the queue alive even if this write fails, so later writes aren't
    // permanently blocked behind a rejected promise.
    this.writeQueue = result.catch(() => undefined);
    return result;
  }

  private async writeNow(data: PersistedConfigFile): Promise<void> {
    const dir = path.dirname(this.filePath);
    await fs.promises.mkdir(dir, { recursive: true, mode: SECRET_DIR_MODE });
    const tmpPath = path.join(dir, path.basename(this.filePath) + ".tmp-" + crypto.randomBytes(8).toString("hex"));
    const json = JSON.stringify(data, null, 2);

    // Mode on the *temp* file, before any secret is written to it: open() applies it at creation,
    // whereas a chmod after the fact leaves a window where the content is already on disk and
    // world-readable. The mode survives the rename below.
    const handle = await fs.promises.open(tmpPath, "w", SECRET_FILE_MODE);
    try {
      try {
        await handle.writeFile(json, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fs.promises.rename(tmpPath, this.filePath);
    } catch (err) {
      // The temp file holds the whole config — auth token, OAuth and passkey state included. A full
      // disk or a failed rename must not leave that copy lying next to the real one, one per
      // attempt. Best effort: the original error is the one worth reporting.
      await fs.promises.rm(tmpPath, { force: true }).catch(() => undefined);
      throw err;
    }
    await syncDirectory(dir);
  }
}

/** The pauses before each new try of a whole-state write that failed, the last one repeating: at least one. */
export type RetryDelaysMs = readonly [number, ...number[]];
export const WHOLE_STATE_RETRY_DELAYS_MS: RetryDelaysMs = [1_000, 5_000, 30_000, 60_000];
/** How long close() waits for the writes still on their way and the last try of one that failed. */
export const WHOLE_STATE_LAST_TRY_MS = 2_000;
/** A write that keeps failing is logged when it first fails in the background, then at most this often. */
export const WHOLE_STATE_LOG_EVERY_MS = 60 * 60 * 1_000;

/**
 * Puts an entry an addition pushed out back where it was, first: for a map kept oldest first (or least
 * recently used first), what made room was its first entry.
 */
export function putBackFirst<K, V>(map: Map<K, V>, key: K, value: V): void {
  const rest = [...map];
  map.clear();
  map.set(key, value);
  for (const [otherKey, otherValue] of rest) {
    map.set(otherKey, otherValue);
  }
}

/** What a failed write is logged with: its message, not the error, whose fields could carry anything. */
function failureText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Saves state that a caller keeps in memory and writes whole each time: OAuth clients and tokens,
 * passkeys and their sessions. Those callers change their memory first, so a revocation is in force
 * at once; a write that then fails leaves the file behind, and a restart would read it and bring the
 * revoked credential back. So a failed write is tried again in the background until one lands, and
 * once more at close() (the server is stopping: the next start reads the file). The caller is still
 * told its write failed. Each try writes the state as it is at that moment, so any write that lands
 * (a retry, or the caller's next change) carries every change before it and ends the retries.
 *
 * An addition (a grant, a session, a registration) is the other way round: its caller is told it
 * failed, so nobody holds what it made, and the retries must not save it. It is written with
 * saveAddition(), which takes it back when its write fails.
 */
export class WholeStateWriter {
  /** The next background try, while a write is failing. */
  private retryTimer: NodeJS.Timeout | undefined;
  /**
   * The file may not hold the state as it is: set as each write starts (it may yet fail), cleared once
   * one lands with no other still on its way.
   */
  private unsaved = false;
  /** The writes started and not settled yet, whoever started them: close() waits for them. */
  private readonly inFlight = new Set<Promise<void>>();
  /** Background tries failed since the last write that landed: picks the next pause. */
  private failedTries = 0;
  /** A write failed since the last one that landed: that landing is logged. */
  private failing = false;
  /** When a background failure was last logged, while writes keep failing. */
  private loggedAt: number | undefined;
  private closed = false;

  constructor(
    /** Writes the caller's whole state as it is when called. */
    private readonly write: () => Promise<void>,
    /** What the state is, for the log. */
    private readonly what: string,
    private readonly retryDelaysMs: RetryDelaysMs = WHOLE_STATE_RETRY_DELAYS_MS,
    private readonly logEveryMs = WHOLE_STATE_LOG_EVERY_MS,
  ) {}

  /** Writes now. A failure is thrown to the caller, and tried again in the background until a write lands. */
  async save(): Promise<void> {
    try {
      await this.attempt();
    } catch (err) {
      this.failing = true;
      this.retryLater();
      throw err;
    }
  }

  /**
   * Writes an addition now. If the write fails, `undo` takes the addition back before the failure is
   * thrown to the caller: it removes what the addition put in (only that: other changes made since
   * stay) and puts back what it pushed out, unless a revocation came since. The state as it then is
   * is written again, tried again until a write lands like any other: a write queued meanwhile may
   * have saved the addition.
   */
  async saveAddition(undo: () => void): Promise<void> {
    try {
      await this.attempt();
    } catch (err) {
      this.failing = true;
      undo();
      void this.save().catch(() => undefined);
      throw err;
    }
  }

  /**
   * Stops the background tries. First waits for the writes still on their way (one may yet fail),
   * then, if the state is still not saved, makes one last try: `lastTryMs` bounds the whole wait. A
   * write asked for later is still made, but not tried again.
   */
  async close(lastTryMs = WHOLE_STATE_LAST_TRY_MS): Promise<void> {
    this.closed = true;
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    let timeout: NodeJS.Timeout | undefined;
    const late = new Promise<"late">((resolve) => (timeout = setTimeout(() => resolve("late"), lastTryMs)));
    try {
      while (this.inFlight.size > 0) {
        // No last try behind a write that does not end: it would wait for it.
        if ((await Promise.race([Promise.allSettled(this.inFlight), late])) === "late") {
          return;
        }
      }
      if (!this.unsaved) {
        return;
      }
      const lastTry = this.attempt().catch((err: unknown) =>
        console.error(`[config] ${this.what}: still not saved as the server stops (${failureText(err)}).`),
      );
      await Promise.race([lastTry, late]);
    } finally {
      clearTimeout(timeout);
    }
  }

  /** One write of the state as it is now, whoever asks for it. */
  private async attempt(): Promise<void> {
    this.unsaved = true;
    const write = this.write();
    this.inFlight.add(write);
    try {
      await write;
    } finally {
      this.inFlight.delete(write);
    }
    this.landed();
  }

  private retryLater(): void {
    if (this.closed || this.retryTimer !== undefined) {
      return;
    }
    const delay = this.retryDelaysMs[Math.min(this.failedTries, this.retryDelaysMs.length - 1)];
    const timer = setTimeout(() => void this.retry(timer), delay);
    timer.unref();
    this.retryTimer = timer;
  }

  private async retry(timer: NodeJS.Timeout): Promise<void> {
    if (this.retryTimer !== timer) {
      return;
    }
    this.retryTimer = undefined;
    try {
      await this.attempt();
    } catch (err) {
      this.failing = true;
      this.failedTries += 1;
      // A disk that stays full or read-only fails every try: the first failure says so, then the log
      // only reminds, so that it does not fill up with the same line.
      const now = Date.now();
      if (this.loggedAt === undefined || now - this.loggedAt >= this.logEveryMs) {
        this.loggedAt = now;
        console.error(
          `[config] ${this.what}: still not saved (try ${this.failedTries + 1} failed: ${failureText(err)}), trying again; ` +
            "logged again at most hourly while it fails.",
        );
      }
      this.retryLater();
    }
  }

  private landed(): void {
    // A later write still on its way carries a newer state, and may yet fail: its outcome decides.
    if (this.inFlight.size > 0) {
      return;
    }
    if (this.failing) {
      console.error(`[config] ${this.what}: saved now.`);
    }
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.unsaved = false;
    this.failedTries = 0;
    this.failing = false;
    this.loggedAt = undefined;
  }
}
