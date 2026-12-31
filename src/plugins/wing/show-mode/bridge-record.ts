// What the server keeps of the bridge's last run (config.bridgeLastActiveRouting): its shape, how a
// stored one is read, what a save writes in it (lastActiveRoutingFor), and what was in force before a
// change, read from the config while the bridge runs, else from the record (recorded*, lastRoutingOf).
// No gate here: bridge-routing-gate.ts and bridge-rights-gate.ts compare what this reads.

import { z } from "zod";
import { consoleHost } from "../wing-console-address.js";
import { BRIDGE_CONSOLES, BridgeProfileSchema, BridgeSafesSchema, listenInterface, type BridgeConsole, type BridgeProfile, type BridgeSafes, type WingConfig } from "../wing-config.js";
import { consoleAAddress, type ConsoleAAddress } from "./console-a.js";

/** The bridge's listeners (ListenerKind, wing-bridge-listeners.ts), whose keys all hold console A's address. */
export type BridgeListener = "osc" | "native" | "discovery";
type LastConsoleA = { [K in BridgeListener]?: ConsoleAAddress | undefined };

/** The bridge's own settings in a listener's key (each listener has some of them: BRIDGE_LISTENERS). */
export interface ListenerSettings {
  port?: number | undefined;
  bindAddress?: string | undefined;
  name?: string | undefined;
  advertiseHost?: string | undefined;
  serialMode?: string | undefined;
}
type LastListeners = { [K in BridgeListener]?: ListenerSettings | undefined };

/**
 * A profile as the rights gate reads it, and as the record keeps it (`lastRights`): all of it but the
 * console, which is the routing's. By omission, so that a field added to a profile is read here too.
 */
export type ProfileRightsView = Omit<BridgeProfile, "console">;

/** What bridged apps may change: the global safes (which strips are marked, how they read, what is locked with them) and the profiles. */
export interface BridgeRights {
  safesMode: WingConfig["bridgeSafesMode"];
  safesScope: WingConfig["bridgeSafesScope"];
  protectGlobal: boolean;
  safes: BridgeSafes;
  profiles: ProfileRightsView[];
}
/** BridgeRights as recorded: an older server's record lacks the strips and the profiles, or says only whether any strip was marked. */
export type RecordedRights = Omit<BridgeRights, "safes" | "profiles"> & { [K in "safes" | "profiles"]?: BridgeRights[K] | undefined } & { marked?: boolean | undefined };

export const rightsOf = (config: WingConfig): BridgeRights => ({
  safesMode: config.bridgeSafesMode,
  safesScope: config.bridgeSafesScope,
  protectGlobal: config.bridgeProtectGlobal,
  safes: config.bridgeSafes,
  profiles: config.bridgeProfiles.map(({ console: _routing, ...rights }) => rights),
});

/** Where devices go besides console A's address: the default console, the profiles' and console B's address. */
type DeviceRouting = Pick<BridgeRoutingView, "defaultConsole" | "profiles" | "peerHost" | "peerOscPort">;
type ProfileRoutingView = Pick<BridgeProfile, "id" | "name" | "match" | "console">;

/**
 * What decides which console each bridged device reaches: console A's address, the default console,
 * the profiles' criteria, order and consoles, and console B's address. Built from a saved config or
 * from the settings the bridge runs with.
 */
