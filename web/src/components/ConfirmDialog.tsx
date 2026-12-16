import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type JSX, type ReactNode } from "react";
import { createQuestions } from "./confirm-questions.js";
import { onDraftOwnerChange, signInUnconfirmed } from "../auth/draft-owner.js";
import { rememberFocus } from "./focus-return.js";

export interface ConfirmOptions {
  /** The question, naming what is acted on: "Recall scene “Sunday AM”?". */
  title: string;
  /** What happens, and what is lost. */
  message?: ReactNode;
  /** The confirming button's text ("Recall", "Delete"…). */
  confirmLabel?: string;
  cancelLabel?: string;
  /** Destructive: the confirm button is drawn in the error colour. */
  danger?: boolean;
}

type Confirm = (options: ConfirmOptions) => Promise<boolean>;

const ConfirmContext = createContext<Confirm | null>(null);

/**
 * A modal "are you sure?" built on <dialog>.showModal(): the page behind is inert, focus is trapped
 * and Escape cancels, as the platform does it. Focus starts on Cancel, so Enter alone never fires a
 * scene recall or a delete; it goes back to the control that asked when the dialog closes, once that
 * control can take it (rememberFocus: disabled while what it started runs, drawn again, or gone).
 * A question asked for one operator is answered no once another signs in (confirm-questions.ts): the
 * provider sits above the pages, which mount again then.
 */
