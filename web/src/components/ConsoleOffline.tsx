import { useEffect, useLayoutEffect, useRef, useState, type JSX, type MouseEvent, type RefObject } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { usePluginConfig, usePlugins, type PluginSummary } from "../api/queries.js";
import { useLiveStatus } from "../api/useLive.js";
import type { LiveStatus } from "../api/liveSocket.js";
import { formatClock } from "../pages/sync-model.js";
import { wingTabFromAddress } from "../pages/wing-tabs.js";

type WingHealth = PluginSummary["health"];

/**
 * The console's health as the banner may state it: only what the server says now. While the
 * dashboard cannot reach the server (its live connection is not open, or the last refresh of the
 * plugin list failed) the health it holds is from before, so the banner says nothing rather than
 * blame the console for the server's silence; the header's "Reconnecting…" says what is wrong.
 */
export function bannerHealth(health: WingHealth | undefined, socket: LiveStatus, refreshFailed: boolean): WingHealth | undefined {
  if (socket !== "open" || refreshFailed) {
    return undefined;
  }
  return health;
}

/**
 * The banner's first sentence. The meter client unable to listen on its port (the health's
 * `meterListenError`) is this server's setting, not the console answering intermittently: said so,
 * with nothing about the console (`aboutConsole` false: no "check that it is on"). Only while the console
 * answers (DEGRADED): one that is down is the first thing to say, whatever became of the meter port.
 * The console's meter connection down (metersDown): that alone, as the console may be answering all the
 * rest (its Meter TCP port wrong), or be off since a moment (its silence takes 15 s to be told).
 */
export function bannerHeadline(health: WingHealth): { text: string; aboutConsole: boolean } {
  if (health.status === "DEGRADED" && typeof health.detail?.meterListenError === "string") {
    return { text: "Meters are off: this server cannot listen on its meter port.", aboutConsole: false };
  }
  if (metersDown(health)) {
    return { text: "Meters are off: the meter connection to the console is down.", aboutConsole: false };
  }
  return { text: health.status === "DEGRADED" ? "The console is answering intermittently." : "The console is not answering.", aboutConsole: true };
}

/** The server's meter connection to the console down (the health's `meterStatus`), its own port not to blame. */
function metersDown(health: WingHealth): boolean {
  const { meterStatus, meterListenError } = health.detail ?? {};
  return health.status === "DEGRADED" && typeof meterListenError !== "string" && (meterStatus === "disconnected" || meterStatus === "reconnecting");
}

/** What to do about the headline (bannerHeadline). */
function bannerAdvice(health: WingHealth, aboutConsole: boolean, onConfigTab: boolean): string {
  const where = onConfigTab ? "below" : "in the configuration";
  if (aboutConsole) {
    return "Check that it is on and on the same network, or change its address in the configuration. Everything reloads once it answers again.";
  }
  return metersDown(health)
    ? `The server keeps trying. If the rest of the page works, check the Meter TCP port ${where}; if not, check that the console is on.`
    : `Everything else works; change the port ${where}.`;
}

/** The wing plugin's health, or undefined until the plugin list has loaded. */
function useWingHealth() {
  const plugins = usePlugins();
  return plugins.data?.find((plugin) => plugin.id === "wing")?.health;
}

/**
 * Why no meters can come although the live stream to this server is open (the Meters tab's pill): the
 * console not answering, its meter connection down, or this server unable to listen for them. Null: they can.
 */
export function metersOffReason(health: WingHealth | undefined): string | null {
  if (!health) {
    return null;
  }
  const { text, aboutConsole } = bannerHeadline(health);
  return health.status === "ERROR" || !aboutConsole ? text : null;
}

/** metersOffReason of what the server says now (see bannerHealth). */
export function useMetersOffReason(): string | null {
  const plugins = usePlugins();
  const socket = useLiveStatus("control");
  return metersOffReason(bannerHealth(plugins.data?.find((plugin) => plugin.id === "wing")?.health, socket, plugins.isError));
}

/** How long Retry waits for everything to be read again (each read of a silent console is tried several times). */
const RETRY_WAIT_MS = 5_000;

/**
 * Reloads everything the dashboard read once the console answers again: while it was away every
 * query either failed or timed out, and nothing else would retry them.
 */
export function useReloadWhenConsoleReturns(): void {
  const health = useWingHealth();
  const queryClient = useQueryClient();
  const wasDown = useRef(false);
  useEffect(() => {
    if (!health) {
      return;
    }
    if (health.status !== "HEALTHY") {
      wasDown.current = true;
    } else if (wasDown.current) {
      wasDown.current = false;
      void queryClient.invalidateQueries();
    }
  }, [health, queryClient]);
}

/**
 * One explanation, at the top of the Wing page, for why its tabs are empty or erroring: the console
 * is not answering. Says where the server is looking for it and where to change that.
 */
