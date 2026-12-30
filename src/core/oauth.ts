import crypto from "node:crypto";
import type { Response } from "express";
import express from "express";
import { z } from "zod";
import {
  InvalidGrantError,
  InvalidTargetError,
  InvalidTokenError,
  TooManyRequestsError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import type { AuthorizationParams, OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import { getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from "@modelcontextprotocol/sdk/server/auth/router.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import {
  OAuthClientInformationFullSchema,
  type OAuthClientInformationFull,
  type OAuthTokenRevocationRequest,
  type OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { checkResourceAllowed } from "@modelcontextprotocol/sdk/shared/auth-utils.js";
import { tokensMatch } from "./auth.js";
import { bodyField, bodyString } from "./http-body.js";
import { putBackFirst, WholeStateWriter, type ConfigStore, type RetryDelaysMs } from "./config-store.js";
import { PasskeyError, type PasskeyService } from "./passkeys.js";

/**
 * What an OAuth client gets is its own pair of opaque tokens — never the server's master token.
 *
 * It used to be handed the master token itself as its access_token: no expiry, no way to cut one
 * client off without rotating the secret every other client and the dashboard share, and full
 * dashboard access for anything that had completed the flow once. Now each grant mints an access
 * token (short-lived) and a refresh token (rotated on every use), stored only as SHA-256 hashes,
 * valid on /mcp alone, and revocable per client from the dashboard or through RFC 7009 /revoke.
 */
const ACCESS_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
/** Sliding: every refresh issues a new refresh token with a fresh lifetime. */
const REFRESH_TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000;
/** A client that keeps re-running the flow instead of refreshing must not accumulate grants forever. */
const MAX_GRANTS_PER_CLIENT = 10;
const ACCESS_TOKEN_PREFIX = "wmcp_at_";
const REFRESH_TOKEN_PREFIX = "wmcp_rt_";

// /register and /authorize are reachable pre-auth by OAuth-flow design, so an abandoned flow (closed
// tab, a client that re-registers instead of caching its client_id) must not grow these maps forever
// on a server meant to stay up for weeks. `pending`/`codes` represent a short in-flight OAuth step —
// standard practice is a few minutes, not indefinite — and are both lazily checked on lookup AND
// actively swept, since an abandoned entry is by definition never looked up again. `clients` has no
// natural expiry (a legitimate client may reconnect after days), so it's bounded by size instead:
// at the cap, the least recently used registration that holds no live grant makes room — and when
// every one of them does, registration is refused. Anonymous /register must never be a way to push
// out (and log out) a client the operator approved.
const PENDING_TTL_MS = 10 * 60 * 1000;
const CODE_TTL_MS = 5 * 60 * 1000;
const SWEEP_INTERVAL_MS = 60 * 1000;
const CLIENTS_STORE_MAX_SIZE = 1000;

function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token, "utf8").digest("hex");
}

// Persisted via `configStore` (when given) so a client that already completed dynamic registration
// (e.g. claude.ai's remote MCP connector) isn't forgotten on the next process restart — without
// this its cached client_id gets InvalidClientError on the next /authorize or /token call and the
// connector shows as fully disconnected, forcing the user to redo the whole connect/approve flow
// for no reason other than the server having restarted.
class InMemoryClientsStore implements OAuthRegisteredClientsStore {
  /** Kept in least-recently-used-first order (in memory; a restart falls back to registration order). */
  private readonly clients = new Map<string, OAuthClientInformationFull>();
  /**
   * Writes the registrations whole; a removal whose write fails is tried again, a registration whose
   * write fails is taken back.
   */
  private readonly writer: WholeStateWriter | undefined;
  /** Counts the removals, found or not: a registration taken back puts back what it pushed out only if none came since. */
  private removals = 0;
  /** The registrations taken back (their write failed): another's undo never puts one back. */
  private readonly takenBack = new WeakSet<OAuthClientInformationFull>();

  constructor(
    configStore?: ConfigStore,
    /** Whether a registration may be dropped to make room: only one nothing depends on. */
    private readonly isEvictable: (clientId: string) => boolean = () => true,
    /** Told about a registration evicted to make room, so anything left of it dies with it. */
    private readonly onEvicted?: (clientId: string) => void,
    saveRetryDelaysMs?: RetryDelaysMs,
  ) {
    this.writer =
      configStore &&
      new WholeStateWriter(() => configStore.setOAuthClients(Object.fromEntries(this.clients)), "OAuth clients", saveRetryDelaysMs);
    if (configStore) {
      for (const [clientId, raw] of Object.entries(configStore.getOAuthClients())) {
        const parsed = OAuthClientInformationFullSchema.safeParse(raw);
        if (!parsed.success || parsed.data.client_id !== clientId) {
          console.error("Ignoring a malformed persisted OAuth client:", clientId);
          continue;
        }
        this.clients.set(clientId, parsed.data);
      }
    }
  }

  getClient(clientId: string): OAuthClientInformationFull | undefined {
    const client = this.clients.get(clientId);
    if (client !== undefined) {
      // Every /authorize, /token and /revoke looks its client up: moving it to the back keeps the
      // map in least-recently-used order for eviction.
      this.clients.delete(clientId);
      this.clients.set(clientId, client);
    }
    return client;
  }

  /** Read without counting as a use. */
  peekClient(clientId: string): OAuthClientInformationFull | undefined {
    return this.clients.get(clientId);
  }

  list(): OAuthClientInformationFull[] {
    return [...this.clients.values()];
  }

  // The register handler (SDK) already fills in client_id/client_id_issued_at before calling this.
  async registerClient(client: OAuthClientInformationFull): Promise<OAuthClientInformationFull> {
    const removals = this.removals;
    let victim: OAuthClientInformationFull | undefined;
    if (this.clients.size >= CLIENTS_STORE_MAX_SIZE) {
      for (const [clientId, registered] of this.clients) {
        if (this.isEvictable(clientId)) {
          victim = registered;
          break;
        }
      }
      if (victim === undefined) {
        throw new TooManyRequestsError("Too many registered clients; try again later");
      }
      this.clients.delete(victim.client_id);
      this.onEvicted?.(victim.client_id);
    }
    this.clients.set(client.client_id, client);
    await this.writer?.saveAddition(() => {
      this.takenBack.add(client);
      if (this.clients.get(client.client_id) === client) {
        this.clients.delete(client.client_id);
      }
      // The victim may be a registration whose own write was on its way, and failed: it stays out.
      if (victim === undefined || this.takenBack.has(victim) || this.removals !== removals || this.clients.has(victim.client_id)) {
        return;
      }
      putBackFirst(this.clients, victim.client_id, victim);
    });
    return client;
  }

  async remove(clientId: string): Promise<boolean> {
    this.removals += 1;
    if (!this.clients.delete(clientId)) {
      return false;
    }
    await this.persist();
    return true;
  }

  /** Stops retrying a write that failed, after one last try. */
  async close(): Promise<void> {
    await this.writer?.close();
  }

  private async persist(): Promise<void> {
    await this.writer?.save();
  }
}

const storedTokenSchema = z.object({
  hash: z.string(),
  kind: z.enum(["access", "refresh"]),
  clientId: z.string(),
  /** Ties an access token to the refresh token of the same grant, so one revocation ends both. */
  grantId: z.string(),
  scopes: z.array(z.string()),
  resource: z.string().optional(),
  createdAt: z.number(),
  expiresAt: z.number(),
});
type StoredToken = z.infer<typeof storedTokenSchema>;

/**
 * Issued tokens, by hash. Persisted so a restart neither logs every client out nor resurrects a
 * revoked one; one malformed entry is dropped on its own rather than failing the whole set.
 */
class OAuthTokenStore {
  private readonly tokens = new Map<string, StoredToken>();
  /** Writes the token set whole; a revocation whose write fails is tried again, a grant whose write fails is taken back. */
  private readonly writer: WholeStateWriter | undefined;
  /** Counts the revocations, found or not: a grant taken back puts back what it pushed out only if none came since. */
  private revocations = 0;
  /** The grants whose write has not landed yet: they may still be taken back, so no other grant counts them or pushes them out. */
  private readonly grantsOnTheirWay = new Set<string>();
  /** The tokens of grants taken back (their write failed): another grant's undo never puts one back. */
  private readonly takenBack = new WeakSet<StoredToken>();

  constructor(configStore?: ConfigStore, saveRetryDelaysMs?: RetryDelaysMs) {
    this.writer =
      configStore && new WholeStateWriter(() => configStore.setOAuthTokens([...this.tokens.values()]), "OAuth tokens", saveRetryDelaysMs);
    const raw = configStore?.getOAuthTokens();
    if (!Array.isArray(raw)) {
      return;
    }
    const now = Date.now();
    for (const entry of raw) {
      const parsed = storedTokenSchema.safeParse(entry);
      if (!parsed.success) {
        console.error("Ignoring a malformed persisted OAuth token:", parsed.error.message);
        continue;
      }
      if (parsed.data.expiresAt > now) {
        this.tokens.set(parsed.data.hash, parsed.data);
      }
    }
  }

  /** A fresh grant: one access token and one refresh token sharing a grant id. */
  async issue(clientId: string, scopes: string[], resource: string | undefined): Promise<OAuthTokens> {
    return this.grant([], clientId, scopes, resource);
  }

  /**
   * A refresh: the old grant is dropped and its replacement minted, in memory, then written once.
   * Two writes (revoke, then issue) left a window — and, if the second failed, a state on disk —
   * where the client had lost its old tokens without having new ones it could rely on. If the write
   * fails, the replacement is taken back and the old grant kept: the client can refresh again.
   */
  async rotate(oldGrantId: string, clientId: string, scopes: string[], resource: string | undefined): Promise<OAuthTokens> {
    return this.grant(this.dropGrant(oldGrantId), clientId, scopes, resource);
  }

  /**
   * Mints a grant, the client's oldest beyond the limit pushed out, and writes it with `spent` (what
   * it replaces) gone. A write that fails takes the grant back and puts back what it took out, unless
   * a revocation came since: then nothing comes back.
   */
  private async grant(spent: StoredToken[], clientId: string, scopes: string[], resource: string | undefined): Promise<OAuthTokens> {
    const revocations = this.revocations;
    this.sweep();
    const pushedOut = [...spent, ...this.enforceGrantLimit(clientId)];
    const { tokens, minted } = this.mint(clientId, scopes, resource);
    const grantId = minted[0].grantId;
    this.grantsOnTheirWay.add(grantId);
    try {
      await this.writer?.saveAddition(() => {
        for (const stored of minted) {
          this.takenBack.add(stored);
          if (this.tokens.get(stored.hash) === stored) {
            this.tokens.delete(stored.hash);
          }
        }
        if (this.revocations !== revocations) {
          return;
        }
        for (const stored of pushedOut) {
          if (!this.takenBack.has(stored) && !this.tokens.has(stored.hash)) {
            this.tokens.set(stored.hash, stored);
          }
        }
      });
    } finally {
      this.grantsOnTheirWay.delete(grantId);
    }
    return tokens;
  }

  private mint(clientId: string, scopes: string[], resource: string | undefined): { tokens: OAuthTokens; minted: [StoredToken, StoredToken] } {
    const grantId = crypto.randomUUID();
    const now = Date.now();
    const accessToken = ACCESS_TOKEN_PREFIX + crypto.randomBytes(32).toString("base64url");
    const refreshToken = REFRESH_TOKEN_PREFIX + crypto.randomBytes(32).toString("base64url");
    const common = { clientId, grantId, scopes, ...(resource ? { resource } : {}), createdAt: now };
    const minted: [StoredToken, StoredToken] = [
      { ...common, hash: hashToken(accessToken), kind: "access", expiresAt: now + ACCESS_TOKEN_TTL_MS },
      { ...common, hash: hashToken(refreshToken), kind: "refresh", expiresAt: now + REFRESH_TOKEN_TTL_MS },
    ];
    for (const stored of minted) {
      this.tokens.set(stored.hash, stored);
    }
    return {
      tokens: {
        access_token: accessToken,
        token_type: "bearer",
        expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
        refresh_token: refreshToken,
        scope: scopes.join(" "),
      },
      minted,
    };
  }

  /** Synchronous: runs on every /mcp request. */
  findValid(token: string, kind: StoredToken["kind"]): StoredToken | undefined {
    const stored = this.tokens.get(hashToken(token));
    if (!stored || stored.kind !== kind || Date.now() > stored.expiresAt) {
      return undefined;
    }
    return stored;
  }

  /**
   * RFC 7009: ends the grant `token` belongs to (its access and refresh token together), if it is
   * `clientId`'s. A revocation even when nothing is found: the token may be one a refresh still on its
   * way has spent, and that refresh, if its write fails, must not bring it back.
   */
  async revoke(token: string, clientId: string): Promise<void> {
    this.revocations += 1;
    const stored = this.findValid(token, "access") ?? this.findValid(token, "refresh");
    if (stored?.clientId === clientId && this.dropGrant(stored.grantId).length > 0) {
      await this.persist();
    }
  }

  /** What it removed. */
  private dropGrant(grantId: string): StoredToken[] {
    const removed: StoredToken[] = [];
    for (const [hash, stored] of this.tokens) {
      if (stored.grantId === grantId) {
        this.tokens.delete(hash);
        removed.push(stored);
      }
    }
    return removed;
  }

  async revokeClient(clientId: string): Promise<number> {
    this.revocations += 1;
    let removed = 0;
    for (const [hash, stored] of this.tokens) {
      if (stored.clientId === clientId) {
        this.tokens.delete(hash);
        removed += 1;
      }
    }
    if (removed > 0) {
      await this.persist();
    }
    return removed;
  }

  summarize(clientId: string): { activeGrants: number; lastIssuedAt: number | null } {
    const grants = new Set<string>();
    let lastIssuedAt: number | null = null;
    const now = Date.now();
    for (const stored of this.tokens.values()) {
      if (stored.clientId !== clientId || now > stored.expiresAt) {
        continue;
      }
      grants.add(stored.grantId);
      lastIssuedAt = Math.max(lastIssuedAt ?? 0, stored.createdAt);
    }
    return { activeGrants: grants.size, lastIssuedAt };
  }

  sweep(): boolean {
    const now = Date.now();
    let changed = false;
    for (const [hash, stored] of this.tokens) {
      if (now > stored.expiresAt) {
        this.tokens.delete(hash);
        changed = true;
      }
    }
    return changed;
  }

  /**
   * Makes room for one more grant of the client: what it removed. Among the grants that hold: one on
   * its way neither counts nor is pushed out, since its write may yet fail and take it back (a burst
   * of grants at once can then go over the limit, until the next grant).
   */
  private enforceGrantLimit(clientId: string): StoredToken[] {
    const grants = new Map<string, number>();
    for (const stored of this.tokens.values()) {
      if (stored.clientId === clientId && !this.grantsOnTheirWay.has(stored.grantId)) {
        grants.set(stored.grantId, stored.createdAt);
      }
    }
    const oldestFirst = [...grants.entries()].sort((a, b) => a[1] - b[1]);
    return oldestFirst
      .slice(0, Math.max(0, oldestFirst.length - MAX_GRANTS_PER_CLIENT + 1))
      .flatMap(([grantId]) => this.dropGrant(grantId));
  }

  /** Stops retrying a write that failed, after one last try. */
  async close(): Promise<void> {
    await this.writer?.close();
  }

  private async persist(): Promise<void> {
    await this.writer?.save();
  }
}

interface PendingAuthorization {
  client: OAuthClientInformationFull;
  params: AuthorizationParams;
  createdAt: number;
}

interface IssuedCode {
  clientId: string;
  params: AuthorizationParams;
  createdAt: number;
}

/** What the dashboard shows for one registered client. Never includes a secret or a token. */
export interface OAuthClientSummary {
  clientId: string;
  clientName?: string;
  redirectUris: string[];
  registeredAt: string | null;
  activeGrants: number;
  lastTokenIssuedAt: string | null;
}

export interface WingOAuthProviderOptions {
  /** The pauses before each new try of a client or token write that failed (tests shorten them). */
  saveRetryDelaysMs?: RetryDelaysMs;
}

/**
 * A minimal OAuth 2.1 authorization server in front of /mcp, for the clients (most remote "web AI"
 * connectors) that require an OAuth flow and refuse to let a user paste a token. The user approves
 * a client once, with the master token or a passkey, on the approval page below; the client then
 * holds tokens of its own, good for /mcp only. The master token itself keeps working as a direct
 * Bearer credential, exactly as before.
 */
export class WingOAuthProvider implements OAuthServerProvider {
  readonly clientsStore: InMemoryClientsStore;
  private readonly tokens: OAuthTokenStore;

  private readonly pending = new Map<string, PendingAuthorization>();
  private readonly codes = new Map<string, IssuedCode>();
  private readonly sweepTimer: NodeJS.Timeout;

  constructor(
    private readonly authToken: string,
    configStore?: ConfigStore,
    /** The protected resource (this server's /mcp URL). When given, an authorization request naming
     * another resource is refused, and a token bound to another resource is not accepted. */
    private readonly resourceServerUrl?: URL,
    options: WingOAuthProviderOptions = {},
  ) {
    this.tokens = new OAuthTokenStore(configStore, options.saveRetryDelaysMs);
    this.clientsStore = new InMemoryClientsStore(
      configStore,
      (clientId) => this.isEvictable(clientId),
      (clientId) => this.forgetInFlight(clientId),
      options.saveRetryDelaysMs,
    );
    this.sweepTimer = setInterval(() => this.sweepExpired(), SWEEP_INTERVAL_MS);
    this.sweepTimer.unref();
  }

  /**
   * Stops the background sweep and the retries of a write that failed — call on shutdown. A revocation
   * whose write is still failing gets one last try first (bounded), since the next start reads the file.
   */
  async close(): Promise<void> {
    clearInterval(this.sweepTimer);
    await Promise.all([this.tokens.close(), this.clientsStore.close()]);
  }

  private sweepExpired(): void {
    const now = Date.now();
    for (const [id, entry] of this.pending) {
      if (now - entry.createdAt > PENDING_TTL_MS) {
        this.pending.delete(id);
      }
    }
    for (const [code, entry] of this.codes) {
      if (now - entry.createdAt > CODE_TTL_MS) {
        this.codes.delete(code);
      }
    }
    // In memory only: the next write persists the pruned set, and a restart drops expired
    // entries on load anyway.
    this.tokens.sweep();
  }

  /** A registration with no live grant and no authorization in flight: nothing depends on it. */
  private isEvictable(clientId: string): boolean {
    if (this.tokens.summarize(clientId).activeGrants > 0) {
      return false;
    }
    for (const pending of this.pending.values()) {
      if (pending.client.client_id === clientId) {
        return false;
      }
    }
    for (const issued of this.codes.values()) {
      if (issued.clientId === clientId) {
        return false;
      }
    }
    return true;
  }

  private forgetInFlight(clientId: string): void {
    for (const [code, issued] of this.codes) {
      if (issued.clientId === clientId) {
        this.codes.delete(code);
      }
    }
    for (const [id, pending] of this.pending) {
      if (pending.client.client_id === clientId) {
        this.pending.delete(id);
      }
    }
  }

  /** RFC 8707: a token is only ever minted for (and accepted on) this server's own MCP endpoint. */
  private resourceAllowed(resource: string | URL | undefined): boolean {
    if (resource === undefined || this.resourceServerUrl === undefined) {
      return true;
    }
    try {
      return checkResourceAllowed({ requestedResource: resource, configuredResource: this.resourceServerUrl });
    } catch {
      return false;
    }
  }

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    if (!this.resourceAllowed(params.resource)) {
      // The SDK's authorize handler turns this into an error redirect to the (already validated)
      // redirect_uri, as RFC 6749 §4.1.2.1 asks.
      throw new InvalidTargetError("This authorization server only issues tokens for " + String(this.resourceServerUrl?.href));
    }
    const requestId = crypto.randomUUID();
    this.pending.set(requestId, { client, params, createdAt: Date.now() });
    res.redirect(302, "/oauth/approve?request_id=" + encodeURIComponent(requestId));
  }

  private findCode(client: OAuthClientInformationFull, authorizationCode: string): IssuedCode {
    const issued = this.codes.get(authorizationCode);
    if (!issued || issued.clientId !== client.client_id || Date.now() - issued.createdAt > CODE_TTL_MS) {
      throw new InvalidGrantError("Invalid authorization code");
    }
    return issued;
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, authorizationCode: string): Promise<string> {
    return this.findCode(client, authorizationCode).params.codeChallenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
  ): Promise<OAuthTokens> {
    const issued = this.findCode(client, authorizationCode);
    // RFC 6749 §4.1.3: a redirect_uri sent to /token must be the one the code was issued for.
    if (redirectUri !== undefined && redirectUri !== issued.params.redirectUri) {
      throw new InvalidGrantError("redirect_uri does not match the one this code was issued for");
    }
    this.codes.delete(authorizationCode);
    return this.tokens.issue(client.client_id, issued.params.scopes ?? [], issued.params.resource?.href);
  }

  /** Rotating: the refresh token presented is spent, and the whole grant is replaced. */
  async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string, scopes?: string[]): Promise<OAuthTokens> {
    const stored = this.tokens.findValid(refreshToken, "refresh");
    if (!stored || stored.clientId !== client.client_id) {
      throw new InvalidGrantError("Invalid refresh token");
    }
    // A refresh may narrow the grant's scopes, never widen them.
    const granted = scopes?.length ? scopes.filter((scope) => stored.scopes.includes(scope)) : stored.scopes;
    return this.tokens.rotate(stored.grantId, client.client_id, granted, stored.resource);
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    if (tokensMatch(token, this.authToken)) {
      // The master token, presented directly. It has no lifetime of its own; the expiry here only
      // satisfies the SDK's middleware, which rejects an AuthInfo without one as expired.
      return { token, clientId: "static-token", scopes: [], expiresAt: Math.floor(Date.now() / 1000) + 3600 };
    }
    const stored = this.tokens.findValid(token, "access");
    if (!stored || !this.clientsStore.peekClient(stored.clientId)) {
      throw new InvalidTokenError("Invalid token");
    }
    // A token persisted before /authorize checked the resource may name another one.
    if (!this.resourceAllowed(stored.resource)) {
      throw new InvalidTokenError("Token was issued for another resource");
    }
    return {
      token,
      clientId: stored.clientId,
      scopes: stored.scopes,
      expiresAt: Math.floor(stored.expiresAt / 1000),
      ...(stored.resource ? { resource: new URL(stored.resource) } : {}),
    };
  }

  /** RFC 7009. Unknown or foreign tokens are ignored, as the RFC requires, rather than reported. */
  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    await this.tokens.revoke(request.token, client.client_id);
  }

  listClients(): OAuthClientSummary[] {
    return this.clientsStore.list().map((client) => {
      const { activeGrants, lastIssuedAt } = this.tokens.summarize(client.client_id);
      return {
        clientId: client.client_id,
        clientName: client.client_name,
        redirectUris: client.redirect_uris.map(String),
        registeredAt: client.client_id_issued_at ? new Date(client.client_id_issued_at * 1000).toISOString() : null,
        activeGrants,
        lastTokenIssuedAt: lastIssuedAt === null ? null : new Date(lastIssuedAt).toISOString(),
      };
    });
  }

  /**
   * Forgets the client and every token it holds; it has to register and be approved again. Both at
   * once, each written whole: one whose write fails does not keep the other from being in force (and
   * tried again until it lands); the first failure is thrown.
   */
  async revokeClient(clientId: string): Promise<boolean> {
    this.forgetInFlight(clientId);
    const [tokens, registration] = await Promise.allSettled([this.tokens.revokeClient(clientId), this.clientsStore.remove(clientId)]);
    if (tokens.status === "rejected") {
      throw tokens.reason;
    }
    if (registration.status === "rejected") {
      throw registration.reason;
    }
    return registration.value;
  }

  resolvePending(requestId: string): PendingAuthorization | undefined {
    const pending = this.pending.get(requestId);
    if (!pending || Date.now() - pending.createdAt > PENDING_TTL_MS) {
      return undefined;
    }
    return pending;
  }

  // Turns a pending authorization into a one-time code and returns the client's redirect_uri to send
  // the browser to, exactly like OAuthServerProvider.authorize() would have done directly had it not
  // needed an interim page to collect the token (or a passkey) first.
  approve(requestId: string): string | undefined {
    const pending = this.resolvePending(requestId);
    if (!pending) {
      return undefined;
    }
    this.pending.delete(requestId);

    const code = crypto.randomUUID();
    this.codes.set(code, { clientId: pending.client.client_id, params: pending.params, createdAt: Date.now() });

    const target = new URL(pending.params.redirectUri);
    target.searchParams.set("code", code);
    if (pending.params.state !== undefined) {
      target.searchParams.set("state", pending.params.state);
    }
    return target.href;
  }
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => {
    switch (char) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

// Inline rather than bundled: this page is served by the server itself, outside the dashboard SPA.
// It only has to turn the JSON options from /api/auth/passkeys/login/options into what
// navigator.credentials.get() takes (base64url strings -> ArrayBuffers) and back again.
const PASSKEY_APPROVAL_SCRIPT = `(() => {
  const section = document.getElementById("passkey");
  if (!section || !window.PublicKeyCredential) return;
  section.hidden = false;
  const button = document.getElementById("passkey-button");
  const errorEl = document.getElementById("passkey-error");
  const toBuf = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0)).buffer;
  const toB64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
  const readError = async (res, fallback) => { try { return (await res.json()).error || fallback; } catch { return fallback; } };
  button.addEventListener("click", async () => {
    button.disabled = true;
    errorEl.textContent = "";
    try {
      const optionsRes = await fetch("/api/auth/passkeys/login/options", { method: "POST" });
      if (!optionsRes.ok) throw new Error(await readError(optionsRes, "Passkey unavailable."));
      const options = await optionsRes.json();
      const credential = await navigator.credentials.get({
        publicKey: {
          challenge: toBuf(options.challenge),
          rpId: options.rpId,
          timeout: options.timeout,
          userVerification: options.userVerification,
          allowCredentials: (options.allowCredentials || []).map((c) => ({ ...c, id: toBuf(c.id) })),
        },
      });
      const r = credential.response;
      const verifyRes = await fetch("/oauth/approve/passkey", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          request_id: section.dataset.requestId,
          response: {
            id: credential.id,
            rawId: toB64u(credential.rawId),
            type: credential.type,
            clientExtensionResults: credential.getClientExtensionResults(),
            authenticatorAttachment: credential.authenticatorAttachment || undefined,
            response: {
              clientDataJSON: toB64u(r.clientDataJSON),
              authenticatorData: toB64u(r.authenticatorData),
              signature: toB64u(r.signature),
              userHandle: r.userHandle ? toB64u(r.userHandle) : undefined,
            },
          },
        }),
      });
      if (!verifyRes.ok) throw new Error(await readError(verifyRes, "Passkey rejected."));
      window.location.href = (await verifyRes.json()).redirectTo;
    } catch (err) {
      errorEl.textContent = err && err.name === "NotAllowedError" ? "Passkey cancelled or rejected." : String((err && err.message) || err);
      button.disabled = false;
    }
  });
})();`;

/** The page of /oauth/approve (exported for its tests). */
export function renderApprovalPage(opts: {
  requestId: string;
  clientName: string;
  redirectUri: string;
  error?: string;
  passkeysAvailable?: boolean;
}): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Authorize access</title>
<link rel="icon" href="data:,">
<style>
  :root { color-scheme: light dark; --bg: #fff; --text: #1a1a1a; --muted: #666; --inset: #f4f4f5; --border: #e0e0e2; --action: #111; --on-action: #fff; --error: #b00020; }
  @media (prefers-color-scheme: dark) {
    :root { --bg: #18181b; --text: #f4f4f5; --muted: #a1a1aa; --inset: #27272a; --border: #3f3f46; --action: #f4f4f5; --on-action: #18181b; --error: #ff8a9a; }
  }
  body { font-family: system-ui, sans-serif; max-width: 420px; margin: 10vh auto; padding: 0 1.5rem; color: var(--text); background: var(--bg); overflow-wrap: anywhere; }
  input { width: 100%; min-height: 44px; padding: .6rem; font-size: 1rem; box-sizing: border-box; margin: .5rem 0; color: inherit; background: var(--bg); border: 1px solid var(--muted); border-radius: 4px; }
  button { width: 100%; min-height: 44px; padding: .6rem; font-size: 1rem; background: var(--action); color: var(--on-action); border: none; border-radius: 4px; cursor: pointer; }
  button:disabled { opacity: .6; cursor: default; }
  .error { color: var(--error); font-size: .9rem; }
  .separator { text-align: center; color: var(--muted); font-size: .9rem; margin: 1.25rem 0 .5rem; }
  .target { background: var(--inset); border: 1px solid var(--border); border-radius: 4px; padding: .6rem .75rem; margin: 1rem 0; }
  .target dt { color: var(--muted); font-size: .8rem; text-transform: uppercase; letter-spacing: .04em; }
  .target dd { margin: .15rem 0 0; font-family: ui-monospace, monospace; font-size: .9rem; word-break: break-all; }
</style>
</head>
<body>
  <h2>Authorize access</h2>
  <p><strong>${escapeHtml(opts.clientName)}</strong> is asking to connect to this Wing MCP server.</p>
  <!-- The name above is whatever the client called itself at registration, which anyone can do:
       it identifies nothing. The redirect target is the part that actually says where the access
       is going, so it is shown rather than left for the user to take on trust. -->
  <dl class="target">
    <dt>The authorization will be sent to</dt>
    <dd>${escapeHtml(opts.redirectUri)}</dd>
  </dl>
  <p>Only authorize if this is the address of the client you are connecting right now. It will get tokens of its own for the MCP endpoint, which you can revoke from the dashboard's Overview page (OAuth clients).</p>
  ${opts.error ? `<p class="error">${escapeHtml(opts.error)}</p>` : ""}
  ${
    opts.passkeysAvailable
      ? `<div id="passkey" data-request-id="${escapeHtml(opts.requestId)}" hidden>
    <button type="button" id="passkey-button">Authorize with a passkey</button>
    <p class="error" id="passkey-error" role="alert"></p>
    <p class="separator">or with the server's auth token</p>
  </div>`
      : ""
  }
  <form method="POST" action="/oauth/approve">
    <input type="hidden" name="request_id" value="${escapeHtml(opts.requestId)}">
    <input type="password" name="token" placeholder="Server auth token" aria-label="Server auth token" autofocus required>
    <button type="submit">Authorize</button>
  </form>
  ${opts.passkeysAvailable ? `<script>${PASSKEY_APPROVAL_SCRIPT}</script>` : ""}
</body>
</html>`;
}

export interface OAuthIntegration {
  provider: WingOAuthProvider;
  router: express.Router;
  // For the WWW-Authenticate: Bearer resource_metadata="..." header on 401s from /mcp, so
  // OAuth-only clients can discover this authorization server on their first (unauthenticated) hit.
  resourceMetadataUrl: string;
}

// Wires up a full (if minimal) OAuth 2.1 authorization server in front of /mcp, so MCP clients that
// only support OAuth can connect alongside clients that send the static token directly as a Bearer
// header. `configStore` (when given) persists client registrations and their (hashed) tokens so they
// survive a restart. `passkeys` (when given) adds a passkey button to the approval page, as an
// alternative to typing the token there.
export function createOAuthIntegration(
  authToken: string,
  publicUrl: URL,
  configStore?: ConfigStore,
  passkeys?: PasskeyService,
): OAuthIntegration {
  const resourceServerUrl = new URL("/mcp", publicUrl);
  const provider = new WingOAuthProvider(authToken, configStore, resourceServerUrl);

  const router = express.Router();
  router.use(
    mcpAuthRouter({
      provider,
      issuerUrl: new URL(publicUrl.origin),
      resourceServerUrl,
      resourceName: "Wing MCP Server",
    }),
  );

  const passkeysAvailable = (): boolean => passkeys?.hasPasskeys() ?? false;

  router.get("/oauth/approve", (req, res) => {
    const requestId = typeof req.query.request_id === "string" ? req.query.request_id : undefined;
    const pending = requestId ? provider.resolvePending(requestId) : undefined;
    if (!requestId || !pending) {
      res.status(400).send("Invalid or expired authorization request.");
      return;
    }
    res.status(200).type("html").send(
      renderApprovalPage({
        requestId,
        clientName: pending.client.client_name ?? pending.client.client_id,
        redirectUri: pending.params.redirectUri,
        passkeysAvailable: passkeysAvailable(),
      }),
    );
  });

  // The passkey counterpart of the token form below. Answers JSON with the redirect target rather
  // than a 302, since it's called from the page's script (a fetch() would just follow the redirect).
  router.post("/oauth/approve/passkey", express.json(), async (req, res, next) => {
    const requestId = bodyString(req.body, "request_id");
    if (!requestId || !provider.resolvePending(requestId)) {
      res.status(400).json({ error: "Invalid or expired authorization request." });
      return;
    }
    const rp = passkeys?.relyingPartyFor(req);
    if (!passkeys || !rp) {
      res.status(400).json({ error: "Passkeys are not available from this address." });
      return;
    }
    try {
      // Shape-checked by authenticate() before the WebAuthn verification sees it.
      await passkeys.authenticate(rp, bodyField(req.body, "response"));
    } catch (err) {
      if (err instanceof PasskeyError) {
        res.status(401).json({ error: "Passkey rejected: " + err.message });
        return;
      }
      next(err);
      return;
    }
    const redirectTo = provider.approve(requestId);
    if (!redirectTo) {
      res.status(400).json({ error: "Invalid or expired authorization request." });
      return;
    }
    res.status(200).json({ redirectTo });
  });

  router.post("/oauth/approve", express.urlencoded({ extended: false }), (req, res) => {
    const requestId = bodyString(req.body, "request_id");
    const token = bodyString(req.body, "token");
    const pending = requestId ? provider.resolvePending(requestId) : undefined;
    if (!requestId || !pending) {
      res.status(400).send("Invalid or expired authorization request.");
      return;
    }
    if (!tokensMatch(token, authToken)) {
      res.status(401).type("html").send(
        renderApprovalPage({
          requestId,
          clientName: pending.client.client_name ?? pending.client.client_id,
          redirectUri: pending.params.redirectUri,
          error: "Invalid token.",
          passkeysAvailable: passkeysAvailable(),
        }),
      );
      return;
    }
    const redirectTo = provider.approve(requestId);
    if (!redirectTo) {
      res.status(400).send("Invalid or expired authorization request.");
      return;
    }
    res.redirect(302, redirectTo);
  });

  return { provider, router, resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resourceServerUrl) };
}
