// Show mode's bridge rights gate: what a change would make read-only for bridged apps, live, and its
// refusal on the whole-config route.

import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { ToldAsk } from "#shared/change-asks.js";
import { matchProfile, normalizeMac, type ClientIdentity } from "../wing-bridge-identity.js";
import { countSafes, mergedSafes, rightsLost, stripsRemoved, writableUnder, type DeviceRights, type GlobalSafes } from "../wing-bridge-safes.js";
import { emptyBridgeSafes, type WingConfig } from "../wing-config.js";
import { shownReasons, WingShowModeGateError } from "../wing-errors.js";
import { lostParts, recordedRights, rightsOf, type BridgeRights, type ProfileRightsView } from "./bridge-record.js";
import { WingBridgeShowModeGateError } from "./bridge-routing-gate.js";
import { bridgeChangeEffect, counted, textsOf, type GateReason } from "./gate-reason.js";

/**
 * recordedRights(previous), what an older server's record lacks filled in: the global safes as they are
 * `now` (not compared), but for a list known to have held a strip and empty now; no profile at all, so
 * that one that restricts every device is asked about once rather than let through because the record
 * does not say whether it was there. Undefined: the bridge never ran, as far as is known.
 */
function rightsBefore(previous: WingConfig, now: BridgeRights): BridgeRights | undefined {
  if (previous.bridgeEnabled) {
    return rightsOf(previous);
  }
  if (previous.bridgeLastActiveRouting === undefined) {
    return undefined;
  }
  const recorded = recordedRights(previous);
  const { safesMode, safesScope, protectGlobal } = recorded ?? now;
  const emptied = recorded?.marked === true && countSafes(now.safes) === 0;
  return {
    safesMode,
    safesScope,
    protectGlobal,
    safes: recorded?.safes ?? (emptied ? { ...emptyBridgeSafes(), ch: [1] } : now.safes),
    profiles: recorded?.profiles ?? [],
  };
}

const globalSafesOf = ({ safes, safesMode, safesScope, protectGlobal }: BridgeRights): GlobalSafes => ({ safes, mode: safesMode, scope: safesScope, protectGlobal });

/** Devices that go from one profile (null: none, the global safes alone) to another, or keep theirs. */
interface RightsChange {
  readonly was: ProfileRightsView | null;
  readonly now: ProfileRightsView | null;
  /** The devices no profile names are among them. */
  everyone: boolean;
  /** A device not connected is among them. */
  absent: boolean;
  /** The connections among them. */
  connected: number;
  /** The connections that are only if theirs is the MAC `now` names: it is not known yet. */
  maybe: number;
}

/** A device no profile names. */
const UNKNOWN_DEVICE: ClientIdentity = { ip: "", mac: null, model: null };

/**
 * Who a rights change is judged for: the devices no profile names, connected or not; each connected one,
 * by the profile that recognises it before and after (whatever was edited: rights, criteria, id, order,
 * a profile added or removed); and, connected or not, the devices of a profile that keeps recognising
 * them (as with the global safes, the next one to connect would find itself locked out). A profile that
 * recognises nobody (another one before it does) is judged for nobody.
 */
function rightsChanges(was: readonly ProfileRightsView[], now: readonly ProfileRightsView[], connected: readonly ClientIdentity[]): RightsChange[] {
  const changes = new Map<string, RightsChange>();
  const changeOfDevice = (identity: ClientIdentity): RightsChange => {
    const [from, to] = [matchProfile(was, identity), matchProfile(now, identity)];
    const key = JSON.stringify([from?.id ?? null, to?.id ?? null]);
    const change = changes.get(key) ?? { was: from, now: to, everyone: false, absent: false, connected: 0, maybe: 0 };
    changes.set(key, change);
    return change;
  };
  const everyone = changeOfDevice(UNKNOWN_DEVICE);
  everyone.everyone = true;
  everyone.absent = true;
  for (const { id, match } of now) {
    const named: ClientIdentity = { ip: match.ip ?? "", mac: normalizeMac(match.mac), model: match.model ?? null };
    if (matchProfile(was, named)?.id === id && matchProfile(now, named)?.id === id) {
      changeOfDevice(named).absent = true;
    }
  }
  const knownMacs = new Set(was.map(({ match }) => normalizeMac(match.mac)));
  const newMacs = now.flatMap(({ match }) => normalizeMac(match.mac) ?? []).filter((mac) => !knownMacs.has(mac));
  for (const identity of connected) {
    changeOfDevice(identity).connected += 1;
    for (const mac of identity.mac === null ? new Set(newMacs) : []) {
      const named = { ...identity, mac };
      if (matchProfile(now, named)?.id !== matchProfile(now, identity)?.id) {
        changeOfDevice(named).maybe += 1;
      }
    }
  }
  return [...changes.values()];
}

