import net from "node:net";
import os from "node:os";
import { z } from "zod";
import { getEnvBool, getEnvInt, getEnvString } from "../../core/env.js";
import type { KeyedChannelScope } from "./wing-channel-copy.js";
import { canonicalHost, isLoopbackHost, normalizePeerHost, resolverSpelling, sameConsoleHost } from "#shared/console-host.js";
import { CONSOLE_IDS, type ConsoleId } from "#shared/console-id.js";
import { PROFILE_NAME_MAX } from "#shared/device-match.js";
import { AUX_COUNT, BUS_COUNT, CHANNEL_COUNT, MAIN_COUNT, MATRIX_COUNT } from "./wing-node-paths.js";
import { formatZodIssues } from "./wing-errors.js";

/**
 * One stage box plugged into a range of an AES50/StageConnect port, e.g. ports 9..16 of AES50-A are
 * a DL8's local inputs 1..8. Used to label patch exports with the physical connector a source is.
 */
export const WingBoxSchema = z.object({
  range: z.tuple([z.number().int().min(1), z.number().int().min(1)]),
  device: z.string().min(1),
  model: z.string().optional(),
  /** The box's own port numbers for `range`; defaults to 1..(range length). */
  localPorts: z.tuple([z.number().int().min(1), z.number().int().min(1)]).optional(),
  /**
   * Set when this box is not on the console's own port but hung off another box (a P16-M on a
   * converter's Ultranet OUT): the `device` it hangs off. `range` is then the console output ports
   * feeding it (e.g. 33-48 on A), and the box owns no console port of its own.
   */
  via: z.string().min(1).optional(),
  /**
   * The hub this box is plugged into (a Midas HUB4 whose ports 1-4 take DL8s directly). Unlike
   * `via`, the box keeps its own console ports: this only places it under the hub on the sheet.
   */
  hub: z.string().min(1).optional(),
  /** false = no page of its own on the patch sheet (it stays in the wiring: overview, links, counts); absent = on the sheet. */
  pdf: z.boolean().optional(),
  /**
   * DL16 / S16 output modes (their front buttons): which AES50 channels the eight XLR outputs follow,
   * counted from the box's first port. 0 = ch 1-8 (default), 8 = ch 9-16, 16 = ch 17-24.
   */
  outOffset: z.union([z.literal(0), z.literal(8), z.literal(16)]).optional(),
  /**
   * DL16 / S16 splitter mode: the Ultranet output carries the box's own inputs 1-16 (Local In) instead
   * of AES50 channels 33-48, so a P16-M plugged into it shows those inputs.
   */
  splitter: z.boolean().optional(),
  /**
   * With `via`: the console output ports whose signals this box plays (16 at most, numbered 1.. on
   * the box). `group` defaults to the box-map key it sits under. Lets several personal mixers hang
   * off boxes with different tracks — a P16-M on a DL16/DL32 plays tracks 33-48 of its AES50, one
   * on a DN4816U its first 16. Absent, those defaults apply.
   */
  feed: z.object({ group: z.string().min(1).optional(), range: z.tuple([z.number().int().min(1), z.number().int().min(1)]) }).optional(),
});
export type WingBox = z.infer<typeof WingBoxSchema>;

/** Keyed by console I/O group: "A", "B", "C" (AES50), "SC" (StageConnect), "LCL", ... */
export const WingBoxMapSchema = z.record(z.string(), z.array(WingBoxSchema));
/** What a tool or route accepts when it writes a box map: bounded, while the persisted schema above stays lenient so an older saved map still loads. */
export const WingBoxMapInputSchema = z.record(z.string(), z.array(WingBoxSchema.extend({ device: z.string().min(1).max(60) })).max(64));
export type WingBoxMap = z.infer<typeof WingBoxMapSchema>;

/** Strips a bridged client may not change — see wing-bridge-safes.ts. 1-based, as the console shows them. */
export const BridgeSafesSchema = z.object({
  ch: z.array(z.number().int().min(1)).default([]),
  aux: z.array(z.number().int().min(1)).default([]),
  bus: z.array(z.number().int().min(1)).default([]),
  main: z.array(z.number().int().min(1)).default([]),
  mtx: z.array(z.number().int().min(1)).default([]),
  dca: z.array(z.number().int().min(1)).default([]),
});
export type BridgeSafes = z.infer<typeof BridgeSafesSchema>;

export function emptyBridgeSafes(): BridgeSafes {
  return { ch: [], aux: [], bus: [], main: [], mtx: [], dca: [] };
}

/**
 * Rights for one device on the bridge (see wing-bridge-safes.ts, buildClientPolicy). Recognised by
 * every criterion given in `match` (IP, MAC from the server's ARP table, model from WING-Q's user
 * agent); with none given, every device — the most specific matching profile wins. Global safes
 * apply too, unless an "allow" profile turns `applyGlobal` off.
 * - mode "allow": only the strips listed in `allow` may be changed; everything else is read-only.
 *   `scope` "mix": an allowed bus/main/matrix entirely (it is the device's own mix) — its inserts may
 *   be switched and their FX's parameters set, not which FX is loaded nor its model, nor its own
 *   outgoing sends to matrices/buses/mains — only the mixing
 *   controls of the sends into it (level, on, pan, pre/post, pan links), and only fader/mute/pan of an
 *   allowed channel/aux/DCA, whose processing reaches every mix. "full": everything about them,
 *   which FX is inserted in them aside.
 * - mode "safes": `safes` are added to the global safes for this device.
 */
/**
 * Which console a bridged device is served by: "A" is the top-level `host`, "B" the second console
 * of the Sync settings (`sync.peerHost`). See docs/bridge.md, "Two consoles".
 */
export { CONSOLE_IDS, type ConsoleId };
export const BRIDGE_CONSOLES = CONSOLE_IDS;

/** Why a device routed to a console without an address is refused (console B: no sync peer host). */
export function unconfiguredConsoleRefusal(consoleId: ConsoleId): string {
  return consoleId === "B" ? "routed to console B, which is not configured (no sync peer host)" : `routed to console ${consoleId}, which is not configured`;
}
export type BridgeConsole = ConsoleId;

/**
 * A `bridgeAllowedOrigins` entry: what a browser sends as Origin (`scheme://host[:port]`, a trailing
 * slash tolerated), or "null". A path, query, fragment or wildcard would match nothing: refused at save.
 */
const ORIGIN_ENTRY = /^(?:null|[a-z][a-z0-9+.-]*:\/\/(?:[a-z0-9._~%-]+|\[[0-9a-f:.]+\])(?::\d{1,5})?\/?)$/i;

export const BridgeProfileSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/, "id: lowercase letters, digits and dashes"),
  name: z.string().min(1, "give it one").max(PROFILE_NAME_MAX, `at most ${PROFILE_NAME_MAX} characters`),
  match: z
    .object({
      ip: z.string().trim().optional(),
      mac: z.string().trim().optional(),
      model: z.string().trim().optional(),
    })
    // Empty: the profile applies to every device no more specific profile matches.
    .default({}),
  mode: z.enum(["allow", "safes"]),
  scope: z.enum(["mix", "full"]).default("mix"),
  /**
   * "allow" only: whether the global safe strips still hold for this device (default). Off, the
   * profile's own list wins: e.g. every bus safe for unknown devices, each musician given theirs.
   */
  applyGlobal: z.boolean().default(true),
  allow: BridgeSafesSchema.default(emptyBridgeSafes()),
  safes: BridgeSafesSchema.default(emptyBridgeSafes()),
  /**
   * The console every bit of this device's traffic goes to (and the one its safes are judged on):
   * "A" (default) or "B", the Sync settings' second console. Never falls back to the other one.
   */
  console: z.enum(BRIDGE_CONSOLES).default("A"),
});
export type BridgeProfile = z.infer<typeof BridgeProfileSchema>;