export function ConsoleOfflineBanner(): JSX.Element | null {
  const plugins = usePlugins();
  const socket = useLiveStatus("control");
  const health = bannerHealth(plugins.data?.find((plugin) => plugin.id === "wing")?.health, socket, plugins.isError);
  const config = usePluginConfig("wing");
  const queryClient = useQueryClient();
  const [params] = useSearchParams();
  if (!health || health.status === "HEALTHY") {
    return null;
  }

  const { host, oscPort } = (config.data?.config ?? {}) as { host?: string; oscPort?: number };
  return (
    <ConsoleBanner
      health={health}
      address={host ? `${host}${oscPort ? `:${oscPort}` : ""}` : null}
      onConfigTab={wingTabFromAddress(params.get("tab")) === "config"}
      onRetry={async () => {
        await Promise.race([queryClient.invalidateQueries(), new Promise((resolve) => setTimeout(resolve, RETRY_WAIT_MS))]);
        // The health read with the rest was the one from before the console was asked again.
        await queryClient.refetchQueries({ queryKey: ["plugins"] });
      }}
    />
  );
}

/** The banner itself: what is wrong, and only the ways out that lead somewhere from here. */
export function ConsoleBanner({
  health,
  address,
  onConfigTab,
  onRetry,
}: {
  health: WingHealth;
  address: string | null;
  onConfigTab: boolean;
  /** Asks the console again; settles once the health shown is from after it. */
  onRetry: () => void | Promise<void>;
}): JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  const [retry, setRetry] = useState<{ busy: boolean; at: string | null }>({ busy: false, at: null });
  async function askAgain(): Promise<void> {
    if (retry.busy) {
      return;
    }
    setRetry({ busy: true, at: null });
    try {
      await onRetry();
    } finally {
      setRetry({ busy: false, at: new Date().toISOString() });
    }
  }
  // The console answers again: the banner goes, with the focus when it is on Retry. To the page, not lost.
  useLayoutEffect(() => {
    const banner = ref.current;
    return () => {
      if (banner?.contains(document.activeElement)) {
        document.getElementById("main")?.focus({ preventScroll: true });
      }
    };
  }, []);
  // The console answers again but its meters do not come yet: the banner stays, Retry goes, with the focus
  // when it had it. To the banner, not lost, and not to its text: an alert, read out as it changes, would be
  // read a second time.
  const retryFocused = useRef(false);
  const retryOffered = bannerHeadline(health).aboutConsole;
  useLayoutEffect(() => {
    if (!retryOffered && retryFocused.current) {
      ref.current?.focus({ preventScroll: true });
    }
    retryFocused.current = false;
  }, [retryOffered]);
  // The link followed here is gone on the Config tab: the focus goes to that tab, not to the top of the page.
  const followed = useRef(false);
  useEffect(() => {
    if (onConfigTab && followed.current) {
      document.getElementById("wing-tab-config")?.focus({ preventScroll: true });
    }
    followed.current = false;
  }, [onConfigTab]);
  function followConfig(event: MouseEvent): void {
    // Opened in another browser tab: nothing moves here.
    followed.current = !(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey);
  }
  const degraded = health.status === "DEGRADED";
  const headline = bannerHeadline(health);
  return (
    <div className={degraded ? "console-banner console-banner--warn" : "console-banner"} ref={ref} role="group" aria-label="Console connection" tabIndex={-1}>
      <div className="console-banner__text" role="alert">
        <strong>{headline.text}</strong>{" "}
        {headline.aboutConsole && address ? (
          <>
            The server is looking for it at <code>{address}</code>.{" "}
          </>
        ) : null}
        {bannerAdvice(health, headline.aboutConsole, onConfigTab)}
        {/* "Meter client is reconnecting." says the headline again, in the server's words. */}
        {health.errorMessage && !metersDown(health) && <small className="console-banner__detail">{health.errorMessage}</small>}
      </div>
      <div className="console-banner__actions">
        {/* Reading everything again finds a console that is back; it frees no port of this server. */}
        {headline.aboutConsole && (
          <RetryButton busy={retry.busy} onPress={() => void askAgain()} hadFocus={retryFocused} />
        )}
        {/* Mounted all along (a live region): how the retry ended, read out alone. */}
        <span className="console-banner__result" role="status">
          {headline.aboutConsole && retry.at !== null ? `${degraded ? "Still intermittent" : "Still no answer"} at ${formatClock(retry.at)}.` : ""}
        </span>
        {!onConfigTab && (
          <Link to="/wing?tab=config" className="console-banner__link" onClick={followConfig}>
            Configuration
          </Link>
        )}
      </div>
    </div>
  );
}

/** "Retry now". Unmounted with the focus on it, it says so (`hadFocus`), for the banner to place it. */
function RetryButton({ busy, onPress, hadFocus }: { busy: boolean; onPress: () => void; hadFocus: RefObject<boolean> }): JSX.Element {
  const ref = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const button = ref.current;
    return () => {
      hadFocus.current = button !== null && document.activeElement === button;
    };
  }, [hadFocus]);
  // aria-disabled, not disabled: pressed, it keeps the focus.
  return (
    <button type="button" ref={ref} aria-disabled={busy} aria-busy={busy} data-pending={busy || undefined} onClick={onPress}>
      {busy ? "Checking…" : "Retry now"}
    </button>
  );
}
