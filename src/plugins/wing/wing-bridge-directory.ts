// Who the bridge's clients are (BridgeIdentityDirectory), apart from the bridge itself: the MAC lookups
// and the matching of a profile are wing-bridge-identity.ts's, the routing wing-bridge.ts's.

import {
  clock as identityClock,
  GroupedLruMap,
  IDENTITIES_PER_ADDRESS,
  IDENTITY_CACHE_LIMIT,
  MAC_CACHE_MS,
  MacResolver,
  matchProfile,
  normalizeMac,
  parseDeviceModel,
  type ClientIdentity,
} from "./wing-bridge-identity.js";
import type { BridgeProfile } from "./wing-config.js";

/** A client as its transport knows it. */
export interface BridgeClient {
  address: string;
  userAgent?: string | undefined;
}

/** A connected client; `session`: it holds a TCP session (a tablet), so its address is no forgery. */
export interface ConnectedClient extends BridgeClient {
  session: boolean;
}

/** What the directory uses of the MAC lookups (MacResolver is one). */
export type IdentityResolver = Pick<MacResolver, "tryLookup" | "tryHeldLookup" | "running" | "lastFound" | "stats">;

/** What the directory needs of the bridge that owns it. */
export interface IdentityHost {
  /** The device profiles in force. */
  profiles(): readonly BridgeProfile[];
  /** The clients connected now, OSC and native. */
  connected(): ConnectedClient[];
  /** Who is at `address` is not who was answered: the routes of its clients are to be judged again. */
  identityChanged(address: string): void;
}

/**
 * One client's identity as known: `since` is when it was first seen (the hold counts from there),
 * `macFoundAt` when ARP last found its MAC (a MAC kept from an earlier answer lasts PROFILE_MAC_TTL_MS
 * from then, see liveIdentity). Its times are on the identity clock (see clock).
 */
interface IdentityEntry {
  identity: ClientIdentity | null;
  /** NEVER: not answered yet. */
  at: number;
  looking: boolean;
  since: number;
  /** NEVER: never. */
  macFoundAt: number;
  /** The MAC it was answered until that aged out (see identify), while it is looked up again. */
  lostMac?: string | undefined;
}

/** While a needed MAC is unknown, the ARP table is asked again this often (it is a minute otherwise). */
const MAC_RETRY_MS = 1000;
/** ARP lookups that must all come back empty before the status warns that MACs cannot be read here. */
const MAC_LOOKUPS_BEFORE_WARNING = 3;
const IDENTITY_REFRESH_MS = 60_000;
/**
 * How long a profile's MAC stays pinned to the IP ARP last found it at (see profileMacAt), and how
 * long a client's MAC is kept once ARP no longer finds it there (see liveIdentity).
 */
const PROFILE_MAC_TTL_MS = 5 * 60_000;
/** "Never" on the identity clock (its 0 is the process's start, not long ago). */
const NEVER = Number.NEGATIVE_INFINITY;

/** A MAC kept from an earlier answer that ARP has not found there for PROFILE_MAC_TTL_MS. */
function macAged(entry: IdentityEntry | undefined, now: number): boolean {
  return entry?.identity?.mac != null && now - entry.macFoundAt > PROFILE_MAC_TTL_MS;
}

/**
 * An entry's identity, none (not answered) once its MAC has aged (see macAged): never "no MAC",
 * which only ARP answering none means.
 */
function liveIdentity(entry: IdentityEntry | undefined, now: number): ClientIdentity | null {
  return macAged(entry, now) ? null : (entry?.identity ?? null);
}

function identityKey(client: BridgeClient): string {
  return `${client.address}|${client.userAgent ?? ""}`;
}

/**
 * Who the bridge's clients are: IP, model (from the user agent) and MAC (from the ARP table), which is
 * what the device profiles recognise them by. It remembers what it found, for how long, and which MACs
 * the profiles name it has lost sight of; where a client goes then is
 * the bridge's to decide.
 */
export class BridgeIdentityDirectory {
  /** Looks up again the clients whose MAC a profile needs and is not known (see updateRecheck). */
  private macRecheck: NodeJS.Timeout | null = null;
  /**
   * Identities by "ip|user agent", looked up once (MAC from ARP) and refreshed after a minute (see identify). Capped
   * (least recently used dropped): the user agent is client-supplied, so IDENTITIES_PER_ADDRESS per IP, and
   * IDENTITY_CACHE_LIMIT IPs: a flood of user agents churns its own IP's entries, never another's. One
   * pushed out meanwhile is answered from what ARP found at its IP lately (see lastFoundIdentity).
   */
  private readonly entries = new GroupedLruMap<string, IdentityEntry>(IDENTITY_CACHE_LIMIT, IDENTITIES_PER_ADDRESS, (key) => key.slice(0, key.indexOf("|")));
  /**
   * The IP each MAC a profile names was last seen at (from ARP): what isKnown reads, so a device a profile names by MAC stays known however many user agents churn `entries`. Only
   * profiles' MACs are kept (see profilesChanged): bounded by the profiles. Forgotten
   * PROFILE_MAC_TTL_MS after ARP last found it there: an IP reused by another device is not known for good.
   */
  private readonly profileMacAt = new Map<string, { ip: string; at: number }>();
  /**
   * Profiles' MACs a client at an IP was answered until they aged, which ARP then no longer found
   * there: that client is served as unknown (no MAC), which the status warns about (see warnings)
   * until ARP finds it again or PROFILE_MAC_TTL_MS after it last did not. Bounded by the profiles.
   */
  private readonly lostProfileMacs = new Map<string, { ip: string; at: number }>();