/**
 * Two-console sync (see wing-sync.ts). The scopes are the channel-copy ones that name keys of a
 * strip's dump (wing-channel-copy.ts SCOPE_KEYS) minus `source`: a source names an input socket of
 * the console it lives on, meaningless on the other one.
 */
export const SYNC_SCOPES = [
  "eq", "dyn", "gate", "filters", "preamp", "name", "color", "icon", "inserts", "fader", "pan", "mute", "sends", "mains",
] as const satisfies readonly KeyedChannelScope[];
export type SyncScope = (typeof SYNC_SCOPES)[number];
/** Processing only: preamp gain stays off by default, it follows the physical source on each console. */
export const DEFAULT_SYNC_SCOPES: readonly SyncScope[] = ["eq", "dyn", "gate", "filters"];
export const SYNC_STRIP_KINDS = ["ch", "aux", "bus", "main", "mtx"] as const;
export type SyncStripKind = (typeof SYNC_STRIP_KINDS)[number];
export const SYNC_STRIP_COUNTS: Record<SyncStripKind, number> = {
  ch: CHANNEL_COUNT,
  aux: AUX_COUNT,
  bus: BUS_COUNT,
  main: MAIN_COUNT,
  mtx: MATRIX_COUNT,
};
/** Relative to the master: "toSlave" = master -> slave, "toMaster" = slave -> master. */
export const SYNC_DIRECTIONS = ["toSlave", "toMaster", "both"] as const;
export type SyncDirection = (typeof SYNC_DIRECTIONS)[number];

export const WingSyncStripSchema = z.object({
  kind: z.enum(SYNC_STRIP_KINDS),
  /** Strip index on console A (this server's main console). */
  a: z.number().int().min(1),
  /** Strip index on console B; absent = same as `a`. */
  b: z.number().int().min(1).optional(),
  /** false = listed but not synced (also how to exclude one strip from `syncAll`). */
  enabled: z.boolean().optional(),
  direction: z.enum(["inherit", ...SYNC_DIRECTIONS, "off"]).default("inherit"),
  scopes: z.union([z.literal("inherit"), z.array(z.enum(SYNC_SCOPES))]).default("inherit"),
});
export type WingSyncStrip = z.infer<typeof WingSyncStripSchema>;

const PEER_OSC_PORT_MESSAGE = "peerOscPort must be an integer between 1 and 65535.";

const PEER_HOST_MAX_LENGTH = 253;
const PEER_HOST_LABEL = /^[A-Za-z0-9_](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9_])?$/;

/**
 * Values that can never be a host and are dangerous to carry around (they end up in logs, URLs and
 * socket calls): control characters, whitespace, a scheme, a path, a query, credentials, "host:port",
 * or more than 253 characters. Refused everywhere, a stored one included (it is repaired away).
 */
export function peerHostDanger(host: string): string | null {
  return hostDanger(host, "peerHost", "peerOscPort");
}

/** peerHostDanger for any host field, named `field`, whose OSC port is `portField`. */
function hostDanger(host: string, field: string, portField: string): string | null {
  if (host === "") {
    return null;
  }
  if (host.length > PEER_HOST_MAX_LENGTH) {
    return `${field} is longer than ${PEER_HOST_MAX_LENGTH} characters.`;
  }
  // Anything outside printable ASCII (after normalisation) is not part of a host: spaces, C0/C1
  // controls, bidi marks, surrogates.
  if (/[^\x21-\x7e]/.test(host)) {
    return `${field} must not contain spaces, control or non-ASCII characters.`;
  }
  if (/[/\\@?#%]/.test(host)) {
    return `${field} must be a bare hostname or IP address: no scheme, path, credentials or query.`;
  }
  if (host.includes(":") && !net.isIP(host)) {
    return `${field} must be a bare hostname or IP address: give the OSC port in ${portField}, not as host:port.`;
  }
  return null;
}

/**
 * A value that is not dangerous but is not a well-formed name or address either ("a..b", "-a.lan",
 * "300.1.1.1", a 64-character label). A new value is refused (see validateSyncConfig); a stored one is
 * kept as it is and reported as a warning, since a resolver may still know it.
 */
export function peerHostFormatProblem(host: string): string | null {
  return hostFormatProblem(host, "peerHost");
}

/**
 * peerHostFormatProblem for any host field, named `field`: console A's `host` gets the same check
 * (its OSC socket is udp4 as B's is), refused when new, kept when stored.
 */
export function hostFormatProblem(host: string, field: string): string | null {
  if (host === "") {
    return null;
  }
  if (net.isIPv6(host)) {
    return `${field} "${host}" is an IPv6 address: the OSC sockets are IPv4 only, so use the console's IPv4 address or a hostname.`;
  }
  if (net.isIP(host)) {
    return null;
  }
  const name = host.endsWith(".") ? host.slice(0, -1) : host;
  const bad = (): string =>
    `${field} "${host.slice(0, 80)}" is not a valid hostname or IP address (letters, digits, '-' and '_' in labels of at most 63 characters, separated by single dots).`;
  const labels = name.split(".");
  if (name.length === 0 || !labels.every((label) => PEER_HOST_LABEL.test(label))) {
    return bad();
  }
  // A name whose last label is a number (or 0x...) is read as an IPv4 address by a resolver
  // ("300.1.1.1", "0x7f.1"), never as a name.
  return /^(?:0x[0-9a-f]*|[0-9]+)$/i.test(labels.at(-1) ?? "") ? bad() : null;
}

const WingSyncConfigObject = z.object({
  enabled: z.boolean().default(false),
  /** Console B. Console A is the top-level `host`. */
  peerHost: z
    .string()
    .transform(normalizePeerHost)
    .superRefine((host, ctx) => {
      const danger = peerHostDanger(host);
      if (danger) {
        ctx.addIssue({ code: "custom", message: danger });
      }
    })
    .default(""),
  peerOscPort: z.number().int().min(1, PEER_OSC_PORT_MESSAGE).max(65535, PEER_OSC_PORT_MESSAGE).default(2223),
  master: z.enum(CONSOLE_IDS).default("A"),
  direction: z.enum(SYNC_DIRECTIONS).default("toSlave"),
  scopes: z.array(z.enum(SYNC_SCOPES)).default([...DEFAULT_SYNC_SCOPES]),
  /** Every channel and aux (ch 1-40, aux 1-8, same index on both consoles) inherits the globals. */
  syncAll: z.boolean().default(false),
  /** Per-strip overrides; a strip listed here is synced even without `syncAll`. */
  strips: z.array(WingSyncStripSchema).default([]),
});

export const WingSyncConfigSchema = WingSyncConfigObject.superRefine((sync, ctx) => {
  const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: "custom", path, message });
  if (sync.enabled && !sync.peerHost) {
    issue(["peerHost"], "The second console's host is required to enable sync.");
  }
  // An empty list would leave the strip (or every inheriting strip) listed but silently inert.
  if (sync.scopes.length === 0) {
    issue(["scopes"], "At least one scope is required (to stop a strip syncing, use direction off or enabled false).");
  }
  // One strip of A feeds one strip of B: two entries on either side would write the same strip twice.
  const seenA = new Set<string>();
  const seenB = new Set<string>();
  for (const [i, strip] of sync.strips.entries()) {
    const max = SYNC_STRIP_COUNTS[strip.kind];
    const b = strip.b ?? strip.a;
    if (strip.a > max) {
      issue(["strips", i, "a"], `${strip.kind} index must be 1..${max} (got ${strip.a}).`);
    }
    if (b > max) {
      issue(["strips", i, "b"], `${strip.kind} index must be 1..${max} (got ${b}).`);
    }
    if (Array.isArray(strip.scopes) && strip.scopes.length === 0) {
      issue(["strips", i, "scopes"], `${strip.kind} ${strip.a}: at least one scope is required (or "inherit").`);
    }
    const keyA = `${strip.kind}:${strip.a}`;
    const keyB = `${strip.kind}:${b}`;
    if (seenA.has(keyA)) {
      issue(["strips", i, "a"], `${strip.kind} ${strip.a} on console A is listed twice.`);
    }
    if (seenB.has(keyB)) {
      issue(["strips", i, "b"], `${strip.kind} ${b} on console B is listed twice.`);
    }
    seenA.add(keyA);
    seenB.add(keyB);
  }
});
export type WingSyncConfig = z.infer<typeof WingSyncConfigSchema>;

