const TOKEN_KEY = "wing-mcp-token";
/** Who a stored session token stands for ("passkey:<credential id>"); absent for a token that is its own. */
const PRINCIPAL_KEY = "wing-mcp-principal";

type TokenListener = (token: string | null) => void;
const listeners = new Set<TokenListener>();
/** Kept in memory too, so a browser that refuses storage (private mode, blocked site data) still signs in for the tab. */
let memoryToken: string | null = null;
/** Set once storage refused a write: from then on the in-memory copy is the token. */
let memoryOnly = false;
/** The in-memory copy of PRINCIPAL_KEY. */
let memoryPrincipal: string | null = null;

function storage(): Storage | undefined {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

function notify(token: string | null): void {
  for (const listener of listeners) {
    try {
      listener(token);
    } catch (err) {
      console.error("token-store: a listener failed", err);
    }
  }
}

export function getToken(): string | null {
  const store = memoryOnly ? undefined : storage();
  if (!store) {
    return memoryToken;
  }
  try {
    return store.getItem(TOKEN_KEY);
  } catch {
    return memoryToken;
  }
}

/**
 * Stores the token. `principal`: who it stands for when that is not the token itself (a passkey
 * session token: "passkey:<credential id>", the same for every session that passkey opens).
 */
export function setToken(token: string, principal: string | null = null): void {
  const changed = getToken() !== token;
  memoryToken = token;
  memoryPrincipal = principal;
  try {
    storage()?.setItem(TOKEN_KEY, token);
    if (principal === null) {
      storage()?.removeItem(PRINCIPAL_KEY);
    } else {
      storage()?.setItem(PRINCIPAL_KEY, principal);
    }
  } catch {
    // storage refused: the in-memory copy lasts for this tab
    memoryOnly = true;
  }
  if (changed) {
    notify(token);
  }
}

export function clearToken(): void {
  const changed = getToken() !== null;
  memoryToken = null;
  memoryPrincipal = null;
  try {
    storage()?.removeItem(TOKEN_KEY);
    storage()?.removeItem(PRINCIPAL_KEY);
  } catch {
    // nothing stored to remove
  }
  if (changed) {
    notify(null);
  }
}

/**
 * Who is signed in, as far as this browser knows: the passkey a session was opened with
 * ("passkey:<credential id>"), else the token itself ("token:<token>"). Null when signed out. Kept in
 * memory and storage only, like the token; compared, never sent (see draft-owner.ts).
 */
export function getPrincipal(): string | null {
  const token = getToken();
  if (token === null) {
    return null;
  }
  let stored = memoryPrincipal;
  const store = memoryOnly ? undefined : storage();
  if (store) {
    try {
      stored = store.getItem(PRINCIPAL_KEY);
    } catch {
      // the in-memory copy
    }
  }
  return stored ?? `token:${token}`;
}

/**
 * Called whenever the token is set or cleared — in this tab (a 401 clears it) or in another one
 * (the `storage` event). Returns the unsubscribe function.
 */
export function onTokenChange(listener: TokenListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

// Typed without the DOM library: the server's tests import this file under Node, which has no window.
const host = globalThis as unknown as {
  addEventListener?: (type: "storage", listener: (event: { key: string | null }) => void) => void;
};
host.addEventListener?.("storage", (event) => {
  // key null: another tab cleared all of storage.
  if (event.key !== TOKEN_KEY && event.key !== null) {
    return;
  }
  notify(getToken());
});

/**
 * A sign-in link's `#token=...`: stored, then dropped from the address bar. The history entry is
 * replaced with the state it already has (`hist.state`), not null: React Router keeps its index
 * there (`idx`), and without it a guard on leaving the page (LeaveGuard) can no longer tell where a
 * Back goes. True when a token was taken.
 */
export function takeHashToken(
  where: { hash: string; pathname: string; search: string },
  hist: { state: unknown; replaceState(state: unknown, unused: string, url: string): void },
): boolean {
  const hashToken = new URLSearchParams(where.hash.slice(1)).get("token");
  if (!hashToken) {
    return false;
  }
  setToken(hashToken);
  hist.replaceState(hist.state, "", where.pathname + where.search);
  return true;
}