export interface BridgeRoutingView {
  host: string;
  /**
   * Console A's OSC port. Optional: a record saved before it was kept (config.bridgeLastActiveRouting
   * written by an older server) has none, and then the port is not compared, only the host.
   */
  oscPort?: number | undefined;
  /**
   * The consoles' native port (config.meterTcpPort: console A's, and console B's, which the WING
   * serves at the same port), only while the native bridge runs (on, console A having an
   * address): otherwise it moves no tablet. Absent:
   * not compared (the native bridge off, or a record saved by an older server).
   */
  nativePort?: number | undefined;
  /**
   * Recorded only (config.bridgeLastActiveRouting) while the native bridge is off: the native port it
   * last ran with, so turning it back on after the port moved is a move (see recordedPort).
   * Absent: not known (never on, or a record saved by an older server).
   */
  lastNativePort?: number | undefined;
  /**
   * Console A's discovery port (config.discoveryPort), only while the bridge answers discovery
   * (native bridge and discovery on): it asks console A there who it is, and tablets no longer find the
   * bridge when that is not where the console answers. Absent: not compared.
   */
  discoveryPort?: number | undefined;
  /** Recorded only, as lastNativePort: the discovery port the bridge last answered discovery with, while it does not. */
  lastDiscoveryPort?: number | undefined;
  /**
   * Recorded only, as lastNativePort: console A's address each listener now off last ran for, so
   * turning it back on for another console A is asked for (see recordedConsoleA).
   */
  lastConsoleA?: LastConsoleA | undefined;
  /**
   * Recorded only: the settings each listener runs with or, off, last ran with, so turning it back on
   * with others is asked for as changing them while it runs is (see recordedSettings). One not in it
   * never ran; one there without its settings ran, or may have, with settings nobody knows. Absent (a
   * record saved by an older server, or a part of it that cannot be read): not known for any, and one
   * turned back on is asked for whatever its settings are, as with a routing that cannot be read.
   */
  lastListeners?: LastListeners | undefined;
  /**
   * Recorded only: what bridged apps could change when the bridge last ran, so turning it back on more
   * restricted is asked for as restricting it while it runs is. Absent (a record saved by an older
   * server, or that part unreadable), or lacking a part: see rightsBefore.
   */
  lastRights?: RecordedRights | undefined;
  /**
   * Recorded only, while none of the bridge's listeners runs: where devices went when one last did, so
   * turning one back on after console B, the default console or a profile's routing changed is asked for
   * (see lastRoutingOf). Absent: one runs, or none ever did, or not known (an older server's record).
   */
  lastRouting?: DeviceRouting | undefined;
  defaultConsole: BridgeConsole;
  profiles: ProfileRoutingView[];
  peerHost: string;
  peerOscPort: number;
}

// A part that is not what it should be is left out on its own: the others still count.
const lenient = <T extends z.ZodType>(schema: T) => schema.optional().catch(undefined);
const ConsoleAAddressSchema = lenient(z.object({ host: z.string(), oscPort: z.number() }));
// Not read, it still says that the listener ran: with settings not known.
const ListenerSettingsSchema = z
  .object({ port: lenient(z.number()), bindAddress: lenient(z.string().transform(listenInterface)), name: lenient(z.string()), advertiseHost: lenient(z.string()), serialMode: lenient(z.string()) })
  .optional()
  .catch({});

/**
 * `schema` with every field required: a default is for what a save leaves out, and this server's record is
 * written whole, so a field gone from it is lost, never what the default says (a profile's `console` erased is
 * not console A). At every depth of objects, and there only: a default, or an optional field, inside an array,
 * a union, a pipe or an optional object is left as it is (BridgeProfileSchema has none; one added there would
 * need its case here, or what is erased of it reads as never set).
 * `said`: an optional field too, which the record then says it has not (null, saidWhole): a profile's IP erased
 * would leave it matching every device.
 */
function withoutDefaults<T extends z.ZodType>(schema: T, said = false): T {
  const bare = (type: unknown): unknown => {
    if (type instanceof z.ZodDefault) {
      return bare(type.unwrap());
    }
    if (said && type instanceof z.ZodOptional) {
      return (type.unwrap() as z.ZodType).nullable().transform((value) => value ?? undefined);
    }
    return type instanceof z.ZodObject ? z.object(Object.fromEntries(Object.entries(type.shape).map(([key, field]) => [key, bare(field)])) as z.ZodRawShape) : type;
  };
  return bare(schema) as T;
}

// Picked from the profile's own schema, every field the views read: one added to a view and not here does
// not compile (the record would be read without it), one added to a profile has its default there (in an
// older server's record; in one of this version it is lost: raise RECORD_VERSION and read it with its default).
const ProfileRoutingSchema = BridgeProfileSchema.pick({ id: true, name: true, match: true, console: true } satisfies Record<keyof ProfileRoutingView, true>);
const ProfileRightsSchema = BridgeProfileSchema.pick({
  id: true, name: true, match: true, mode: true, scope: true, applyGlobal: true, allow: true, safes: true,
} satisfies Record<keyof ProfileRightsView, true>);

