// Whether a save takes rights from someone, worked out apart from show mode's gate, to check it: which
// profile recognises a device, then every write tried on the policies the bridge enforces, for each device.

import type { ClientIdentity } from "../../../src/plugins/wing/wing-bridge-identity.js";
import { buildClientPolicy, buildGlobalPolicy } from "../../../src/plugins/wing/wing-bridge-safes.js";
import type { BridgeProfile, BridgeSafes, WingConfig } from "../../../src/plugins/wing/wing-config.js";

const N = { ch: [1, 2, 5], aux: [1], bus: [3, 4, 9], main: [1, 2], mtx: [1, 2], dca: [8, 9] } as const;
const WRITES = [
  "/$ctl/lib/$action", "/cfg/mon/1/lvl", "/cfg/solo/dim", "/io/out/LCL/1/in", "/mgrp/1/mute",
  ...Object.entries(N).flatMap(([kind, all]) => all.flatMap((n) => ["fdr", "mute", "name", "eq/on", "eq/1g", "dyn/thr", "preins/ins", "preins/on"].map((leaf) => `/${kind}/${n}/${leaf}`))),
  ...(["ch", "aux", "bus", "main"] as const).flatMap((from) =>
    N[from].flatMap((n) =>
      [...(from === "main" ? [] : [...N.bus.map((to) => `send/${to}`), ...N.main.map((to) => `main/${to}`)]), ...N.mtx.map((to) => `send/MX${to}`)].flatMap((to) => ["lvl", "on", "tapwid"].map((leaf) => `/${from}/${n}/${to}/${leaf}`)),
    ),
  ),
];
const recognises = ({ match }: BridgeProfile, d: ClientIdentity): boolean =>
  (match.ip === undefined || match.ip === d.ip) && (match.mac === undefined || match.mac === d.mac) && (match.model === undefined || match.model === d.model);
const profileOf = (c: WingConfig, d: ClientIdentity): BridgeProfile | undefined => {
  const candidates = c.bridgeProfiles.filter((p) => recognises(p, d));
  const most = Math.max(...candidates.map((p) => Object.keys(p.match).length));
  return candidates.find((p) => Object.keys(p.match).length === most);
};
const mayWrite = (c: WingConfig, own: BridgeProfile | undefined): boolean[] => {
  const opts = { protectGlobal: c.bridgeProtectGlobal, mode: c.bridgeSafesMode, scope: c.bridgeSafesScope };
  const global = buildGlobalPolicy(c.bridgeSafes, () => undefined, opts);
  const policy = own ? buildClientPolicy(own, global, () => undefined, opts) : global;
  return WRITES.map((path) => policy.refusalFor(path) === null);
};
const both = (a: BridgeSafes, b: BridgeSafes): BridgeSafes =>
  Object.fromEntries(Object.entries(a).map(([kind, all]) => [kind, [...all, ...b[kind as keyof BridgeSafes]]])) as BridgeSafes;

/** `d` loses something other than by the strips newly made safe, or by the lock of scenes and /cfg (asked with nothing safe too). */
function loses(was: WingConfig, next: WingConfig, d: ClientIdentity): boolean {
  const [before, after] = [profileOf(was, d), profileOf(next, d)];
  const bothProtect = was.bridgeSafesMode === "blacklist" && next.bridgeSafesMode === "blacklist";
  if (bothProtect && !was.bridgeProtectGlobal && next.bridgeProtectGlobal && before?.mode !== "allow" && after?.mode !== "allow") {
    return true;
  }
  // As if the strips newly made safe had been already.
  const marked = bothProtect ? { ...was, bridgeSafes: both(was.bridgeSafes, next.bridgeSafes) } : was;
  const own = before && after && before.id === after.id && before.mode === "safes" && after.mode === "safes" ? { ...before, safes: both(before.safes, after.safes) } : before;
  const left = mayWrite(next, after);
  return mayWrite(marked, own).some((may, i) => may && !left[i]);
}
/** Who it is judged for: the connected ones, one that no profile names, and each profile's own devices as long as it keeps them. */
function pool(was: WingConfig, next: WingConfig, connected: readonly ClientIdentity[]): ClientIdentity[] {
  const kept = next.bridgeProfiles.flatMap((p): ClientIdentity[] => {
    const d = { ip: p.match.ip ?? "-", mac: p.match.mac ?? null, model: p.match.model ?? null };
    return profileOf(was, d)?.id === p.id && profileOf(next, d)?.id === p.id ? [d] : [];
  });
  return [{ ip: "-", mac: null, model: null }, ...connected, ...kept];
}

/** The gate has to ask: one of them loses something. */
export const someoneLoses = (was: WingConfig, next: WingConfig, connected: readonly ClientIdentity[] = []): boolean => pool(was, next, connected).some((d) => loses(was, next, d));
