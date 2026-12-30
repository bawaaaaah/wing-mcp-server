// Which device profile recognises a bridged client: the server decides its rights and its console with
// it, the dashboard says with it what a change of profiles does.

/** A client as the profiles see it: `mac` in normalizeMac's spelling, null when not known. */
export interface DeviceIdentity {
  readonly ip: string;
  readonly mac: string | null;
  readonly model: string | null;
}

/** A profile's criteria: each one given must match; none given, every device does. */
export interface DeviceMatch {
  ip?: string | undefined;
  mac?: string | undefined;
  model?: string | undefined;
}

/** "A:b:C:1:2:3" or "0a-0b-0c-01-02-03" -> "0a:0b:0c:01:02:03"; null when it is not a MAC address. */
export function normalizeMac(text: string | null | undefined): string | null {
  if (!text) {
    return null;
  }
  const parts = text.trim().toLowerCase().split(/[:-]/);
  if (parts.length !== 6 || !parts.every((p) => /^[0-9a-f]{1,2}$/.test(p))) {
    return null;
  }
  return parts.map((p) => p.padStart(2, "0")).join(":");
}

/** Why `mac` cannot be a profile's criterion; null when it can (none given included). */
export function macProblem(mac: string | null | undefined): string | null {
  return !mac?.trim() || normalizeMac(mac) !== null ? null : `"${mac.trim().slice(0, 40)}" is not a MAC address: six pairs of 0-9 and a-f, like d2:e2:2d:b9:f4:86`;
}

/** The longest name a profile can have. */
export const PROFILE_NAME_MAX = 40;

/**
 * The profile for a client: among those whose every given criterion matches (IP exactly, MAC after
 * normalising, model case-insensitively), the most specific — the one giving the most criteria; the
 * first listed on a tie. A profile giving none matches every device, so it only applies when no
 * other does: a default for every device. A criterion the client cannot provide (no MAC known, no
 * model sent) does not match.
 */
export function matchProfile<P extends { match: DeviceMatch }>(profiles: readonly P[], identity: DeviceIdentity): P | null {
  let best: P | null = null;
  let bestScore = -1;
  for (const profile of profiles) {
    const { ip, mac, model } = profile.match;
    if (ip && ip !== identity.ip) {
      continue;
    }
    // Not a MAC ("zz", saved before it was refused): no device has it, one whose MAC is not known included.
    if (mac && (normalizeMac(mac) === null || normalizeMac(mac) !== identity.mac)) {
      continue;
    }
    if (model && model.toLowerCase() !== identity.model?.toLowerCase()) {
      continue;
    }
    const score = Number(Boolean(ip)) + Number(Boolean(mac)) + Number(Boolean(model));
    if (score > bestScore) {
      best = profile;
      bestScore = score;
    }
  }
  return best;
}
