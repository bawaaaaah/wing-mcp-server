import crypto from "node:crypto";
import express, { type NextFunction, type Request, type Response } from "express";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { z } from "zod";
import type { AuthMiddleware } from "./auth.js";
import { putBackFirst, WholeStateWriter, type ConfigStore, type RetryDelaysMs } from "./config-store.js";
import { bodyField, bodyString } from "./http-body.js";
import { HttpError } from "./http-errors.js";
import { createRateLimit } from "./rate-limit.js";

// A WebAuthn ceremony is a human-scale round trip (a Touch ID prompt, a phone QR scan) — a few
// minutes is plenty, and anything unanswered after that is abandoned.
const CHALLENGE_TTL_MS = 5 * 60 * 1000;
// Login options are reachable pre-auth, so the pending-challenge map is bounded by size too, not
// just by TTL, evicting the oldest once full.
const CHALLENGES_MAX_SIZE = 1000;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const SESSIONS_MAX_SIZE = 100;
const PASSKEY_NAME_MAX_LENGTH = 64;

const RP_NAME = "Wing MCP Server";
// This server has a single administrator, so every passkey belongs to the same WebAuthn "user".
// A stable handle (rather than a random one per registration) lets an authenticator that already
// holds one of this server's passkeys recognize the excludeCredentials list and refuse a duplicate.
const USER_HANDLE = new Uint8Array(Buffer.from("wing-mcp-admin", "utf8"));
const USER_NAME = "wing-admin";

const storedPasskeySchema = z.object({
  id: z.string(),
  publicKey: z.string(),
  counter: z.number(),
  transports: z.array(z.string()).optional(),
  name: z.string(),
  rpId: z.string(),
  createdAt: z.string(),
  lastUsedAt: z.string().optional(),
});

const storedSessionSchema = z.object({
  tokenHash: z.string(),
  passkeyId: z.string(),
  createdAt: z.number(),
  expiresAt: z.number(),
});

type StoredPasskey = z.infer<typeof storedPasskeySchema>;
type StoredSession = z.infer<typeof storedSessionSchema>;

export interface PasskeySummary {
  id: string;
  name: string;
  rpId: string;
  createdAt: string;
  lastUsedAt?: string;
}

/**
 * The WebAuthn relying party a request is talking to: its RP ID (a bare hostname) and the origins a
 * ceremony for it may come from. `origins` is always the server's own fixed list for that RP ID —
 * never the request's Origin header, which only *selects* the RP and which any non-browser client
 * can set to whatever it likes.
 */
export interface RelyingParty {
  id: string;
  origins: string[];
}

/**
 * The Vite dev server (`npm run dev`), which proxies /api to this server from its own origin. Allowed
 * only when NODE_ENV is "development", as `npm run dev` sets it (see passkeyExtraOrigins in
 * mcp-gateway-server.ts); otherwise, list it in MCP_PASSKEY_ORIGINS if it is really wanted.
 */
export const VITE_DEV_ORIGIN = "http://localhost:5173";

export interface PasskeyServiceOptions {
  /** The port this server actually listens on, for its own `http://localhost:<port>` origin. Can be
   * given later with setListeningPort() when it is only known once bound (port 0). */
  listeningPort?: number;
  /** Further origins allowed to run a ceremony — the Vite dev server, a remapped Docker port.
   * Each must be a localhost origin or an HTTPS one; anything else is ignored with a warning. */
  extraOrigins?: readonly string[];
  /** The pauses before each new try of a write that failed (tests shorten them). */
  saveRetryDelaysMs?: RetryDelaysMs;
}

/** Login options are reachable pre-auth: per source IP, at most this many per window. */
const LOGIN_OPTIONS_RATE_LIMIT = { windowMs: 60 * 1000, max: 30 };

/** A ceremony failure caused by the caller (bad/expired/replayed response, unknown passkey…). */
export class PasskeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PasskeyError";
  }
}

function hashSessionToken(token: string): string {
  return crypto.createHash("sha256").update(token, "utf8").digest("hex");
}

function parseEntries<T>(raw: unknown, schema: z.ZodType<T>, label: string): T[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const entries: T[] = [];
  for (const entry of raw) {
    const parsed = schema.safeParse(entry);
    if (parsed.success) {
      entries.push(parsed.data);
    } else {
      console.error("Ignoring malformed persisted " + label + ":", parsed.error.message);
    }
  }
  return entries;
}

