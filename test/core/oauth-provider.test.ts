// WingOAuthProvider on its own, without the HTTP layer: the registration cap, refresh rotation's
// single write, the RFC 8707 resource check, and loading persisted clients.

import {
  InvalidGrantError,
  InvalidTargetError,
  InvalidTokenError,
  TooManyRequestsError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { AuthorizationParams } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";
import { expect } from "chai";
import type { Response } from "express";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { ConfigStore } from "../../src/core/config-store.js";
import { WingOAuthProvider } from "../../src/core/oauth.js";

const AUTH_TOKEN = "provider-test-master-token";
const RESOURCE = new URL("https://wing.example.com/mcp");
const REDIRECT = "http://127.0.0.1:9/callback";

function clientInfo(id: string): OAuthClientInformationFull {
  return { client_id: id, client_id_issued_at: 1, redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" };
}

function fakeResponse(): Response & { redirectedTo?: string } {
  const res = {
    redirectedTo: undefined as string | undefined,
    redirect(_status: number, url: string) {
      res.redirectedTo = url;
    },
  };
  return res as unknown as Response & { redirectedTo?: string };
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new Error("expected a rejection");
}

describe("WingOAuthProvider", () => {
  let dir: string;
  let store: ConfigStore;
  let provider: WingOAuthProvider;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "wing-mcp-oauth-provider-"));
    store = new ConfigStore({ filePath: path.join(dir, "config.json") });
    await store.load();
    provider = new WingOAuthProvider(AUTH_TOKEN, store, RESOURCE);
  });

  afterEach(async () => {
    await provider.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** 1000 clients written to disk one by one would be slow and prove nothing more. */
  async function useInMemoryProvider(): Promise<void> {
    await provider.close();
    provider = new WingOAuthProvider(AUTH_TOKEN, undefined, RESOURCE);
  }

  /** authorize → approve → code → tokens, as the HTTP flow does. */
  async function grant(client: OAuthClientInformationFull, params: Partial<AuthorizationParams> = {}) {
    const res = fakeResponse();
    await provider.authorize(client, { codeChallenge: "c", redirectUri: REDIRECT, ...params }, res);
    const requestId = new URL(res.redirectedTo as string, "http://x").searchParams.get("request_id") as string;
    const code = new URL(provider.approve(requestId) as string).searchParams.get("code") as string;
    return provider.exchangeAuthorizationCode(client, code);
  }

  it("at the client cap, evicts the least recently used client without a live grant — never one that has one", async () => {
    await useInMemoryProvider();
    const approved = await provider.clientsStore.registerClient(clientInfo("approved"));
    const tokens = await grant(approved);
    for (let i = 1; i < 1000; i++) {
      await provider.clientsStore.registerClient(clientInfo("idle-" + i));
    }
    // idle-1 was used recently, so idle-2 is now the least recently used idle client.
    provider.clientsStore.getClient("idle-1");

    await provider.clientsStore.registerClient(clientInfo("newcomer"));
    expect(provider.clientsStore.getClient("approved")).to.not.equal(undefined);
    expect(provider.clientsStore.getClient("idle-1")).to.not.equal(undefined);
    expect(provider.clientsStore.getClient("idle-2")).to.equal(undefined);
    expect((await provider.verifyAccessToken(tokens.access_token)).clientId).to.equal("approved");
  });

  it("refuses to register when every client at the cap holds a live grant", async () => {
    await useInMemoryProvider();
    for (let i = 0; i < 1000; i++) {
      const client = await provider.clientsStore.registerClient(clientInfo("busy-" + i));
      await grant(client);
    }
    const err = await rejection(provider.clientsStore.registerClient(clientInfo("one-too-many")));
    expect(err).to.be.instanceOf(TooManyRequestsError);
    expect(provider.clientsStore.getClient("busy-0")).to.not.equal(undefined);
    expect(provider.clientsStore.getClient("one-too-many")).to.equal(undefined);
  });

  it("keeps at most ten grants per client: the eleventh pushes out the oldest", async () => {
    const client = await provider.clientsStore.registerClient(clientInfo("tabs"));
    const oldest = await grant(client);
    for (let i = 1; i < 10; i++) {
      await grant(client);
    }
    const newest = await grant(client);
    expect(await rejection(provider.verifyAccessToken(oldest.access_token))).to.be.instanceOf(InvalidTokenError);
    expect((await provider.verifyAccessToken(newest.access_token)).clientId).to.equal("tabs");
    expect(provider.listClients()[0]?.activeGrants).to.equal(10);
  });

  it("rotates a refresh token with a single write of the token set", async () => {
    const client = await provider.clientsStore.registerClient(clientInfo("refresher"));
    const first = await grant(client);
    let writes = 0;
    const original = store.setOAuthTokens.bind(store);
    store.setOAuthTokens = async (tokens: unknown) => {
      writes += 1;
      return original(tokens);
    };
    const second = await provider.exchangeRefreshToken(client, first.refresh_token as string);
    expect(writes).to.equal(1);
    expect(second.access_token).to.not.equal(first.access_token);
    expect(await rejection(provider.verifyAccessToken(first.access_token))).to.be.instanceOf(InvalidTokenError);
    expect((await provider.verifyAccessToken(second.access_token)).clientId).to.equal("refresher");
  });

  it("refuses an authorization for another resource, and accepts its own /mcp (or none)", async () => {
    const client = await provider.clientsStore.registerClient(clientInfo("resourceful"));
    const err = await rejection(
      provider.authorize(client, { codeChallenge: "c", redirectUri: REDIRECT, resource: new URL("https://evil.example.com/mcp") }, fakeResponse()),
    );
    expect(err).to.be.instanceOf(InvalidTargetError);
    const own = await grant(client, { resource: RESOURCE });
    expect((await provider.verifyAccessToken(own.access_token)).resource?.href).to.equal(RESOURCE.href);
    expect(await grant(client)).to.have.property("access_token");
  });

  it("does not accept a persisted token bound to another resource", async () => {
    const other = new WingOAuthProvider(AUTH_TOKEN, store, new URL("https://other.example.com/mcp"));
    try {
      await other.clientsStore.registerClient(clientInfo("elsewhere"));
      const res = fakeResponse();
      await other.authorize(clientInfo("elsewhere"), { codeChallenge: "c", redirectUri: REDIRECT, resource: new URL("https://other.example.com/mcp") }, res);
      const requestId = new URL(res.redirectedTo as string, "http://x").searchParams.get("request_id") as string;
      const code = new URL(other.approve(requestId) as string).searchParams.get("code") as string;
      const tokens = await other.exchangeAuthorizationCode(clientInfo("elsewhere"), code);

      const reloaded = new WingOAuthProvider(AUTH_TOKEN, store, RESOURCE);
      try {
        expect(await rejection(reloaded.verifyAccessToken(tokens.access_token))).to.be.instanceOf(InvalidTokenError);
      } finally {
        await reloaded.close();
      }
    } finally {
      await other.close();
    }
  });

  it("skips malformed persisted clients instead of trusting them", async () => {
    await store.setOAuthClients({
      good: clientInfo("good"),
      mismatched: clientInfo("someone-else"),
      broken: { client_id: "broken", redirect_uris: "not-an-array" },
    });
    const originalError = console.error;
    console.error = () => undefined;
    let reloaded: WingOAuthProvider;
    try {
      reloaded = new WingOAuthProvider(AUTH_TOKEN, store, RESOURCE);
    } finally {
      console.error = originalError;
    }
    try {
      expect(reloaded.clientsStore.list().map((client) => client.client_id)).to.deep.equal(["good"]);
    } finally {
      await reloaded.close();
    }
  });

  // A revocation is in force at once, in memory; writing it to the config file can still fail. The
  // provider writes it again until a write lands, and once more at close(): otherwise a restart
  // would read the file from before the revocation and bring the grant back.
  /**
   * Makes the renames (the last step of each config write) numbered `failing`, from now on, fail:
   * each after `delayMs` (the write is still on its way meanwhile).
   */
  function failRenames(failing: (call: number) => boolean, delayMs = 0): { restore: () => void } {
    const rename = fs.promises.rename;
    let calls = 0;
    fs.promises.rename = async (from, to) => {
      calls += 1;
      if (failing(calls)) {
        if (delayMs > 0) {
          await sleep(delayMs);
        }
        throw new Error("disk full");
      }
      return rename(from, to);
    };
    return { restore: () => (fs.promises.rename = rename) };
  }

  /** The renames numbered `numbers` fail. */
  const renames =
    (...numbers: number[]) =>
    (call: number): boolean =>
      numbers.includes(call);

  async function reloadedProvider(): Promise<WingOAuthProvider> {
    const reloadedStore = new ConfigStore({ filePath: path.join(dir, "config.json") });
    await reloadedStore.load();
    return new WingOAuthProvider(AUTH_TOKEN, reloadedStore, RESOURCE);
  }

  interface ServerOnDisk {
    oauthClients?: Record<string, unknown>;
    oauthTokens?: { hash: string }[];
  }

  const readServer = (): ServerOnDisk => (JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8")) as { server: ServerOnDisk }).server;

  /** Until `done()` holds of the file (not of the store's getters, which read a write before it lands), for at most a second. */
  async function onDisk(done: (server: ServerOnDisk) => boolean): Promise<void> {
    for (let i = 0; i < 100 && !done(readServer()); i++) {
      await sleep(10);
    }
  }

  describe("a revocation whose write fails", () => {
    let originalError: typeof console.error;
    beforeEach(() => {
      originalError = console.error;
      console.error = () => undefined;
    });
    afterEach(() => {
      console.error = originalError;
    });

    it("is in force at once and written again until it lands: a restart brings neither token of the grant back", async () => {
      await provider.close();
      provider = new WingOAuthProvider(AUTH_TOKEN, store, RESOURCE, { saveRetryDelaysMs: [30] });
      const client = await provider.clientsStore.registerClient(clientInfo("revoked"));
      const tokens = await grant(client);
      const failing = failRenames(renames(1));
      try {
        expect(await rejection(provider.revokeToken(client, { token: tokens.access_token }))).to.be.instanceOf(Error);
      } finally {
        failing.restore();
      }
      expect(await rejection(provider.verifyAccessToken(tokens.access_token)), "in force at once").to.be.instanceOf(InvalidTokenError);

      await onDisk((server) => server.oauthTokens?.length === 0);
      const reloaded = await reloadedProvider();
      try {
        expect(await rejection(reloaded.verifyAccessToken(tokens.access_token))).to.be.instanceOf(InvalidTokenError);
        expect(await rejection(reloaded.exchangeRefreshToken(client, tokens.refresh_token as string))).to.be.instanceOf(InvalidGrantError);
      } finally {
        await reloaded.close();
      }
    });

    it("a revoked client whose registration's write fails does not come back either", async () => {
      await provider.close();
      provider = new WingOAuthProvider(AUTH_TOKEN, store, RESOURCE, { saveRetryDelaysMs: [30] });
      const client = await provider.clientsStore.registerClient(clientInfo("cut-off"));
      const tokens = await grant(client);
      const failing = failRenames(renames(2));
      try {
        expect(await rejection(provider.revokeClient("cut-off"))).to.be.instanceOf(Error);
      } finally {
        failing.restore();
      }
      expect(provider.clientsStore.peekClient("cut-off"), "forgotten at once").to.equal(undefined);

      await onDisk((server) => !("cut-off" in (server.oauthClients ?? {})));
      const reloaded = await reloadedProvider();
      try {
        expect(reloaded.clientsStore.peekClient("cut-off")).to.equal(undefined);
        expect(await rejection(reloaded.verifyAccessToken(tokens.access_token))).to.be.instanceOf(InvalidTokenError);
      } finally {
        await reloaded.close();
      }
    });

    it("a revoked client whose tokens' write fails is forgotten too: both are in force at once, and neither comes back", async () => {
      await provider.close();
      provider = new WingOAuthProvider(AUTH_TOKEN, store, RESOURCE, { saveRetryDelaysMs: [30] });
      const client = await provider.clientsStore.registerClient(clientInfo("cut-off"));
      const tokens = await grant(client);
      const failing = failRenames(renames(1));
      try {
        expect(await rejection(provider.revokeClient("cut-off"))).to.be.instanceOf(Error);
      } finally {
        failing.restore();
      }
      expect(provider.clientsStore.peekClient("cut-off"), "forgotten at once").to.equal(undefined);
      expect(await rejection(provider.verifyAccessToken(tokens.access_token)), "in force at once").to.be.instanceOf(InvalidTokenError);

      await onDisk((server) => !("cut-off" in (server.oauthClients ?? {})) && server.oauthTokens?.length === 0);
      const reloaded = await reloadedProvider();
      try {
        expect(reloaded.clientsStore.peekClient("cut-off")).to.equal(undefined);
        expect(await rejection(reloaded.exchangeRefreshToken(client, tokens.refresh_token as string))).to.be.instanceOf(InvalidGrantError);
      } finally {
        await reloaded.close();
      }
    });

    it("close() called while the revocation's write is still in flight waits for it, and tries it again when it fails", async () => {
      await provider.close();
      provider = new WingOAuthProvider(AUTH_TOKEN, store, RESOURCE, { saveRetryDelaysMs: [10_000] });
      const client = await provider.clientsStore.registerClient(clientInfo("revoked-as-it-stops"));
      const tokens = await grant(client);
      const failing = failRenames(renames(1), 100);
      try {
        const revoking = rejection(provider.revokeToken(client, { token: tokens.access_token }));
        await sleep(20);
        await provider.close();
        expect(await revoking).to.be.instanceOf(Error);
      } finally {
        failing.restore();
      }

      const reloaded = await reloadedProvider();
      try {
        expect(await rejection(reloaded.verifyAccessToken(tokens.access_token))).to.be.instanceOf(InvalidTokenError);
        expect(await rejection(reloaded.exchangeRefreshToken(client, tokens.refresh_token as string))).to.be.instanceOf(InvalidGrantError);
      } finally {
        await reloaded.close();
      }
    });

    it("close() gives both writes still failing one last try", async () => {
      await provider.close();
      provider = new WingOAuthProvider(AUTH_TOKEN, store, RESOURCE, { saveRetryDelaysMs: [10_000] });
      const granted = await provider.clientsStore.registerClient(clientInfo("granted"));
      const tokens = await grant(granted);
      await provider.clientsStore.registerClient(clientInfo("registered"));
      const failing = failRenames(renames(1, 2));
      try {
        expect(await rejection(provider.revokeToken(granted, { token: tokens.refresh_token as string }))).to.be.instanceOf(Error);
        expect(await rejection(provider.revokeClient("registered"))).to.be.instanceOf(Error);
      } finally {
        failing.restore();
      }
      await provider.close();

      const reloaded = await reloadedProvider();
      try {
        expect(await rejection(reloaded.verifyAccessToken(tokens.access_token))).to.be.instanceOf(InvalidTokenError);
        expect(reloaded.clientsStore.peekClient("registered")).to.equal(undefined);
        expect(reloaded.clientsStore.peekClient("granted")).to.not.equal(undefined);
      } finally {
        await reloaded.close();
      }
    });
  });

  // A grant, a refresh or a registration is not in force until its write lands: the caller is told it
  // failed and nobody holds what it made, so a write that fails takes it back rather than trying it
  // again; what it pushed out (the grant a refresh spends, the oldest grant beyond the limit, the
  // least recently used registration) comes back, unless a revocation came since.
  describe("an addition whose write fails", () => {
    let originalError: typeof console.error;
    beforeEach(async () => {
      originalError = console.error;
      console.error = () => undefined;
      await provider.close();
      provider = new WingOAuthProvider(AUTH_TOKEN, store, RESOURCE, { saveRetryDelaysMs: [10_000] });
    });
    afterEach(() => {
      console.error = originalError;
    });

    const hashOf = (token: string): string => crypto.createHash("sha256").update(token, "utf8").digest("hex");

    it("a refresh: the new grant is taken back and the old one kept, so the client can refresh again, and nothing of the failed one is saved", async () => {
      const client = await provider.clientsStore.registerClient(clientInfo("refresher"));
      const first = await grant(client);
      const failing = failRenames(renames(1));
      try {
        expect(await rejection(provider.exchangeRefreshToken(client, first.refresh_token as string))).to.be.instanceOf(Error);
      } finally {
        failing.restore();
      }
      expect((await provider.verifyAccessToken(first.access_token)).clientId, "the old grant, still in force").to.equal("refresher");
      const second = await provider.exchangeRefreshToken(client, first.refresh_token as string);
      await provider.close();

      expect((readServer().oauthTokens ?? []).map((stored) => stored.hash).sort()).to.deep.equal(
        [hashOf(second.access_token), hashOf(second.refresh_token as string)].sort(),
      );
      const reloaded = await reloadedProvider();
      try {
        expect((await reloaded.verifyAccessToken(second.access_token)).clientId).to.equal("refresher");
        expect(await rejection(reloaded.exchangeRefreshToken(client, first.refresh_token as string))).to.be.instanceOf(InvalidGrantError);
      } finally {
        await reloaded.close();
      }
    });

    it("a refresh: the old grant does not come back when a revocation came while its write was on its way", async () => {
      const client = await provider.clientsStore.registerClient(clientInfo("refresher"));
      const first = await grant(client);
      const failing = failRenames(renames(1), 100);
      try {
        const refreshing = rejection(provider.exchangeRefreshToken(client, first.refresh_token as string));
        await sleep(20);
        // Already spent by the refresh in memory: nothing to remove, but the client asked for it.
        await provider.revokeToken(client, { token: first.refresh_token as string });
        expect(await refreshing).to.be.instanceOf(Error);
      } finally {
        failing.restore();
      }
      expect(await rejection(provider.verifyAccessToken(first.access_token))).to.be.instanceOf(InvalidTokenError);
      expect(await rejection(provider.exchangeRefreshToken(client, first.refresh_token as string))).to.be.instanceOf(InvalidGrantError);
      await provider.close();
      expect(readServer().oauthTokens).to.deep.equal([]);
    });

    it("code exchanges: failed ones push no grant out, however many (the limit per client counts the grants that hold)", async () => {
      const client = await provider.clientsStore.registerClient(clientInfo("retrying"));
      const real = await grant(client);
      const failing = failRenames(() => true);
      try {
        for (let i = 0; i < 12; i++) {
          expect(await rejection(grant(client))).to.be.instanceOf(Error);
        }
      } finally {
        failing.restore();
      }
      expect((await provider.verifyAccessToken(real.access_token)).clientId).to.equal("retrying");
      await provider.close();
      expect((readServer().oauthTokens ?? []).map((stored) => stored.hash).sort()).to.deep.equal(
        [hashOf(real.access_token), hashOf(real.refresh_token as string)].sort(),
      );
    });

    it("a grant beyond the limit puts back the client's oldest grant it pushed out", async () => {
      const client = await provider.clientsStore.registerClient(clientInfo("many-tabs"));
      const oldest = await grant(client);
      for (let i = 1; i < 10; i++) {
        await grant(client);
      }
      const failing = failRenames(renames(1));
      try {
        expect(await rejection(grant(client))).to.be.instanceOf(Error);
      } finally {
        failing.restore();
      }
      expect((await provider.verifyAccessToken(oldest.access_token)).clientId).to.equal("many-tabs");
      await provider.close();
      expect(readServer().oauthTokens).to.have.lengthOf(20);
    });

    it("takes back only its own grant: one that landed meanwhile stays, in memory and on disk", async () => {
      const client = await provider.clientsStore.registerClient(clientInfo("two-tabs"));
      const codes: string[] = [];
      for (let i = 0; i < 2; i++) {
        const res = fakeResponse();
        await provider.authorize(client, { codeChallenge: "c", redirectUri: REDIRECT }, res);
        const requestId = new URL(res.redirectedTo as string, "http://x").searchParams.get("request_id") as string;
        codes.push(new URL(provider.approve(requestId) as string).searchParams.get("code") as string);
      }
      const failing = failRenames(renames(1));
      let failed: unknown;
      let landed: Awaited<ReturnType<WingOAuthProvider["exchangeAuthorizationCode"]>>;
      try {
        [failed, landed] = await Promise.all([
          rejection(provider.exchangeAuthorizationCode(client, codes[0])),
          provider.exchangeAuthorizationCode(client, codes[1]),
        ]);
      } finally {
        failing.restore();
      }
      expect(failed).to.be.instanceOf(Error);
      expect((await provider.verifyAccessToken(landed.access_token)).clientId).to.equal("two-tabs");
      await provider.close();
      expect((readServer().oauthTokens ?? []).map((stored) => stored.hash).sort()).to.deep.equal(
        [hashOf(landed.access_token), hashOf(landed.refresh_token as string)].sort(),
      );
    });

    it("eleven grants at once whose writes all fail: every one is taken back, and none puts back another (a grant on its way is never pushed out)", async () => {
      const client = await provider.clientsStore.registerClient(clientInfo("burst"));
      const failing = failRenames(() => true, 5);
      let results: PromiseSettledResult<unknown>[];
      try {
        results = await Promise.allSettled(Array.from({ length: 11 }, () => grant(client)));
      } finally {
        failing.restore();
      }
      expect(results.map((result) => result.status)).to.deep.equal(Array<string>(11).fill("rejected"));
      expect(provider.listClients()[0]?.activeGrants, "in memory").to.equal(0);
      await provider.close();
      expect(readServer().oauthTokens, "on disk").to.deep.equal([]);
    });

    it("a grant on its way neither counts toward the client's limit nor is pushed out: the grants that hold stay when it fails", async () => {
      const client = await provider.clientsStore.registerClient(clientInfo("tabs"));
      const oldest = await grant(client);
      for (let i = 1; i < 9; i++) {
        await grant(client);
      }
      const failing = failRenames(renames(1), 100);
      let failed: unknown;
      let landed: Awaited<ReturnType<typeof grant>>;
      try {
        // Nine grants hold: the first exchange makes the tenth, its write failing; the second, made while
        // that write is on its way, would be the eleventh only if a grant that may yet fail counted.
        [failed, landed] = await Promise.all([rejection(grant(client)), grant(client)]);
      } finally {
        failing.restore();
      }
      expect(failed).to.be.instanceOf(Error);
      expect((await provider.verifyAccessToken(oldest.access_token)).clientId, "not pushed out for a grant that failed").to.equal("tabs");
      expect((await provider.verifyAccessToken(landed.access_token)).clientId).to.equal("tabs");
      expect(provider.listClients()[0]?.activeGrants).to.equal(10);
      await provider.close();
      expect(readServer().oauthTokens).to.have.lengthOf(20);
    });

    // No route gets there (a client holds a grant's refresh token only once the grant's write landed):
    // the token store itself, the guard behind the rule above.
    it("a grant taken back is not put back by another's undo, even by a refresh that spent it while both writes were on their way", async () => {
      const client = await provider.clientsStore.registerClient(clientInfo("white-box"));
      interface TokenStore {
        tokens: Map<string, { clientId: string; grantId: string }>;
        issue(clientId: string, scopes: string[], resource: string | undefined): Promise<unknown>;
        rotate(oldGrantId: string, clientId: string, scopes: string[], resource: string | undefined): Promise<unknown>;
      }
      const tokens = (provider as unknown as { tokens: TokenStore }).tokens;
      const failing = failRenames(renames(1, 2), 50);
      try {
        const issuing = rejection(tokens.issue(client.client_id, [], undefined));
        const onItsWay = [...tokens.tokens.values()].find((stored) => stored.clientId === client.client_id);
        if (!onItsWay) {
          throw new Error("no grant on its way");
        }
        const rotating = rejection(tokens.rotate(onItsWay.grantId, client.client_id, [], undefined));
        expect(await issuing).to.be.instanceOf(Error);
        expect(await rotating).to.be.instanceOf(Error);
      } finally {
        failing.restore();
      }
      expect(provider.listClients()[0]?.activeGrants).to.equal(0);
      await provider.close();
      expect(readServer().oauthTokens).to.deep.equal([]);
    });

    it("a registration taken back is not put back by another's undo: not even by one at the cap that pushed it out to make room", async () => {
      await provider.close();
      const clients: Record<string, OAuthClientInformationFull> = {};
      const tokens: unknown[] = [];
      const now = Date.now();
      for (let i = 0; i < 999; i++) {
        clients["busy-" + i] = clientInfo("busy-" + i);
        tokens.push({ hash: "hash-" + i, kind: "access", clientId: "busy-" + i, grantId: "grant-" + i, scopes: [], createdAt: now, expiresAt: now + 3_600_000 });
      }
      await store.setOAuthClients(clients);
      await store.setOAuthTokens(tokens);
      provider = new WingOAuthProvider(AUTH_TOKEN, store, RESOURCE, { saveRetryDelaysMs: [10_000] });
      const failing = failRenames(renames(1, 2), 50);
      try {
        const first = rejection(provider.clientsStore.registerClient(clientInfo("first")));
        await sleep(10);
        // The cap reached, every other client holding a grant: "first", whose write is on its way, makes room.
        const second = rejection(provider.clientsStore.registerClient(clientInfo("second")));
        expect(await first).to.be.instanceOf(Error);
        expect(await second).to.be.instanceOf(Error);
      } finally {
        failing.restore();
      }
      expect(provider.clientsStore.peekClient("first"), "taken back, not put back").to.equal(undefined);
      expect(provider.clientsStore.peekClient("second")).to.equal(undefined);
      expect(provider.clientsStore.list()).to.have.lengthOf(999);
      await provider.close();
      expect(Object.keys(readServer().oauthClients ?? {})).to.have.lengthOf(999);
    });

    it("a refresh: the old grant does not come back when its client was revoked while the write was on its way", async () => {
      const client = await provider.clientsStore.registerClient(clientInfo("refresher"));
      const first = await grant(client);
      const failing = failRenames(renames(1), 100);
      try {
        const refreshing = rejection(provider.exchangeRefreshToken(client, first.refresh_token as string));
        await sleep(20);
        expect(await provider.revokeClient("refresher")).to.equal(true);
        expect(await refreshing).to.be.instanceOf(Error);
      } finally {
        failing.restore();
      }
      await provider.close();
      // verifyAccessToken also refuses a token of a client gone: the file shows what was put back.
      expect(readServer().oauthTokens, "nothing of the revoked client").to.deep.equal([]);
    });

    it("a registration is taken back: the client id is unknown, in memory and after a restart", async () => {
      const failing = failRenames(renames(1));
      try {
        expect(await rejection(provider.clientsStore.registerClient(clientInfo("never-told")))).to.be.instanceOf(Error);
      } finally {
        failing.restore();
      }
      expect(provider.clientsStore.peekClient("never-told")).to.equal(undefined);
      await provider.close();
      const reloaded = await reloadedProvider();
      try {
        expect(reloaded.clientsStore.peekClient("never-told")).to.equal(undefined);
      } finally {
        await reloaded.close();
      }
    });

    it("a registration at the cap puts back the registration it pushed out, still the least recently used", async () => {
      await provider.close();
      const clients: Record<string, OAuthClientInformationFull> = {};
      for (let i = 0; i < 1000; i++) {
        clients["idle-" + i] = clientInfo("idle-" + i);
      }
      await store.setOAuthClients(clients);
      provider = new WingOAuthProvider(AUTH_TOKEN, store, RESOURCE, { saveRetryDelaysMs: [10_000] });
      const failing = failRenames(renames(1));
      try {
        expect(await rejection(provider.clientsStore.registerClient(clientInfo("newcomer")))).to.be.instanceOf(Error);
      } finally {
        failing.restore();
      }
      expect(provider.clientsStore.peekClient("idle-0")).to.not.equal(undefined);
      expect(provider.clientsStore.list()).to.have.lengthOf(1000);
      await provider.clientsStore.registerClient(clientInfo("newcomer"));
      expect(provider.clientsStore.peekClient("idle-0"), "pushed out again: still the least recently used").to.equal(undefined);
      expect(provider.clientsStore.peekClient("idle-1")).to.not.equal(undefined);
    });

    it("...but not one removed while its write was on its way", async () => {
      await provider.close();
      const clients: Record<string, OAuthClientInformationFull> = {};
      for (let i = 0; i < 1000; i++) {
        clients["idle-" + i] = clientInfo("idle-" + i);
      }
      await store.setOAuthClients(clients);
      provider = new WingOAuthProvider(AUTH_TOKEN, store, RESOURCE, { saveRetryDelaysMs: [10_000] });
      const failing = failRenames(renames(1), 100);
      try {
        const registering = rejection(provider.clientsStore.registerClient(clientInfo("newcomer")));
        await sleep(20);
        // Already pushed out in memory: nothing to remove, but the operator revoked it.
        expect(await provider.revokeClient("idle-0")).to.equal(false);
        expect(await registering).to.be.instanceOf(Error);
      } finally {
        failing.restore();
      }
      expect(provider.clientsStore.peekClient("idle-0")).to.equal(undefined);
      expect(provider.clientsStore.list()).to.have.lengthOf(999);
    });
  });
});
