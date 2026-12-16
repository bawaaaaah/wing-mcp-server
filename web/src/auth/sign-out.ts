/** How long "Sign out" waits for the server's logout answer before dropping the token anyway. */
export const SIGN_OUT_TIMEOUT_MS = 3000;

/**
 * The logout request: kept alive past the page (it goes to the start page right after), and never
 * aborted: only the wait for its answer is bounded (withinTime), so a slow server still revokes the
 * token.
 */
export const LOGOUT_REQUEST: Readonly<RequestInit> = Object.freeze({ method: "POST", keepalive: true });

/**
 * Resolves once `request` settles (answers or fails) or `ms` have passed, whichever is first. The
 * request is left running: its outcome is not reported.
 */
export async function withinTime(request: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  try {
    await Promise.race([request.then(() => undefined, () => undefined), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** `run`, one call at a time: a call while one runs gets that one's promise. */
export function oneAtATime(run: () => Promise<void>): () => Promise<void> {
  let running: Promise<void> | null = null;
  return () => {
    running ??= run().finally(() => {
      running = null;
    });
    return running;
  };
}

/** What the Sign out button does, step by step (see runSignOut). */
export interface SignOutSteps {
  /** What is unsaved now (unsaved.ts). */
  unsaved: () => string[];
  /** Asks whether to sign out anyway, losing `unsaved`: true to go on. */
  ask: (unsaved: string[]) => Promise<boolean>;
  /** The button shows "Signing out…" and takes no click. */
  setBusy: (busy: boolean) => void;
  /** The page is leaving: the browser's own prompt is not asked again. */
  confirmLeaving: () => void;
  /** It is not leaving after all. */
  cancelLeaving: () => void;
  signOut: () => Promise<void>;
  /** Says what went wrong. */
  onError: (err: unknown) => void;
}

/**
 * "Sign out": with unsaved edits, asks first (Stay changes nothing); then signs out. A failure (the
 * question, or the sign-out itself) gives the page back as it was: not busy, leaving no longer
 * confirmed (so a reload asks again), the error said.
 */
export async function runSignOut(steps: SignOutSteps): Promise<"stayed" | "signed-out" | "failed"> {
  try {
    const unsaved = steps.unsaved();
    if (unsaved.length > 0 && !(await steps.ask(unsaved))) {
      return "stayed";
    }
    steps.setBusy(true);
    steps.confirmLeaving();
    await steps.signOut();
    return "signed-out";
  } catch (err) {
    steps.setBusy(false);
    steps.cancelLeaving();
    steps.onError(err);
    return "failed";
  }
}
