import { draftOwnerGeneration, onDraftOwnerChange, ownerGuard, signInUnconfirmed } from "../auth/draft-owner.js";

/**
 * The question ConfirmProvider shows, held outside React: one at a time (a new one answers the one
 * before no), each answered once. A question belongs to the operator who was signed in when it was
 * asked: once another one signs in (draft-owner.ts) it is answered no, and a yes given after that is a
 * no too. While a token set in another tab waits for the server's answer (who it stands for not known
 * yet: signInUnconfirmed), a yes is not taken: the question stays open (answer() says "checking", the
 * dialog says to try again in a moment), then is answered no if it turns out another operator's, or
 * may be answered yes again once it is the same one. ConfirmProvider sits above the pages, so a
 * dialog a page opened for Alice ("Replace the preset?", show mode's question, "Remove the box?")
 * would otherwise stay open after Bob signed in and carry out Alice's edits with Bob's token.
 */
export interface Questions<O> {
  /** Asks `options`; resolves true only when answered yes by the operator it was asked for. */
  ask: (options: O) => Promise<boolean>;
  /**
   * Answers the question shown (none: nothing happens). A yes while the sign-in is checked is not
   * taken: "checking", the question still shown.
   */
  answer: (ok: boolean) => "answered" | "checking" | "none";
  /** The question shown, or null. */
  current: () => O | null;
  subscribe: (listener: () => void) => () => void;
  /** Answers no whenever the drafts change hands, until the returned function is called. */
  followOwner: () => () => void;
}

export function createQuestions<O>(): Questions<O> {
  let pending: { options: O; resolve: (ok: boolean) => void; stillOwner: () => boolean; generation: number } | null = null;
  const listeners = new Set<() => void>();
  const notify = (): void => {
    for (const listener of [...listeners]) {
      listener();
    }
  };
  const questions: Questions<O> = {
    ask: (options) =>
      new Promise<boolean>((resolve) => {
        pending?.resolve(false);
        pending = { options, resolve, stillOwner: ownerGuard(), generation: draftOwnerGeneration() };
        notify();
      }),
    answer: (ok) => {
      if (!pending) {
        return "none";
      }
      const { resolve, stillOwner, generation } = pending;
      if (ok && generation === draftOwnerGeneration() && signInUnconfirmed()) {
        return "checking";
      }
      pending = null;
      resolve(ok && stillOwner());
      notify();
      return "answered";
    },
    current: () => pending?.options ?? null,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    followOwner: () =>
      onDraftOwnerChange(() => {
        // Another operator's now: answered no. Only checked (signInUnconfirmed): left open.
        if (pending && pending.generation !== draftOwnerGeneration()) {
          questions.answer(false);
        }
      }),
  };
  return questions;
}