/** What "this machine" is besides loopback: its interface addresses and host name. */
export interface MachineIdentity {
  addresses(): readonly string[];
  hostname(): string;
}

/** Read from the OS at each check (an address may come and go): no DNS lookup. */
const OS_MACHINE: MachineIdentity = {
  addresses: () =>
    Object.values(os.networkInterfaces())
      .flatMap((list) => list ?? [])
      .map((i) => i.address),
  hostname: () => os.hostname(),
};

let machine: MachineIdentity = OS_MACHINE;

/** Replaces how this machine is known (tests); null: back to the OS's own. */
export function setMachineIdentity(identity: MachineIdentity | null): void {
  machine = identity ?? OS_MACHINE;
}

/** `read()`, or `fallback` when it throws (os.networkInterfaces() does on Android/Termux, for one). */
function readOr<T>(read: () => T, fallback: T): T {
  try {
    return read();
  } catch {
    return fallback;
  }
}

/**
 * This machine's own names, canonical: its addresses (an IPv6 zone dropped) and its host name as the
 * OS gives it. Not the first label of a dotted one ("wing" of wing.studio.lan): a console on that LAN
 * may well be reached by that name. What the OS cannot tell (it throws) is not known: loopback only.
 */
function machineNames(): Set<string> {
  const names = new Set<string>();
  for (const address of readOr(() => machine.addresses(), [])) {
    names.add(canonicalHost(address.replace(/%.*$/, "")));
  }
  const hostname = readOr(() => machine.hostname(), "").trim();
  if (hostname) {
    names.add(canonicalHost(hostname));
  }
  return names;
}

/**
 * `host` reaches this machine: isLoopbackHost (localhost, *.localhost, ::1, the unspecified addresses,
 * any address of 127/8), one of this machine's interface addresses, or its host name (as the OS gives
 * it, see machineNames). By name only, never resolved: a name that merely resolves to this machine (an
 * /etc/hosts alias, a DNS record) is not recognised.
 */
function isThisMachine(host: string): boolean {
  if (isLoopbackHost(host)) {
    return true;
  }
  const name = canonicalHost(host);
  return name !== "" && machineNames().has(name);
}

/**
 * Sync enabled towards console A itself (peerHost:peerOscPort = host:oscPort): every write would be
 * pushed back as an operator move of the "other" console. Hosts are compared as canonicalHost reads
 * them: trimmed, case-insensitively, ignoring a trailing dot, an IPv6 or legacy IPv4 spelling
 * ("127.1", "0x7f.1", "::ffff:7f00:1", leading zeros ignored) as its address; every address of this
 * machine (all of 127/8, localhost and its aliases, *.localhost, ::1, the unspecified 0.0.0.0 and ::,
 * this machine's interface addresses and host name: isThisMachine) is one host. A name that only
 * resolves to this machine is not known as such: nothing is resolved here. Two
 * sockets on 127.0.0.1:p and 127.0.0.2:p can coexist (Linux), but a simulator or relay bound to the
 * wildcard answers on both: refused (fail closed). The ports must match too, so two simulators on
 * one machine (127.0.0.1:2223 and localhost:2224) are two consoles. Null when fine. `inUse` (the
 * bridge routing devices to console B) checks a peer that sync itself does not use (sync off).
 */
export function syncPeerHostClash(
  host: string,
  sync: Pick<WingSyncConfig, "enabled" | "peerHost" | "peerOscPort"> | undefined,
  oscPort: number,
  inUse = false,
): string | null {
  if (!sync || !(sync.enabled || inUse)) {
    return null;
  }
  if (sync.peerOscPort !== oscPort || !sameConsoleHost(sync.peerHost, host, isThisMachine)) {
    return null;
  }
  return "The second console's host and OSC port (peerHost, peerOscPort) must differ from this server's console (host, oscPort).";
}

/** The bridge is on and routes devices to console B (its default table, or a profile's). */
export function bridgeRoutesToB(config: Pick<WingConfig, "bridgeEnabled" | "bridgeDefaultConsole" | "bridgeProfiles">): boolean {
  return config.bridgeEnabled && (config.bridgeDefaultConsole === "B" || config.bridgeProfiles.some((p) => p.console === "B"));
}

/** Console B on a port the bridge itself listens on: the setting to change, and why. */
export interface SyncPeerBridgeClash {
  /** The field the clash is reported on: B's OSC port (sync.peerOscPort) or B's native port (meterTcpPort, A's too). */
  field: "peerOscPort" | "meterTcpPort";
  message: string;
}

/**
 * Console B on this machine (any address of 127/8, localhost, ::1, 0.0.0.0, ::: one machine, as in
 * syncPeerHostClash) on a port the bridge itself listens on, while the bridge is on and B is used:
 * sync and the bridge's B lanes would talk to the bridge, not to a console. Compared as the bridge
 * really binds them:
 * - B's OSC port (UDP, used by sync while on and by the bridge's OSC lane to B while devices are
 *   routed there) against UDP bridgeOscPort (bridgeOsc) and UDP bridgeNativePort, where only the
 *   WING? responder listens (bridgeNative and bridgeDiscovery: the native bridge alone is TCP);
 * - B's native port (meterTcpPort, as A's: the WING serves it there), used only by the native
 *   bridge's lane to B, against TCP bridgeNativePort, while the native bridge routes devices to B.
 * Fails closed: the bridge may be bound to one interface only (bridgeBindAddress), the port is still
 * taken as its own. Null when fine.
 */
export function syncPeerBridgeClash(
  config: Pick<WingConfig, "bridgeEnabled" | "bridgeOsc" | "bridgeOscPort" | "bridgeNative" | "bridgeNativePort" | "bridgeDiscovery" | "meterTcpPort" | "sync">,
  bridgeUsesB: boolean,
): SyncPeerBridgeClash | null {
  const sync = config.sync;
  if (!config.bridgeEnabled || !sync || !(sync.enabled || bridgeUsesB) || !sync.peerHost || !isThisMachine(sync.peerHost)) {
    return null;
  }
  const clash = (field: SyncPeerBridgeClash["field"], taken: string): SyncPeerBridgeClash => ({
    field,
    message: `The second console runs on this machine (peerHost) on ${taken}: pick another port for one of them.`,
  });
  if (config.bridgeOsc && sync.peerOscPort === config.bridgeOscPort) {
    return clash("peerOscPort", `port ${sync.peerOscPort} (peerOscPort), which the bridge listens on (bridgeOscPort)`);
  }
  if (config.bridgeNative && config.bridgeDiscovery && sync.peerOscPort === config.bridgeNativePort) {
    return clash("peerOscPort", `port ${sync.peerOscPort} (peerOscPort), which the bridge listens on (bridgeNativePort)`);
  }
  if (bridgeUsesB && config.bridgeNative && config.meterTcpPort === config.bridgeNativePort) {
    return clash("meterTcpPort", `native port ${config.meterTcpPort} (meterTcpPort), which the bridge listens on (bridgeNativePort)`);
  }
  return null;
}

/** The sync settings with every default applied (sync off), for a config saved before they existed. */
export function defaultSyncConfig(): WingSyncConfig {
  return WingSyncConfigSchema.parse({});
}

/** `config`'s sync settings turned off, everything else in them kept (the panic OFF). */
export function syncTurnedOff(config: WingConfig): WingSyncConfig {
  return { ...(config.sync ?? defaultSyncConfig()), enabled: false };
}