/** `candidate` normalized to an origin, if it is one a WebAuthn ceremony can run on here. */
function acceptableOrigin(candidate: string): string | undefined {
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return undefined;
  }
  if (url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "localhost")) {
    return url.origin;
  }
  return undefined;
}

// The browser's PublicKeyCredential, serialized. Only the outer shape is checked here — enough that
// what reaches the WebAuthn library really is the object it expects rather than whatever JSON was
// posted; the library verifies the contents (signatures, challenge, origin, RP ID). Loose objects,
// because browsers add fields (e.g. publicKeyAlgorithm) that are not ours to refuse.
const base64url = z.string().regex(/^[A-Za-z0-9_-]*={0,2}$/);
const credentialBase = {
  id: base64url.min(1),
  rawId: base64url.min(1),
  type: z.literal("public-key"),
  clientExtensionResults: z.looseObject({}),
  authenticatorAttachment: z.enum(["platform", "cross-platform"]).optional(),
};
const registrationResponseSchema = z.looseObject({
  ...credentialBase,
  response: z.looseObject({
    clientDataJSON: base64url,
    attestationObject: base64url,
    transports: z.array(z.string()).optional(),
  }),
});
const authenticationResponseSchema = z.looseObject({
  ...credentialBase,
  response: z.looseObject({
    clientDataJSON: base64url,
    authenticatorData: base64url,
    signature: base64url,
    userHandle: base64url.optional(),
  }),
});

/** A posted registration response, checked for shape before the WebAuthn library sees it. */
export function parseRegistrationResponse(raw: unknown): RegistrationResponseJSON {
  const parsed = registrationResponseSchema.safeParse(raw);
  if (!parsed.success) {
    throw new PasskeyError("Malformed passkey response");
  }
  return parsed.data as RegistrationResponseJSON;
}

/** A posted login assertion, checked for shape before the WebAuthn library sees it. */
export function parseAuthenticationResponse(raw: unknown): AuthenticationResponseJSON {
  const parsed = authenticationResponseSchema.safeParse(raw);
  if (!parsed.success) {
    throw new PasskeyError("Malformed passkey response");
  }
  return parsed.data as AuthenticationResponseJSON;
}

function summarize(passkey: StoredPasskey): PasskeySummary {
  return {
    id: passkey.id,
    name: passkey.name,
    rpId: passkey.rpId,
    createdAt: passkey.createdAt,
    lastUsedAt: passkey.lastUsedAt,
  };
}

/**
 * Passkey (WebAuthn) sign-in for the dashboard and the OAuth approval page, as an alternative to
 * pasting the static server token. A successful passkey login never hands out that static token:
 * it opens a separate, revocable, expiring web session instead, so what ends up in a browser's
 * localStorage is not the master secret MCP clients use. The static token keeps working everywhere,
 * and stays the only option where WebAuthn can't run (plain-http LAN addresses aren't a secure
 * context, and an IP address can't be a WebAuthn RP ID).
 *
 * Passkeys and sessions are persisted through the config store, so neither a registered passkey nor
 * an open dashboard session is lost on restart. They change in memory first, then are written whole:
 * a removal or a sign-out is in force at once, and its write, if it fails, is tried again until one
 * lands (see WholeStateWriter), so that a restart does not bring them back. A registration or a
 * session whose write fails is taken back instead: its caller is told it failed.
 */
export class PasskeyService {
  private readonly passkeys: StoredPasskey[];
  private readonly sessions = new Map<string, StoredSession>();
  private readonly challenges = new Map<string, { purpose: "register" | "login"; expiresAt: number }>();
  private listeningPort: number | undefined;
  private readonly extraOrigins: string[];
  private readonly writer: WholeStateWriter;
  /** Counts the removals and sign-outs, found or not: a session taken back puts back the one it pushed out only if none came since. */
  private revocations = 0;
  /** The sessions taken back (their write failed): another's undo never puts one back. */
  private readonly takenBack = new WeakSet<StoredSession>();

