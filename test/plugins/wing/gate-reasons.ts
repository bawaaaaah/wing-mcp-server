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
  // Each criterion, null for one the profile has not.
  const said = <P extends { match: object }>(profile: P) => ({ ...profile, match: { ip: null, mac: null, model: null, ...profile.match } });
  const saidOff = off.lastRouting as { profiles: { match: object }[] } | undefined;
  const record: Record<string, unknown> = {
    host: config.host,
    oscPort: config.oscPort,
    ...(native ? { nativePort: config.meterTcpPort } : {}),
    ...(discovery ? { discoveryPort: config.discoveryPort } : {}),
    defaultConsole: config.bridgeDefaultConsole,
    profiles: config.bridgeProfiles.map((p) => said({ id: p.id, name: p.name, match: p.match, console: p.console })),
    peerHost: config.sync?.peerHost ?? "",
    peerOscPort: config.sync?.peerOscPort ?? 2223,
    ...off,
    ...(saidOff ? { lastRouting: { ...saidOff, profiles: saidOff.profiles.map(said) } } : {}),
    lastRights: {
      safesMode: config.bridgeSafesMode,
      safesScope: config.bridgeSafesScope,
      protectGlobal: config.bridgeProtectGlobal,
      safes: config.bridgeSafes,
      profiles: config.bridgeProfiles.map(({ console: _routing, ...rights }) => said(rights)),
    },
    lastListeners: {
      ...off.lastListeners,
      ...(config.bridgeOsc ? { osc: { port: config.bridgeOscPort, bindAddress: config.bridgeBindAddress } } : {}),
      ...(native ? { native: { port: config.bridgeNativePort, bindAddress: config.bridgeBindAddress } } : {}),
      ...(discovery ? { discovery: { name: config.bridgeName, advertiseHost: config.bridgeAdvertiseHost, serialMode: config.bridgeSerialMode } } : {}),
    },
  };
  // The optional parts it holds, named: one gone later is lost, not an older server's record.
  const held = Object.keys(record).flatMap((key) => {
    const inside = (key === "lastConsoleA" || key === "lastListeners" ? ["osc", "native", "discovery"] : key === "lastRights" ? ["safes", "profiles"] : []).filter((name) => name in (record[key] as object)).map((name) => `${key}.${name}`);
    return ["host", "defaultConsole", "profiles", "peerHost", "peerOscPort"].includes(key) ? [] : key === "lastConsoleA" ? inside : [key, ...inside];
  });
  const ORDER = ["oscPort", "nativePort", "lastNativePort", "discoveryPort", "lastDiscoveryPort", "lastConsoleA", "lastListeners", "lastRights", "lastRouting"];
  const at = (part: string): number => ORDER.indexOf(part.split(".")[0] ?? "");
  return { ...record, version: 2, parts: held.sort((a, b) => at(a) - at(b)) };
}

/** A reason of a given kind (without a port of its own). */
export const reason = (text: string, kind: Exclude<GateReason["kind"], "port" | "part-off" | "rights" | "moving" | "console-b"> = "other"): GateReason => ({ kind, text });
export const portReason = (port: "native" | "discovery", text: string, backOn = false): GateReason => ({ kind: "port", port, backOn, text });

const texts = (reasons: readonly GateReason[]): string[] => reasons.map((r) => r.text);

export const bridgeRoutingChangesNeedingConfirm = (...args: Parameters<typeof showMode.bridgeRoutingChangesNeedingConfirm>): string[] =>
  texts(showMode.bridgeRoutingChangesNeedingConfirm(...args));

export const syncChangesNeedingConfirm = (...args: Parameters<typeof showMode.syncChangesNeedingConfirm>): string[] => texts(showMode.syncChangesNeedingConfirm(...args));

/** `record` as a server from before `version` and `parts` saved it: what it lacks was not kept yet, not lost. */
export function olderRecord(record: Record<string, unknown> | undefined, ...lacking: string[]): Record<string, unknown> {
  return Object.fromEntries(Object.entries(withoutNulls(record ?? {})).filter(([key]) => !["version", "parts", ...lacking].includes(key)));
}

/** `record` as version 1 saved it: a criterion a profile has not left out, not said (null). */
export const version1Record = (record: Record<string, unknown> | undefined): Record<string, unknown> => ({ ...withoutNulls(record ?? {}), version: 1 });

function withoutNulls<T>(value: T): T {
  return JSON.parse(JSON.stringify(value, (_key, field: unknown) => field ?? undefined)) as T;
}
