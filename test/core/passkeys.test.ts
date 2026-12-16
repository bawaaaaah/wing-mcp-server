import type {
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
} from "@simplewebauthn/server";
import { expect } from "chai";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { ConfigStore } from "../../src/core/config-store.js";
import { EventBus } from "../../src/core/event-bus.js";
import { McpGatewayServer } from "../../src/core/mcp-gateway-server.js";
import { PasskeyError, PasskeyService, VITE_DEV_ORIGIN } from "../../src/core/passkeys.js";
import { SoftAuthenticator } from "./soft-authenticator.js";

const authToken = "passkey-test-token";
const publicOrigin = "https://wing.example.com";

/** The config file the test at hand writes (set by each beforeEach): only renames onto it are stubbed. */
let renameTarget = "";

/**
 * Replaces the rename that ends each write of the test's own config file (renameTarget) with `stub`,
 * given its number among those renames and the real rename. Any other rename (a write still on its
 * way from an earlier test of the suite, another store's file) goes through untouched and is not
 * counted: under load, one landing meanwhile neither fails nor shifts the test's own numbering.
 */
function onConfigRename(stub: (n: number, rename: () => Promise<void>) => Promise<void>): { restore: () => void } {
  const rename = fs.promises.rename;
  let calls = 0;
  fs.promises.rename = async (from, to) => {
    if (path.resolve(String(to)) !== path.resolve(renameTarget)) {
      return rename(from, to);
    }
    calls += 1;
    return stub(calls, () => rename(from, to));
  };
  return { restore: () => (fs.promises.rename = rename) };
}

/** Until `condition` holds, checked every few ms; a readable failure past `timeoutMs`. */
async function until(condition: () => boolean | Promise<boolean>, what: string, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!(await condition())) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`Not met within ${timeoutMs} ms: ${what}`);
    }
    await sleep(5);
  }
}

/** Makes the renames (the last step of each config write) numbered `failing`, from now on, fail. */
function failRenames(...failing: number[]): { restore: () => void } {
  return onConfigRename(async (n, rename) => {
    if (failing.includes(n)) {
      throw new Error("disk full");
    }
    return rename();
  });
}

/** Silences console.error (the logged write failures) until the returned function is called. */
function quietErrors(): () => void {
  const original = console.error;
  console.error = () => undefined;
  return () => (console.error = original);
}

interface CallOpts {
  method?: string;
  token?: string;
  origin?: string;
  body?: unknown;
}

