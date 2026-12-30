// Show mode's gate reasons for the tests: typed ones to build a refusal from, and what a gate finds,
// in words.

import * as showMode from "../../../src/plugins/wing/wing-show-mode.js";
import type { WingConfig } from "../../../src/plugins/wing/wing-config.js";
import type { GateReason } from "../../../src/plugins/wing/wing-show-mode.js";

/**
 * What a save records of the bridge `config` runs (config.bridgeLastActiveRouting), written out by hand:
 * the server's own function is what the tests check with it. `off`: what is known of the parts that do not
 * run (lastNativePort, lastDiscoveryPort, lastConsoleA, lastRouting, and their entries of lastListeners).
 */
export function bridgeRecord(config: WingConfig, off: Record<string, unknown> & { lastListeners?: Record<string, unknown> } = {}): Record<string, unknown> {
  const native = config.bridgeNative && config.host !== "";
  const discovery = native && config.bridgeDiscovery;
  return {
    host: config.host,
    oscPort: config.oscPort,
    ...(native ? { nativePort: config.meterTcpPort } : {}),
    ...(discovery ? { discoveryPort: config.discoveryPort } : {}),
    defaultConsole: config.bridgeDefaultConsole,
    profiles: config.bridgeProfiles.map((p) => ({ id: p.id, name: p.name, match: p.match, console: p.console })),
    peerHost: config.sync?.peerHost ?? "",
    peerOscPort: config.sync?.peerOscPort ?? 2223,
    ...off,
    lastRights: {
      safesMode: config.bridgeSafesMode,
      safesScope: config.bridgeSafesScope,
      protectGlobal: config.bridgeProtectGlobal,
      marked: Object.values(config.bridgeSafes).some((strips) => strips.length > 0),
      profiles: config.bridgeProfiles.map(({ console: _routing, ...rights }) => rights),
    },
    lastListeners: {
      ...off.lastListeners,
      ...(config.bridgeOsc ? { osc: { port: config.bridgeOscPort, bindAddress: config.bridgeBindAddress } } : {}),
      ...(native ? { native: { port: config.bridgeNativePort, bindAddress: config.bridgeBindAddress } } : {}),
      ...(discovery ? { discovery: { name: config.bridgeName, advertiseHost: config.bridgeAdvertiseHost, serialMode: config.bridgeSerialMode } } : {}),
    },
  };
}

/** A reason of a given kind (without a port of its own). */
export const reason = (text: string, kind: Exclude<GateReason["kind"], "port" | "part-off" | "rights"> = "other"): GateReason => ({ kind, text });
export const portReason = (port: "native" | "discovery", text: string, backOn = false): GateReason => ({ kind: "port", port, backOn, text });

const texts = (reasons: readonly GateReason[]): string[] => reasons.map((r) => r.text);

export const bridgeRoutingChangesNeedingConfirm = (...args: Parameters<typeof showMode.bridgeRoutingChangesNeedingConfirm>): string[] =>
  texts(showMode.bridgeRoutingChangesNeedingConfirm(...args));

export const syncChangesNeedingConfirm = (...args: Parameters<typeof showMode.syncChangesNeedingConfirm>): string[] => texts(showMode.syncChangesNeedingConfirm(...args));