/** The config's top-level ports, each between 1 and 65535 (the mirror's, 0 for none, is checked with the mirror). */
export const CONFIG_PORT_FIELDS = ["oscPort", "discoveryPort", "meterTcpPort", "meterUdpPort", "bridgeOscPort", "bridgeNativePort"] as const;

export const WingConfigSchema = z
  .object({
    // Empty string means "not configured yet" — the plugin must boot successfully either way
    // (the whole point of the dashboard's Config tab is to let the user set this *after* the
    // server is already running), and simply skip connecting until a real host is set.
    // Console A, normalised and refused like sync.peerHost (console B): see normalizePeerHost, peerHostDanger.
    host: z
      .string()
      .transform(normalizePeerHost)
      .superRefine((host, ctx) => {
        const danger = hostDanger(host, "host", "oscPort");
        if (danger) {
          ctx.addIssue({ code: "custom", message: danger });
        }
      }),
    oscPort: z.number().int().default(2223),
    /**
     * Drop OSC datagrams that do not come from the console's OSC port (oscPort), not only from its
     * address. Off by default: the console is assumed, not yet shown, to answer from that port.
     */
    oscStrictSourcePort: z.boolean().optional(),
    discoveryPort: z.number().int().default(2222),
    meterTcpPort: z.number().int().default(2222),
    meterUdpPort: z.number().int().default(14135),
    warmCacheOnConnect: z.boolean().default(true),
    // Raw OSC/meter mirror (see wing-osc-mirror.ts) — off by default. Unlike the connection
    // fields above, changing these never reconnects the console clients (see
    // WingPlugin.connectionSettingsChanged) — they only reconfigure WingPlugin's own oscMirror.
    oscMirrorEnabled: z.boolean().default(false),
    oscMirrorHost: z.string().default(""),
    // 0: none set yet. Checked while the mirror is off too, so turning it on never meets a bad port
    // saved long before (enabling it needs 1..65535, see below).
    oscMirrorPort: z
      .number()
      .int()
      .min(0, "oscMirrorPort must be an integer between 1 and 65535 (0: none).")
      .max(65535, "oscMirrorPort must be an integer between 1 and 65535 (0: none).")
      .default(0),
    // Show mode: every audible write (anything but name/color/icon/led/clink, or a tags change that
    // leaves the #D/#M group tokens alone), from any tool, is refused unless the call passes
    // confirm: true. See journalWriteTools in tools/index.ts and isAudibleWrite.
    showMode: z.boolean().default(false),
    // What is plugged into each AES50/StageConnect port range — see WingBoxSchema.
    boxMap: WingBoxMapSchema.default({}),
    // Named stage-box setups saved from the dashboard's Patch tab (one per venue or rig).
    boxPresets: z.record(z.string().min(1).max(60), WingBoxMapSchema).optional(),
    // Bridge (see wing-bridge.ts): tablets and OSC apps connect to this server instead of the
    // console. Like the mirror, changing these never reconnects the console clients.
    bridgeEnabled: z.boolean().default(false),
    bridgeOsc: z.boolean().default(true),
    // The native proxy (WING-Q / Co-Pilot / WING Edit, see wing-bridge-native.ts). Off by default
    // until checked against a real tablet: its design rests on assumptions the capture tool verifies.
    bridgeNative: z.boolean().default(false),
    bridgeOscPort: z.number().int().default(2223),
    bridgeNativePort: z.number().int().default(2222),
    // Answer WING? on UDP bridgeNativePort so native apps list the bridge; only with bridgeNative.
    bridgeDiscovery: z.boolean().default(false),
    // Interface the bridge listens on; empty means every interface.
    // Pasted with spaces around it, saved without: the status and the tools show it as it is bound.
    bridgeBindAddress: z.string().trim().default(""),
    bridgeName: z.string().default(""),
    bridgeAdvertiseHost: z.string().default(""),
    bridgeSerialMode: z.enum(["derived", "real"]).default("derived"),
    // While any strip is safe, bridged clients may not recall scenes or write /$ctl/lib or /cfg.
    bridgeProtectGlobal: z.boolean().default(true),
    bridgeSafes: BridgeSafesSchema.default(emptyBridgeSafes()),
    // How bridgeSafes reads: "blacklist" (default), the strips listed are protected; "whitelist", only
    // the strips listed may be changed by a device no profile matches, with bridgeSafesScope's reach
    // ("mix" or "full", as for a profile).
    bridgeSafesMode: z.enum(["blacklist", "whitelist"]).default("blacklist"),
    bridgeSafesScope: z.enum(["mix", "full"]).default("mix"),
    // Per-device rights (see BridgeProfileSchema); a device no profile matches gets the safes above.
    bridgeProfiles: z.array(BridgeProfileSchema).default([]),
    // The console a device no profile matches is served by ("A" = host, "B" = sync.peerHost).
    bridgeDefaultConsole: z.enum(BRIDGE_CONSOLES).default("A"),
    // Browser origins (`https://host:port`) whose pages may open the native bridge's WebSocket, on top
    // of WING-Q's own (`http://localhost`, `https://localhost`), `file://` pages, and clients sending
    // no Origin. Every other http(s) Origin, and "null" (a sandboxed iframe on any page) unless listed
    // here, is refused: a web page on a LAN machine must not drive the console.
    bridgeAllowedOrigins: z
      .array(
        z
          .string()
          .trim()
          .max(200)
          .regex(ORIGIN_ENTRY, 'an origin: scheme://host[:port], no path, query or wildcard (or "null")'),
      )
      .max(32)
      .default([]),
    // Kept by the server, never taken from a saved body: how devices were routed when the bridge was
    // last on (see lastActiveRoutingFor in wing-show-mode.ts), so that turning it back on after a restart
    // with devices now routed elsewhere still needs confirm in show mode. Opaque here (a record, so the
    // config form shows no field for it); wing-show-mode.ts reads it.
    bridgeLastActiveRouting: z.record(z.string(), z.unknown()).optional(),
    // Keeping a second console in step with this one (see WingSyncConfigSchema, wing-sync.ts).
    // Absent = off. Like the mirror and the bridge, changing it never reconnects console A.
    sync: WingSyncConfigSchema.optional(),
  })
  .superRefine((config, ctx) => {
    for (const field of CONFIG_PORT_FIELDS) {
      const value = config[field];
      if (!isPort(value)) {
        ctx.addIssue({ code: "custom", path: [field], message: `${field} must be an integer between 1 and 65535 (got ${value}).` });
      }
    }
    if (config.bridgeEnabled) {
      refineBridge(config, ctx);
    }
    // Console B is sync's peer, and the bridge's console B as well: devices routed there would reach A.
    const bridgeUsesB = bridgeRoutesToB(config);
    const clash = syncPeerHostClash(config.host, config.sync, config.oscPort, bridgeUsesB);
    if (clash) {
      ctx.addIssue({ code: "custom", path: ["sync", "peerHost"], message: clash });
    }
    const bridgeClash = syncPeerBridgeClash(config, bridgeUsesB);
    if (bridgeClash) {
      const path = bridgeClash.field === "meterTcpPort" ? ["meterTcpPort"] : ["sync", "peerOscPort"];
      ctx.addIssue({ code: "custom", path, message: bridgeClash.message });
    }
    const ids = new Set<string>();
    for (const [i, profile] of config.bridgeProfiles.entries()) {
      if (ids.has(profile.id)) {
        ctx.addIssue({ code: "custom", path: ["bridgeProfiles", i, "id"], message: `Duplicate profile id "${profile.id}".` });
      }
      ids.add(profile.id);
    }
    if (!config.oscMirrorEnabled) {
      return;
    }
    if (!config.oscMirrorHost) {
      ctx.addIssue({ code: "custom", path: ["oscMirrorHost"], message: "A target host is required to enable the OSC mirror." });
    }
    if (!Number.isInteger(config.oscMirrorPort) || config.oscMirrorPort < 1 || config.oscMirrorPort > 65535) {
      ctx.addIssue({ code: "custom", path: ["oscMirrorPort"], message: "A valid port (1..65535) is required to enable the OSC mirror." });
    }
  });

