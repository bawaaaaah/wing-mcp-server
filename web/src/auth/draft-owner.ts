import { discardAllDrafts } from "../components/draft-store.js";
import { getPrincipal, getToken } from "./token-store.js";

/** Who the drafts held now were made by (getPrincipal()): null until this page's first sign-in. */
let owner: string | null = null;
/** How many times the drafts changed hands (dropped for another operator): see draftOwnerGeneration. */
let generation = 0;
const listeners = new Set<() => void>();

/**
 * A sign-in succeeded as `principal` (getPrincipal(): the token itself, or the passkey a session was
 * opened with). The drafts (draft-store.ts) outlive an expired session for the same operator only:
 * someone else signing in at that desk drops them, rather than finding (and saving) another
 * operator's unsaved edits. The first sign-in of the page owns whatever is held. null: nothing to do.
 * Dropped, the pages that hold edits of their own while mounted (the Wing page's tabs: their rows,
 * forms and Sync edits are React state) are told (onDraftOwnerChange) and start again from what is saved.
 */
export function draftsSignedInAs(principal: string | null): void {
  if (principal === null) return;
  const changed = owner !== null && owner !== principal;
  owner = principal;
  if (!changed) return;
  discardAllDrafts();
  generation += 1;
  for (const listener of [...listeners]) listener();
}

/**
 * Changes each time the drafts were dropped for another operator: the Wing page is keyed with it, so
 * its tabs mount again on what is saved rather than keep showing (and offering to save) the edits of
 * the operator before (for useSyncExternalStore, with onDraftOwnerChange).
 */
export function draftOwnerGeneration(): number {
  return generation;
}

/** Calls `listener` whenever draftOwnerGeneration changes. Returns the unsubscribe function. */
export function onDraftOwnerChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/**
 * The token changed while the app is open (`token`, see onTokenChange): another tab signed in, or a
 * sign-in link was opened there. Once the server accepts it (`check`: /api/auth/verify), the drafts
 * are judged as at a sign-in (draftsSignedInAs): another operator's token drops them. A token the
 * server refuses changes nothing here (the 401 clears it: the sign-in form follows); null neither.
 * Judged by who is signed in once the check is done, not when the token changed: another tab stores
 * the token, then who it stands for (setToken), and this one hears of the token first.
 */
export async function draftsFollowToken(token: string | null, check: () => Promise<unknown>): Promise<void> {
  if (token === null) return;
  try {
    await check();
  } catch {
    return;
  }
  // Changed again meanwhile: that change is judged on its own.
  if (getToken() !== token) return;
  draftsSignedInAs(getPrincipal());
}

/** Forgets who made the drafts (tests). */
export function resetDraftOwner(): void {
  owner = null;
}