export function ConfirmProvider({ children }: { children: ReactNode }): JSX.Element {
  const [questions] = useState(() => createQuestions<ConfirmOptions>());
  const pending = useSyncExternalStore(questions.subscribe, questions.current, questions.current);
  // A token set in another tab is being checked: who it stands for is not known, so a yes is not
  // taken (confirm-questions.ts); the dialog says so rather than closing without a word.
  const checking = useSyncExternalStore(onDraftOwnerChange, signInUnconfirmed, signInUnconfirmed);
  const checkingRef = useRef<HTMLParagraphElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<(() => void) | null>(null);
  const titleId = useId();
  const messageId = useId();

  useEffect(() => questions.followOwner(), [questions]);

  const confirm = useCallback<Confirm>(
    (options) => {
      const dialog = dialogRef.current;
      const doc = document;
      returnFocus.current = rememberFocus(doc.activeElement, doc, {
        // The dialog closing leaves the focus on its button, or on <body>: nobody's choice.
        idle: (active) => active === null || active === doc.body || (dialog !== null && dialog.contains(active as Node)),
      });
      return questions.ask(options);
    },
    [questions],
  );

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) {
      return;
    }
    if (!pending) {
      // Answered elsewhere (another operator signed in): nothing left to show. The control that asked
      // belongs to the page as it was before, mounted again: the focus is placed by OwnerScoped once
      // the dialog is closed, not sent back to that control.
      if (dialog.open) {
        returnFocus.current = null;
        dialog.close();
      }
      return;
    }
    if (!dialog.open) {
      dialog.showModal();
    }
    // A long message scrolls inside its own region: start at its top, and never let focusing the
    // button scroll the dialog to the bottom (Cancel sits below the text).
    dialog.scrollTop = 0;
    const message = dialog.querySelector<HTMLElement>(".confirm-dialog__message");
    if (message) {
      message.scrollTop = 0;
      // A scrolling region must be reachable from the keyboard.
      message.tabIndex = message.scrollHeight > message.clientHeight ? 0 : -1;
    }
    cancelRef.current?.focus({ preventScroll: true });
  }, [pending]);

  // The check is over (the same operator: the dialog stays) while the line that said why a yes was not
  // taken has the focus (a yes was pressed meanwhile): the yes can be answered now, and takes the focus
  // (read out as such), before the line's text goes. The line itself stays mounted, empty: had it
  // gone with the focus in it, the focus would fall to <body> and nothing would say a yes works again.
  useLayoutEffect(() => {
    if (checking) {
      return;
    }
    const line = checkingRef.current;
    if (line !== null && line.ownerDocument.activeElement === line) {
      confirmRef.current?.focus({ preventScroll: true });
    }
  }, [checking]);

  function settle(ok: boolean): void {
    if (!pending) {
      return;
    }
    if (questions.answer(ok) === "checking") {
      // Still asked: the line that says why takes the focus (read out), the dialog stays.
      checkingRef.current?.focus({ preventScroll: true });
      return;
    }
    dialogRef.current?.close();
    // Back to the control that asked, once the answer's own re-render is done (rememberFocus waits
    // for a control disabled meanwhile, finds one drawn again, or the section that held one removed),
    // unless the caller placed the focus itself.
    const back = returnFocus.current;
    returnFocus.current = null;
    requestAnimationFrame(() => back?.());
  }

  return (
    <ConfirmContext.Provider value={confirm}>
      {children}
      <dialog
        ref={dialogRef}
        className="confirm-dialog"
        aria-labelledby={titleId}
        aria-describedby={pending?.message ? messageId : undefined}
        onCancel={(event) => {
          event.preventDefault();
          settle(false);
        }}
        onClick={(event) => {
          // A click on the backdrop (the dialog element itself, outside its box) cancels.
          if (event.target === event.currentTarget) {
            settle(false);
          }
        }}
      >
        {pending && (
          <div className="confirm-dialog__body">
            <h2 id={titleId} className="confirm-dialog__title">
              {pending.title}
            </h2>
            {pending.message && (
              <div id={messageId} className="confirm-dialog__message">
                {pending.message}
              </div>
            )}
            {/* A live region mounted with the question (empty while nothing is checked): read out when
                the check starts, and never unmounted with the focus in it. */}
            <p className="confirm-dialog__checking" role="status" tabIndex={-1} ref={checkingRef}>
              {checking ? "Checking who is signed in — try again in a moment." : ""}
            </p>
            <div className="confirm-dialog__actions">
              <button type="button" ref={cancelRef} onClick={() => settle(false)}>
                {pending.cancelLabel ?? "Cancel"}
              </button>
              {/* aria-disabled, not disabled: a press says why (the line above), and keeps the focus. */}
              <button
                type="button"
                ref={confirmRef}
                className={pending.danger ? "button--danger" : "button--primary"}
                aria-disabled={checking || undefined}
                onClick={() => settle(true)}
              >
                {pending.confirmLabel ?? "Confirm"}
              </button>
            </div>
          </div>
        )}
      </dialog>
    </ConfirmContext.Provider>
  );
}

/**
 * `await confirm({...})` resolves true when the operator confirmed. Outside a ConfirmProvider (a bug:
 * Layout holds one for every page) nothing is asked and nothing confirmed: false, and the error logged.
 * Never window.confirm: the browser's own box names no action and cannot be styled or tested.
 */
export function useConfirm(): Confirm {
  const confirm = useContext(ConfirmContext);
  return confirm ?? unconfirmed;
}

function unconfirmed(options: ConfirmOptions): Promise<boolean> {
  console.error(`ConfirmDialog: "${options.title}" asked outside a ConfirmProvider; answered no.`);
  return Promise.resolve(false);
}

/**
 * The one question every scene change asks (Scenes tab, Overview card): which scene, and that what
 * was changed on the console since the last load goes. `scene` is how to name it ("12 Sunday AM",
 * "the next scene").
 */
export function useConfirmSceneRecall(): (scene: string) => Promise<boolean> {
  const confirm = useConfirm();
  return (scene) =>
    confirm({
      title: `Recall ${scene}?`,
      message: (
        <>
          <p>The console switches to it at once: faders, mutes, routing and processing change, and the audience hears it.</p>
          <p>Changes made on the console since the last scene load and not saved there are lost.</p>
        </>
      ),
      confirmLabel: "Recall",
      danger: true,
    });
}