export type WingConfig = z.infer<typeof WingConfigSchema>;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * A stored `sync` section the current schema refuses, made loadable and inert, keeping as much of
 * it as parses: sync off; each other global field kept if it parses alone, else its default (unknown
 * scopes left out, an empty list back to the defaults); each strip kept if it parses, else disabled
 * (`enabled: false`, direction and scopes "inherit", so it still excludes its strip from `syncAll`),
 * else dropped (an index out of range, a duplicate). Undefined when it is not an object at all.
 */
export function repairStoredSync(raw: unknown): WingSyncConfig | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const shape = WingSyncConfigObject.shape;
  const candidate: Record<string, unknown> = {};
  for (const field of ["peerHost", "peerOscPort", "master", "direction", "syncAll"] as const) {
    const value = shape[field].safeParse(raw[field]);
    if (raw[field] !== undefined && value.success) {
      candidate[field] = value.data;
    }
  }
  if (Array.isArray(raw.scopes)) {
    const scopes = raw.scopes.filter((s): s is SyncScope => (SYNC_SCOPES as readonly unknown[]).includes(s));
    if (scopes.length > 0) {
      candidate.scopes = [...new Set(scopes)];
    }
  }
  const strips: WingSyncStrip[] = [];
  const seenA = new Set<string>();
  const seenB = new Set<string>();
  for (const s of Array.isArray(raw.strips) ? raw.strips : []) {
    const strip = repairStoredStrip(s);
    if (!strip) {
      continue;
    }
    const keyA = `${strip.kind}:${strip.a}`;
    const keyB = `${strip.kind}:${strip.b ?? strip.a}`;
    if (seenA.has(keyA) || seenB.has(keyB)) {
      continue;
    }
    seenA.add(keyA);
    seenB.add(keyB);
    strips.push(strip);
  }
  candidate.strips = strips;
  candidate.enabled = false;
  const parsed = WingSyncConfigSchema.safeParse(candidate);
  return parsed.success ? parsed.data : undefined;
}

/** One stored strip entry: as is if it parses (and its indexes are in range), else disabled, else null. */
function repairStoredStrip(raw: unknown): WingSyncStrip | null {
  const inRange = (s: WingSyncStrip) =>
    s.a <= SYNC_STRIP_COUNTS[s.kind] && (s.b ?? s.a) <= SYNC_STRIP_COUNTS[s.kind] && !(Array.isArray(s.scopes) && s.scopes.length === 0);
  const asIs = WingSyncStripSchema.safeParse(raw);
  if (asIs.success && inRange(asIs.data)) {
    return asIs.data;
  }
  if (!isRecord(raw)) {
    return null;
  }
  const { kind, a, b } = raw;
  for (const attempt of [{ kind, a, b }, { kind, a }]) {
    const disabled = WingSyncStripSchema.safeParse({ ...attempt, enabled: false, direction: "inherit", scopes: "inherit" });
    if (disabled.success && inRange(disabled.data)) {
      return disabled.data;
    }
  }
  return null;
}

export interface StoredWingConfig {
  config: WingConfig;
  /** Set when the stored `sync` section had to be repaired (sync turned off) or set aside: why. */
  syncIssue: string | null;
  /**
   * With `syncIssue`: the stored `sync` section as it was, turned off (`enabled: false`, every other
   * field as stored). The plugin keeps it out of the loaded config and writes it back in place of the
   * repaired one on every save that leaves sync untouched, so an unrelated save does not make the
   * repair permanent; turned off, so that a save which makes it valid again (console A's host set or
   * changed) cannot have sync come back on at the next restart toward a console nobody confirmed.
   */
  syncInvalid?: { raw: unknown };
  /**
   * Set when fields other than `sync` were refused too: they were reset to their default (each
   * other field that parses is kept), and why.
   */
  otherIssue: string | null;
}

/** Whether `stored` has a routing record (bridgeLastActiveRouting) that is no object: nothing can be read of it (withRoutingRecord). */
export function routingRecordLost(stored: unknown): stored is Record<string, unknown> {
  return isRecord(stored) && stored.bridgeLastActiveRouting !== undefined && !isRecord(stored.bridgeLastActiveRouting);
}

const describeIssues = (issues: z.core.$ZodIssue[]): string => formatZodIssues(issues, "config");

/**
 * `stored` with a routing record that is no object ("x", [1], null, 5) made an empty one, which show
 * mode cannot read either: turning the bridge on is then asked for (unreadableRecord, wing-show-mode.ts),
 * where a field reset like the others would read as a bridge that never ran. The plugin says so when it
 * loads the config (routingRecordLost).
 */
function withRoutingRecord(stored: unknown): unknown {
  return routingRecordLost(stored) ? { ...stored, bridgeLastActiveRouting: {} } : stored;
}

/**
 * Parses a persisted config without losing more than it must. Valid: as is. Otherwise:
 * - a `sync` section the schema refuses (rules made stricter since it was saved: empty scope lists,
 *   peerHost equal to host, an index out of range...) is repaired and turned off (see
 *   `repairStoredSync`) or set aside, and `syncIssue` says so; `syncInvalid` holds it as stored, turned off;
 * - any other field refused is reset to its default (taken from `fallback`, built only then), every field that
 *   parses kept, and `otherIssue` says which.
 * Null only when `saved` is not an object. Saving stays strict (WingConfigSchema itself).
 */
