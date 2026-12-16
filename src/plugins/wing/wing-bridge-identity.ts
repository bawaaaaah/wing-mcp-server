// Who a bridged client is, so a device profile can give it its own rights: its IP, its MAC address
// (from this server's ARP table — only for devices on the same network segment) and, for WING-Q,
// its model, which the app's WebView sends in its User-Agent ("... Android 16; SM-X700 Build/...").

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { BridgeProfile } from "./wing-config.js";

export interface ClientIdentity {
  ip: string;
  mac: string | null;
  model: string | null;
}

/**
 * The longest user agent kept from a client (WING-Q's is about 150 characters): what a client sends
 * is read on every routing decision, so it must not be able to make that slow.
 */
export const MAX_USER_AGENT_LENGTH = 256;

/** `userAgent` cut to MAX_USER_AGENT_LENGTH; undefined stays undefined. */
export function truncateUserAgent(userAgent: string | undefined): string | undefined {
  return userAgent === undefined ? undefined : userAgent.slice(0, MAX_USER_AGENT_LENGTH);
}

/**
 * The model in an Android user agent: after a ";", words (runs of anything but spaces, ";" and
 * parentheses) separated by spaces, then " Build/". Words and the spaces between them never overlap,
 * so a long run of spaces costs linear time (an earlier `[^;()]+?\s+` was cubic on one).
 */
const ANDROID_MODEL = /;\s*([^;()\s]+(?:\s+[^;()\s]+)*?)\s+Build\//;