/** The record's schemas, `read` applied to what is a config's own in it (profiles, safe strips): its defaults kept, or not. */
function recordSchemas(read: <T extends z.ZodType>(schema: T) => T) {
  const routing = z.object({
    defaultConsole: z.enum(BRIDGE_CONSOLES),
    profiles: z.array(read(ProfileRoutingSchema)),
    peerHost: z.string(),
    peerOscPort: z.number(),
  });
  const rights = z.object({
    safesMode: z.enum(["blacklist", "whitelist"]),
    safesScope: z.enum(["mix", "full"]),
    protectGlobal: z.boolean(),
    marked: lenient(z.boolean()),
    safes: lenient(read(BridgeSafesSchema)),
    profiles: lenient(z.array(read(ProfileRightsSchema))),
  });
  /** What the record says of each part of the bridge, readable whatever has become of its routing. */
  const parts = z.object({
    host: lenient(z.string()),
    oscPort: lenient(z.number()),
    nativePort: lenient(z.number()),
    lastNativePort: lenient(z.number()),
    discoveryPort: lenient(z.number()),
    lastDiscoveryPort: lenient(z.number()),
    lastConsoleA: lenient(z.object({ osc: ConsoleAAddressSchema, native: ConsoleAAddressSchema, discovery: ConsoleAAddressSchema })),
    lastListeners: lenient(z.object({ osc: ListenerSettingsSchema, native: ListenerSettingsSchema, discovery: ListenerSettingsSchema })),
    lastRights: lenient(rights),
    lastRouting: lenient(routing),
  });
  return { parts, view: parts.extend({ host: z.string(), ...routing.shape }) };
}

/** An older server's record may lack a field a profile had not yet: its default then. */
const OLDER_RECORD = recordSchemas((schema) => schema);
/** A record of version 1: whole, but a criterion a profile lacks is not said to be (read as it always was). */
const WHOLE_RECORD = recordSchemas((schema) => withoutDefaults(schema));
/** This version's, and one whose version is damaged: whole, each criterion a profile lacks said (null). */
const SAID_RECORD = recordSchemas((schema) => withoutDefaults(schema, true));
type RecordedParts = z.infer<typeof OLDER_RECORD.parts>;

/** Whether `record` says which parts it holds, damaged as that may be: not an older server's. */
function saysItsParts(record: unknown): boolean {
  const { version, parts } = (typeof record === "object" && record !== null ? record : {}) as { version?: unknown; parts?: unknown };
  return version !== undefined || parts !== undefined;
}

function schemasOf(record: unknown): typeof OLDER_RECORD {
  if (!saysItsParts(record)) {
    return OLDER_RECORD;
  }
  return (record as { version?: unknown }).version === 1 ? WHOLE_RECORD : SAID_RECORD;
}

type OptionalKeys<T> = { [K in keyof T]-?: undefined extends T[K] ? K : never }[keyof T] & string;
type InPart<K extends keyof RecordedParts> = OptionalKeys<NonNullable<RecordedParts[K]>>;
/**
 * Every optional part of the schema: at its root (but the host, which the routing needs, and `lastConsoleA`, whose
 * own parts say it all) and inside the parts that have some (but `marked`, which only an older server's record has).
 */
export type RecordPart =
  | Exclude<keyof RecordedParts, "host" | "lastConsoleA">
  | `lastConsoleA.${InPart<"lastConsoleA">}`
  | `lastListeners.${InPart<"lastListeners">}`
  | `lastRights.${Exclude<InPart<"lastRights">, "marked">}`;

/**
 * The optional parts a record may hold, as its `parts` names those it does. A record that does not say which
 * (an older server's: no `version`, no `parts`) is read without the ones it lacks; in one that does, a part it
 * names that is gone or cannot be read is lost (lostParts), and show mode asks rather than not compare it.
 */
const RECORD_PARTS = Object.keys({
  oscPort: true, nativePort: true, lastNativePort: true, discoveryPort: true, lastDiscoveryPort: true,
  "lastConsoleA.osc": true, "lastConsoleA.native": true, "lastConsoleA.discovery": true,
  lastListeners: true, "lastListeners.osc": true, "lastListeners.native": true, "lastListeners.discovery": true,
  lastRights: true, "lastRights.safes": true, "lastRights.profiles": true,
  lastRouting: true,
} satisfies Record<RecordPart, true>) as RecordPart[];
/** 2: a profile's criteria are all in it, null for the ones it has not. */
const RECORD_VERSION = 2;