export function parseStoredWingConfig(saved: unknown, fallback?: WingConfig | (() => WingConfig)): StoredWingConfig | null {
  const stored = withRoutingRecord(saved);
  const full = WingConfigSchema.safeParse(stored);
  if (full.success) {
    return { config: full.data, syncIssue: null, otherIssue: null };
  }
  if (!isRecord(stored)) {
    return null;
  }
  const { sync: rawSync, ...rest } = stored;
  let config: WingConfig;
  let otherIssue: string | null = null;
  let hostReset = false;
  // Console A not the one the stored console B was confirmed with: why (sync is then turned off).
  let consoleAChanged: string | null = null;
  const withoutSync = WingConfigSchema.safeParse(rest);
  if (withoutSync.success) {
    config = withoutSync.data;
  } else {
    // Field by field over the fallback: a field is kept when the config still parses with it.
    // `fallback` built only here, when a field needs it: a valid stored config never reads the env.
    const base = typeof fallback === "function" ? fallback() : fallback;
    // Except the console's host: a stored one refused goes back to "" (not configured), never to
    // WING_HOST, which would connect to (and sync with) a console nobody chose in these settings.
    // Stored settings without a host at all take WING_HOST's, as any other missing field its default.
    const hostStored = "host" in rest;
    let accepted: Record<string, unknown> = { ...(base ?? WingConfigSchema.parse({ host: "" })) };
    if (hostStored) {
      accepted.host = "";
    }
    delete accepted.sync;
    // To a fixed point: a field refused against a fallback value that a later stored field replaces
    // (the stored host on this machine against the env's bridge port, the stored port coming after)
    // is judged again once the others are in, so it is only reset when refused on its own.
    let pending = Object.entries(rest);
    for (let progress = true; progress && pending.length > 0; ) {
      progress = false;
      const stillRefused: [string, unknown][] = [];
      for (const [field, value] of pending) {
        const candidate = { ...accepted, [field]: value };
        if (WingConfigSchema.safeParse(candidate).success) {
          accepted = candidate;
          progress = true;
        } else {
          stillRefused.push([field, value]);
        }
      }
      pending = stillRefused;
    }
    const refused = pending.map(([field]) => field);
    config = WingConfigSchema.parse(accepted);
    hostReset = refused.includes("host");
    if (hostReset) {
      consoleAChanged = 'The saved console host was refused and reset to "" (not configured): sync was turned off; turn it back on from the Sync tab once the host is set.';
    } else if (!hostStored) {
      consoleAChanged = accepted.host
        ? "The saved settings had no console host: WING_HOST's was taken, and sync was turned off, console B never having been confirmed with it; turn it back on from the Sync tab once the host is checked."
        : "The saved settings had no console host, and WING_HOST is not set: console A is not configured, and sync was turned off; turn it back on from the Sync tab once the host is set.";
    } else if (refused.includes("oscPort")) {
      consoleAChanged =
        "The saved console OSC port was refused and reset to its default: sync was turned off, console B never having been confirmed with that port; turn it back on from the Sync tab once the port is checked.";
    } else if (!("oscPort" in rest) && config.oscPort !== WingConfigSchema.parse({ host: "" }).oscPort) {
      // Valid as a whole, these settings would mean the default port; with a field refused, the
      // missing ones are the environment's, and WING_OSC_PORT is another console A than B was confirmed with.
      consoleAChanged = `The saved settings had no console OSC port: WING_OSC_PORT's (${config.oscPort}) was taken, and sync was turned off, console B never having been confirmed with that port; turn it back on from the Sync tab once the port is checked.`;
    }
    otherIssue =
      (refused.length > 0
        ? `Saved settings refused and reset to their default: ${refused.join(", ")} (${describeIssues(withoutSync.error.issues)}).`
        : `Saved settings refused as a whole (${describeIssues(withoutSync.error.issues)}): every saved field was kept, the missing ones taken from the environment's defaults.`) +
      (hostReset ? ' The console\'s host was reset to "" (not configured), not to WING_HOST.' : "");
  }
  if (rawSync === undefined) {
    return { config, syncIssue: null, otherIssue };
  }
  // The stored section kept for later saves: as stored, but off (see StoredWingConfig.syncInvalid).
  let keptOff = isRecord(rawSync) ? { ...rawSync, enabled: false } : rawSync;
  const asIs = WingConfigSchema.safeParse({ ...config, sync: rawSync });
  if (asIs.success) {
    if (consoleAChanged === null || !asIs.data.sync?.enabled) {
      return { config: asIs.data, syncIssue: null, otherIssue };
    }
    // Console A unknown, or not the one console B was confirmed with: sync is turned off, durably
    // (keptOff), until someone turns it back on.
    return {
      config: { ...asIs.data, sync: { ...asIs.data.sync, enabled: false } },
      syncIssue: consoleAChanged,
      syncInvalid: { raw: keptOff },
      otherIssue,
    };
  }
  let repaired = repairStoredSync(rawSync);
  let cause = "";
  if (repaired && !WingConfigSchema.safeParse({ ...config, sync: repaired }).success) {
    // Still refused with sync off: the bridge routes devices to console B, and B is console A.
    const isA = syncPeerHostClash(config.host, repaired, config.oscPort, true) !== null;
    const bridgeClash = isA ? null : syncPeerBridgeClash({ ...config, sync: repaired }, true);
    if (isA || bridgeClash) {
      // Cleared rather than kept: devices routed to B would reach console A (A<->A), or the bridge
      // itself, and nothing else in the saved settings tells which console B was meant to be.
      repaired = { ...repaired, peerHost: "" };
      // Written back too, at the next save (keptOff): kept, the stored peerHost would have the
      // bridge's B route to the old console A, or the bridge, again after a restart.
      if (isRecord(keptOff)) {
        keptOff = { ...keptOff, peerHost: "" };
      }
      cause =
        (isA
          ? " Console B (peerHost, peerOscPort) is console A itself while the bridge routes devices to console B:"
          : ` Console B is on this machine on a port the bridge itself listens on (${bridgeClash?.field ?? "peerOscPort"}) while the bridge routes devices to console B, so they would reach the bridge, not a console:`) +
        " peerHost was cleared, and is saved cleared at the next save of any setting, so devices routed to B are refused until a second console is set.";
    }
    if (!WingConfigSchema.safeParse({ ...config, sync: repaired }).success) {
      repaired = undefined;
    }
  }
  const syncProblems = describeIssues(asIs.error.issues.filter((i) => i.path[0] === "sync"));
  const wasOn = isRecord(rawSync) && rawSync.enabled === true;
  return {
    config: repaired ? { ...config, sync: repaired } : config,
    syncIssue:
      `The saved sync settings are no longer valid (${syncProblems}); ` +
      (repaired
        ? `sync ${wasOn ? "was turned off" : "stays off"} and what could not be used left out, until they are fixed and saved again.${cause}`
        : `they were set aside: sync ${wasOn ? "is" : "stays"} off.`),
    syncInvalid: { raw: keptOff },
    otherIssue,
  };
}

/**
 * Where this server's own HTTP/MCP endpoint listens (TCP), handed to the plugin by whoever starts it
 * (index.ts, when HTTP is served; null: stdio only, or a test). `host` is its bind address, "" for every
 * interface (MCP_BIND_HOST unset).
 */
export interface HttpListen {
  port: number;
  host: string;
}

/**
 * An address a listener binds, as compared: every interface of both families ("" and "::": an
 * IPv6 wildcard socket is dual-stack by default, so it is taken as covering IPv4 too, failing closed),
 * every IPv4 interface ("0.0.0.0"), one address of a family, or a name (its family unknown). Loopback
 * is two addresses, 127.0.0.1 and ::1, which do not meet; "localhost" (either, by the resolver's
 * order) is both.
 */
type BindScope = { kind: "any" } | { kind: "v4-any" } | { kind: "address"; family: 4 | 6; address: string } | { kind: "name"; name: string; families: readonly (4 | 6)[] };

/** The names a resolver reads as IPv6 loopback only, and as either loopback. */
const V6_LOOPBACK_NAMES = new Set(["localhost6", "localhost6.localdomain6", "ip6-localhost", "ip6-loopback"]);
const EITHER_LOOPBACK_NAMES = new Set(["localhost", "localhost.localdomain"]);

function bindScope(address: string): BindScope {
  const name = resolverSpelling(address);
  if (name === "" || name === "::") {
    return { kind: "any" };
  }
  if (name === "0.0.0.0") {
    return { kind: "v4-any" };
  }
  if (V6_LOOPBACK_NAMES.has(name)) {
    return { kind: "address", family: 6, address: "::1" };
  }
  if (EITHER_LOOPBACK_NAMES.has(name) || name.endsWith(".localhost")) {
    return { kind: "name", name: "localhost", families: [4, 6] };
  }
  const family = net.isIP(name);
  if (family === 4 || family === 6) {
    return { kind: "address", family, address: name };
  }
  return { kind: "name", name, families: [4, 6] };
}

/** The address families a scope may bind in. */
function scopeFamilies(scope: BindScope): readonly (4 | 6)[] {
  switch (scope.kind) {
    case "any":
      return [4, 6];
    case "v4-any":
      return [4];
    case "address":
      return [scope.family];
    case "name":
      return scope.families;
  }
}

/**
 * Whether two listeners on one TCP port would meet: either binds every interface of a family the other
 * may bind in, or both bind the same address. 127.0.0.1 and ::1 do not meet (another family), and
 * "localhost" is either loopback only; any other name may resolve to any address, so it is taken as
 * meeting every address and name: a doubtful case is refused.
 */
function bindsOverlap(a: string, b: string): boolean {
  const x = bindScope(a);
  const y = bindScope(b);
  const shareFamily = scopeFamilies(x).some((f) => scopeFamilies(y).includes(f));
  if (!shareFamily) {
    return false;
  }
  if (x.kind === "any" || y.kind === "any" || x.kind === "v4-any" || y.kind === "v4-any") {
    return true;
  }
  if (x.kind === "name" || y.kind === "name") {
    const named = x.kind === "name" ? x : (y as Extract<BindScope, { kind: "name" }>);
    const other = named === x ? y : x;
    if (other.kind === "address" && named.name === "localhost") {
      return other.address === "127.0.0.1" || other.address === "::1";
    }
    return true;
  }
  return x.family === y.family && x.address === y.address;
}

