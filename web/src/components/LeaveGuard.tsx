import { useContext, useEffect, useRef, type JSX, type ReactNode } from "react";
import { UNSAFE_DataRouterContext, useBlocker, type Location } from "react-router-dom";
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
}

/**
 * Asks before an in-app navigation (a menu link, Back) leaves the page while `when` holds; the
 * browser's own exits (reload, close) are a beforeunload's job. Only under a data router (the app's
 * createBrowserRouter): elsewhere (a test's MemoryRouter) it does nothing.
 */
export function LeaveGuard(props: LeaveGuardProps): JSX.Element | null {
  const dataRouter = useContext(UNSAFE_DataRouterContext);
  return dataRouter ? <Blocker {...props} /> : null;
}

function Blocker({ when, title, message }: LeaveGuardProps): null {
  const blocker = useBlocker(({ currentLocation, nextLocation }) => when && leavesPage(currentLocation, nextLocation));
  const confirm = useConfirm();
  const latest = useRef({ blocker, confirm, title, message });
  useEffect(() => {
    latest.current = { blocker, confirm, title, message };
  });
  useEffect(() => {
    if (blocker.state !== "blocked") return;
    let current = true;
    const { confirm: ask, title: askTitle, message: askMessage } = latest.current;
    void ask({ title: askTitle, message: askMessage, confirmLabel: "Leave", danger: true }).then((leave) => {
      if (!current) return;
      const pending = latest.current.blocker;
      if (pending.state !== "blocked") return;
      if (leave) pending.proceed();
      else pending.reset();
    });
    return () => {
      current = false;
    };
  }, [blocker.state]);
  return null;
}