  /** `now`: the clock every age here is on (identityClock; a test's own). */
  constructor(
    private readonly host: IdentityHost,
    private readonly now: () => number = identityClock,
    private readonly macResolver: IdentityResolver = new MacResolver(),
  ) {}

  /** Whether some profile recognises its device by MAC (its address then has to be looked up). */
  needsMac(): boolean {
    return this.host.profiles().some((p) => p.match.mac);
  }

  /**
   * The client's identity. Its MAC is looked up (ARP) the first time it is seen, profiles or not, so
   * the Bridge tab can show it and a profile can be keyed on it, then refreshed every minute — every
   * second while a profile needs it and it is not known. A MAC once known is kept when a refresh
   * finds nothing (an ARP entry ages out while the device is idle), for PROFILE_MAC_TTL_MS after ARP
   * last found it (see liveIdentity); another MAC replaces it at once, and unpins any other MAC there.
   * Returns null (being identified) only while a profile needs the MAC and no lookup has answered
   * since the client was first seen or since its MAC aged (a lookup not started yet, past the
   * resolver's caps, is asked again at the client's next datagram or retry); `{ mac: null }` only
   * once ARP answered none. While ARP keeps answering none where a profile's MAC was, the status
   * warns of it (see lostProfileMacs). A change from what was answered re-checks the routes of the
   * clients at that address only.
   * `lane`: "reserved" for a client that is no forgery (a tablet holding a TCP session), which may
   * use the lookups kept in reserve (see MacResolver.tryLookup), as an IP a profile names always may.
   */
  identify(client: BridgeClient, lane: "normal" | "reserved" = "normal"): ClientIdentity | null {
    const model = parseDeviceModel(client.userAgent);
    const key = identityKey(client);
    let entry = this.entries.get(key);
    // Its MAC aged (a device quiet for minutes, nothing looked it up): it is identified again, held
    // from now and looked up at once; until ARP answers it is answered nothing (a profile keyed on
    // MAC: identifying), never "no MAC" (judged by the global safes, or refused for good).
    if (entry && macAged(entry, this.now())) {
      entry = { identity: null, at: NEVER, looking: entry.looking, since: this.now(), macFoundAt: NEVER, lostMac: entry.identity?.mac ?? undefined };
      this.entries.set(key, entry);
    }
    const needsMac = this.needsMac();
    const live = liveIdentity(entry, this.now());
    const refreshMs = needsMac && live && live.mac === null ? MAC_RETRY_MS : IDENTITY_REFRESH_MS;
    // What this call answers if it knows nothing of its own: what ARP found at the address lately
    // (within its cache's minute: the device found then is likely the one still there).
    const fallback = this.lastFoundIdentity(client.address, model, MAC_CACHE_MS);
    const due = (!entry || this.now() - entry.at > refreshMs) && !entry?.looking;
    const lookup = due ? this.macResolver.tryLookup(client.address, lane === "reserved" || this.profileIps().has(client.address)) : null;
    // Refused (the resolver's caps): first seen now all the same, so the hold counts from here.
    if (due && lookup === null && !entry) {
      this.entries.set(key, { identity: null, at: NEVER, looking: false, since: this.now(), macFoundAt: NEVER });
    }
    if (lookup !== null) {
      const since = entry?.since ?? this.now();
      this.entries.set(key, { identity: entry?.identity ?? null, at: entry?.at ?? NEVER, looking: true, since, macFoundAt: entry?.macFoundAt ?? NEVER, lostMac: entry?.lostMac });
      void lookup.then((found) => {
        const current = this.entries.get(key);
        const previous = liveIdentity(current, this.now());
        const mac = found ?? previous?.mac ?? null;
        const macFoundAt = found !== null ? this.now() : (current?.macFoundAt ?? NEVER);
        // The MAC ARP no longer finds there: kept while it answers none (each answer renews the
        // warning below), also one that aged while this lookup ran.
        const lostMac = found !== null ? undefined : (current?.lostMac ?? (macAged(current, this.now()) ? (current?.identity?.mac ?? undefined) : undefined));
        this.entries.set(key, { identity: { ip: client.address, mac, model }, at: this.now(), looking: false, since, macFoundAt, lostMac });
        // Seen there only when ARP found it now (not a MAC kept from an earlier answer): only the MAC
        // found stays pinned to that IP (another one found there: DHCP gave it to another device).
        if (found !== null) {
          for (const [pinned, pin] of this.profileMacAt) {
            if (pin.ip === client.address) {
              this.profileMacAt.delete(pinned);
            }
          }
          if (this.profileMacs().has(found)) {
            this.profileMacAt.set(found, { ip: client.address, at: this.now() });
          }
          for (const [lost, seen] of this.lostProfileMacs) {
            if (lost === found || seen.ip === client.address) {
              this.lostProfileMacs.delete(lost);
            }
          }
        } else if (lostMac && this.profileMacs().has(lostMac)) {
          // A profile's MAC ARP no longer finds there: what is at that IP is served as unknown, said in the status.
          this.lostProfileMacs.set(lostMac, { ip: client.address, at: this.now() });
        }
        // What identify() answered meanwhile: being identified while a profile needs the MAC, else no MAC.
        const answered = previous ?? fallback ?? (needsMac ? null : { mac: null, model });
        if (!answered || answered.mac !== mac || answered.model !== model) {
          this.host.identityChanged(client.address);
        }
      });
    }
    const known = liveIdentity(this.entries.get(key), this.now()) ?? fallback;
    if (known) {
      return known;
    }
    return needsMac ? null : { ip: client.address, mac: null, model };
  }