/**
 * The native bridge (TCP) on this server's own HTTP/MCP port and an interface it listens on: it could
 * never listen (EADDRINUSE) once HTTP is up, and at startup (the plugins start before the HTTP server
 * listens) it would take the port from the dashboard. Distinct interfaces (bridgeBindAddress and the
 * HTTP bind host) are fine. The message names the setting, as a schema issue does; null when fine.
 */
export function bridgeHttpPortClash(
  config: Pick<WingConfig, "bridgeEnabled" | "bridgeNative" | "bridgeNativePort" | "bridgeBindAddress">,
  http: HttpListen | null,
): string | null {
  if (!http || !config.bridgeEnabled || !config.bridgeNative || config.bridgeNativePort !== http.port) {
    return null;
  }
  if (!bindsOverlap(config.bridgeBindAddress, http.host)) {
    return null;
  }
  return `bridgeNativePort: port ${http.port} is this server's own web and MCP port, so the native bridge cannot listen there: pick another native port (e.g. 3222).`;
}

/** The interface `bridgeBindAddress` names: every one is empty, 0.0.0.0 being the same (the listeners bind it for an empty one); spaces around it are none of it. */
export function listenInterface(bindAddress: string): string {
  const address = bindAddress.trim();
  return address === "0.0.0.0" ? "" : address;
}

/**
 * The bridge's interface set to an IPv6 address with the OSC bridge on: its sockets are IPv4 only, as
 * the console's are, so it could never listen there. Null when fine.
 */
export function bridgeBindFamilyProblem(config: Pick<WingConfig, "bridgeEnabled" | "bridgeOsc" | "bridgeBindAddress">): string | null {
  if (!config.bridgeEnabled || !config.bridgeOsc || net.isIP(resolverSpelling(config.bridgeBindAddress)) !== 6) {
    return null;
  }
  return `"${config.bridgeBindAddress}" is an IPv6 address: the bridge listens for OSC apps on IPv4 only, so use this machine's IPv4 address, or leave it empty for every interface.`;
}

/** The meter listen port on a port held by something else: that setting, and why. */
export interface MeterUdpPortClash {
  /** The other setting holding the port (the one to report the clash on when the meter port was not changed). */
  other: "bridgeOscPort" | "bridgeNativePort" | "oscPort" | "discoveryPort" | "sync.peerOscPort";
  /** The port both want. */
  port: number;
  /** Why, naming both settings (no field prefix: see validateConfigChange). */
  message: string;
}

/**
 * The meter listen port (meterUdpPort: UDP, bound by this server on every interface for the console's
 * meter frames) on a UDP port something else on this machine holds: the bridge's OSC port (bridgeOsc
 * on), its WING? responder on the native port (bridgeNative and bridgeDiscovery on), or console A's or
 * console B's OSC or discovery port when that console runs on this machine. The meter client would
 * fail to bind (EADDRINUSE) and try again forever. Fails closed, as syncPeerBridgeClash: an interface
 * of the bridge's own (bridgeBindAddress) is not taken as keeping them apart. Every clash (one per other
 * setting), so that a new one is told from one already saved. [] when fine.
 */
export function meterUdpPortClashes(
  config: Pick<
    WingConfig,
    "host" | "oscPort" | "discoveryPort" | "meterUdpPort" | "bridgeEnabled" | "bridgeOsc" | "bridgeOscPort" | "bridgeNative" | "bridgeNativePort" | "bridgeDiscovery" | "sync"
  >,
): MeterUdpPortClash[] {
  const port = config.meterUdpPort;
  const clashes: MeterUdpPortClash[] = [];
  // Out of range, it is refused as such.
  if (!isPort(port)) {
    return clashes;
  }
  const clash = (other: MeterUdpPortClash["other"], what: string): number => clashes.push({
    other,
    port,
    message: `UDP port ${port} is both the meter port (meterUdpPort) and ${what}, so the meters could not be received: pick another port for one of them (e.g. meter port 14135).`,
  });
  if (config.bridgeEnabled && config.bridgeOsc && config.bridgeOscPort === port) {
    clash("bridgeOscPort", "the bridge's OSC port (bridgeOscPort)");
  }
  if (config.bridgeEnabled && config.bridgeNative && config.bridgeDiscovery && config.bridgeNativePort === port) {
    clash("bridgeNativePort", "where the bridge answers discovery (bridgeNativePort)");
  }
  if (isThisMachine(config.host) && config.oscPort === port) {
    clash("oscPort", "the OSC port of the console, which runs on this machine (oscPort)");
  }
  if (isThisMachine(config.host) && config.discoveryPort === port) {
    clash("discoveryPort", "the discovery port of the console, which runs on this machine (discoveryPort)");
  }
  const peer = config.sync;
  if (peer?.peerHost && isThisMachine(peer.peerHost) && peer.peerOscPort === port) {
    clash("sync.peerOscPort", "the OSC port of the second console, which runs on this machine (sync.peerOscPort)");
  }
  return clashes;
}

/** Whether `value` is a port something can listen on. */
export function isPort(value: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= 65535;
}

/**
 * Port clashes the bridge would only discover when binding, reported at save time instead. The
 * console's own ports matter only when the console runs on this machine (fake-wing in development):
 * a bridge listening on them would answer this server's own requests.
 */
function refineBridge(
  config: { host: string; oscPort: number; discoveryPort: number; meterTcpPort: number; bridgeOsc: boolean; bridgeNative: boolean; bridgeDiscovery: boolean; bridgeOscPort: number; bridgeNativePort: number },
  ctx: z.RefinementCtx,
): void {
  const issue = (path: string, message: string) => ctx.addIssue({ code: "custom", path: [path], message });
  // A port out of range is refused as such: nothing listens on it, so it clashes with nothing.
  const oscPort = isPort(config.bridgeOscPort) && config.bridgeOsc ? config.bridgeOscPort : null;
  const nativePort = isPort(config.bridgeNativePort) && config.bridgeNative ? config.bridgeNativePort : null;
  // The OSC bridge is UDP, the native one TCP: the same number is no clash, except with the native
  // bridge's WING? responder (discovery), UDP on the native port.
  if (oscPort !== null && config.bridgeDiscovery && oscPort === nativePort) {
    issue("bridgeNativePort", "With discovery on, the bridge's OSC and native ports must differ (both listen on UDP).");
  }
  const consoleIsLocal = isThisMachine(config.host);
  if (!consoleIsLocal) {
    return;
  }
  // As the bridge binds them (see syncPeerBridgeClash for console B): the OSC bridge is UDP on
  // bridgeOscPort; the native bridge TCP on bridgeNativePort, its WING? responder UDP there (native and
  // discovery both on; discovery alone listens on nothing). The console: UDP OSC and discovery, TCP native.
  const consoleUdp = new Set([config.oscPort, config.discoveryPort]);
  if (oscPort !== null && consoleUdp.has(oscPort)) {
    issue("bridgeOscPort", `The console runs on this machine and already uses port ${oscPort}: pick another bridge OSC port (e.g. 3223).`);
  }
  if (nativePort !== null && (config.meterTcpPort === nativePort || (config.bridgeDiscovery && consoleUdp.has(nativePort)))) {
    issue("bridgeNativePort", `The console runs on this machine and already uses port ${nativePort}: pick another bridge native port (e.g. 3222).`);
  }
}

/** "1,2, 5" -> [1, 2, 5]; anything that is not a positive integer is dropped. */
function envIndexList(name: string): number[] {
  return getEnvString(name, "")
    .split(",")
    .map((part) => Number(part.trim()))
    .filter((n) => Number.isInteger(n) && n >= 1);
}

export function wingConfigJsonSchema(): object {
  // The input side, so fields with a default stay out of `required` as they
  // did with zod-to-json-schema: the dashboard's schema-driven form (and
  // getConfigSchema()'s contract) walks this flat object schema directly.
  const schema = z.toJSONSchema(WingConfigSchema, { io: "input", target: "draft-7" }) as { properties?: Record<string, Record<string, unknown>> };
  // Absent from a config saved before it existed: what applies then is the environment's value, so
  // the form shows that one, not an unticked box.
  const strict = schema.properties?.oscStrictSourcePort;
  if (strict) {
    strict.default = envStrictSourcePort();
  }
  return schema;
}

