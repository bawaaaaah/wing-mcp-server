import { Fragment, useEffect, useRef, useSyncExternalStore, type JSX, type ReactNode } from "react";
import { draftOwnerGeneration, draftsDropped, dismissDraftsDropped, onDraftOwnerChange, SIGN_IN_CHECKING, signInUnconfirmed, type DraftsDropped } from "./draft-owner.js";

/** draftOwnerGeneration, followed: changes each time the drafts change hands. */
export function useDraftOwnerGeneration(): number {
  return useSyncExternalStore(onDraftOwnerChange, draftOwnerGeneration, draftOwnerGeneration);
}

/**
 * signInUnconfirmed, followed: true while a token set in another tab waits for the server's answer
 * (the Saves are held meanwhile, saying SIGN_IN_CHECKING).
 */
export function useSignInUnconfirmed(): boolean {
  return useSyncExternalStore(onDraftOwnerChange, signInUnconfirmed, signInUnconfirmed);
}

/**
 * Why a Save held while the sign-in is checked does nothing (SIGN_IN_CHECKING, `shown`): a live
 * region mounted all along (empty otherwise), so the line is read out when it appears, and the Save
 * names it with aria-describedby (`id`) while held: pressed, it says why.
 */
export function SignInCheckingStatus({ id, shown, className, prefix = "" }: { id: string; shown: boolean; className?: string; prefix?: string }): JSX.Element {
  return (
    <span id={id} role="status" className={className ? `sign-in-checking ${className}` : "sign-in-checking"}>
      {shown ? `${prefix}${SIGN_IN_CHECKING}` : ""}
    </span>
  );
}

/**
 * `children` mounted again each time the drafts change hands (draft-owner.ts): the pages' edits held
 * in React state (the Wing page's tabs, the Tools page's choices, a passkey's name being typed) start
 * again from what is saved, rather than keep showing, and offer to save, the edits of the operator
 * before under the new one's token.
 */
export function OwnerScoped({ children }: { children: ReactNode }): JSX.Element {
  const generation = useDraftOwnerGeneration();
  // Mounted again, the element that had the focus in it is gone: the focus would be left on <body>.
  // It goes to the notice of what was dropped (read out with it), else to the page (#main). At the
  // next frame, not now: a confirmation dialog left open for the operator before is closed in this
  // same update (ConfirmProvider), and while it is open the page behind is inert (focus() does
  // nothing there), then its close() gives the focus back to the control that asked, gone by then.
  const first = useRef(generation);
  useEffect(() => {
    if (generation === first.current) {
      return;
    }
    const frame = requestAnimationFrame(() => {
      // The notice only when it tells of this change: one left from a change before (not read yet,
      // kept until dismissed) has nothing new to say, and the focus is not taken to it.
      const notice = draftsDropped()?.generation === generation ? document.querySelector<HTMLElement>(".drafts-dropped") : null;
      // At the top of the page, above the screen when the operator was further down (a phone, mostly).
      notice?.scrollIntoView?.({ block: "center" });
      const active = document.activeElement;
      if (active !== null && active !== document.body) {
        return;
      }
      const target = notice ?? document.getElementById("main");
      target?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [generation]);
  return <Fragment key={generation}>{children}</Fragment>;
}

/**
 * Says, once, that unsaved edits were dropped because another operator signed in (draftsDropped),
 * until dismissed: they would otherwise vanish without a word. The live region is always there, empty
 * until then: a region inserted with its text already in it is not announced by every screen reader.
 * Dismissed, the focus goes to the page (#main), not to <body> with the button gone.
 */
export function DraftsDroppedNotice(): JSX.Element {
  const dropped = useSyncExternalStore<DraftsDropped | null>(onDraftOwnerChange, draftsDropped, draftsDropped);
  return (
    <div role="status" className="drafts-dropped__live">
      {dropped && (
        <div className="drafts-dropped" tabIndex={-1}>
          <p>
            {`${dropped.why === "unchecked" ? "The sign-in changed in another tab and the server could not confirm who it is" : "Another operator signed in"}: the changes not saved here before (${dropped.what.join(", ")}) were discarded.`}
          </p>
          <button
            type="button"
            onClick={() => {
              document.getElementById("main")?.focus({ preventScroll: true });
              dismissDraftsDropped();
            }}
          >
            Dismiss
          </button>
        </div>
      )}
    </div>
  );
}
