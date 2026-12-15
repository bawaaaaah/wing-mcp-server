import { Fragment, useSyncExternalStore, type JSX, type ReactNode } from "react";
import { draftOwnerGeneration, draftsDropped, dismissDraftsDropped, onDraftOwnerChange, type DraftsDropped } from "./draft-owner.js";

/** draftOwnerGeneration, followed: changes each time the drafts change hands. */
export function useDraftOwnerGeneration(): number {
  return useSyncExternalStore(onDraftOwnerChange, draftOwnerGeneration, draftOwnerGeneration);
}

/**
 * `children` mounted again each time the drafts change hands (draft-owner.ts): the pages' edits held
 * in React state (the Wing page's tabs, the Tools page's choices, a passkey's name being typed) start
 * again from what is saved, rather than keep showing, and offer to save, the edits of the operator
 * before under the new one's token.
 */
export function OwnerScoped({ children }: { children: ReactNode }): JSX.Element {
  const generation = useDraftOwnerGeneration();
  return <Fragment key={generation}>{children}</Fragment>;
}

/**
 * Says, once, that unsaved edits were dropped because another operator signed in (draftsDropped),
 * until dismissed: they would otherwise vanish without a word.
 */
export function DraftsDroppedNotice(): JSX.Element | null {
  const dropped = useSyncExternalStore<DraftsDropped | null>(onDraftOwnerChange, draftsDropped, draftsDropped);
  if (!dropped) return null;
  return (
    <div className="drafts-dropped" role="status">
      <p>
        Another operator signed in: the changes not saved here before ({dropped.what.join(", ")}) were discarded.
      </p>
      <button type="button" onClick={dismissDraftsDropped}>
        Dismiss
      </button>
    </div>
  );
}