/** What PATCH reads off the config's JSON schema, computed once (the schema is static). */
let schemaFacts: { leaf: ReadonlySet<string>; required: ReadonlySet<string> } | null = null;

function configSchemaFacts(): { leaf: ReadonlySet<string>; required: ReadonlySet<string> } {
  if (schemaFacts) {
    return schemaFacts;
  }
  const schema = wingConfigJsonSchema() as { properties?: Record<string, { type?: unknown }>; required?: unknown };
  const leaf = new Set(
    Object.entries(schema.properties ?? {})
      .filter(([, property]) => typeof property.type === "string" && ["string", "number", "integer", "boolean"].includes(property.type))
      .map(([key]) => key),
  );
  const required = new Set(Array.isArray(schema.required) ? schema.required.filter((key): key is string => typeof key === "string") : []);
  schemaFacts = { leaf, required };
  return schemaFacts;
}

/**
 * The settings PATCH /api/plugins/wing/config edits (the Config tab's own): the top-level fields
 * whose value is a string, a number or a boolean. Not `sync` (the Sync tab's, with its own route and
 * confirm), nor the lists and maps other tabs and tools own (profiles, safes, the box map...), nor the
 * server's own record (bridgeLastActiveRouting).
 */
export function configLeafSettings(): ReadonlySet<string> {
  return configSchemaFacts().leaf;
}

/** The settings the config schema requires: no default for PATCH's null (`host`). */
export function configRequiredSettings(): ReadonlySet<string> {
  return configSchemaFacts().required;
}

/** WING_OSC_STRICT_SOURCE_PORT: what `oscStrictSourcePort` means when a config does not set it. */
export function envStrictSourcePort(): boolean {
  return getEnvBool("WING_OSC_STRICT_SOURCE_PORT", false);
}

/** The source-port check in force for `config`: its own setting, else the environment's (envStrictSourcePort). */
export function effectiveStrictSourcePort(config: Pick<WingConfig, "oscStrictSourcePort">): boolean {
  return config.oscStrictSourcePort ?? envStrictSourcePort();
}

/**
 * Builds the default config from process.env, used only:
 * - on first boot (nothing persisted yet in the config store), and
 * - as a fallback if `configStore.get()` returns nothing.
 * Once persisted, the dashboard/config store is the source of truth.
 */
export function defaultWingConfigFromEnv(): WingConfig {
  const fields = {
    host: envWingHost(),
    oscPort: getEnvInt("WING_OSC_PORT", 2223),
    oscStrictSourcePort: envStrictSourcePort(),
    discoveryPort: getEnvInt("WING_DISCOVERY_PORT", 2222),
    meterTcpPort: getEnvInt("WING_METER_TCP_PORT", 2222),
    meterUdpPort: getEnvInt("WING_METER_UDP_PORT", 14135),
    warmCacheOnConnect: true,
    oscMirrorEnabled: getEnvBool("WING_OSC_MIRROR_ENABLED", false),
    oscMirrorHost: getEnvString("WING_OSC_MIRROR_HOST", ""),
    oscMirrorPort: getEnvInt("WING_OSC_MIRROR_PORT", 0),
    showMode: getEnvBool("WING_SHOW_MODE", false),
    boxMap: {},
    bridgeEnabled: getEnvBool("WING_BRIDGE_ENABLED", false),
    bridgeOsc: getEnvBool("WING_BRIDGE_OSC", true),
    bridgeNative: getEnvBool("WING_BRIDGE_NATIVE", false),
    bridgeOscPort: getEnvInt("WING_BRIDGE_OSC_PORT", 2223),
    bridgeNativePort: getEnvInt("WING_BRIDGE_NATIVE_PORT", 2222),
    bridgeDiscovery: getEnvBool("WING_BRIDGE_DISCOVERY", false),
    bridgeBindAddress: getEnvString("WING_BRIDGE_BIND_ADDRESS", ""),
    bridgeName: getEnvString("WING_BRIDGE_NAME", ""),
    bridgeAdvertiseHost: getEnvString("WING_BRIDGE_ADVERTISE_HOST", ""),
    bridgeSerialMode: getEnvString("WING_BRIDGE_SERIAL_MODE", "derived") === "real" ? "real" : "derived",
    bridgeProtectGlobal: getEnvBool("WING_BRIDGE_PROTECT_GLOBAL", true),
    bridgeSafes: {
      ch: envIndexList("WING_BRIDGE_SAFE_CH"),
      aux: envIndexList("WING_BRIDGE_SAFE_AUX"),
      bus: envIndexList("WING_BRIDGE_SAFE_BUS"),
      main: envIndexList("WING_BRIDGE_SAFE_MAIN"),
      mtx: envIndexList("WING_BRIDGE_SAFE_MTX"),
      dca: envIndexList("WING_BRIDGE_SAFE_DCA"),
    },
  };
  const parsed = WingConfigSchema.safeParse(fields);
  if (parsed.success) {
    return parsed.data;
  }
  // Never throws: this is the fallback start() and every save before it lean on, so a bad variable
  // costs its own field (back to the schema default), not the boot.
  let accepted: Record<string, unknown> = { host: "" };
  const refused: string[] = [];
  for (const [field, value] of Object.entries(fields)) {
    const candidate = { ...accepted, [field]: value };
    if (WingConfigSchema.safeParse(candidate).success) {
      accepted = candidate;
    } else {
      refused.push(field);
    }
  }
  logEnvProblemOnce(`fields:${refused.join(",")}`, `[wing-config] environment settings refused and left at their default: ${refused.join(", ")} (${describeIssues(parsed.error.issues)}).`);
  return WingConfigSchema.parse(accepted);
}

/** Each distinct problem with the environment is logged once, not on every fallback built from it. */
const loggedEnvProblems = new Set<string>();
function logEnvProblemOnce(key: string, message: string): void {
  if (loggedEnvProblems.has(key)) {
    return;
  }
  loggedEnvProblems.add(key);
  console.error(message);
}

/**
 * WING_HOST as the config takes it: normalised like the `host` field, or "" (logged once) when it
 * could never be a console's address (a scheme, a path, host:port...) or is malformed as a new
 * value would be refused (hostFormatProblem: IPv6, "a..b", "127.1"). Never throws: a bad variable must not stop the server from booting on a valid
 * stored config, nor from booting at all (the Config tab is where the host is then set).
 */
export function envWingHost(): string {
  const host = normalizePeerHost(getEnvString("WING_HOST", ""));
  const problem = hostDanger(host, "WING_HOST", "WING_OSC_PORT") ?? hostFormatProblem(host, "WING_HOST");
  if (!problem) {
    return host;
  }
  logEnvProblemOnce(`host:${host}`, `[wing-config] WING_HOST ignored (treated as not set): ${problem}`);
  return "";
}

/** The bridge fields at their defaults — for building a full WingConfig by hand (tests, fixtures). */
export function bridgeConfigDefaults(): Pick<WingConfig, Extract<keyof WingConfig, `bridge${string}`>> {
  return {
    bridgeEnabled: false,
    bridgeOsc: true,
    bridgeNative: false,
    bridgeOscPort: 2223,
    bridgeNativePort: 2222,
    bridgeDiscovery: false,
    bridgeBindAddress: "",
    bridgeName: "",
    bridgeAdvertiseHost: "",
    bridgeSerialMode: "derived",
    bridgeProtectGlobal: true,
    bridgeSafes: emptyBridgeSafes(),
    bridgeSafesMode: "blacklist",
    bridgeSafesScope: "mix",
    bridgeProfiles: [],
    bridgeDefaultConsole: "A",
    bridgeAllowedOrigins: [],
  };
}