  constructor(
    configStore: ConfigStore,
    private readonly publicUrl: URL,
    options: PasskeyServiceOptions = {},
  ) {
    this.writer = new WholeStateWriter(
      () => configStore.setPasskeyState({ credentials: this.passkeys, sessions: [...this.sessions.values()] }),
      "Passkeys and their sessions",
      options.saveRetryDelaysMs,
    );
    const state = configStore.getPasskeyState();
    const field = (key: string): unknown =>
      state !== null && typeof state === "object" ? (state as Record<string, unknown>)[key] : undefined;
    this.passkeys = parseEntries(field("credentials"), storedPasskeySchema, "passkey");
    const now = Date.now();
    for (const session of parseEntries(field("sessions"), storedSessionSchema, "web session")) {
      if (session.expiresAt > now) {
        this.sessions.set(session.tokenHash, session);
      }
    }
    if (options.listeningPort) {
      this.setListeningPort(options.listeningPort);
    }
    this.extraOrigins = [];
    for (const candidate of options.extraOrigins ?? []) {
      const origin = acceptableOrigin(candidate);
      if (origin) {
        this.extraOrigins.push(origin);
      } else {
        console.warn(`Ignoring passkey origin ${JSON.stringify(candidate)}: it must be http://localhost[:port] or an https:// origin.`);
      }
    }
  }

  /** The port the server is actually bound to — known only after listen() when it was 0. */
  setListeningPort(port: number): void {
    if (Number.isInteger(port) && port > 0) {
      this.listeningPort = port;
    }
  }

  /**
   * Every origin a ceremony may come from: the configured public URL when it is HTTPS (WebAuthn
   * requires a secure context), this server's own `http://localhost:<listening port>`, and the
   * explicit extra origins (the Vite dev server…). Fixed server-side: nothing here comes from a
   * request.
   */
  allowedOrigins(): string[] {
    const origins = new Set<string>();
    if (this.publicUrl.protocol === "https:") {
      origins.add(this.publicUrl.origin);
    }
    if (this.listeningPort !== undefined) {
      origins.add("http://localhost:" + this.listeningPort);
    }
    for (const origin of this.extraOrigins) {
      origins.add(origin);
    }
    return [...origins];
  }

  /**
   * Passkeys are bound to a hostname, so they only work on origins we deliberately recognize (see
   * allowedOrigins). Anything else — a LAN IP, localhost on some other port where another local
   * program might be listening — is refused rather than guessed at. The Origin given only picks the
   * RP; the origins the ceremony is then verified against are the allowed ones for that RP ID.
   */
  resolveRelyingParty(origin: string | undefined): RelyingParty | undefined {
    if (!origin) {
      return undefined;
    }
    const allowed = this.allowedOrigins();
    if (!allowed.includes(origin)) {
      return undefined;
    }
    const id = new URL(origin).hostname;
    return { id, origins: allowed.filter((candidate) => new URL(candidate).hostname === id) };
  }

  /** Ceremonies are always POSTs, on which browsers always send Origin — deliberately not guessed
   * from Host, which a reverse proxy may well have rewritten. */
  relyingPartyFor(req: Request): RelyingParty | undefined {
    return this.resolveRelyingParty(req.headers.origin);
  }

  /** Any passkey at all, or only those bound to `rpId` when given. */
  hasPasskeys(rpId?: string): boolean {
    return this.passkeys.some((passkey) => rpId === undefined || passkey.rpId === rpId);
  }

  list(): PasskeySummary[] {
    return this.passkeys.map(summarize);
  }

  async registrationOptions(rp: RelyingParty): Promise<PublicKeyCredentialCreationOptionsJSON> {
    const options = await generateRegistrationOptions({
      rpName: RP_NAME,
      rpID: rp.id,
      userName: USER_NAME,
      userDisplayName: RP_NAME,
      userID: USER_HANDLE,
      attestationType: "none",
      excludeCredentials: this.passkeys
        .filter((passkey) => passkey.rpId === rp.id)
        .map((passkey) => ({ id: passkey.id, transports: passkey.transports })),
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
    });
    this.rememberChallenge(options.challenge, "register");
    return options;
  }