describe("Passkey authentication", () => {
  let dir: string;
  let configPath: string;
  let server: McpGatewayServer;
  let baseUrl: string;
  let localOrigin: string;

  async function startServer(): Promise<McpGatewayServer> {
    const configStore = new ConfigStore({ filePath: configPath });
    await configStore.load();
    const instance = new McpGatewayServer([], {
      port: 0,
      authToken,
      configStore,
      eventBus: new EventBus(),
      publicUrl: new URL(publicOrigin),
    });
    await instance.init();
    return instance;
  }

  function call(url: string, opts: CallOpts = {}): Promise<Response> {
    const headers: Record<string, string> = {};
    if (opts.token) {
      headers.Authorization = "Bearer " + opts.token;
    }
    if (opts.origin) {
      headers.Origin = opts.origin;
    }
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    return fetch(url.startsWith("http") ? url : baseUrl + url, {
      method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      redirect: "manual",
    });
  }

  async function register(authenticator: SoftAuthenticator, origin = localOrigin, name = "Test passkey"): Promise<Response> {
    const optionsRes = await call("/api/auth/passkeys/register/options", { method: "POST", token: authToken, origin });
    expect(optionsRes.status).to.equal(200);
    const options = (await optionsRes.json()) as PublicKeyCredentialCreationOptionsJSON;
    return call("/api/auth/passkeys/register/verify", {
      token: authToken,
      origin,
      body: { name, response: authenticator.create(options, origin) },
    });
  }

  async function loginOptions(origin = localOrigin): Promise<PublicKeyCredentialRequestOptionsJSON> {
    const res = await call("/api/auth/passkeys/login/options", { method: "POST", origin });
    expect(res.status).to.equal(200);
    return (await res.json()) as PublicKeyCredentialRequestOptionsJSON;
  }

  async function login(authenticator: SoftAuthenticator, origin = localOrigin): Promise<string> {
    const options = await loginOptions(origin);
    const res = await call("/api/auth/passkeys/login/verify", {
      origin,
      body: { response: authenticator.get(options, origin) },
    });
    expect(res.status).to.equal(200);
    const { token } = (await res.json()) as { token: string };
    return token;
  }

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "wing-mcp-passkey-test-"));
    configPath = path.join(dir, "config.json");
    renameTarget = configPath;
    server = await startServer();
    baseUrl = "http://127.0.0.1:" + (server.port as number);
    localOrigin = "http://localhost:" + (server.port as number);
  });

  afterEach(async () => {
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("reports passkeys unavailable, and refuses login options, until one is registered", async () => {
    const status = await call("/api/auth/passkeys/status");
    expect(await status.json()).to.deep.equal({ available: false });
    expect(await (await call("/oauth/approve?request_id=nope")).text()).to.not.include("passkey-button");

    const options = await call("/api/auth/passkeys/login/options", { method: "POST", origin: localOrigin });
    expect(options.status).to.equal(400);
  });

  it("requires being signed in to register or list passkeys", async () => {
    expect((await call("/api/auth/passkeys/register/options", { method: "POST", origin: localOrigin })).status).to.equal(401);
    expect((await call("/api/auth/passkeys", { origin: localOrigin })).status).to.equal(401);
  });

  it("registers a passkey, then signs in with it to a session accepted by the dashboard API but not by /mcp", async () => {
    const authenticator = new SoftAuthenticator();
    const registerRes = await register(authenticator);
    expect(registerRes.status).to.equal(201);
    expect(await registerRes.json()).to.include({ id: authenticator.id, name: "Test passkey", rpId: "localhost" });

    const status = await call("/api/auth/passkeys/status");
    expect(await status.json()).to.deep.equal({ available: true });

    const sessionToken = await login(authenticator);
    expect(sessionToken).to.not.equal(authToken);

    const verifyRes = await call("/api/auth/verify", { token: sessionToken });
    expect(verifyRes.status).to.equal(200);
    expect(await verifyRes.json()).to.deep.equal({ ok: true, kind: "session" });
    expect((await call("/api/plugins", { token: sessionToken })).status).to.equal(200);
    expect((await call("/mcp", { token: sessionToken })).status).to.equal(401);

    // A session is not a way to obtain the master token: that would make a stolen session worth
    // exactly as much as the secret it exists to keep out of the browser.
    const serverTokenRes = await call("/api/auth/server-token", { token: sessionToken });
    expect(serverTokenRes.status).to.equal(404);
    expect(await serverTokenRes.text()).to.not.include(authToken);

    const listRes = await call("/api/auth/passkeys", { token: sessionToken, origin: localOrigin });
    const list = (await listRes.json()) as { passkeys: { id: string; lastUsedAt?: string }[] };
    expect(list.passkeys).to.have.length(1);
    expect(list.passkeys[0].lastUsedAt).to.be.a("string");
  });

  it("works on the configured public HTTPS origin, and refuses origins it doesn't recognize (e.g. a LAN IP)", async () => {
    const authenticator = new SoftAuthenticator();
    expect((await register(authenticator, publicOrigin)).status).to.equal(201);
    expect(await login(authenticator, publicOrigin)).to.be.a("string");

    const lanRes = await call("/api/auth/passkeys/register/options", {
      method: "POST",
      token: authToken,
      origin: "http://192.168.1.10:8787",
    });
    expect(lanRes.status).to.equal(400);
    const plainHttpPublicRes = await call("/api/auth/passkeys/login/options", {
      method: "POST",
      origin: "http://wing.example.com",
    });
    expect(plainHttpPublicRes.status).to.equal(400);
  });

  it("refuses to replay an assertion (challenges are single-use)", async () => {
    const authenticator = new SoftAuthenticator();
    await register(authenticator);
    const options = await loginOptions();
    const response = authenticator.get(options, localOrigin);

    expect((await call("/api/auth/passkeys/login/verify", { origin: localOrigin, body: { response } })).status).to.equal(200);
    expect((await call("/api/auth/passkeys/login/verify", { origin: localOrigin, body: { response } })).status).to.equal(400);
  });

  it("refuses an assertion signed for another origin, an unregistered passkey, or one without user verification", async () => {
    const authenticator = new SoftAuthenticator();
    await register(authenticator);

    const phished = authenticator.get(await loginOptions(), "https://evil.example.com");
    expect((await call("/api/auth/passkeys/login/verify", { origin: localOrigin, body: { response: phished } })).status).to.equal(400);

    const strangerRes = await call("/api/auth/passkeys/login/verify", {
      origin: localOrigin,
      body: { response: new SoftAuthenticator().get(await loginOptions(), localOrigin) },
    });
    expect(strangerRes.status).to.equal(400);

    const noUv = new SoftAuthenticator({ userVerified: false });
    expect((await register(noUv)).status).to.equal(400);
  });

  it("only accepts its own localhost port (and the Vite dev server in development), never localhost on any port", async () => {
    const authenticator = new SoftAuthenticator();
    // Not in development (NODE_ENV unset, as npm start and the macOS app run): the dev server is refused.
    expect(
      (await call("/api/auth/passkeys/register/options", { method: "POST", token: authToken, origin: VITE_DEV_ORIGIN })).status,
    ).to.equal(400);
    const saved = process.env.NODE_ENV;
    process.env.NODE_ENV = "development";
    try {
      await server.stop();
      server = await startServer();
      baseUrl = "http://127.0.0.1:" + (server.port as number);
    } finally {
      if (saved === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = saved;
      }
    }
    const otherPort = "http://localhost:" + (((server.port as number) % 60000) + 1);
    expect(
      (await call("/api/auth/passkeys/register/options", { method: "POST", token: authToken, origin: otherPort })).status,
    ).to.equal(400);
    expect((await register(authenticator, VITE_DEV_ORIGIN)).status).to.equal(201);
    expect(await login(authenticator, VITE_DEV_ORIGIN)).to.be.a("string");
    expect((await call("/api/auth/passkeys/login/options", { method: "POST", origin: otherPort })).status).to.equal(400);
  });

  it("verifies against the server's own origins, not the request's Origin header", async () => {
    const authenticator = new SoftAuthenticator();
    await register(authenticator);
    // A non-browser client sends Origin: <an allowed origin> but signs clientDataJSON for another
    // localhost port: the origin the assertion names must itself be one of the server's.
    const forged = authenticator.get(await loginOptions(), "http://localhost:1");
    expect((await call("/api/auth/passkeys/login/verify", { origin: localOrigin, body: { response: forged } })).status).to.equal(400);
  });

  it("refuses a malformed passkey response with a 400 before verifying it", async () => {
    for (const response of [undefined, "x", { id: "a", type: "public-key" }, { id: "a", rawId: "a", type: "password", response: {}, clientExtensionResults: {} }]) {
      const res = await call("/api/auth/passkeys/login/verify", { origin: localOrigin, body: { response } });
      expect(res.status, JSON.stringify(response)).to.equal(400);
    }
  });

  it("lets only the static token register a passkey — a passkey session cannot add another way in", async () => {
    const authenticator = new SoftAuthenticator();
    await register(authenticator);
    const sessionToken = await login(authenticator);
    const optionsRes = await call("/api/auth/passkeys/register/options", { method: "POST", token: sessionToken, origin: localOrigin });
    expect(optionsRes.status).to.equal(403);
    const verifyRes = await call("/api/auth/passkeys/register/verify", {
      token: sessionToken,
      origin: localOrigin,
      body: { name: "sneaky", response: {} },
    });
    expect(verifyRes.status).to.equal(403);
  });

  it("rate-limits the anonymous login options per source address", async () => {
    await register(new SoftAuthenticator());
    const statuses: number[] = [];
    for (let i = 0; i < 35; i++) {
      statuses.push((await call("/api/auth/passkeys/login/options", { method: "POST", origin: localOrigin })).status);
    }
    expect(statuses.slice(0, 30).every((status) => status === 200)).to.equal(true);
    expect(statuses.at(-1)).to.equal(429);
  });

  it("won't accept a registration challenge as a login challenge", async () => {
    const authenticator = new SoftAuthenticator();
    await register(authenticator);
    const registrationOptionsRes = await call("/api/auth/passkeys/register/options", {
      method: "POST",
      token: authToken,
      origin: localOrigin,
    });
    const registrationOptions = (await registrationOptionsRes.json()) as PublicKeyCredentialCreationOptionsJSON;
    const response = authenticator.get({ challenge: registrationOptions.challenge, rpId: "localhost" }, localOrigin);
    expect((await call("/api/auth/passkeys/login/verify", { origin: localOrigin, body: { response } })).status).to.equal(400);
  });

  it("revokes the session on logout, and every session of a passkey when that passkey is deleted", async () => {
    const authenticator = new SoftAuthenticator();
    await register(authenticator);

    const loggedOut = await login(authenticator);
    expect((await call("/api/auth/logout", { method: "POST", token: loggedOut })).status).to.equal(204);
    expect((await call("/api/auth/verify", { token: loggedOut })).status).to.equal(401);

    const first = await login(authenticator);
    const second = await login(authenticator);
    const deleteRes = await call("/api/auth/passkeys/" + encodeURIComponent(authenticator.id), {
      method: "DELETE",
      token: authToken,
    });
    expect(deleteRes.status).to.equal(204);
    expect((await call("/api/auth/verify", { token: first })).status).to.equal(401);
    expect((await call("/api/auth/verify", { token: second })).status).to.equal(401);
    // Signing out with the static token itself revokes nothing — it must keep working.
    expect((await call("/api/auth/logout", { method: "POST", token: authToken })).status).to.equal(204);
    expect((await call("/api/auth/verify", { token: authToken })).status).to.equal(200);
  });

  it("keeps registered passkeys and open sessions across a restart, without storing session tokens in clear", async () => {
    const authenticator = new SoftAuthenticator();
    await register(authenticator);
    const sessionToken = await login(authenticator);
    expect(fs.readFileSync(configPath, "utf8")).to.not.include(sessionToken);

    await server.stop();
    server = await startServer();
    baseUrl = "http://127.0.0.1:" + (server.port as number);

    expect((await call("/api/auth/verify", { token: sessionToken })).status).to.equal(200);
    // The port changed with the restart, but passkeys are bound to the hostname, not the port.
    localOrigin = "http://localhost:" + (server.port as number);
    expect(await login(authenticator)).to.be.a("string");
  });

  it("gives a revocation whose write failed one last try when it stops: neither the passkey nor the OAuth client comes back", async () => {
    const authenticator = new SoftAuthenticator();
    await register(authenticator);
    const registerRes = await call("/register", {
      body: { redirect_uris: ["http://127.0.0.1:9/callback"], token_endpoint_auth_method: "none" },
    });
    const client = (await registerRes.json()) as { client_id: string };

    const loud = quietErrors();
    const failing = failRenames(1, 2);
    try {
      const passkey = await call("/api/auth/passkeys/" + encodeURIComponent(authenticator.id), { method: "DELETE", token: authToken });
      expect(passkey.status).to.equal(500);
      const oauthClient = await call("/api/auth/oauth-clients/" + encodeURIComponent(client.client_id), { method: "DELETE", token: authToken });
      expect(oauthClient.status).to.equal(500);
    } finally {
      failing.restore();
      loud();
    }

    await server.stop();
    server = await startServer();
    baseUrl = "http://127.0.0.1:" + (server.port as number);
    expect(await (await call("/api/auth/passkeys/status")).json()).to.deep.equal({ available: false });
    const clients = (await (await call("/api/auth/oauth-clients", { token: authToken })).json()) as { clients: { clientId: string }[] };
    expect(clients.clients.map((listed) => listed.clientId)).to.not.include(client.client_id);
  });

  it("opens no session for a passkey removed while its login was being saved: the login is refused", async () => {
    const authenticator = new SoftAuthenticator();
    expect((await register(authenticator)).status).to.equal(201);
    const options = await loginOptions();
    let saving = (): void => undefined;
    const loginSaving = new Promise<void>((resolve) => (saving = resolve));
    let release = (): void => undefined;
    const released = new Promise<void>((resolve) => (release = resolve));
    // The login's write is held until the passkey is removed in memory (no fixed delay): the removal's
    // own write queues behind it, so it is not awaited before the release.
    const slow = onConfigRename(async (n, rename) => {
      if (n === 1) {
        saving();
        await released;
      }
      return rename();
    });
    try {
      const verifying = call("/api/auth/passkeys/login/verify", { origin: localOrigin, body: { response: authenticator.get(options, localOrigin) } });
      await loginSaving; // the assertion is verified: its counter's write is on its way
      const removing = call("/api/auth/passkeys/" + encodeURIComponent(authenticator.id), { method: "DELETE", token: authToken });
      await until(async () => {
        const listed = (await (await call("/api/auth/passkeys", { token: authToken })).json()) as { passkeys: { id: string }[] };
        return !listed.passkeys.some((passkey) => passkey.id === authenticator.id);
      }, "the passkey removed in memory");
      release();
      const removed = await removing;
      expect(removed.status).to.equal(204);
      const refused = await verifying;
      expect(refused.status).to.equal(400);
      expect(((await refused.json()) as { error: string }).error).to.match(/removed/);
    } finally {
      slow.restore();
    }
    const state = (JSON.parse(fs.readFileSync(configPath, "utf8")) as { server: { passkeys: { credentials: unknown[]; sessions: unknown[] } } }).server.passkeys;
    expect(state).to.deep.equal({ credentials: [], sessions: [] });
  });

  it("lets a verified login in when saving its counter and last use fails, and saves them once the disk is back", async () => {
    const authenticator = new SoftAuthenticator();
    expect((await register(authenticator)).status).to.equal(201);
    const loud = quietErrors();
    const failing = failRenames(1);
    let token: string;
    try {
      token = await login(authenticator);
    } finally {
      failing.restore();
      loud();
    }
    expect((await call("/api/auth/verify", { token })).status).to.equal(200);
    // The background retry (or the session's own write, which landed) carries the counter to disk.
    const saved = (JSON.parse(fs.readFileSync(configPath, "utf8")) as { server: { passkeys: { credentials: { lastUsedAt?: string }[] } } }).server.passkeys;
    expect(saved.credentials[0]?.lastUsedAt).to.be.a("string");
  });

  it("refuses a verified login whose session cannot be saved (the disk stays down), saying why", async () => {
    const authenticator = new SoftAuthenticator();
    expect((await register(authenticator)).status).to.equal(201);
    const loud = quietErrors();
    const failing = failRenames(...Array.from({ length: 50 }, (_, i) => i + 1));
    let res: Response;
    try {
      const options = await loginOptions();
      res = await call("/api/auth/passkeys/login/verify", { origin: localOrigin, body: { response: authenticator.get(options, localOrigin) } });
    } finally {
      failing.restore();
      loud();
    }
    expect(res.status).to.equal(500);
    const { error } = (await res.json()) as { error: string };
    expect(error).to.match(/could not save the sign-in/).and.match(/not signed in/);
  });

  it("takes back a passkey whose registration's write fails: the same passkey can be registered again", async () => {
    const authenticator = new SoftAuthenticator();
    const loud = quietErrors();
    const failing = failRenames(1);
    try {
      expect((await register(authenticator)).status).to.equal(500);
    } finally {
      failing.restore();
      loud();
    }
    expect(await (await call("/api/auth/passkeys/status")).json()).to.deep.equal({ available: false });
    expect((await register(authenticator)).status).to.equal(201);
  });

  it("approves a pending OAuth authorization with a passkey instead of the token", async () => {
    const authenticator = new SoftAuthenticator();
    await register(authenticator);

    const registerRes = await call("/register", {
      body: { redirect_uris: ["http://127.0.0.1:9/callback"], token_endpoint_auth_method: "none" },
    });
    const client = (await registerRes.json()) as { client_id: string };
    const codeVerifier = crypto.randomBytes(32).toString("base64url");
    const authorizeUrl = new URL(baseUrl + "/authorize");
    authorizeUrl.searchParams.set("client_id", client.client_id);
    authorizeUrl.searchParams.set("redirect_uri", "http://127.0.0.1:9/callback");
    authorizeUrl.searchParams.set("response_type", "code");
    authorizeUrl.searchParams.set("code_challenge", crypto.createHash("sha256").update(codeVerifier).digest("base64url"));
    authorizeUrl.searchParams.set("code_challenge_method", "S256");
    authorizeUrl.searchParams.set("state", "abc");
    const authorizeRes = await call(authorizeUrl.href);
    const approvePageUrl = new URL(authorizeRes.headers.get("location") as string, baseUrl);
    const requestId = approvePageUrl.searchParams.get("request_id") as string;

    const page = await (await call(approvePageUrl.href)).text();
    expect(page).to.include('id="passkey-button"');

    const rejected = await call("/oauth/approve/passkey", {
      origin: localOrigin,
      body: { request_id: requestId, response: new SoftAuthenticator().get(await loginOptions(), localOrigin) },
    });
    expect(rejected.status).to.equal(401);

    const approveRes = await call("/oauth/approve/passkey", {
      origin: localOrigin,
      body: { request_id: requestId, response: authenticator.get(await loginOptions(), localOrigin) },
    });
    expect(approveRes.status).to.equal(200);
    const redirectTo = new URL(((await approveRes.json()) as { redirectTo: string }).redirectTo);
    expect(redirectTo.searchParams.get("state")).to.equal("abc");

    const tokenRes = await fetch(baseUrl + "/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: redirectTo.searchParams.get("code") as string,
        code_verifier: codeVerifier,
        client_id: client.client_id,
        redirect_uri: "http://127.0.0.1:9/callback",
      }).toString(),
    });
    expect(tokenRes.status).to.equal(200);
    const accessToken = ((await tokenRes.json()) as { access_token: string }).access_token;
    expect(accessToken).to.match(/^wmcp_at_/);
    expect(accessToken).to.not.equal(authToken);
  });
});

