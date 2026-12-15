import { discardAllDrafts } from "../components/draft-store.js";
import { getPrincipal } from "./token-store.js";

/** Who the drafts held now were made by (getPrincipal()): null until this page's first sign-in. */
let owner: string | null = null;

/**
 * A sign-in succeeded as `principal` (getPrincipal(): the token itself, or the passkey a session was
 * opened with). The drafts (draft-store.ts) outlive an expired session for the same operator only:
 * someone else signing in at that desk drops them, rather than finding (and saving) another
 * operator's unsaved edits. The first sign-in of the page owns whatever is held. null: nothing to do.
 */
export function draftsSignedInAs(principal: string | null): void {
  if (principal === null) return;
  if (owner !== null && owner !== principal) discardAllDrafts();
  owner = principal;
}

/**
 * The token changed while the app is open (`token`, see onTokenChange): another tab signed in, or a
 * sign-in link was opened there. Once the server accepts it (`check`: /api/auth/verify), the drafts
 * are judged as at a sign-in (draftsSignedInAs): another operator's token drops them. A token the
 * server refuses changes nothing here (the 401 clears it: the sign-in form follows); null neither.
 */
export async function draftsFollowToken(token: string | null, check: () => Promise<unknown>): Promise<void> {
  if (token === null) return;
  const principal = getPrincipal();
  try {
    await check();
  } catch {
    return;
  }
  // Changed again meanwhile: that change is judged on its own.
  if (getPrincipal() === principal) draftsSignedInAs(principal);
}

/** Forgets who made the drafts (tests). */
export function resetDraftOwner(): void {
  owner = null;
}
