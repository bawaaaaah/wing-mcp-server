// Show mode's gate on the web origins the native bridge lets in (bridgeAllowedOrigins), and its refusal on
// the whole-config route.

import { normalizeOrigin, originAllowed } from "../wing-bridge-origins.js";
import type { WingConfig } from "../wing-config.js";
import { shownReasons, WingShowModeGateError } from "../wing-errors.js";
import { bridgeChangeEffect, counted, textsOf, toldBy, type GateReason } from "./gate-reason.js";

const serves = (config: WingConfig): boolean => config.bridgeEnabled && config.bridgeNative;

/**
 * What a shorter bridgeAllowedOrigins stops letting in while native apps are served. Nobody is cut off: an app
 * connected stays so, and is refused the next time it connects, which mid-show is soon enough (a tablet waking up).
 * - Emptied: asked, whoever is connected: every page let in until then is refused.
 * - Shortened, or an origin replaced: asked for those that connected devices came from.
 * An entry that changes nothing (WING-Q's own origin, one written another way) is neither. `origins`: of the
 * devices connected now.
 */
export function bridgeOriginsChangesNeedingConfirm(previous: WingConfig | null | undefined, next: WingConfig, origins: () => readonly string[] = () => []): GateReason[] {
  if (!previous || !serves(previous) || !serves(next)) {
    return [];
  }
  const refusedNow = (origin: string): boolean => originAllowed(origin, previous.bridgeAllowedOrigins) && !originAllowed(origin, next.bridgeAllowedOrigins);
  const removed = [...new Set(previous.bridgeAllowedOrigins.map(normalizeOrigin))].filter(refusedNow);
  if (removed.length === 0) {
    return [];
  }
  const connected = origins().filter(refusedNow).map(normalizeOrigin);
  const emptied = next.bridgeAllowedOrigins.length === 0;
  const lost = emptied ? removed : removed.filter((origin) => connected.includes(origin));
  if (lost.length === 0) {
    return [];
  }
  const names = lost.length > 4 ? `${lost.length} addresses` : lost.join(", ");
  const text = `${emptied ? `no web page's address will be allowed on the native bridge any more (${names})` : `${names} will no longer be allowed on the native bridge`}: an app that opens from there will be refused when it reconnects`;
  const now = connected.length > 0 ? ` (${counted(connected.length, "app")} now)` : "";
  return [{ kind: "origins", text: text + now, told: toldBy(text, lost, connected.length) }];
}

/** The whole-config route (PUT) refusing, in show mode, a change that stops letting in web pages the native bridge lets in. */
export class WingBridgeOriginsShowModeGateError extends WingShowModeGateError {
  constructor(reasons: readonly GateReason[]) {
    const texts = textsOf(reasons);
    // This route alone edits the list (no tab, no wing_bridge_* tool, not PATCH), and it takes no confirm.
    super(`Show mode is on and this config change ${bridgeChangeEffect(reasons)} (${shownReasons(texts)}). Turn show mode off to change bridgeAllowedOrigins, then turn it back on.`, texts);
  }
}