/** `parts`' part, undefined when it has none. */
function partIn(parts: object, part: RecordPart): unknown {
  return part.split(".").reduce<unknown>((within, key) => (within as Record<string, unknown> | undefined)?.[key], parts);
}

/**
 * The parts `config`'s record (config.bridgeLastActiveRouting) says it holds and that cannot be read from
 * it: a config file edited by hand, or damaged. Which ones it holds not being readable either, every part
 * it lacks. None for an older server's record, nor for one with no routing in it (unreadableRecord).
 */
export function lostParts(config: WingConfig): RecordPart[] {
  const { version, parts } = config.bridgeLastActiveRouting ?? {};
  if (!saysItsParts(config.bridgeLastActiveRouting)) {
    return [];
  }
  const read = recordedParts(config);
  const lacking = RECORD_PARTS.filter((part) => partIn(read, part) === undefined);
  return typeof version === "number" && Array.isArray(parts) ? lacking.filter((part) => parts.includes(part)) : lacking;
}

/**
 * Of the parts lost in `previous`'s record, before a save, those still not known once the bridge has run as
 * `ran`: what a listener off there last ran with, and where devices went with none on. Kept as lost in the
 * record saved, never made up from what is left: turning that listener on asks, whatever was saved since.
 */
function stillLost(previous: WingConfig, ran: WingConfig): RecordPart[] {
  const lost = lostParts(previous);
  // Off in `ran`, and not running until this save: that one's settings are `previous`'s own.
  const off = BRIDGE_LISTENERS.filter((listener) => !listener.on(ran) && !(previous.bridgeEnabled && listener.on(previous))).map(({ kind }) => kind);
  const parts = new Set<RecordPart>();
  for (const part of lost) {
    if (part === "oscPort") {
      // With the host, the console A of the listeners that ran as the bridge was turned off (recordedConsoleA).
      (previous.bridgeEnabled ? [] : off).forEach((kind) => parts.add(`lastConsoleA.${kind}`));
    } else if (part === "nativePort" || part === "lastNativePort") {
      off.filter((kind) => kind === "native").forEach(() => parts.add("lastNativePort"));
    } else if (part === "discoveryPort" || part === "lastDiscoveryPort") {
      off.filter((kind) => kind === "discovery").forEach(() => parts.add("lastDiscoveryPort"));
    } else if (part === "lastRouting" ? off.length === BRIDGE_LISTENERS.length : off.some((kind) => part.endsWith(`.${kind}`))) {
      parts.add(part);
    }
  }
  return [...parts];
}

/** `profiles` as they are recorded: every criterion said, null for one a profile has not, so that one erased is seen. */
function saidWhole<P extends Pick<BridgeProfile, "match">>(profiles: readonly P[]): object[] {
  return profiles.map(({ match, ...profile }) => {
    const said = { ip: match.ip ?? null, mac: match.mac ?? null, model: match.model ?? null } satisfies Record<keyof BridgeProfile["match"], string | null>;
    return { ...profile, match: said };
  });
}

/** `record` as it is saved, saying which parts it holds; `lost` ones left out of it and named all the same. */
function sealed(record: BridgeRoutingView, lost: readonly RecordPart[]): Record<string, unknown> {
  const { profiles, lastRights, lastRouting } = record;
  const saved = asSaved<Record<string, unknown>>({
    ...record,
    profiles: saidWhole(profiles),
    lastRights: lastRights && { ...lastRights, profiles: lastRights.profiles && saidWhole(lastRights.profiles) },
    lastRouting: lastRouting && { ...lastRouting, profiles: saidWhole(lastRouting.profiles) },
  });
  for (const part of lost) {
    const [key = "", kind] = part.split(".");
    const within = kind === undefined ? saved : saved[key];
    if (typeof within === "object" && within !== null) {
      delete (within as Record<string, unknown>)[kind ?? key];
    }
  }
  return { ...saved, version: RECORD_VERSION, parts: RECORD_PARTS.filter((part) => lost.includes(part) || partIn(saved, part) !== undefined) };
}

/** `value` as it is once saved: without its undefined fields. */
function asSaved<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/**
 * A saved routing view (config.bridgeLastActiveRouting), or null when absent or without a routing that
 * can be read (see unreadableRecord). An optional part that cannot be is left out.
 */
