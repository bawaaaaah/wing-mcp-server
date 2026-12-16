import { createContext, useContext, useEffect, useRef, type JSX, type ReactNode } from "react";
import { useBlocker, type Location } from "react-router-dom";
import { useConfirm } from "./ConfirmDialog.js";

/** Whether going from `current` to `next` leaves the page (another path), not only its tab or query. */
export function leavesPage(current: Pick<Location, "pathname">, next: Pick<Location, "pathname">): boolean {
  return current.pathname !== next.pathname;
}

interface LeaveGuardProps {
  /** Something would be lost by leaving: an in-app navigation to another page asks first. */
  when: boolean;
  title: string;
  message: ReactNode;
  /** The operator answered Leave: called before the navigation goes on (drop what would be lost). */
  onLeave?: () => void;
}

/**
 * True under the app's data router (createBrowserRouter, see main.tsx), which provides it: useBlocker
 * throws under any other router (a test's MemoryRouter). Our own flag, not React Router's
 * UNSAFE_DataRouterContext, which is not a supported API and may change in any release.
 */
export const DataRouterPresent = createContext(false);

/** The leave dialog's buttons: Stay keeps the page and its edits, Leave goes. */
export const LEAVE_DIALOG_LABELS = { confirmLabel: "Leave", cancelLabel: "Stay" } as const;

/**
 * Asks before an in-app navigation (a menu link, Back) leaves the page while `when` holds; the
 * browser's own exits (reload, close) are a beforeunload's job. Only under a data router (the app's
 * createBrowserRouter, which sets DataRouterPresent): elsewhere it does nothing.
 */
export function LeaveGuard(props: LeaveGuardProps): JSX.Element | null {
  return useContext(DataRouterPresent) ? <Blocker {...props} /> : null;
}

function Blocker({ when, title, message, onLeave }: LeaveGuardProps): null {
  const blocker = useBlocker(({ currentLocation, nextLocation }) => when && leavesPage(currentLocation, nextLocation));
  const confirm = useConfirm();
  const latest = useRef({ blocker, confirm, title, message, onLeave });
  useEffect(() => {
    latest.current = { blocker, confirm, title, message, onLeave };
  });
  useEffect(() => {
    if (blocker.state !== "blocked") {
      return;
    }
    let current = true;
    const { confirm: ask, title: askTitle, message: askMessage } = latest.current;
    void ask({ title: askTitle, message: askMessage, ...LEAVE_DIALOG_LABELS, danger: true }).then((leave) => {
      if (!current) {
        return;
      }
      const pending = latest.current.blocker;
      if (pending.state !== "blocked") {
        return;
      }
      if (leave) {
        latest.current.onLeave?.();
        pending.proceed();
      } else {
        pending.reset();
      }
    });
    return () => {
      current = false;
    };
  }, [blocker.state]);
  return null;
}
