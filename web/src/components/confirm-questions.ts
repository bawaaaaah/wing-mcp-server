import { onDraftOwnerChange, ownerGuard } from "../auth/draft-owner.js";

/**
 * The question ConfirmProvider shows, held outside React: one at a time (a new one answers the one
 * before no), each answered once. A question belongs to the operator who was signed in when it was
 * asked: once another one signs in (draft-owner.ts) it is answered no, and a yes given after that is a
 * no too; so is a yes given while a token set in another tab waits for the server's answer (who it
 * stands for not known yet: ownerGuard). ConfirmProvider sits above the pages, so a dialog a page opened for Alice ("Replace the
 * preset?", show mode's question, "Remove the box?") would otherwise stay open after Bob signed in and
 * carry out Alice's edits with Bob's token.
 */
export interface Questions<O> {
  /** Asks `options`; resolves true only when answered yes by the operator it was asked for. */
  ask: (options: O) => Promise<boolean>;
  /** Answers the question shown (none: nothing happens). */
  answer: (ok: boolean) => void;
  /** The question shown, or null. */
  current: () => O | null;
  subscribe: (listener: () => void) => () => void;
  /** Answers no whenever the drafts change hands, until the returned function is called. */
  followOwner: () => () => void;
}

export function createQuestions<O>(): Questions<O> {
  let pending: { options: O; resolve: (ok: boolean) => void; stillOwner: () => boolean } | null = null;
  const listeners = new Set<() => void>();
  const notify = (): void => {
    for (const listener of [...listeners]) listener();
  };
  const questions: Questions<O> = {
    ask: (options) =>
      new Promise<boolean>((resolve) => {
        pending?.resolve(false);
        pending = { options, resolve, stillOwner: ownerGuard() };
        notify();
      }),
    answer: (ok) => {
      if (!pending) return;
      const { resolve, stillOwner } = pending;
      pending = null;
      resolve(ok && stillOwner());
      notify();
    },
    current: () => pending?.options ?? null,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    followOwner: () =>
      onDraftOwnerChange(() => {
        if (pending && !pending.stillOwner()) questions.answer(false);
      }),
  };
  return questions;
}