  /** How long ago `client` was first seen, in ms (0 when it was not): how long its route has been held for its identity. */
  heldFor(client: BridgeClient): number {
    const now = this.now();
    return now - (this.entries.get(identityKey(client))?.since ?? now);
  }

  /**
   * What ARP found at `ip` within `maxAgeMs`, for a client whose own entry is gone or not answered
   * yet: null if nothing. Routing reads it for MAC_CACHE_MS (a minute on, the IP may be another
   * device's: it is looked up again instead); isKnown as long as a pin lasts (PROFILE_MAC_TTL_MS).
   */
  private lastFoundIdentity(ip: string, model: string | null, maxAgeMs: number): ClientIdentity | null {
    const mac = this.macResolver.lastFound(ip, maxAgeMs);
    return mac === null ? null : { ip, mac, model };
  }

  /**
   * The client's identity as known, nothing looked up: its own entry, else what ARP found at its IP
   * as long as a pin lasts (see lastFoundIdentity).
   */
  cached(client: BridgeClient): ClientIdentity | null {
    return liveIdentity(this.entries.get(identityKey(client)), this.now()) ?? this.lastFoundIdentity(client.address, parseDeviceModel(client.userAgent), PROFILE_MAC_TTL_MS);
  }

  /** The profiles changed: what is kept of a MAC no profile names any more is dropped. */
  profilesChanged(): void {
    const macs = this.profileMacs();
    for (const mac of [...this.profileMacAt.keys()]) {
      if (!macs.has(mac)) {
        this.profileMacAt.delete(mac);
      }
    }
    for (const mac of [...this.lostProfileMacs.keys()]) {
      if (!macs.has(mac)) {
        this.lostProfileMacs.delete(mac);
      }
    }
  }

  /**
   * While the bridge is on (`enabled`) and a profile keys on MAC, the connected clients whose MAC is
   * not known yet are looked up again every MAC_RETRY_MS, whether or not they send anything: an OSC app that
   * was refused (MAC unknown) and then stays quiet is served as soon as its MAC shows up in the ARP
   * table, not at its next message. Those whose MAC is known are looked up again every minute (see
   * identify), so a profile's MAC stays pinned for a connected device ARP still finds, idle or not.
   * Nothing is sent to the device to make it appear.
   */
  updateRecheck(enabled: boolean): void {
    const wanted = enabled && this.needsMac();
    if (!wanted) {
      this.stopRecheck();
      return;
    }
    if (this.macRecheck) {
      return;
    }
    this.macRecheck = setInterval(() => this.recheckUnknownMacs(), MAC_RETRY_MS);
    this.macRecheck.unref?.();
  }

  /** The bridge closing: nothing is looked up again on its own. */
  stopRecheck(): void {
    if (this.macRecheck) {
      clearInterval(this.macRecheck);
    }
    this.macRecheck = null;
  }