/** `was` as compared with `now`: the strips the same profile newly protects already are. Marking safe strips is what that list is for. */
function markedAlready(was: ProfileRightsView | null, now: ProfileRightsView | null): ProfileRightsView | null {
  return was && now && was.id === now.id && was.mode === "safes" && now.mode === "safes" ? { ...was, safes: mergedSafes(was.safes, now.safes) } : was;
}

/**
 * What going from `previous` to `next` makes read-only for bridged apps, while the bridge is on (or
 * turned back on, compared with what it last ran with): the rights in force before and after, the
 * global safes' and the profile's together, of each device in rightsChanges(). One that loses something
 * is asked about, by the setting that takes it away (the global safes, else its profile): their mode,
 * their scope, a strip taken off the only ones writable, or a profile edited, added, removed, reordered.
 * What only opens more is not asked, nor what one setting takes and another gives back.
 * Two exceptions, both ways:
 * - a strip made safe is not asked, for everyone or in a profile's own list of extra safe strips: one
 *   strip at a time, during a show, is what those lists are for;
 * - scene recall and /cfg locked is asked even with no strip safe yet: marking one later asks nothing.
 * Asked too: the bridge turned on when that part of what is recorded of its last run is lost (lostParts).
 */
export function bridgeRightsChangesNeedingConfirm(
  previous: WingConfig | null | undefined,
  next: WingConfig,
  identities: () => readonly ClientIdentity[] = () => [],
): GateReason[] {
  if (!previous || !next.bridgeEnabled) {
    return [];
  }
  const now = rightsOf(next);
  const was = rightsBefore(previous, now);
  // Turned on, the record having held what they could change and no longer saying it.
  const lostRights: GateReason[] =
    !previous.bridgeEnabled && lostParts(previous).some((part) => part.startsWith("lastRights"))
      ? [{ kind: "rights", text: "what bridged apps could change when the bridge last ran cannot be read from the saved config: more of the console may become read-only for them" }]
      : [];
  if (!was || isDeepStrictEqual(was, now)) {
    return lostRights;
  }
  const bothProtected = was.safesMode === "blacklist" && now.safesMode === "blacklist";
  const [globalWas, globalNow] = [{ ...globalSafesOf(was), ...(bothProtected ? { safes: mergedSafes(was.safes, now.safes) } : {}) }, globalSafesOf(now)];
  /** Of the global safes: what each setting takes, and from how many connections. */
  const byGlobal = new Map<GlobalLoss, number>();
  const byProfile: GateReason[] = [];
  for (const change of rightsChanges(was.profiles, now.profiles, identities())) {
    const before: DeviceRights = { global: globalWas, profile: markedAlready(change.was, change.now) };
    const lost = rightsLost(before, { global: globalNow, profile: change.now });
    // What the new global safes refuse with its profile as it was is theirs; the rest is the profile's.
    const mayStill = writableUnder({ global: globalNow, profile: before.profile });
    const global = lost.filter((path) => !mayStill(path));
    if (change.absent || change.connected > 0) {
      const losses = new Set(bothProtected ? [] : globalLosses(was, now, global));
      if (bothProtected && !was.protectGlobal && now.protectGlobal && [change.was, change.now].every((profile) => profile?.mode !== "allow")) {
        losses.add("lock");
      }
      for (const loss of losses) {
        byGlobal.set(loss, (byGlobal.get(loss) ?? 0) + change.connected);
      }
    }
    if (lost.length > global.length) {
      byProfile.push({ kind: "rights", text: profileLossText(change), told: [toldOfProfile(change, lost)] });
    }
  }
  const lossTexts = globalLossTexts(was, now);
  return [...lostRights, ...GLOBAL_LOSSES.filter((loss) => byGlobal.has(loss)).map((loss): GateReason => {
    const devices = byGlobal.get(loss) ?? 0;
    return { kind: "rights", text: lossTexts[loss] + connectedNote(devices), told: [{ ask: `${lossTexts[loss]} ${digest([globalWas, globalNow])}`, devices }] };
  }), ...byProfile];
}

/** What of the global safes takes rights away. */
const GLOBAL_LOSSES = ["mode", "scope", "list", "lock"] as const;
type GlobalLoss = (typeof GLOBAL_LOSSES)[number];

