import { discardAllDrafts } from "../components/draft-store.js";
import { unsavedEdits } from "../components/unsaved.js";
import { getPrincipal, getToken, onTokenChange } from "./token-store.js";

/** Who the drafts held now were made by (getPrincipal()): null until this page's first sign-in. */
let owner: string | null = null;
/** How many times the drafts changed hands (dropped for another operator): see draftOwnerGeneration. */
let generation = 0;
const listeners = new Set<() => void>();
/** The last time edits were dropped for another operator, and what they were (unsavedEdits), until dismissed. */
let dropped: DraftsDropped | null = null;
/**
 * The token set while the page is open (another tab's sign-in) that the server has not confirmed yet
 * (draftsFollowToken): until it has, who it stands for is not known, and no guard holds (ownerGuard).
 * null: none waiting.
 */
let unconfirmed: string | null = null;

/**
 * Edits dropped because another operator signed in (`why`: "operator"), or because the token changed
 * in another tab and who it stands for could not be checked ("unchecked": the server did not answer):
 * what they were ("Patch", "Config settings").
 */
export interface DraftsDropped {
  generation: number;
  what: string[];
  why: "operator" | "unchecked";
}

/**
 * A sign-in succeeded as `principal` (getPrincipal(): the token itself, or the passkey a session was
 * opened with). The drafts (draft-store.ts) outlive an expired session for the same operator only:
 * someone else signing in at that desk drops them, rather than finding (and saving) another
 * operator's unsaved edits. The first sign-in of the page owns whatever is held. null: nothing to do.
 * Dropped, the pages that hold edits of their own while mounted (the Wing page's tabs: their rows,
 * forms and Sync edits are React state; the Tools page's choices) are told (onDraftOwnerChange) and
 * start again from what is saved; a question still open for the operator before is answered no
 * (confirm-questions.ts), and the page says what was dropped (draftsDropped).
 */
export function draftsSignedInAs(principal: string | null): void {
  if (principal === null) {
    return;
  }
  const changed = owner !== null && owner !== principal;
  owner = principal;
  const wasUnconfirmed = unconfirmed !== null;
  unconfirmed = null;
  if (changed) {
    dropDrafts("operator");
  } else if (wasUnconfirmed) {
    // The same operator, once checked: the saves and answers held meanwhile may go again.
    notify();
  }
}

/** The drafts dropped, the pages and the questions told (see draftsSignedInAs). */
function dropDrafts(why: DraftsDropped["why"]): void {
  // Read before they go: the drafts' own registrations end with them, the pages' (Sync, Tools) when
  // they mount again.
  const what = unsavedEdits();
  discardAllDrafts();
  generation += 1;
  // Nothing dropped this time: a notice not read yet stays until dismissed, as it was (its generation
  // and why are those of the change it tells of: OwnerScoped does not take the focus to it for this one).
  if (what.length > 0) {
    dropped = { generation, what, why };
  }
  notify();
}

function notify(): void {
  for (const listener of [...listeners]) {
    listener();
  }
}

/**
 * The edits dropped the last time another operator signed in, until dismissed: the page says so once
 * (DraftsDroppedNotice), rather than the edits vanishing without a word. null: none, or dismissed.
 */
export function draftsDropped(): DraftsDropped | null {
  return dropped;
}

/** The notice of dropped edits was read (its Dismiss button). */
export function dismissDraftsDropped(): void {
  if (dropped === null) {
    return;
  }
  dropped = null;
  notify();
}

/**
 * Whether the drafts are still owned by whoever owned them when this was called: an answer, a save
 * or a write that began for one operator is not carried out once another has signed in (a dialog
 * left open, a closure of a page that has since mounted again).
 */
export function ownerGuard(): () => boolean {
  const at = generation;
  // Nor while a token set in another tab waits for the server (draftsFollowToken): it may be another
  // operator's, and what is sent now goes out with it. Held again once it is known to be the same one.
  return () => generation === at && unconfirmed === null;
}

/**
 * Whether a token set in another tab waits for the server's answer (draftsFollowToken): who it stands
 * for is not known yet, and what is sent now goes out with it. The Saves are held (aria-disabled,
 * "Checking the sign-in…") and a confirmation's yes is not taken meanwhile; onDraftOwnerChange says
 * when it changes.
 */
export function signInUnconfirmed(): boolean {
  return unconfirmed !== null;
}

/** What a Save held while the sign-in is checked says (signInUnconfirmed). */
export const SIGN_IN_CHECKING = "Checking the sign-in…";

/**
 * Changes each time the drafts were dropped for another operator: the pages are keyed with it
 * (OwnerScoped), so they mount again on what is saved rather than keep showing (and offering to save)
 * the edits of the operator before (for useSyncExternalStore, with onDraftOwnerChange).
 */
export function draftOwnerGeneration(): number {
  return generation;
}

/** Calls `listener` whenever draftOwnerGeneration, draftsDropped or signInUnconfirmed changes. Returns the unsubscribe function. */
export function onDraftOwnerChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** How long draftsFollowToken waits before each new check of a token the server did not answer for. */
export const VERIFY_RETRY_MS: readonly number[] = [1_000, 2_000, 4_000];
/**
 * How long one check is waited for: then aborted, and tried again (or the drafts dropped), never
 * waited for forever. Long enough for a slow link or a laptop waking up (the Saves stay held
 * meanwhile): the same operator's drafts are not dropped for an answer a few seconds late.
 */