  private recheckUnknownMacs(): void {
    const clients = this.host.connected();
    // The longest unanswered first (never answered, or refused by the lookup caps, first of all): the
    // caps let a few lookups run at once, and every client gets its turn, not the first few listed.
    const lastAnswered = (client: BridgeClient) => this.entries.get(identityKey(client))?.at ?? NEVER;
    // Compared, not subtracted: NEVER - NEVER is NaN, which no sort reads as "equal".
    const order = clients.map((client) => ({ client, at: lastAnswered(client) })).sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
    // identify() asks ARP again once the last answer is older than MAC_RETRY_MS (a minute for a MAC
    // known: a device still connected, idle maybe, keeps its profile's MAC pinned there while ARP
    // finds it). A tablet holding a TCP session is no forgery: it may use the lookups kept in reserve.
    for (const { client } of order) {
      this.identify(client, client.session ? "reserved" : "normal");
    }
  }

  /**
   * See BridgeStatus.warnings: MAC lookups that never find anything while a profile needs one, and
   * profiles' MACs ARP no longer finds where a client was known by them (see lostProfileMacs).
   */
  warnings(): string[] {
    if (!this.needsMac()) {
      return [];
    }
    const lost: string[] = [];
    for (const [mac, seen] of this.lostProfileMacs) {
      if (this.now() - seen.at > PROFILE_MAC_TTL_MS) {
        this.lostProfileMacs.delete(mac);
        continue;
      }
      const names = this.host.profiles().filter((p) => normalizeMac(p.match.mac) === mac).map((p) => `"${p.name}"`);
      lost.push(
        `profile ${names.join(", ")}'s MAC ${mac} is no longer in this server's ARP table at ${seen.ip} (not found for over ${PROFILE_MAC_TTL_MS / 60_000} minutes): ` +
          "a device there is served as unknown (no MAC) until ARP finds it again",
      );
    }
    const { lookups, found } = this.macResolver.stats;
    if (lookups < MAC_LOOKUPS_BEFORE_WARNING || found > 0) {
      return lost;
    }
    return [
      ...lost,
      `a profile is keyed on MAC address, but none of this server's ${lookups} ARP lookups found one: the devices may be on another subnet, behind NAT, ` +
        "or this server cannot read its ARP table (/proc/net/arp, or the arp tool). Devices those profiles route to another console are refused; key them on IP instead.",
    ];
  }

  /**
   * A device some profile names by IP or MAC, from what is known of it (nothing is looked up): when a
   * transport's client cap is reached, its connection is never closed for an unknown one. A model
   * alone does not count: any client can send one. Nor does an IP a profile names with a MAC while that
   * MAC is not found there: a forger at an absent device's IP is not taken for it.
   */
  isKnown(client: BridgeClient): boolean {
    const naming = this.host.profiles().filter((p) => p.match.ip || p.match.mac);
    if (naming.length === 0) {
      return false;
    }
    const cached = this.cached(client);
    const model = cached?.model ?? parseDeviceModel(client.userAgent);
    const identities = [cached ?? { ip: client.address, mac: null, model }];
    // A profile's MAC last seen at this IP, whatever the cache still holds of this user agent.
    for (const [mac, seen] of this.profileMacAt) {
      if (this.now() - seen.at > PROFILE_MAC_TTL_MS) {
        this.profileMacAt.delete(mac);
      } else if (seen.ip === client.address) {
        identities.push({ ip: client.address, mac, model });
      }
    }
    return identities.some((identity) => naming.some((profile) => matchProfile([profile], identity) !== null));
  }

  /**
   * For the OSC listener at its global cap: a newcomer whose MAC a profile may name, not known yet, is
   * answered from the last read of the whole neighbour table, or the next (see MacResolver.tryHeldLookup:
   * one read answers every newcomer waiting, reads start 200 ms apart, so a flood of forged ones neither
   * runs `arp` without end nor keeps a real one waiting); an IP a profile names is looked up in the reserved
   * lane. This resolves once that answered (a MAC found is kept, so isKnown reads it); null when
   * there is nothing to wait for (no profile keys on MAC, or no lookup is due or could start).
   */
  whenIdentified(client: BridgeClient): Promise<void> | null {
    if (!this.needsMac()) {
      return null;
    }
    if (this.profileIps().has(client.address)) {
      this.identify(client, "reserved");
      // Once it settles, the resolver holds the answer: cached reads it (see lastFoundIdentity).
      return this.macResolver.running(client.address)?.then(() => undefined) ?? null;
    }
    return this.macResolver.tryHeldLookup(client.address)?.then(() => undefined) ?? null;
  }

  /** The IPs the profiles name: their lookups may use those kept in reserve. */
  private profileIps(): Set<string> {
    return new Set(this.host.profiles().flatMap((profile) => (profile.match.ip ? [profile.match.ip] : [])));
  }

  /** The MACs the profiles name, normalised as ARP's are. */
  private profileMacs(): Set<string> {
    const macs = new Set<string>();
    for (const profile of this.host.profiles()) {
      const mac = normalizeMac(profile.match.mac);
      if (mac) {
        macs.add(mac);
      }
    }
    return macs;
  }
}
