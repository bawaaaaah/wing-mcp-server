/** How long "Sign out" waits for the server's logout answer before dropping the token anyway. */
export const SIGN_OUT_TIMEOUT_MS = 3000;

/**
 * Runs `send` with a signal aborted after `ms`, and resolves by then whatever `send` does: answers,
 * fails, or hangs ignoring the abort. Its outcome is not reported.
 */
export async function withinTime(send: (signal: AbortSignal) => Promise<unknown>, ms: number): Promise<void> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve();
    }, ms);
  });
  try {
    await Promise.race([send(controller.signal).then(() => undefined, () => undefined), timeout]);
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