  async register(rp: RelyingParty, rawResponse: unknown, name: string): Promise<PasskeySummary> {
    const response = parseRegistrationResponse(rawResponse);
    let verification;
    try {
      verification = await verifyRegistrationResponse({
        response,
        expectedChallenge: this.challengeChecker("register"),
        expectedOrigin: rp.origins,
        expectedRPID: rp.id,
        requireUserVerification: true,
      });
    } catch (err) {
      throw new PasskeyError(err instanceof Error ? err.message : String(err));
    }
    if (!verification.verified) {
      throw new PasskeyError("Passkey registration could not be verified");
    }

    const { credential } = verification.registrationInfo;
    if (this.passkeys.some((existing) => existing.id === credential.id)) {
      throw new PasskeyError("This passkey is already registered");
    }
    const passkey: StoredPasskey = {
      id: credential.id,
      publicKey: Buffer.from(credential.publicKey).toString("base64url"),
      counter: credential.counter,
      transports: credential.transports ?? response.response.transports,
      name: name.trim().slice(0, PASSKEY_NAME_MAX_LENGTH) || "Passkey",
      rpId: rp.id,
      createdAt: new Date().toISOString(),
    };
    this.passkeys.push(passkey);
    await this.writer.saveAddition(() => {
      const index = this.passkeys.indexOf(passkey);
      // Removed meanwhile: remove() closed its sessions, and the id may be registered again since.
      if (index === -1) {
        return;
      }
      this.passkeys.splice(index, 1);
      // Taken back as a removal is made: with the sessions opened with it while its write was on its way.
      for (const [hash, session] of this.sessions) {
        if (session.passkeyId === passkey.id) {
          this.sessions.delete(hash);
        }
      }
    });
    return summarize(passkey);
  }

  async authenticationOptions(rp: RelyingParty): Promise<PublicKeyCredentialRequestOptionsJSON> {
    if (!this.hasPasskeys(rp.id)) {
      throw new PasskeyError("No passkey is registered for " + rp.id);
    }
    // No allowCredentials: every passkey here is discoverable, so the browser offers whichever of
    // them the user has without the server first having to ask "who are you".
    const options = await generateAuthenticationOptions({ rpID: rp.id, userVerification: "required" });
    this.rememberChallenge(options.challenge, "login");
    return options;
  }

  /** Verifies a login assertion and returns the passkey it was made with (its counter bumped). */
  async authenticate(rp: RelyingParty, rawResponse: unknown): Promise<PasskeySummary> {
    const response = parseAuthenticationResponse(rawResponse);
    const passkey = this.passkeys.find((candidate) => candidate.id === response.id);
    if (!passkey) {
      throw new PasskeyError("Unknown passkey");
    }

    let verification;
    try {
      verification = await verifyAuthenticationResponse({
        response,
        expectedChallenge: this.challengeChecker("login"),
        expectedOrigin: rp.origins,
        expectedRPID: rp.id,
        credential: {
          id: passkey.id,
          publicKey: new Uint8Array(Buffer.from(passkey.publicKey, "base64url")),
          counter: passkey.counter,
          transports: passkey.transports,
        },
        requireUserVerification: true,
      });
    } catch (err) {
      throw new PasskeyError(err instanceof Error ? err.message : String(err));
    }
    if (!verification.verified) {
      throw new PasskeyError("Passkey assertion could not be verified");
    }

    passkey.counter = verification.authenticationInfo.newCounter;
    passkey.lastUsedAt = new Date().toISOString();
    // Bookkeeping, not a grant: only this write (the counter and last use) may fail without refusing
    // the login. The counter is in force in memory at once, and the writer keeps trying to save it in
    // the background (WholeStateWriter.save); a restart before one lands reads the previous counter,
    // which only lowers the clone check's bar back to that login's. The session the login then opens
    // must be saved (createSession): a disk that stays unwritable still refuses the login, with a
    // message that says why (see the login/verify route).
    try {
      await this.persist();
    } catch (err) {
      console.error(`[passkeys] login allowed, but its counter and last use were not saved (tried again in the background): ${err instanceof Error ? err.message : String(err)}`);
    }
    return summarize(passkey);
  }

  /** Removes a passkey and closes every web session that was opened with it. */
  async remove(id: string): Promise<boolean> {
    this.revocations += 1;
    const index = this.passkeys.findIndex((passkey) => passkey.id === id);
    if (index === -1) {
      return false;
    }
    this.passkeys.splice(index, 1);
    for (const [hash, session] of this.sessions) {
      if (session.passkeyId === id) {
        this.sessions.delete(hash);
      }
    }
    await this.persist();
    return true;
  }