export function parseRoutingView(saved: unknown): BridgeRoutingView | null {
  const parsed = schemasOf(saved).view.safeParse(saved);
  return parsed.success ? asSaved(parsed.data) : null;
}

export function recordedParts(config: WingConfig): RecordedParts {
  const parsed = schemasOf(config.bridgeLastActiveRouting).parts.safeParse(config.bridgeLastActiveRouting);
  return parsed.success ? asSaved(parsed.data) : {};
}

/** There is a record, and the routing in it cannot be read (a config file edited by hand): the gate asks rather than compare nothing. */
export function unreadableRecord(config: WingConfig): boolean {
  return config.bridgeLastActiveRouting !== undefined && parseRoutingView(config.bridgeLastActiveRouting) === null;
}

/**
 * What config.bridgeLastActiveRouting is after saving `next` over `previous`: the routing of `next`
 * while the bridge is on, the routing it ran with when this save turns it off, and otherwise what
 * was recorded before — never what the saved body carries (it is the server's record, not a
 * setting). One that cannot be read, or a part of it (lostParts), stays as it is while the bridge is off:
 * another save does not make it a bridge that never ran. Undefined: nothing is known. `confirmed`: show
 * mode asked about this save and the operator said yes (assertConfigChangeAllowed), see lastListenersOf.
 */
export function lastActiveRoutingFor(
  previous: WingConfig | null | undefined,
  next: WingConfig,
  { confirmed = false }: { readonly confirmed?: boolean } = {},
): Record<string, unknown> | undefined {
  // The config the bridge runs or last ran with; null: neither, the record stays.
  const ran = next.bridgeEnabled ? next : previous?.bridgeEnabled ? previous : null;
  const view = ran ? routingViewOfConfig(ran) : parseRoutingView(previous?.bridgeLastActiveRouting);
  if (!view || (!ran && previous && lostParts(previous).length > 0)) {
    return previous?.bridgeLastActiveRouting;
  }
  // The native bridge (or its discovery) off: the port it last ran with is carried over, save after save.
  const lastNativePort = view.nativePort === undefined && previous ? recordedPort(previous, NATIVE_PORT) : undefined;
  const lastDiscoveryPort = view.discoveryPort === undefined && previous ? recordedPort(previous, DISCOVERY_PORT) : undefined;
  const record: BridgeRoutingView = {
    ...view,
    lastNativePort,
    lastDiscoveryPort,
    lastConsoleA: ran && previous ? lastConsoleAOf(ran, previous) : view.lastConsoleA,
    lastListeners: ran ? lastListenersOf(ran, previous, confirmed) : view.lastListeners,
    lastRights: ran ? rightsOf(ran) : view.lastRights,
    lastRouting: ran ? (listenersRun(ran) || !previous ? undefined : lastRoutingOf(previous)) : view.lastRouting,
  };
  return sealed(record, ran && previous ? stillLost(previous, ran) : []);
}

/** The bridge's listeners, in the order they are started, and the words of their reasons. */
export const BRIDGE_LISTENERS: readonly {
  readonly kind: BridgeListener;
  readonly what: string;
  /** Whether `config` has it run while the bridge is on: without console A's host, only the OSC bridge does. */
  readonly on: (config: WingConfig) => boolean;
  /**
   * The bridge's own settings in its key. With console A's address and ports, compared apart, all that
   * a key holds (LISTENERS, wing-bridge-listeners.ts); discovery's also holds the native port, which
   * the native bridge's says.
   */
  readonly settings: (config: WingConfig) => ListenerSettings;
}[] = [
  { kind: "osc", what: "OSC bridge", on: (config) => config.bridgeOsc, settings: (config) => ({ port: config.bridgeOscPort, bindAddress: listenInterface(config.bridgeBindAddress) }) },
  { kind: "native", what: "native bridge", on: nativeRuns, settings: (config) => ({ port: config.bridgeNativePort, bindAddress: listenInterface(config.bridgeBindAddress) }) },
  {
    kind: "discovery",
    what: "discovery",
    on: (config) => nativeRuns(config) && config.bridgeDiscovery,
    settings: (config) => ({ name: config.bridgeName, advertiseHost: config.bridgeAdvertiseHost, serialMode: config.bridgeSerialMode }),
  },
];

