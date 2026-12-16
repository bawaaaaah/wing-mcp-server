import {
  browserSupportsWebAuthn,
  startAuthentication,
  startRegistration,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
} from "@simplewebauthn/browser";
import { ApiError, apiFetch } from "../api/client.js";
import type { PasskeySummary } from "../api/queries.js";
import { clearToken } from "./token-store.js";
import { LOGOUT_REQUEST, oneAtATime, SIGN_OUT_TIMEOUT_MS, withinTime } from "./sign-out.js";
import { discardAllDrafts } from "../components/draft-store.js";

/** WebAuthn only runs in a secure context (HTTPS, or localhost), and never on a bare IP address —
 * which can't be a WebAuthn RP ID even where the browser deems it secure (127.0.0.1). */
export function passkeysUsableHere(): boolean {
  const isIpAddress = /^[\d.]+$/.test(window.location.hostname) || window.location.hostname.startsWith("[");
  return window.isSecureContext && !isIpAddress && browserSupportsWebAuthn();
}

/** Public, so it's a bare fetch: apiFetch would send (and on failure clear) whatever token is stored. */
export async function passkeySignInAvailable(): Promise<boolean> {
  if (!passkeysUsableHere()) {
    return false;
  }
  try {
    const res = await fetch("/api/auth/passkeys/status");
    return res.ok && ((await res.json()) as { available: boolean }).available;
  } catch {
    return false;
  }
}

/**
 * Runs the login ceremony and returns the web session token it opens, and who it stands for: the
 * passkey used ("passkey:<credential id>", the same for every session it opens; see getPrincipal).
 */
export async function signInWithPasskey(): Promise<{ token: string; principal: string }> {
  const optionsJSON = await apiFetch<PublicKeyCredentialRequestOptionsJSON>("/api/auth/passkeys/login/options", {
    method: "POST",
  });
  const response = await startAuthentication({ optionsJSON });
  const { token } = await apiFetch<{ token: string }>("/api/auth/passkeys/login/verify", {
    method: "POST",
    body: JSON.stringify({ response }),
  });
  return { token, principal: `passkey:${response.id}` };
}

export async function registerPasskey(name: string): Promise<PasskeySummary> {
  const optionsJSON = await apiFetch<PublicKeyCredentialCreationOptionsJSON>("/api/auth/passkeys/register/options", {
    method: "POST",
  });
  const response = await startRegistration({ optionsJSON });
  return apiFetch<PasskeySummary>("/api/auth/passkeys/register/verify", {
    method: "POST",
    body: JSON.stringify({ name, response }),
  });
}

/**
 * Revokes the token on the server, drops it here and goes to the start page. The server's answer is
 * awaited SIGN_OUT_TIMEOUT_MS at most (the request itself goes on, kept alive past the page): an
 * invalid token or an unreachable server leaves dropping the local copy as all there is to do. One at a time: a double click does not sign out twice.
 */
export const signOut = oneAtATime(async () => {
  await withinTime(apiFetch("/api/auth/logout", { ...LOGOUT_REQUEST }), SIGN_OUT_TIMEOUT_MS);
  clearToken();
  // Signing out on purpose drops the drafts (the operator was asked about them); a session that only
  // expired, or a sign-out in another tab, keeps them for the next sign-in.
  discardAllDrafts();
  window.location.assign("/");
});

export function describePasskeyError(err: unknown): string {
  if (err instanceof ApiError) {
    return err.message;
  }
  if (err instanceof Error) {
    if (err.name === "NotAllowedError") {
      return "Passkey prompt was cancelled or timed out.";
    }
    if (err.name === "InvalidStateError") {
      return "This device already holds a passkey for this server.";
    }
    return err.message;
  }
  return String(err);
}