  /**
   * Opens a web session for a login made with `passkeyId`. Refused (PasskeyError) when that passkey is
   * no longer registered: removed while the login was being saved, its sessions already closed.
   */
  async createSession(passkeyId: string): Promise<{ token: string; expiresAt: string }> {
    if (!this.passkeys.some((passkey) => passkey.id === passkeyId)) {
      throw new PasskeyError("This passkey has been removed");
    }
    const revocations = this.revocations;
    this.sweepSessions();
    let oldest: StoredSession | undefined;
    if (this.sessions.size >= SESSIONS_MAX_SIZE) {
      // Map preserves insertion order — the first session is the oldest.
      oldest = this.sessions.values().next().value;
      if (oldest !== undefined) {
        this.sessions.delete(oldest.tokenHash);
      }
    }
    const token = crypto.randomBytes(32).toString("base64url");
    const now = Date.now();
    const session: StoredSession = {
      tokenHash: hashSessionToken(token),
      passkeyId,
      createdAt: now,
      expiresAt: now + SESSION_TTL_MS,
    };
    this.sessions.set(session.tokenHash, session);
    await this.writer.saveAddition(() => {
      this.takenBack.add(session);
      if (this.sessions.get(session.tokenHash) === session) {
        this.sessions.delete(session.tokenHash);
      }
      // The oldest may be a session whose own write was on its way, and failed: it stays out.
      if (oldest === undefined || this.takenBack.has(oldest) || this.revocations !== revocations || this.sessions.has(oldest.tokenHash)) {
        return;
      }
      putBackFirst(this.sessions, oldest.tokenHash, oldest);
    });
    return { token, expiresAt: new Date(session.expiresAt).toISOString() };
  }

  /**
   * Synchronous, so the regular Bearer middleware can accept a session token alongside the static one.
   * Only while the passkey it was opened with is registered: removing one closes its sessions, and
   * this holds even for one a race or a file left behind.
   */
  isValidSession(token: string): boolean {
    const session = this.sessions.get(hashSessionToken(token));
    return (
      session !== undefined && Date.now() <= session.expiresAt && this.passkeys.some((passkey) => passkey.id === session.passkeyId)
    );
  }

  async revokeSession(token: string): Promise<boolean> {
    this.revocations += 1;
    if (!this.sessions.delete(hashSessionToken(token))) {
      return false;
    }
    await this.persist();
    return true;
  }

  private sweepSessions(): void {
    const now = Date.now();
    for (const [hash, session] of this.sessions) {
      if (now > session.expiresAt) {
        this.sessions.delete(hash);
      }
    }
  }

  private rememberChallenge(challenge: string, purpose: "register" | "login"): void {
    const now = Date.now();
    for (const [key, entry] of this.challenges) {
      if (now > entry.expiresAt) {
        this.challenges.delete(key);
      }
    }
    if (this.challenges.size >= CHALLENGES_MAX_SIZE) {
      const oldest = this.challenges.keys().next().value;
      if (oldest !== undefined) {
        this.challenges.delete(oldest);
      }
    }
    this.challenges.set(challenge, { purpose, expiresAt: now + CHALLENGE_TTL_MS });
  }

  // Challenges are single-use: consumed on the first verification attempt whatever its outcome, so a
  // captured response can never be replayed — and a challenge issued for registration can't be spent
  // on a login or vice versa.
  private challengeChecker(purpose: "register" | "login"): (challenge: string) => boolean {
    return (challenge: string) => {
      const entry = this.challenges.get(challenge);
      this.challenges.delete(challenge);
      return entry !== undefined && entry.purpose === purpose && Date.now() <= entry.expiresAt;
    };
  }

  /**
   * Stops retrying a write that failed, after one last try (bounded) — call on shutdown: the next
   * start reads the file.
   */
  close(): Promise<void> {
    return this.writer.close();
  }

  private persist(): Promise<void> {
    return this.writer.save();
  }
}

function bearerToken(req: Request): string | undefined {
  const header = req.headers.authorization;
  return header?.startsWith("Bearer ") ? header.slice("Bearer ".length) : undefined;
}

function requireRelyingParty(passkeys: PasskeyService, req: Request): RelyingParty {
  const rp = passkeys.relyingPartyFor(req);
  if (!rp) {
    throw new HttpError(400, "Passkeys aren't available from this address — use the server's public HTTPS URL or localhost");
  }
  return rp;
}