function nativeRuns(config: WingConfig): boolean {
  return config.bridgeNative && consoleHost(config.host) !== "";
}

/** Whether any of the bridge's listeners runs in `config`. */
export function listenersRun(config: WingConfig): boolean {
  return config.bridgeEnabled && BRIDGE_LISTENERS.some((listener) => listener.on(config));
}

const deviceRouting = ({ defaultConsole, profiles, peerHost, peerOscPort }: BridgeRoutingView): DeviceRouting => ({ defaultConsole, profiles, peerHost, peerOscPort });

/**
 * Where devices go in `config` while a listener of the bridge runs, else where they went when one last
 * did, as recorded (config.bridgeLastActiveRouting). Undefined: none ever ran, as far as is known. A
 * record of an older server says nothing of it: `config`'s own routing then, or, the bridge off, the
 * one recorded with the bridge.
 */
export function lastRoutingOf(config: WingConfig): DeviceRouting | undefined {
  if (listenersRun(config)) {
    return deviceRouting(routingViewOfConfig(config));
  }
  const { lastRouting, lastListeners } = recordedParts(config);
  if (lastRouting) {
    return lastRouting;
  }
  if (config.bridgeLastActiveRouting === undefined || (lastListeners && Object.keys(lastListeners).length === 0)) {
    return undefined;
  }
  const view = config.bridgeEnabled ? routingViewOfConfig(config) : parseRoutingView(config.bridgeLastActiveRouting);
  return view ? deviceRouting(view) : undefined;
}

/**
 * Console A's address `listener` runs for in `config`, else the one it last ran for as recorded
 * (config.bridgeLastActiveRouting); undefined: not known (it never ran, or an older server's record).
 */
export function recordedConsoleA(config: WingConfig, { kind, on }: (typeof BRIDGE_LISTENERS)[number]): ConsoleAAddress | undefined {
  if (config.bridgeEnabled && on(config)) {
    return consoleAAddress(config);
  }
  const recorded = recordedParts(config);
  const last = recorded.lastConsoleA?.[kind];
  if (last || config.bridgeEnabled || recorded.host === undefined || recorded.oscPort === undefined) {
    return last;
  }
  // The bridge is off: the record is what it ran with, so for the listeners that ran then, their console A.
  // A record of an older server does not say whether the OSC bridge was one of them: taken as if it was.
  const ran = recorded.lastListeners
    ? recorded.lastListeners[kind] !== undefined
    : kind === "osc" || (recorded.host !== "" && (kind === "native" ? recorded.nativePort : recorded.discoveryPort) !== undefined);
  return ran ? { host: recorded.host, oscPort: recorded.oscPort } : undefined;
}

/**
 * The settings `listener` runs with in `config`, else those it last ran with as recorded
 * (config.bridgeLastActiveRouting); undefined: it never ran, as far as is known (no record at all). One
 * missing is not known: all of them when the record does not say what the listeners ran with (an older
 * server's, or unreadable). A listener that is on counts as running even while it has a listen error:
 * its port taken for a moment at startup does not make its apps forget the address they retry.
 */
export function recordedSettings(config: WingConfig, { kind, on, settings }: (typeof BRIDGE_LISTENERS)[number]): ListenerSettings | undefined {
  if (config.bridgeEnabled && on(config)) {
    return settings(config);
  }
  const { lastListeners } = recordedParts(config);
  return lastListeners ? lastListeners[kind] : config.bridgeLastActiveRouting === undefined ? undefined : {};
}

/**
 * The settings each listener runs with in `ran` or, off there, last ran with as known from `previous`.
 * The interface is one setting for two listeners: changed under one that runs and confirmed in show mode,
 * it is not asked for again when the other, which last ran on the same one, is turned back on. Changed
 * with nobody asked (show mode off), the other keeps the one it last ran on: its devices still have that
 * one's address, and show mode asks when it is turned back on.
 */