export const VERIFY_TIMEOUT_MS = 10_000;

// Typed without the DOM library: the server's tests import this file under Node, which has no window.
const host = globalThis as unknown as {
  navigator?: { onLine?: boolean };
  addEventListener?: (type: "online", listener: () => void) => void;
  removeEventListener?: (type: "online", listener: () => void) => void;
};

/** Whether the browser says it is online (navigator.onLine; true where it cannot say). */
function browserOnline(): boolean {
  return host.navigator?.onLine !== false;
}

/** Resolves once the browser says it is online again (its "online" event), or the token changes. */
function backOnlineOrTokenChange(): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      host.removeEventListener?.("online", done);
      off();
      resolve();
    };
    const off = onTokenChange(done);
    host.addEventListener?.("online", done);
  });
}

/** How draftsFollowToken waits and tells it is offline (tests: no real timers or network). */
export interface FollowTokenOptions {
  retryMs?: readonly number[];
  timeoutMs?: number;
  wait?: (ms: number) => Promise<void>;
  /** Whether the browser is online (navigator.onLine). */
  online?: () => boolean;
  /** Resolves once it is online again, or the token changed (the "online" event, onTokenChange). */
  backOnline?: () => Promise<void>;
}

/**
 * The token changed while the app is open (`token`, see onTokenChange): another tab signed in, or a
 * sign-in link was opened there. Once the server accepts it (`check`: /api/auth/verify), the drafts
 * are judged as at a sign-in (draftsSignedInAs): another operator's token drops them. Until then, no
 * guard holds (ownerGuard), since what goes out now goes with that token: the Saves are held
 * (signInUnconfirmed: aria-disabled, "Checking the sign-in…", refused if pressed), a confirmation's
 * yes is not taken (the dialog says to try again in a moment), and a write whose guard was taken
 * before is not carried out. Each check is given up after `timeoutMs` (aborted through its signal).
 *
 * A token the server refuses changes nothing here (the 401 clears it: the sign-in form follows, whose
 * sign-in judges the drafts); null neither. A check that fails otherwise (no answer, a 5xx) is tried
 * again (`retryMs`); still failing while the browser is online, the drafts are dropped as for another
 * operator (fail closed: who the token stands for cannot be known, and keeping them would offer one
 * operator's edits to save under another's token). While it is offline (a laptop waking up, the
 * network gone) no try is counted: the next waits for it to be online again, the Saves held meanwhile,
 * rather than drop the drafts of what is most likely the same operator for an answer that could not
 * come. Judged by who is signed in once the check is done, not when the token changed: another tab
 * stores the token, then who it stands for (setToken), and this one hears of the token first.
 *
 * However it ends (judged, the token cleared or changed again meanwhile: that change is judged on its
 * own), the wait this check started is over: signInUnconfirmed() no longer says so for this token, and
 * the pages are told.
 */
export async function draftsFollowToken(
  token: string | null,
  check: (signal: AbortSignal) => Promise<unknown>,
  {
    retryMs = VERIFY_RETRY_MS,
    timeoutMs = VERIFY_TIMEOUT_MS,
    wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    online = browserOnline,
    backOnline = backOnlineOrTokenChange,
  }: FollowTokenOptions = {},
): Promise<void> {
  if (token === null) {
    return;
  }
  const before = unconfirmed;
  unconfirmed = token;
  if (before === null) {
    notify();
  }
  /** Left to the change that followed (or to the sign-in after a 401): this token's wait is over. */
  const leave = (): void => {
    if (unconfirmed !== token) {
      return;
    }
    unconfirmed = null;
    notify();
  };
  for (let attempt = 0; ; ) {
    try {
      await checkWithin(check, timeoutMs);
      break;
    } catch {
      // Cleared (a 401: the sign-in that follows judges the drafts) or changed again (that change is
      // judged on its own): left to them.
      if (getToken() !== token) {
        leave();
        return;
      }
      // Offline: no answer could come. Tried again once online, the try not counted.
      if (!online()) {
        await backOnline();
        if (getToken() !== token) {
          leave();
          return;
        }
        continue;
      }
      const delay = retryMs[attempt];
      attempt += 1;
      if (delay === undefined) {
        if (unconfirmed === token) {
          owner = getPrincipal();
          unconfirmed = null;
          dropDrafts("unchecked");
        }
        return;
      }
      await wait(delay);
      if (getToken() !== token) {
        leave();
        return;
      }
    }
  }
  // Changed again meanwhile: that change is judged on its own.
  if (getToken() !== token) {
    leave();
    return;
  }
  draftsSignedInAs(getPrincipal());
}

/** `check` given up after `ms`: aborted through its signal, and not waited for even if it ignores it. */
async function checkWithin(check: (signal: AbortSignal) => Promise<unknown>, ms: number): Promise<void> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`no answer in ${ms} ms`));
    }, ms);
  });
  try {
    await Promise.race([check(controller.signal), timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

/** Forgets who made the drafts (tests). */
export function resetDraftOwner(): void {
  owner = null;
  dropped = null;
  unconfirmed = null;
}