/** Which of the global settings take away the paths `lost` (the lock of two "protected" lists aside). */
function globalLosses(was: BridgeRights, now: BridgeRights, lost: readonly string[]): GlobalLoss[] {
  if (lost.length === 0) {
    return [];
  }
  if (was.safesMode !== now.safesMode) {
    return ["mode"];
  }
  // The strips alone changed: what is gone then is the list's, what goes with the scope is the scope's.
  const listed = writableUnder({ global: { ...globalSafesOf(now), scope: was.safesScope }, profile: null });
  return [...new Set(lost.map((path): GlobalLoss => (listed(path) ? "scope" : "list")))];
}

function globalLossTexts(was: BridgeRights, now: BridgeRights): Record<GlobalLoss, string> {
  const marked = countSafes(now.safes) > 0;
  // A profile with a list of its own alone does not follow the global one: not "bridged apps", all of them.
  const apps = now.profiles.some(({ mode, applyGlobal }) => mode === "allow" && !applyGlobal) ? "the apps the global strips apply to" : "bridged apps";
  const removed = stripsRemoved(was.safes, now.safes);
  const [strips, they] = removed.length > 6 ? [`${removed.length} strips`, "they"] : [removed.join(", "), removed.length === 1 ? "it" : "they"];
  return {
    mode:
      now.safesMode === "blacklist"
        ? `the marked strips will be protected: they will become read-only for ${apps}, which will be able to change the others instead`
        : marked
          ? `the marked strips will be the only ones ${apps} can change: everything else will become read-only for them`
          : `only marked strips will be writable, and none is marked: everything will become read-only for ${apps}`,
    scope: `${apps} will only be able to mix on the marked strips: the rest of them (a channel's EQ and dynamics, a bus's own sends) will become read-only`,
    list: marked
      ? `${strips} will no longer be marked, and only marked strips are writable: ${they} will become read-only for ${apps}`
      : `no strip will be marked any more, and only marked strips are writable: everything will become read-only for ${apps}`,
    lock: `scene recall and console config will be locked for ${apps} while any strip is safe`,
  };
}

/** `value` in a few characters: the words of a loss do not say all of it, and a yes is to this one. */
const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);

/** What a yes to profileLossText() covers: these devices losing `lost`, however many of them are connected. */
function toldOfProfile({ was, now, everyone, absent, connected, maybe }: RightsChange, lost: readonly string[]): ToldAsk {
  const known = absent || connected > 0;
  return { ask: `rights ${JSON.stringify([was?.id ?? null, now?.id ?? null, everyone, absent, known])} ${digest(lost)}`, devices: known ? connected : maybe };
}

const connectedNote = (connected: number): string => (connected > 0 ? ` (${counted(connected, "app")} now)` : "");

/** What a profile change does to the devices it takes rights from: which profile, which devices, what they are left with. */
function profileLossText({ was, now, everyone, absent, connected, maybe }: RightsChange): string {
  const effect = (single: boolean): string =>
    now?.mode === "allow" && was?.mode !== "allow"
      ? `${single ? "it" : "they"} will only be able to change the strips it lists`
      : `more of the console will become read-only for ${single ? "it" : "them"}`;
  if (now && was?.id === now.id) {
    return `profile "${now.name}" will let its devices change less: ${effect(false)}${connectedNote(connected)}`;
  }
  const left = (single: boolean): string => `the global strips alone will apply to ${single ? "it" : "them"}, and ${effect(single)}`;
  if (everyone) {
    return now
      ? `profile "${now.name}" will apply to every device no other profile recognises: ${effect(false)}${connectedNote(connected)}`
      : `profile "${was?.name}" will no longer apply to every device no other profile recognises: ${left(false)}${connectedNote(connected)}`;
  }
  if (!absent && connected === 0) {
    return `profile "${now?.name}" names a MAC address, and that of ${counted(maybe, "app")} is not known yet: if ${maybe === 1 ? "it is that one" : "it is one of them"}, ${effect(true)}`;
  }
  const one = connected === 1;
  return now
    ? `profile "${now.name}" will apply to ${counted(connected, "app")}: ${effect(one)}`
    : `profile "${was?.name}" will no longer apply to ${counted(connected, "app")}: ${left(one)}`;
}

/** The whole-config route (PUT) refusing, in show mode, a change that makes more of the console read-only for bridged apps. */
export class WingBridgeRightsShowModeGateError extends WingShowModeGateError {
  constructor(reasons: readonly GateReason[]) {
    const texts = textsOf(reasons);
    super(`Show mode is on and this config change ${bridgeChangeEffect(reasons)} (${shownReasons(texts)}). ${WingBridgeShowModeGateError.THROUGH_BRIDGE}`, texts);
  }
}
