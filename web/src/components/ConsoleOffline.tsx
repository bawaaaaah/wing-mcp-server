import { useEffect, useRef, type JSX } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { usePluginConfig, usePlugins, type PluginSummary } from "../api/queries.js";
import { useLiveStatus } from "../api/useLive.js";
import type { LiveStatus } from "../api/liveSocket.js";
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
 */
export function bannerHeadline(health: WingHealth): { text: string; aboutConsole: boolean } {
  if (health.status === "DEGRADED" && typeof health.detail?.meterListenError === "string") {
    return { text: "Meters are off: this server cannot listen on its meter port.", aboutConsole: false };
  }
  return { text: health.status === "DEGRADED" ? "The console is answering intermittently." : "The console is not answering.", aboutConsole: true };
}

/** The wing plugin's health, or undefined until the plugin list has loaded. */
function useWingHealth() {
  const plugins = usePlugins();
  return plugins.data?.find((plugin) => plugin.id === "wing")?.health;
}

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
      onRetry={() => void queryClient.invalidateQueries()}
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
  onRetry: () => void;
}): JSX.Element {
  const degraded = health.status === "DEGRADED";
  const headline = bannerHeadline(health);
  return (
    <div className={degraded ? "console-banner console-banner--warn" : "console-banner"} role="alert">
      <div className="console-banner__text">
        <strong>{headline.text}</strong>{" "}
        {headline.aboutConsole && address ? (
          <>
            The server is looking for it at <code>{address}</code>.{" "}
          </>
        ) : null}
        {headline.aboutConsole
          ? "Check that it is on and on the same network, or change its address in the configuration. Everything reloads once it answers again."
          : `Everything else works; change the port ${onConfigTab ? "below" : "in the configuration"}.`}
        {health.errorMessage && <small className="console-banner__detail">{health.errorMessage}</small>}
      </div>
      <div className="console-banner__actions">
        {/* Reading everything again finds a console that is back; it frees no port of this server. */}
        {headline.aboutConsole && (
          <button type="button" onClick={onRetry}>
            Retry now
          </button>
        )}
        {!onConfigTab && (
          <Link to="/wing?tab=config" className="console-banner__link">
            Configuration
          </Link>
        )}
      </div>
    </div>
  );
}
