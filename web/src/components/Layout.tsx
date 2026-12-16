import { useEffect, useRef, useState, type JSX, type ReactNode } from "react";
import { Link, NavigationType, useLocation, useNavigationType } from "react-router-dom";
import { usePlugins, useShowMode } from "../api/queries.js";
import { useLiveControlConnection, useLiveStatus } from "../api/useLive.js";
import { signOut } from "../auth/passkeys.js";
import { runSignOut } from "../auth/sign-out.js";
import { ConfirmProvider, useConfirm } from "./ConfirmDialog.js";
import { DraftsDroppedNotice } from "../auth/OwnerScoped.js";
import { LEAVE_DIALOG_LABELS } from "./LeaveGuard.js";
import { cancelLeaving, confirmLeaving, unsavedEdits } from "./unsaved.js";
import { DEFAULT_WING_TAB, WING_TAB_LABELS, wingTabFromAddress } from "../pages/wing-tabs.js";
import { useReloadWhenConsoleReturns } from "./ConsoleOffline.js";

const PAGE_TITLES: Record<string, string> = {
  "/": "Overview",
  "/wing": "Wing",
  "/tools": "Tools",
  "/connect": "Connect",
};

/** The browser tab's title for an address: /wing/ is the Wing page as /wing is; the Wing page names its tab. */
export function pageTitle(pathname: string, search = ""): string {
  const path = menuPath(pathname);
  const page = PAGE_TITLES[path];
  if (page === "Wing") {
    const tab = wingTabFromAddress(new URLSearchParams(search).get("tab")) ?? DEFAULT_WING_TAB;
    return `${WING_TAB_LABELS[tab]} · Wing · Wing MCP`;
  }
  if (page) {
    return `${page} · Wing MCP`;
  }
  // /wing/sync: the tab written as a path, on its way to /wing?tab=sync (App's WingTabRedirect).
  if (/^\/wing\/[^/]+$/u.test(path)) {
    return "Wing · Wing MCP";
  }
  return "Page not found · Wing MCP";
}

/**
 * On a page change (not a tab or section change inside one, which only moves the query string):
 * goes back to the top, and puts focus on the content so a screen reader starts reading the new page
 * rather than staying on the link just used. Not on a redirect (/wing/sync to /wing?tab=sync, a
 * REPLACE): a deep link then lands as the address it leads to would, focus left alone. The browser
 * tab's title follows every change, the Wing page's tab included.
 */
function useRouteAnnouncement() {
  const { pathname, search } = useLocation();
  // Read when the path changes, not watched: only a new path announces.
  const navType = useNavigationType();
  const navigationType = useRef(navType);
  navigationType.current = navType;
  const mainRef = useRef<HTMLElement>(null);
  const first = useRef(true);
  useEffect(() => {
    document.title = pageTitle(pathname, search);
  }, [pathname, search]);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    if (navigationType.current === NavigationType.Replace) {
      return;
    }
    window.scrollTo(0, 0);
    mainRef.current?.focus({ preventScroll: true });
  }, [pathname]);
  return mainRef;
}

/** The menu's page for `pathname`: its address without trailing slashes (/wing/ is /wing). */
function menuPath(pathname: string): string {
  return pathname.replace(/\/+$/u, "") || "/";
}

/**
 * A menu entry, marked (class and aria-current) on its own page only, a trailing slash ignored:
 * NavLink's `end` match does not light /wing for /wing/, and without `end` /wing/sync/extra (no
 * page) would light it.
 */
function MenuLink({ to, children }: { to: string; children: ReactNode }): JSX.Element {
  const active = menuPath(useLocation().pathname) === to;
  return (
    <Link to={to} className={active ? "layout__nav-link layout__nav-link--active" : "layout__nav-link"} aria-current={active ? "page" : undefined}>
      {children}
    </Link>
  );
}

/** Three faders — the app's mark, in the header and on the sign-in card. */
export function AppLogo(): JSX.Element {
  return (
    <span className="layout__logo" aria-hidden="true">
      <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
        <path d="M4 2v14M9 2v14M14 2v14" opacity="0.45" />
        <rect x="2" y="9" width="4" height="3" rx="1" fill="currentColor" stroke="none" />
        <rect x="7" y="4" width="4" height="3" rx="1" fill="currentColor" stroke="none" />
        <rect x="12" y="11" width="4" height="3" rx="1" fill="currentColor" stroke="none" />
      </svg>
    </span>
  );
}