function lastListenersOf(ran: WingConfig, previous: WingConfig | null | undefined, confirmed: boolean): LastListeners {
  const last: LastListeners = {};
  const interfaces = new Map<string, string | undefined>();
  for (const listener of BRIDGE_LISTENERS) {
    const was = previous ? recordedSettings(previous, listener) : undefined;
    const now = listener.on(ran) ? listener.settings(ran) : undefined;
    last[listener.kind] = now ?? was;
    if (confirmed && now && was?.bindAddress !== undefined) {
      interfaces.set(was.bindAddress, now.bindAddress);
    }
  }
  for (const { kind, on } of BRIDGE_LISTENERS) {
    const settings = last[kind];
    if (settings?.bindAddress !== undefined && !on(ran)) {
      last[kind] = { ...settings, bindAddress: interfaces.get(settings.bindAddress) ?? settings.bindAddress };
    }
  }
  return last;
}

/** For each listener `ran` does not run: the console A it last ran for, as known from `previous`. Undefined: none known. */
function lastConsoleAOf(ran: WingConfig, previous: WingConfig): LastConsoleA | undefined {
  const last: LastConsoleA = {};
  for (const listener of BRIDGE_LISTENERS) {
    const address = listener.on(ran) ? undefined : recordedConsoleA(previous, listener);
    if (address) {
      last[listener.kind] = address;
    }
  }
  return Object.keys(last).length > 0 ? last : undefined;
}

/** A console port only a part of the native bridge uses: where the views keep it, and the words of its reasons. */
export interface BridgedPort {
  readonly port: "native" | "discovery";
  /** In a view: the port in use, and the one last used while it is not (records only). */
  readonly key: "nativePort" | "discoveryPort";
  readonly lastKey: "lastNativePort" | "lastDiscoveryPort";
  /** The port `config` has the running bridge use; undefined when it uses none. */
  readonly inUse: (config: WingConfig) => number | undefined;
  readonly what: string;
  /** Said of the part turned back on at another port than it last ran with. */
  readonly backOn: string;
}

export const NATIVE_PORT: BridgedPort = {
  port: "native",
  key: "nativePort",
  lastKey: "lastNativePort",
  inUse: (config) => (nativeRuns(config) ? config.meterTcpPort : undefined),
  what: "native bridge",
  backOn: "native bridge turned back on at another port",
};

export const DISCOVERY_PORT: BridgedPort = {
  port: "discovery",
  key: "discoveryPort",
  lastKey: "lastDiscoveryPort",
  inUse: (config) => (nativeRuns(config) && config.bridgeDiscovery ? config.discoveryPort : undefined),
  what: "discovery",
  backOn: "discovery turned back on at another port",
};

/**
 * The port the bridge runs with in `config` (BridgedPort.inUse, while the bridge is on), else the one
 * it last ran with as recorded (config.bridgeLastActiveRouting), else undefined.
 */
export function recordedPort(config: WingConfig, port: BridgedPort): number | undefined {
  const inUse = config.bridgeEnabled ? port.inUse(config) : undefined;
  if (inUse !== undefined) {
    return inUse;
  }
  const recorded = recordedParts(config);
  return recorded[port.key] ?? recorded[port.lastKey];
}

function portsInUse(config: WingConfig): Pick<BridgeRoutingView, "nativePort" | "discoveryPort"> {
  const nativePort = NATIVE_PORT.inUse(config);
  const discoveryPort = DISCOVERY_PORT.inUse(config);
  return { ...(nativePort === undefined ? {} : { nativePort }), ...(discoveryPort === undefined ? {} : { discoveryPort }) };
}

/**
 * What the bridge-routing gate reads of a config (also what config.bridgeLastActiveRouting records,
 * see lastActiveRoutingFor); the bridge builds its own from its settings.
 */
export function routingViewOfConfig(config: WingConfig): BridgeRoutingView {
  return {
    host: consoleHost(config.host),
    oscPort: config.oscPort,
    ...portsInUse(config),
    defaultConsole: config.bridgeDefaultConsole,
    profiles: config.bridgeProfiles.map(({ id, name, match, console }) => ({ id, name, match, console })),
    peerHost: consoleHost(config.sync?.peerHost ?? ""),
    peerOscPort: config.sync?.peerOscPort ?? 2223,
  };
}

/** What bridged apps can change in `config`, or, the bridge off, could when it last ran, as recorded. Undefined: not known. */
export function recordedRights(config: WingConfig): RecordedRights | undefined {
  return config.bridgeEnabled ? rightsOf(config) : recordedParts(config).lastRights;
}