// The service on its own: a revocation is in force at once, in memory; writing it to the config file
// can still fail. It is written again until a write lands, otherwise a restart would read the file
// from before it and bring the passkey or the session back. An addition (a session) whose write
// fails is taken back instead: nobody holds it.
describe("PasskeyService: a write that fails", () => {
  const PASSKEY = {
    id: "lost-phone",
    publicKey: "AAAA",
    counter: 0,
    name: "Lost phone",
    rpId: "localhost",
    createdAt: new Date(0).toISOString(),
  };
  let dir: string;
  let configPath: string;
  let store: ConfigStore;
  let loud: () => void;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "wing-mcp-passkey-revocation-"));
    configPath = path.join(dir, "config.json");
    renameTarget = configPath;
    store = new ConfigStore({ filePath: configPath });
    await store.load();
    await store.setPasskeyState({ credentials: [PASSKEY], sessions: [] });
    loud = quietErrors();
  });

  afterEach(() => {
    loud();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function restarted(): Promise<PasskeyService> {
    const reloaded = new ConfigStore({ filePath: configPath });
    await reloaded.load();
    return new PasskeyService(reloaded, new URL(publicOrigin));
  }

  /** Until `done()` holds of the file (not of the store's getters, which read a write before it lands), for at most two seconds. */
  async function onDisk(done: (passkeys: { credentials: unknown[]; sessions: unknown[] }) => boolean): Promise<void> {
    const read = () => (JSON.parse(fs.readFileSync(configPath, "utf8")) as { server: { passkeys: { credentials: unknown[]; sessions: unknown[] } } }).server.passkeys;
    await until(() => done(read()), "the expected state on disk", 2000);
  }

  it("a removed passkey stays removed, with its sessions, after a restart", async () => {
    const passkeys = new PasskeyService(store, new URL(publicOrigin), { saveRetryDelaysMs: [30] });
    const { token } = await passkeys.createSession(PASSKEY.id);
    const failing = failRenames(1);
    try {
      expect(await passkeys.remove(PASSKEY.id).catch((e: unknown) => e)).to.be.instanceOf(Error);
    } finally {
      failing.restore();
    }
    expect(passkeys.hasPasskeys(), "in force at once").to.equal(false);
    expect(passkeys.isValidSession(token), "in force at once").to.equal(false);

    await onDisk((state) => !JSON.stringify(state).includes(PASSKEY.id));
    const reloaded = await restarted();
    expect(reloaded.hasPasskeys()).to.equal(false);
    expect(reloaded.isValidSession(token)).to.equal(false);
    await passkeys.close();
    await reloaded.close();
  });

  it("a session signed out stays signed out after a restart", async () => {
    const passkeys = new PasskeyService(store, new URL(publicOrigin), { saveRetryDelaysMs: [30] });
    const { token } = await passkeys.createSession(PASSKEY.id);
    const failing = failRenames(1);
    try {
      expect(await passkeys.revokeSession(token).catch((e: unknown) => e)).to.be.instanceOf(Error);
    } finally {
      failing.restore();
    }
    expect(passkeys.isValidSession(token), "in force at once").to.equal(false);

    await onDisk((state) => state.sessions.length === 0);
    const reloaded = await restarted();
    expect(reloaded.isValidSession(token)).to.equal(false);
    expect(reloaded.hasPasskeys(), "only the session was signed out").to.equal(true);
    await passkeys.close();
    await reloaded.close();
  });

  /** `count` sessions of PASSKEY, oldest first, whose tokens are "session-0", "session-1"… */
  async function withSessions(count: number): Promise<void> {
    const sessions = Array.from({ length: count }, (_, i) => ({
      tokenHash: crypto.createHash("sha256").update("session-" + i, "utf8").digest("hex"),
      passkeyId: PASSKEY.id,
      createdAt: i,
      expiresAt: Date.now() + 60 * 60 * 1000,
    }));
    await store.setPasskeyState({ credentials: [PASSKEY], sessions });
  }

  const sessionsOnDisk = (): unknown[] =>
    (JSON.parse(fs.readFileSync(configPath, "utf8")) as { server: { passkeys: { sessions: unknown[] } } }).server.passkeys.sessions;

  /**
   * The next config write stays on its way until fail() is called, then fails; restore() puts fs back.
   * Released by the test once what happens "meanwhile" has started, not after a delay: under load a
   * fixed delay could end before it (or the test's own step) did.
   */
  function failNextWriteWhenTold(): { restore: () => void; fail: () => void } {
    let fail = (): void => undefined;
    const told = new Promise<void>((resolve) => (fail = resolve));
    const stub = onConfigRename(async (n, rename) => {
      if (n === 1) {
        await told;
        throw new Error("disk full");
      }
      return rename();
    });
    return { restore: stub.restore, fail };
  }

  /**
   * Starts registering a new passkey with `passkeys` (which listens on 4321) whose write fails once
   * fail() is called; resolves once it is registered in memory, its write on its way.
   */
  async function registeringFailingWhenTold(
    passkeys: PasskeyService,
  ): Promise<{ id: string; registering: Promise<unknown>; restore: () => void; fail: () => void }> {
    const origin = "http://localhost:4321";
    const rp = passkeys.resolveRelyingParty(origin);
    if (!rp) {
      throw new Error("no relying party for " + origin);
    }
    const authenticator = new SoftAuthenticator();
    const response = authenticator.create(await passkeys.registrationOptions(rp), origin);
    const failing = failNextWriteWhenTold();
    const registering = passkeys.register(rp, response, "New phone").catch((e: unknown) => e);
    // Its write cannot fail before fail(): it stays registered until then, however slow the machine.
    await until(() => passkeys.list().some((listed) => listed.id === authenticator.id), "the new passkey registered in memory");
    return { id: authenticator.id, registering, restore: failing.restore, fail: failing.fail };
  }

  it("a session whose write fails is taken back: the retries do not save it", async () => {
    const passkeys = new PasskeyService(store, new URL(publicOrigin), { saveRetryDelaysMs: [30] });
    const failing = failRenames(1);
    try {
      expect(await passkeys.createSession(PASSKEY.id).catch((e: unknown) => e)).to.be.instanceOf(Error);
    } finally {
      failing.restore();
    }
    await passkeys.close();
    expect(sessionsOnDisk()).to.deep.equal([]);
  });

  it("a session whose write fails puts back the oldest one it pushed out, still the oldest", async () => {
    await withSessions(100);
    const passkeys = new PasskeyService(store, new URL(publicOrigin), { saveRetryDelaysMs: [30] });
    const failing = failRenames(1);
    try {
      expect(await passkeys.createSession(PASSKEY.id).catch((e: unknown) => e)).to.be.instanceOf(Error);
    } finally {
      failing.restore();
    }
    expect(passkeys.isValidSession("session-0")).to.equal(true);
    await passkeys.createSession(PASSKEY.id);
    expect(passkeys.isValidSession("session-0"), "pushed out again: still the oldest").to.equal(false);
    expect(passkeys.isValidSession("session-1")).to.equal(true);
    await passkeys.close();
  });

  it("...but not one signed out while its write was on its way", async () => {
    await withSessions(100);
    const passkeys = new PasskeyService(store, new URL(publicOrigin), { saveRetryDelaysMs: [30] });
    const failing = failNextWriteWhenTold();
    try {
      const creating = passkeys.createSession(PASSKEY.id).catch((e: unknown) => e);
      // Already pushed out in memory: nothing to remove, but its holder signed out.
      const revoking = passkeys.revokeSession("session-0");
      failing.fail();
      expect(await revoking).to.equal(false);
      expect(await creating).to.be.instanceOf(Error);
    } finally {
      failing.restore();
    }
    expect(passkeys.isValidSession("session-0")).to.equal(false);
    await passkeys.close();
    expect(sessionsOnDisk()).to.have.lengthOf(99);
  });

  it("...nor one opened with a passkey removed while its write was on its way", async () => {
    const OTHER = { ...PASSKEY, id: "old-laptop", name: "Old laptop" };
    const sessions = Array.from({ length: 100 }, (_, i) => ({
      tokenHash: crypto.createHash("sha256").update("session-" + i, "utf8").digest("hex"),
      passkeyId: i === 0 ? OTHER.id : PASSKEY.id,
      createdAt: i,
      expiresAt: Date.now() + 60 * 60 * 1000,
    }));
    await store.setPasskeyState({ credentials: [PASSKEY, OTHER], sessions });
    const passkeys = new PasskeyService(store, new URL(publicOrigin), { saveRetryDelaysMs: [30] });
    const failing = failNextWriteWhenTold();
    try {
      const creating = passkeys.createSession(PASSKEY.id).catch((e: unknown) => e);
      // session-0, the oldest, already pushed out in memory, was opened with the passkey removed now.
      const removing = passkeys.remove(OTHER.id);
      failing.fail();
      expect(await removing).to.equal(true);
      expect(await creating).to.be.instanceOf(Error);
    } finally {
      failing.restore();
    }
    expect(passkeys.isValidSession("session-0")).to.equal(false);
    await passkeys.close();
    const saved = sessionsOnDisk() as { passkeyId: string }[];
    expect(saved).to.have.lengthOf(99);
    expect(saved.filter((session) => session.passkeyId === OTHER.id)).to.deep.equal([]);
  });

  it("sessions at the cap whose writes all fail: every one is taken back, and none puts back another that was", async () => {
    await withSessions(100);
    const passkeys = new PasskeyService(store, new URL(publicOrigin), { saveRetryDelaysMs: [10_000] });
    const failing = onConfigRename(() => Promise.reject(new Error("disk full")));
    let results: PromiseSettledResult<unknown>[];
    try {
      // The hundred and first pushes out the first of them, whose own write fails too.
      results = await Promise.allSettled(Array.from({ length: 101 }, () => passkeys.createSession(PASSKEY.id)));
    } finally {
      failing.restore();
    }
    expect(results.filter((result) => result.status === "rejected")).to.have.lengthOf(101);
    await passkeys.close();
    const held = new Set(Array.from({ length: 100 }, (_, i) => crypto.createHash("sha256").update("session-" + i, "utf8").digest("hex")));
    const saved = sessionsOnDisk() as { tokenHash: string }[];
    expect(saved.filter((session) => !held.has(session.tokenHash)), "a session nobody holds").to.deep.equal([]);
    expect(saved).to.have.lengthOf(100);
  });

  it("opens no session for a passkey no longer registered", async () => {
    const passkeys = new PasskeyService(store, new URL(publicOrigin));
    expect(await passkeys.remove(PASSKEY.id)).to.equal(true);
    const refused = await passkeys.createSession(PASSKEY.id).catch((e: unknown) => e);
    expect(refused).to.be.instanceOf(PasskeyError).with.property("message").that.matches(/removed/);
    await passkeys.close();
    expect(sessionsOnDisk()).to.deep.equal([]);
  });

  it("does not accept a session whose passkey is gone (a file written by a race, or by hand)", async () => {
    const tokenHash = crypto.createHash("sha256").update("orphan", "utf8").digest("hex");
    await store.setPasskeyState({ credentials: [], sessions: [{ tokenHash, passkeyId: PASSKEY.id, createdAt: 0, expiresAt: Date.now() + 60_000 }] });
    const passkeys = new PasskeyService(store, new URL(publicOrigin));
    expect(passkeys.isValidSession("orphan")).to.equal(false);
    await passkeys.close();
  });

  it("a passkey whose registration's write fails is taken back with the sessions opened with it meanwhile", async () => {
    const passkeys = new PasskeyService(store, new URL(publicOrigin), { listeningPort: 4321, saveRetryDelaysMs: [10_000] });
    const { id, registering, restore, fail } = await registeringFailingWhenTold(passkeys);
    let token: string;
    try {
      // Registered in memory, its write on its way: a session opened with it now...
      const creating = passkeys.createSession(id);
      fail();
      ({ token } = await creating);
      expect(await registering).to.be.instanceOf(Error);
    } finally {
      restore();
    }
    // ...goes with it when it is taken back.
    expect(passkeys.isValidSession(token)).to.equal(false);
    await passkeys.close();
    expect(sessionsOnDisk()).to.deep.equal([]);
  });

  it("a passkey removed while its registration's write was on its way: taking it back takes nothing else", async () => {
    const passkeys = new PasskeyService(store, new URL(publicOrigin), { listeningPort: 4321, saveRetryDelaysMs: [10_000] });
    const { token } = await passkeys.createSession(PASSKEY.id);
    const { id, registering, restore, fail } = await registeringFailingWhenTold(passkeys);
    try {
      const removing = passkeys.remove(id);
      fail();
      expect(await removing).to.equal(true);
      expect(await registering).to.be.instanceOf(Error);
    } finally {
      restore();
    }
    expect(passkeys.list().map((listed) => listed.id)).to.deep.equal([PASSKEY.id]);
    expect(passkeys.isValidSession(token)).to.equal(true);
    await passkeys.close();
  });
});