// Express 5 forwards a rejected promise to the error handler, but PasskeyError needs mapping to a
// 400 first rather than surfacing as a 500.
function handle(fn: (req: Request, res: Response) => Promise<void>) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      await fn(req, res);
    } catch (err) {
      next(err instanceof PasskeyError ? new HttpError(400, err.message) : err);
    }
  };
}

/**
 * /api/auth/passkeys/* — login is public (it's how you get in), everything that lists or changes the
 * registered passkeys requires being signed in already, with either the static token or a session.
 */
export function createPasskeyRouter(passkeys: PasskeyService, auth: AuthMiddleware): express.Router {
  const router = express.Router();
  const requireAuth = auth.requireAuth();

  // Only decides whether to offer the passkey button at all. Whether this particular origin can use
  // one is left to the ceremony itself, which answers with an explicit error when it can't.
  router.get("/api/auth/passkeys/status", (_req, res) => {
    res.status(200).json({ available: passkeys.hasPasskeys() });
  });

  // Pre-auth and each call stores a challenge: bounded per source IP so one client can neither churn
  // the challenge map (evicting everyone else's pending login) nor spin the server generating them.
  const loginOptionsLimit = createRateLimit({
    ...LOGIN_OPTIONS_RATE_LIMIT,
    message: "Too many passkey sign-in attempts; try again later",
  });

  // Adding a passkey creates a new long-lived way in. A passkey web session — which is exactly what a
  // stolen browser session would be — must not be able to mint itself a permanent one: only the
  // static token (the master secret) may register.
  const requireStaticToken = (req: Request, _res: Response, next: NextFunction): void => {
    if (auth.authKind(req) === "static") {
      next();
      return;
    }
    next(new HttpError(403, "Registering a passkey requires signing in with the server's auth token"));
  };

  router.post(
    "/api/auth/passkeys/login/options",
    loginOptionsLimit,
    handle(async (req, res) => {
      res.status(200).json(await passkeys.authenticationOptions(requireRelyingParty(passkeys, req)));
    }),
  );

  router.post(
    "/api/auth/passkeys/login/verify",
    express.json(),
    handle(async (req, res) => {
      const rp = requireRelyingParty(passkeys, req);
      const passkey = await passkeys.authenticate(rp, bodyField(req.body, "response"));
      let session: { token: string; expiresAt: string };
      try {
        session = await passkeys.createSession(passkey.id);
      } catch (err) {
        if (err instanceof PasskeyError) {
          throw err;
        }
        // Refused, not let in on a session a restart would forget: same status, but a reason the
        // operator can act on rather than a bare "Internal Server Error".
        console.error("[passkeys] login refused: its session could not be saved:", err);
        throw new HttpError(
          500,
          "Your passkey was verified, but the server could not save the sign-in (its config file could not be written), so you are not signed in. Try again; if it keeps failing, check the server's disk.",
        );
      }
      res.status(200).json(session);
    }),
  );

  router.post(
    "/api/auth/logout",
    requireAuth,
    handle(async (req, res) => {
      const token = bearerToken(req);
      // Signing out with the static token has nothing server-side to revoke — that token is shared
      // with every MCP client and only changes by editing the config.
      if (token) {
        await passkeys.revokeSession(token);
      }
      res.status(204).end();
    }),
  );

  router.get("/api/auth/passkeys", requireAuth, (_req, res) => {
    res.status(200).json({ passkeys: passkeys.list() });
  });

  router.post(
    "/api/auth/passkeys/register/options",
    requireAuth,
    requireStaticToken,
    handle(async (req, res) => {
      res.status(200).json(await passkeys.registrationOptions(requireRelyingParty(passkeys, req)));
    }),
  );

  router.post(
    "/api/auth/passkeys/register/verify",
    requireAuth,
    requireStaticToken,
    express.json(),
    handle(async (req, res) => {
      const rp = requireRelyingParty(passkeys, req);
      const name = bodyString(req.body, "name") ?? "";
      res.status(201).json(await passkeys.register(rp, bodyField(req.body, "response"), name));
    }),
  );

  router.delete(
    "/api/auth/passkeys/:id",
    requireAuth,
    handle(async (req, res) => {
      const id = String(req.params.id);
      if (!(await passkeys.remove(id))) {
        throw new HttpError(404, "Unknown passkey");
      }
      res.status(204).end();
    }),
  );

  return router;
}