/** The console's link, as the wing plugin reports it, with the dashboard's own socket folded in. */
function ConnectionPill(): JSX.Element {
  const socket = useLiveStatus("control");
  const plugins = usePlugins();
  const wing = plugins.data?.find((plugin) => plugin.id === "wing");

  let tone: "ok" | "warn" | "error" | "idle" = "idle";
  let label = "Checking…";
  // Phones have room for one word next to the dot.
  let short = "…";
  let title = "";
  if (socket !== "open") {
    tone = "warn";
    label = "Reconnecting…";
    short = "Retrying";
    title = "The dashboard's live connection to the server is down; retrying.";
  } else if (wing) {
    const status = wing.health.status;
    tone = status === "HEALTHY" ? "ok" : status === "DEGRADED" ? "warn" : "error";
    label = status === "HEALTHY" ? "WING connected" : status === "DEGRADED" ? "WING degraded" : "WING offline";
    short = status === "HEALTHY" ? "Online" : status === "DEGRADED" ? "Degraded" : "Offline";
    title = wing.health.errorMessage ?? "";
  }

  return (
    <span className={"status-pill status-pill--" + tone} title={title || label} role="status">
      <span className="status-pill__dot" />
      <span className="status-pill__label">{label}</span>
      <span className="status-pill__short" aria-hidden="true">
        {short}
      </span>
    </span>
  );
}

/** Shown while show mode is on: MCP clients' audible writes then need the operator's confirmation. */
function ShowModeBadge(): JSX.Element | null {
  if (!useShowMode()) {
    return null;
  }
  return (
    <Link
      to="/wing?tab=config"
      className="status-pill status-pill--show"
      title="Show mode is on: an AI client's audible writes (faders, mutes, scene recall…) need confirmation. The dashboard is not restricted."
    >
      <span className="status-pill__dot" />
      <span className="status-pill__label">Show mode</span>
    </Link>
  );
}

/**
 * "Sign out": with unsaved edits (a Sync or Config draft, the patch table), asks first in the app's
 * leave dialog. Stay keeps the session and the edits (nothing is sent, the token stays); Leave signs
 * out, the browser's own leave prompt not asked again (confirmLeaving), so the page goes once the
 * token is dropped. Without unsaved edits, it signs out at once.
 */
function SignOutButton(): JSX.Element {
  const confirm = useConfirm();
  // Set from the click on (a ref: a second click before the re-render is refused too), until the page goes.
  const busy = useRef(false);
  const [signingOut, setSigningOut] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function onSignOut(): Promise<void> {
    if (busy.current) {
      return;
    }
    busy.current = true;
    setError(null);
    try {
      await runSignOut({
        unsaved: unsavedEdits,
        ask: (unsaved) =>
          confirm({
            title: "Sign out with unsaved changes?",
            message: <p>{`Not saved: ${unsaved.join(", ")}. Signing out loses them. Stay to save them first.`}</p>,
            ...LEAVE_DIALOG_LABELS,
            confirmLabel: "Sign out",
            danger: true,
          }),
        setBusy: setSigningOut,
        confirmLeaving,
        cancelLeaving,
        signOut,
        onError: (err) => setError(`Sign out failed: ${err instanceof Error ? err.message : String(err)}`),
      });
    } finally {
      busy.current = false;
    }
  }
  return (
    <>
      <button type="button" className="layout__sign-out" onClick={() => void onSignOut()} disabled={signingOut} aria-busy={signingOut}>
        {signingOut ? "Signing out…" : "Sign out"}
      </button>
      {error && (
        <span className="layout__sign-out-error error" role="alert">
          {error}
        </span>
      )}
    </>
  );
}

/**
 * Publishes the sticky header's height as `--header-height`, so things that stick below it (the EQ
 * curve on a phone) know where to stop — the header wraps to two lines on narrow screens.
 */
function useHeaderHeightVar() {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    const header = ref.current;
    if (!header) {
      return;
    }
    const root = document.documentElement;
    const observer = new ResizeObserver(() => root.style.setProperty("--header-height", `${header.offsetHeight}px`));
    observer.observe(header);
    return () => {
      observer.disconnect();
      root.style.removeProperty("--header-height");
    };
  }, []);
  return ref;
}

export function Layout({ children }: { children: ReactNode }): JSX.Element {
  // Rendered only once signed in (inside TokenGate): from here on, API calls go over the socket.
  useLiveControlConnection();
  useReloadWhenConsoleReturns();
  const headerRef = useHeaderHeightVar();
  const mainRef = useRouteAnnouncement();
  return (
    <ConfirmProvider>
    <div className="layout">
      <a
        className="skip-link"
        href="#main"
        onClick={(event) => {
          event.preventDefault();
          mainRef.current?.focus();
        }}
      >
        Skip to content
      </a>
      <header className="layout__header" ref={headerRef}>
        <div className="layout__header-inner">
          <Link to="/" className="layout__brand">
            <AppLogo />
            <span className="layout__title">Wing MCP</span>
          </Link>
          <nav className="layout__nav" aria-label="Main">
            <MenuLink to="/">Overview</MenuLink>
            <MenuLink to="/wing">Wing</MenuLink>
            <MenuLink to="/tools">Tools</MenuLink>
            <MenuLink to="/connect">Connect</MenuLink>
          </nav>
          <div className="layout__status">
            <ShowModeBadge />
            <ConnectionPill />
            <SignOutButton />
          </div>
        </div>
      </header>
      <main id="main" className="layout__content" tabIndex={-1} ref={mainRef}>
        <DraftsDroppedNotice />
        {children}
      </main>
    </div>
    </ConfirmProvider>
  );
}
