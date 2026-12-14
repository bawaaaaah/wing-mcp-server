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

// JSON-file-backed config store. Writes are atomic (write to a temp file in
// the same directory, fsync, then rename) and serialized through a single
// write queue so concurrent callers never interleave writes.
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

  getServerAuthToken(): string | undefined {
    return this.data.server.authToken;
  }

  setServerAuthToken(token: string): Promise<void> {
    return this.update((data) => {
      data.server.authToken = token;
    });
  }

  getServerPublicUrl(): string | undefined {
    return this.data.server.publicUrl;
  }

  setServerPublicUrl(url: string): Promise<void> {
    return this.update((data) => {
      data.server.publicUrl = url;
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
    return this.update((data) => {
      data.server.oauthClients = clients;
    });
  }

  getOAuthTokens(): unknown {
    return this.data.server.oauthTokens;
  }

  setOAuthTokens(tokens: unknown): Promise<void> {
    return this.update((data) => {
      data.server.oauthTokens = tokens;
    });
  }

  getServerSecurity(): unknown {
    return this.data.server.security;
  }

  setServerSecurity(security: unknown): Promise<void> {
    return this.update((data) => {
      data.server.security = security;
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
    return this.update((data) => {
      data.server.tools = tools;
    });
  }

  getPasskeyState(): unknown {
    return this.data.server.passkeys;
  }

  setPasskeyState(state: unknown): Promise<void> {
    return this.update((data) => {
      data.server.passkeys = state;
    });
  }

  getPluginConfig(id: string): unknown {
    return this.data.plugins[id];
  }

  setPluginConfig(id: string, config: unknown): Promise<void> {
    return this.update((data) => {
      data.plugins[id] = config;
    });
  }

  scoped(id: string): ScopedConfigStore {
    return {
      get: () => this.getPluginConfig(id),
      set: (config: unknown) => this.setPluginConfig(id, config),
    };
  }

  /**
   * Makes `change` now (the getters read it at once) and writes it at its turn in the write queue:
   * what is saved with this change, not with the changes still waiting behind it. A write that fails
   * takes its change back, so that no later write saves what its caller was told is not saved (the
   * changes waiting behind it stay).
   */
  private update(change: (data: PersistedConfigFile) => void): Promise<void> {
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
        for (const later of this.waiting) later(this.data);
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
  }
}