/** "SM-X700" from an Android WebView user agent; "iPad"/"iPhone" from an Apple one; else null. */
export function parseDeviceModel(userAgent: string | undefined): string | null {
  if (!userAgent) {
    return null;
  }
  const android = ANDROID_MODEL.exec(userAgent);
  if (android) {
    return android[1].trim();
  }
  const apple = /\((iPad|iPhone|iPod)\b/.exec(userAgent);
  return apple ? apple[1] : null;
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

/** The MAC address in one line of `arp -n <ip>` output (macOS and Linux formats), or null. */
export function parseArpOutput(output: string): string | null {
  for (const match of output.matchAll(/\b([0-9a-f]{1,2}(?:[:-][0-9a-f]{1,2}){5})\b/gi)) {
    const mac = normalizeMac(match[1]);
    // "(incomplete)" entries and broadcast addresses are not a device.
    if (mac && mac !== "ff:ff:ff:ff:ff:ff" && mac !== "00:00:00:00:00:00") {
      return mac;
    }
  }
  return null;
}

export type ArpLookup = (ip: string) => Promise<string>;

/**
 * The line of a Linux `/proc/net/arp` table naming `ip` (columns: IP address, HW type, Flags, HW
 * address, Mask, Device), or "" when it is not there. An incomplete entry lists 00:00:00:00:00:00,
 * which parseArpOutput does not take for a device.
 */
export function procNetArpLine(table: string, ip: string): string {
  for (const line of table.split("\n").slice(1)) {
    if (line.trim().split(/\s+/)[0] === ip) {
      return line;
    }
  }
  return "";
}

/** Runs `arp` with `args`, answering its output ("" when it fails or there is no `arp`). */
export type RunArp = (args: string[]) => Promise<string>;

/**
 * Where `arp` is: `%SystemRoot%\System32\ARP.EXE` on Windows, else the first of /usr/sbin/arp,
 * /sbin/arp, /usr/bin/arp that exists; null when none does. Never looked up on PATH (a directory
 * earlier on it must not choose what the bridge runs).
 */
export function arpCommand(platform: NodeJS.Platform = process.platform, exists: (file: string) => boolean = existsSync, env: NodeJS.ProcessEnv = process.env): string | null {
  // An empty SystemRoot is unset: never a path relative to the working directory.
  if (platform === "win32") {
    return path.win32.join(env.SystemRoot || "C:\\Windows", "System32", "ARP.EXE");
  }
  return ["/usr/sbin/arp", "/sbin/arp", "/usr/bin/arp"].find((file) => exists(file)) ?? null;
}

/** How long "no `arp` there" is remembered before looking for it again. */
const ARP_COMMAND_RECHECK_MS = 60_000;

/**
 * `arp` run from arpCommand, with a 2 s timeout and no console window on Windows. Where it is is
 * looked up once; that there is none, at most once a minute (each lookup checks the file system).
 */
export function runSystemArp(platform: NodeJS.Platform, find: () => string | null = () => arpCommand(platform), now: () => number = () => performance.now()): RunArp {
  let command: string | null | undefined;
  let missingSince = 0;
  return (args) =>
    new Promise((resolve) => {
      if (command === undefined || (command === null && now() - missingSince >= ARP_COMMAND_RECHECK_MS)) {
        command = find();
        missingSince = now();
      }
      if (command === null) {
        resolve("");
        return;
      }
      execFile(command, args, { timeout: 2000, windowsHide: true }, (_err, stdout) => resolve(String(stdout ?? "")));
    });
}

/**
 * The system's ARP lookup: on Linux the kernel's table is read from `/proc/net/arp` (no process
 * started, cheap enough for the once-a-second retry while a MAC is awaited); `arp -n <ip>` (`arp -a
 * <ip>` on Windows) only where that file cannot be read (another OS, a sandbox hiding /proc).
 */
export function systemArpLookup(deps: { platform?: NodeJS.Platform; readTable?: () => Promise<string>; exec?: ArpLookup; run?: RunArp } = {}): ArpLookup {
  const platform = deps.platform ?? process.platform;
  const readTable = deps.readTable ?? (() => readFile("/proc/net/arp", "utf8"));
  const run = deps.run ?? runSystemArp(platform);
  const exec = deps.exec ?? ((ip: string) => run(platform === "win32" ? ["-a", ip] : ["-n", ip]));
  return async (ip) => {
    if (platform === "linux") {
      let table: string | null = null;
      try {
        table = await readTable();
      } catch {
        table = null;
      }
      if (table !== null) {
        return procNetArpLine(table, ip);
      }
    }
    return exec(ip);
  };
}

/**
 * Answers, for each of `ips`, the MAC the neighbour table holds for it (null for none), from one
 * read of the whole table; it may answer for other addresses the table holds too (the system's
 * does: every one), which answer later newcomers without another read.
 */
export type ArpTableLookup = (ips: readonly string[]) => Promise<ReadonlyMap<string, string | null>>;

/**
 * Each IP a neighbour table lists, with its MAC: Linux's `/proc/net/arp` and Windows `arp -a` (the
 * line starts with it: `10.0.0.5 0x1 0x2 aa:bb:..`, `  10.0.0.5  aa-bb-..`), BSD and macOS `arp -an`
 * (in parentheses after the name: `? (10.0.0.5) at aa:bb:..`). Lines with no IP where their format
 * puts it, or no device MAC (a header, an incomplete entry), are left out.
 */
export function parseArpTable(table: string): Map<string, string> {
  const macs = new Map<string, string>();
  for (const line of table.split("\n")) {
    const ip = /^\s*(\d{1,3}(?:\.\d{1,3}){3})\s/.exec(line)?.[1] ?? /^\S+ \((\d{1,3}(?:\.\d{1,3}){3})\) at /.exec(line)?.[1];
    const mac = parseArpOutput(line);
    if (ip && mac && !macs.has(ip)) {
      macs.set(ip, mac);
    }
  }
  return macs;
}

/**
 * The system's neighbour table, read whole: `/proc/net/arp` on Linux (no process started), else one
 * `arp -an` (`arp -a` on Windows), with a 2 s timeout. Answers every address the table holds a MAC
 * for, and null for each of `ips` it does not.
 */
export function systemArpTable(deps: { platform?: NodeJS.Platform; readTable?: () => Promise<string>; exec?: RunArp } = {}): ArpTableLookup {
  const platform = deps.platform ?? process.platform;
  const readTable = deps.readTable ?? (() => readFile("/proc/net/arp", "utf8"));
  const exec = deps.exec ?? runSystemArp(platform);
  const read = async (): Promise<string> => {
    if (platform === "linux") {
      try {
        return await readTable();
      } catch {
        // Not readable (a sandbox hiding /proc): `arp` below.
      }
    }
    return exec(platform === "win32" ? ["-a"] : ["-an"]);
  };
  return async (ips) => {
    const macs: Map<string, string | null> = parseArpTable(await read());
    for (const ip of ips) {
      if (!macs.has(ip)) {
        macs.set(ip, null);
      }
    }
    return macs;
  };
}

/** A table lookup made of per-address lookups, one after the other: for an ArpLookup given alone (tests). */
function eachAddress(arp: ArpLookup): ArpTableLookup {
  return async (ips) => {
    const macs = new Map<string, string | null>();
    for (const ip of ips) {
      macs.set(ip, parseArpOutput(await arp(ip).catch(() => "")));
    }
    return macs;
  };
}

/** How long a MAC ARP found is answered again without looking it up: also how long a client is routed by it. */
export const MAC_CACHE_MS = 60_000;
/** "Not in the ARP table" is kept only briefly: the entry usually appears as soon as the device talks. */
const NO_MAC_CACHE_MS = 1_000;
/** ARP lookups tryLookup lets run at once. */
export const MAX_CONCURRENT_ARP_LOOKUPS = 4;
/** Lookups tryLookup lets run on top of those for a reserved address (a tablet holding a TCP session, an IP a profile names). */
export const RESERVED_ARP_LOOKUPS = 2;
/** Lookups of addresses the cache does not hold that tryLookup starts per second, all addresses together. */
export const NEW_ADDRESS_LOOKUPS_PER_SECOND = 10;
/**
 * Reads of the whole neighbour table for held newcomers start at least this long apart (5 a second,
 * evenly), one at a time; each answers every address waiting, and its MACs answer newcomers at once
 * for TABLE_SNAPSHOT_MS.
 */
export const TABLE_READ_INTERVAL_MS = 200;
/** A table read not answered within this is given up: the addresses it was for are answered none. */
export const TABLE_READ_TIMEOUT_MS = 2500;
/** How long the last table read's MACs answer a newcomer without a read: until the next read is due and done. */
const TABLE_SNAPSHOT_MS = 2 * TABLE_READ_INTERVAL_MS;
/** Addresses waiting for the next table read at most: past it, null (each one costs a map entry until then). */
export const MAX_HELD_WAITING = 1024;
/** Entries kept per identity cache: far more than a stage's devices, small enough that a flood of clients can't grow it. */
export const IDENTITY_CACHE_LIMIT = 256;
/** User agents whose identity is kept per address: a device runs one or two apps, a flood churns only its own address. */
export const IDENTITIES_PER_ADDRESS = 8;

/**
 * Which of `candidates` (connections at a cap) makes room for a newcomer from `address`: one from the
 * address holding the most of them, the newcomer counted with its own address, and the least recently
 * active there; only from an address holding more than the newcomer's would, or from the newcomer's
 * own. A crowd from a few addresses thus pays for itself, and at a tie (every address holding as many
 * as the newcomer's, one each say) nobody is let go: the newcomer is refused, so a crowd from many
 * addresses locks newcomers out but never pushes a connected device out. `eligible`: which candidates
 * may go at all. `breakTies` (a profiled newcomer, eligible being the unprofiled): the most crowded
 * address pays whatever it holds, a tie included. Null: none may.
 */
export function crowdVictim<T>(
  candidates: Iterable<T>,
  address: string,
  of: { address: (c: T) => string; lastActive: (c: T) => number; eligible?: (c: T) => boolean; breakTies?: boolean },
): T | null {
  const list = [...candidates];
  const counts = new Map<string, number>();
  for (const c of list) {
    counts.set(of.address(c), (counts.get(of.address(c)) ?? 0) + 1);
  }
  const own = (counts.get(address) ?? 0) + 1;
  counts.set(address, own);
  let victim: T | null = null;
  let victimCount = 0;
  for (const c of list) {
    if (of.eligible && !of.eligible(c)) {
      continue;
    }
    const n = counts.get(of.address(c)) ?? 0;
    if (!of.breakTies && (n < own || (n === own && of.address(c) !== address))) {
      continue;
    }
    if (victim === null || n > victimCount || (n === victimCount && of.lastActive(c) < of.lastActive(victim))) {
      victim = c;
      victimCount = n;
    }
  }
  return victim;
}

/**
 * A Map holding at most `limit` entries: setting one more drops the least recently used (read or
 * set). For caches keyed by what clients send (IP, user agent), which must not grow without end.
 */
export class LruMap<K, V> {
  private readonly map = new Map<K, V>();

  constructor(readonly limit: number) {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new RangeError(`LruMap limit must be a positive integer, got ${limit}`);
    }
  }

  get size(): number {
    return this.map.size;
  }

  has(key: K): boolean {
    return this.map.has(key);
  }

  /** The value without making it the most recent. */
  peek(key: K): V | undefined {
    return this.map.get(key);
  }

  values(): IterableIterator<V> {
    return this.map.values();
  }

  get(key: K): V | undefined {
    if (!this.map.has(key)) {
      return undefined;
    }
    const value = this.map.get(key) as V;
    // Map keeps insertion order: re-inserting makes it the most recent.
    this.map.delete(key);
    this.map.set(key, value);
    return value;
  }

  set(key: K, value: V): this {
    this.map.delete(key);
    this.map.set(key, value);
    while (this.map.size > this.limit) {
      const oldest = this.map.keys().next();
      if (oldest.done) {
        break;
      }
      this.map.delete(oldest.value);
    }
    return this;
  }

  delete(key: K): boolean {
    return this.map.delete(key);
  }

  clear(): void {
    this.map.clear();
  }
}

/**
 * An LruMap of LruMaps: at most `groupLimit` groups (the least recently used dropped whole), each
 * holding at most `perGroupLimit` entries. For caches keyed by what one client sends (a user agent
 * per address), so many keys from one group churn that group alone, never another's entries.
 */
export class GroupedLruMap<K, V> {
  private readonly groups: LruMap<string, LruMap<K, V>>;

  constructor(
    groupLimit: number,
    readonly perGroupLimit: number,
    private readonly groupOf: (key: K) => string,
  ) {
    this.groups = new LruMap(groupLimit);
    if (!Number.isInteger(perGroupLimit) || perGroupLimit < 1) {
      throw new RangeError(`GroupedLruMap perGroupLimit must be a positive integer, got ${perGroupLimit}`);
    }
  }

  get size(): number {
    let n = 0;
    for (const group of this.groups.values()) {
      n += group.size;
    }
    return n;
  }

  has(key: K): boolean {
    return this.groups.peek(this.groupOf(key))?.has(key) ?? false;
  }

  get(key: K): V | undefined {
    const group = this.groups.get(this.groupOf(key));
    return group?.get(key);
  }

  set(key: K, value: V): this {
    const name = this.groupOf(key);
    const group = this.groups.get(name) ?? new LruMap<K, V>(this.perGroupLimit);
    group.set(key, value);
    this.groups.set(name, group);
    return this;
  }

  delete(key: K): boolean {
    const name = this.groupOf(key);
    const group = this.groups.peek(name);
    if (!group?.delete(key)) {
      return false;
    }
    if (group.size === 0) {
      this.groups.delete(name);
    }
    return true;
  }

  clear(): void {
    this.groups.clear();
  }
}

/** The monotonic clock (performance.now()): what paces table reads and counts the budget for new addresses. */
const monotonic = (): number => performance.now();
/** Monotonic time clock() has counted, its last monotonic and the wall clock's first reading, the wall clock's lead counted and its lowest since (see clock). */
let ageClockRan = 0;
let ageClockMonotonic = monotonic();
const ageClockWallStart = Date.now();
let ageClockLeadBase = 0;
let ageClockLeadCounted = 0;
/**
 * The clock every identity age is on (the resolver's, WingBridge's): the monotonic clock's time, plus
 * how far the wall clock ran ahead of it, counted once that lead grew over a second past its lowest
 * (a suspend, which performance.now() does not count; a step ahead). So a wall clock set back (NTP)
 * never makes a MAC, a snapshot, a "none found" or a pin seen before look young, and an age is never
 * less than the monotonic clock's, nor more than a second less than the wall clock's while that one
 * is not set back: a device found before a suspend is looked up again, not kept pinned to an address
 * DHCP may have given away. It never runs back, and a reading that is not a number (NaN) is skipped.
 * Corners: a suspend while the wall clock is set back counts only what is left of the lead (a 10-minute
 * suspend and a 1-hour step back: none of it, as with the monotonic clock alone); a step back then
 * forward again (-1 h, +1 h) counts the hour it did not pass (a phantom hour: ages longer, a MAC looked
 * up again sooner). "Never" is Number.NEGATIVE_INFINITY on it.
 */
export function clock(): number {
  const now = monotonic();
  if (Number.isFinite(now)) {
    if (now > ageClockMonotonic) {
      ageClockRan += now - ageClockMonotonic;
    }
    ageClockMonotonic = now;
  }
  const wall = Date.now();
  if (Number.isFinite(wall)) {
    // How far the wall clock ran ahead of the monotonic one since the start.
    const lead = wall - ageClockWallStart - ageClockRan;
    if (lead < ageClockLeadBase) {
      ageClockLeadBase = lead;
    } else if (lead - ageClockLeadBase > 1000) {
      ageClockLeadCounted += lead - ageClockLeadBase;
      ageClockLeadBase = lead;
    }
  }
  return ageClockRan + ageClockLeadCounted;
}

/** Whether `at` is no more than `ms` before `now` (clock()'s, or the monotonic clock's for both); never when it is ahead. */
function within(at: number, ms: number, now = clock()): boolean {
  const age = now - at;
  return age >= 0 && age < ms;
}

/** A cached answer still good: a MAC for a minute, "none found" for a second. */
function fresh(cached: { mac: string | null; at: number }): boolean {
  return within(cached.at, cached.mac ? MAC_CACHE_MS : NO_MAC_CACHE_MS);
}

/** Looks MAC addresses up in the ARP table, with a short cache. Never throws: unknown is null. */
export class MacResolver {
  /** The last answer per IP, and the last MAC found there (kept when a later lookup finds none). */
  private readonly cache: LruMap<string, { mac: string | null; at: number; found: { mac: string; at: number } | null }>;
  /** Lookups running, by IP; each is removed when it settles (arp runs with a 2 s timeout). */
  private readonly inFlight = new Map<string, Promise<string | null>>();
  /** ARP lookups made (not answered from the cache), and how many of them found a MAC. */
  readonly stats = { lookups: 0, found: 0 };
  /** When tryLookup last started lookups of addresses the cache did not hold (the last second's, monotonic). */
  private newAddressLookups: number[] = [];
  /** Addresses tryHeldLookup has waiting for the next table read, and when the last read started. */
  private readonly heldWaiting = new Map<string, { answer: Promise<string | null>; settle: (mac: string | null) => void }>();
  /** The addresses the table read running is for, and their answers: asked again meanwhile, they wait for it. */
  private readonly beingRead = new Map<string, Promise<string | null>>();
  /** On the monotonic clock, as the budget for new addresses (every age is on clock()). */
  private lastReadAt = Number.NEGATIVE_INFINITY;
  /** The MACs the last table read found, and when it answered (see TABLE_SNAPSHOT_MS). */
  private snapshot: { macs: ReadonlyMap<string, string | null>; at: number } | null = null;
  /** Held newcomers the last reads found no MAC for, and when: answered none again for NO_MAC_CACHE_MS, apart from the shared cache. */
  private readonly heldNone = new LruMap<string, number>(MAX_HELD_WAITING);
  private readingTable = false;
  private tableTimer: NodeJS.Timeout | null = null;
  private readonly arp: ArpLookup;
  private readonly table: ArpTableLookup;

  /** `table`: how the neighbour table is read whole; by default the system's, or `arp` per address when only that is given. */
  constructor(arp?: ArpLookup, cacheLimit = IDENTITY_CACHE_LIMIT, table?: ArpTableLookup) {
    this.arp = arp ?? systemArpLookup();
    this.table = table ?? (arp ? eachAddress(arp) : systemArpTable());
    this.cache = new LruMap(cacheLimit);
  }

  /** IPs cached (tests). */
  get cacheSize(): number {
    return this.cache.size;
  }

  /** The lookup of `ip` running, if any (it settles once that `arp` answered). Starts nothing. */
  running(ip: string): Promise<string | null> | null {
    return this.inFlight.get(ip) ?? null;
  }

  /** The MAC last found at `ip` if no more than `maxAgeMs` ago, else null. Looks nothing up. */
  lastFound(ip: string, maxAgeMs: number): string | null {
    const found = this.cache.peek(ip)?.found;
    return found && within(found.at, maxAgeMs + 1) ? found.mac : null;
  }

  /**
   * lookup(), unless it would start an ARP lookup past the caps: MAX_CONCURRENT_ARP_LOOKUPS running,
   * or NEW_ADDRESS_LOOKUPS_PER_SECOND started for addresses the cache does not hold (each datagram
   * from a forged address would cost one). Null then: nothing was looked up, ask again later. One
   * address is looked up once a second at most anyway (cache and lookups running, see lookup()).
   * `reserved`: an address that is no forgery (a TCP session) or that a profile names, which a crowd of
   * others must not lock out: RESERVED_ARP_LOOKUPS more may run for such ones, and the per-second
   * budget for new addresses does not apply.
   */
  tryLookup(ip: string, reserved = false): Promise<string | null> | null {
    const cached = this.cache.get(ip);
    if (cached && fresh(cached)) {
      return this.lookup(ip);
    }
    const running = this.inFlight.get(ip);
    if (running) {
      return running;
    }
    if (this.inFlight.size >= MAX_CONCURRENT_ARP_LOOKUPS + (reserved ? RESERVED_ARP_LOOKUPS : 0)) {
      return null;
    }
    if (!cached && !reserved) {
      const now = monotonic();
      this.newAddressLookups = this.newAddressLookups.filter((at) => within(at, 1000, now));
      if (this.newAddressLookups.length >= NEW_ADDRESS_LOOKUPS_PER_SECOND) {
        return null;
      }
      this.newAddressLookups.push(now);
    }
    return this.lookup(ip);
  }

  /**
   * For a newcomer held while its address is identified at a full house (see WingBridgeOsc's
   * identify): its MAC, at once when the last read of the whole neighbour table (at most
   * TABLE_SNAPSHOT_MS old) found one there, else from the next read, which answers every address
   * waiting at once. Reads start TABLE_READ_INTERVAL_MS apart at least, one at a time, so a flood of
   * forged newcomers costs 5 reads a second, and a device the table holds is answered within about
   * that interval however many wait (it needs no place among them). Only a MAC found is kept in the
   * cache (it is shared: forged addresses answered none leave nothing there; a small map of their own
   * answers them none again for a second). Null when the table had no MAC for it lately and
   * MAX_HELD_WAITING addresses are waiting already: ask again later.
   */
  tryHeldLookup(ip: string): Promise<string | null> | null {
    const cached = this.cache.get(ip);
    if (cached && fresh(cached)) {
      return Promise.resolve(cached.mac);
    }
    const running = this.inFlight.get(ip) ?? this.heldWaiting.get(ip)?.answer ?? this.beingRead.get(ip);
    if (running) {
      return running;
    }
    const seen = this.snapshot && within(this.snapshot.at, TABLE_SNAPSHOT_MS) ? this.snapshot.macs.get(ip) : null;
    if (seen) {
      this.found(ip, seen);
      return Promise.resolve(seen);
    }
    const none = this.heldNone.get(ip);
    if (none !== undefined && within(none, NO_MAC_CACHE_MS)) {
      return Promise.resolve(null);
    }
    if (this.heldWaiting.size >= MAX_HELD_WAITING) {
      return null;
    }
    let settle: (mac: string | null) => void = () => undefined;
    const answer = new Promise<string | null>((resolve) => (settle = resolve));
    this.heldWaiting.set(ip, { answer, settle });
    this.readTableSoon();
    return answer;
  }

  /** A MAC a table read found at `ip`: kept in the shared cache. */
  private found(ip: string, mac: string): void {
    const at = clock();
    this.cache.set(ip, { mac, at, found: { mac, at } });
  }

  /**
   * Reads the table for the addresses waiting: now, or TABLE_READ_INTERVAL_MS after the last read
   * started (one read at a time; one not answered within TABLE_READ_TIMEOUT_MS is given up).
   */
  private readTableSoon(): void {
    if (this.readingTable || this.tableTimer || this.heldWaiting.size === 0) {
      return;
    }
    // Paced on the monotonic clock: a wall clock stepped back would hold every newcomer for as long.
    const wait = this.lastReadAt + TABLE_READ_INTERVAL_MS - monotonic();
    if (wait > 0) {
      this.tableTimer = setTimeout(() => {
        this.tableTimer = null;
        this.readTableSoon();
      }, wait);
      this.tableTimer.unref?.();
      return;
    }
    this.lastReadAt = monotonic();
    this.readingTable = true;
    const waiting = [...this.heldWaiting.entries()];
    this.heldWaiting.clear();
    for (const [ip, { answer }] of waiting) {
      this.beingRead.set(ip, answer);
    }
    let giveUp: NodeJS.Timeout | undefined;
    const timedOut = new Promise<ReadonlyMap<string, string | null>>((resolve) => {
      giveUp = setTimeout(() => resolve(new Map()), TABLE_READ_TIMEOUT_MS);
      giveUp.unref?.();
    });
    // Called in a reaction: a lookup throwing at once is a failed read, not tryHeldLookup's throw.
    const read = Promise.resolve().then(() => this.table(waiting.map(([ip]) => ip)));
    void Promise.race([read, timedOut])
      .catch(() => new Map<string, string | null>())
      // Its answer copied into a Map of its own, MACs only: a reader answering anything but a Map
      // (a plain JS one, a bug), or one that throws when read (a Map subclass), answers none.
      .then((answer) => {
        const macs = new Map<string, string | null>();
        try {
          if (answer instanceof Map) {
            for (const [ip, mac] of answer as Map<unknown, unknown>) {
              if (typeof ip === "string") {
                macs.set(ip, typeof mac === "string" ? mac : null);
              }
            }
          }
        } catch {
          macs.clear();
        }
        return macs;
      })
      .then((macs) => {
        this.snapshot = { macs, at: clock() };
        try {
          for (const [ip, { settle }] of waiting) {
            const mac = macs.get(ip) ?? null;
            this.stats.lookups += 1;
            if (mac) {
              this.stats.found += 1;
              this.found(ip, mac);
            } else {
              this.heldNone.set(ip, clock());
            }
            settle(mac);
          }
          // Newcomers that came while it ran and that it found a MAC for: answered now, not after a read
          // of their own (a slow read after another could outlast their hold, see HOLD_TIMEOUT_MS).
          for (const [ip, { settle }] of this.heldWaiting) {
            const mac = macs.get(ip);
            if (!mac) {
              continue;
            }
            this.heldWaiting.delete(ip);
            this.stats.lookups += 1;
            this.stats.found += 1;
            this.found(ip, mac);
            settle(mac);
          }
        } finally {
          // Every address the read was for is answered, whatever failed above (none: nothing found).
          for (const [, { settle }] of waiting) {
            settle(null);
          }
        }
      })
      .finally(() => {
        clearTimeout(giveUp);
        this.beingRead.clear();
        this.readingTable = false;
        this.readTableSoon();
      });
  }

  async lookup(ip: string): Promise<string | null> {
    const cached = this.cache.get(ip);
    if (cached && fresh(cached)) {
      return cached.mac;
    }
    // One `arp` per IP at a time, however many clients (user agents) from it ask meanwhile.
    const running = this.inFlight.get(ip);
    if (running) {
      return running;
    }
    const lookup = (async () => {
      let mac: string | null = null;
      try {
        mac = parseArpOutput(await this.arp(ip));
      } catch {
        mac = null;
      }
      const at = clock();
      this.cache.set(ip, { mac, at, found: mac ? { mac, at } : (this.cache.peek(ip)?.found ?? null) });
      this.stats.lookups += 1;
      if (mac) {
        this.stats.found += 1;
      }
      return mac;
    })().finally(() => this.inFlight.delete(ip));
    this.inFlight.set(ip, lookup);
    return lookup;
  }
}

/**
 * The profile for a client: among those whose every given criterion matches (IP exactly, MAC after
 * normalising, model case-insensitively), the most specific — the one giving the most criteria; the
 * first listed on a tie. A profile giving none matches every device, so it only applies when no
 * other does: a default for every device. A criterion the client cannot provide (no MAC known, no
 * model sent) does not match.
 */
export function matchProfile<P extends Pick<BridgeProfile, "match">>(profiles: readonly P[], identity: ClientIdentity): P | null {
  let best: P | null = null;
  let bestScore = -1;
  for (const profile of profiles) {
    const { ip, mac, model } = profile.match;
    if (ip && ip !== identity.ip) {
      continue;
    }
    if (mac && normalizeMac(mac) !== identity.mac) {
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
