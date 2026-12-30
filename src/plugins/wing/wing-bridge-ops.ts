// Changing the bridge from a tool or the dashboard: what each accepts, and how it is checked and saved.
// All persist through ctx.updateConfig, the same path as the Config tab, so the change survives a
// restart and the next config save keeps it.

import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { ChangeAsks } from "#shared/change-asks.js";
import type { BridgeStatus } from "./wing-bridge.js";
import { countSafes } from "./wing-bridge-safes.js";
import { bridgeRoutingIssue, bridgeSettingsFromConfig, profileMacProblems } from "./wing-bridge-settings.js";
import { BRIDGE_CONSOLES, BridgeProfileSchema, emptyBridgeSafes, type BridgeProfile, type BridgeSafes, type WingConfig } from "./wing-config.js";
import { shownReasons, WingConfigValueError, WingConfirmRequiredError, WingNotFoundError, WingValueError } from "./wing-errors.js";
import { AUX_COUNT, BUS_COUNT, CHANNEL_COUNT, DCA_COUNT, MAIN_COUNT, MATRIX_COUNT } from "./wing-node-paths.js";
import type { WingConfigPatch, WingPluginContext } from "./wing-plugin.js";
import { bridgeChangeEffect, changeAsks, clearConfigChange, confirmedDevicesNote, type Confirmation } from "./wing-show-mode.js";

/** What `wing_bridge_configure` and `POST /bridge` accept. */
export const BRIDGE_CONFIGURE_SHAPE = {
  enabled: z.boolean().optional().describe("Turn the bridge on or off."),
  osc: z.boolean().optional().describe("Serve OSC apps (TouchOSC, Companion...)."),
  oscPort: z.number().int().min(1).max(65535).optional().describe("UDP port OSC apps connect to (2223 by default, like the console)."),
  native: z.boolean().optional().describe("Serve the console's own apps (WING-Q, Co-Pilot, WING Edit), all on one console connection."),
  nativePort: z.number().int().min(1).max(65535).optional().describe("TCP port native apps connect to (2222 by default, like the console)."),
  discovery: z.boolean().optional().describe("Answer WING? discovery (UDP, native port) so native apps list the bridge."),
  name: z.string().max(16).optional().describe('Name native apps see. Empty: the console\'s name followed by "-BR".'),
  advertiseHost: z.string().optional().describe("Address put in discovery replies. Empty: the interface facing each app."),
  serialMode: z.enum(["derived", "real"]).optional().describe('"derived" (default) advertises "<serial>-BR" so apps keep the bridge and the console apart; "real" the console\'s own.'),
  bindAddress: z.string().optional().describe("Interface to listen on, e.g. the tablet-side NIC. Empty: every interface."),
  safesMode: z
    .enum(["blacklist", "whitelist"])
    .optional()
    .describe('How the safe strips list reads for devices no profile matches: "blacklist" (default), those strips are protected; "whitelist", only those may be changed.'),
  safesScope: z.enum(["mix", "full"]).optional().describe('Reach of a whitelist, as for a profile: "mix" (default) or "full".'),
  protectGlobal: z
    .boolean()
    .optional()
    .describe("While any strip is safe, also refuse scene recall (/$ctl/lib) and /cfg writes from bridged clients."),
  defaultConsole: z
    .enum(BRIDGE_CONSOLES)
    .optional()
    .describe(
      'The console a device no profile matches is served by: "A" (default, this server\'s console) or "B" (the Sync settings\' second console, sync.peerHost; ' +
        "needed while the bridge is on). Never falls back to the other one.",
    ),
  confirm: z.boolean().optional().describe("Required while show mode is on when the change moves devices to another console, cuts off connected ones (the bridge's ports, interface, or what discovery announces, while it runs; the bridge, osc, native or discovery turned off while devices are connected), or makes more read-only for bridged apps (safesMode, safesScope \"mix\", protectGlobal on)."),
  confirmedDevices: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("With confirm: how many connected devices the operator was told this cuts off (the refusal's count). More by the time it applies: asked again."),
  dryRun: z
    .boolean()
    .optional()
    .describe(
      "Only check the change (the same refusals as a save: the native port on this server's own HTTP port, console B unset...; " +
        "and each listener it moves to a new port or interface tried on a throwaway socket, closed at once: a port taken) and answer the status as it is, with `asks`: { showMode, reasons, devices }, what show mode asks about it (the reasons and devices of its refusal), show mode on or off. Nothing saved. " +
        "A forecast, not a promise: the save may still be refused (show mode, another client's save meanwhile) or pass where this refused (a save never refuses a taken port: it reports the listener's error).",
    ),
};

const indexList = (max: number) => z.array(z.number().int().min(1).max(max)).optional();

/** What only says how to make the change, not what to change. */
const HOW: ReadonlySet<string> = new Set(["confirm", "confirmedDevices", "dryRun"] satisfies (keyof typeof BRIDGE_CONFIGURE_SHAPE)[]);

/** What `wing_bridge_set_safes` and `PUT|POST /bridge/safes` accept. */
export const BRIDGE_SAFES_SHAPE = {
  mode: z
    .enum(["replace", "add", "remove"])
    .optional()
    .describe("replace (default): the lists given become the whole set, kinds left out are cleared. add/remove: change only what is listed."),
  ch: indexList(CHANNEL_COUNT),
  aux: indexList(AUX_COUNT),
  bus: indexList(BUS_COUNT),
  main: indexList(MAIN_COUNT),
  mtx: indexList(MATRIX_COUNT),
  dca: indexList(DCA_COUNT),
  confirm: z.boolean().optional().describe("Required while show mode is on when a strip is unmarked while only marked strips are writable (safesMode \"whitelist\"): it becomes read-only for bridged apps. Marking or unmarking safe strips (\"blacklist\") never needs it."),
};

export type BridgeConfigureInput = { [K in keyof typeof BRIDGE_CONFIGURE_SHAPE]?: z.infer<(typeof BRIDGE_CONFIGURE_SHAPE)[K]> };
export type BridgeSafesMode = "replace" | "add" | "remove";
export type BridgeSafesChange = Partial<BridgeSafes>;

export function applySafesChange(current: BridgeSafes, mode: BridgeSafesMode, change: BridgeSafesChange): BridgeSafes {
  const next = emptyBridgeSafes();
  for (const kind of Object.keys(next) as (keyof BridgeSafes)[]) {
    const given = change[kind];
    const have = current[kind] ?? [];
    let values: number[];
    if (mode === "replace") {
      values = given ?? [];
    } else if (mode === "add") {
      values = [...have, ...(given ?? [])];
    } else {
      values = have.filter((n) => !(given ?? []).includes(n));
    }
    next[kind] = [...new Set(values)].sort((a, b) => a - b);
  }
  return next;
}


/** A bridge change (its routing, what restarts or turns off its listeners, what apps may change) show mode refuses without `confirm: true` (the dashboard answers it with 403). */
export class WingBridgeConfirmRequiredError extends WingConfirmRequiredError {
  /** `effect`: what the change does, from its typed reasons (bridgeChangeEffect). `devices`: how many it cuts off, 0 included: none now, and one that connects by the time it is confirmed is asked about. */
  constructor(reasons: string[], effect = "moves devices to another console", devices?: number) {
    super(`Show mode is on and this bridge change ${effect} (${shownReasons(reasons)}). Confirm with the operator, then send it again with confirm: true.${confirmedDevicesNote(devices)}`, reasons, devices);
  }
}

/** The config's schema refusing the change, as the value error the tools and the routes read (its settings in `problems`); any other error as it is. */
function asConfigValueError(err: unknown): unknown {
  return err instanceof z.ZodError ? WingConfigValueError.fromIssues(err.issues, "config") : err;
}

/** A bridge change's answer: the status and, after a dry run, what show mode asks about the change. */
export type BridgeChangeAnswer = BridgeStatus & { asks?: ChangeAsks };

/** How a change is made: what the operator confirmed (Confirmation), or `dryRun`: looked at, nothing saved, the answer's `asks` saying what it does. */
export type BridgeChangeHow = Confirmation & { readonly dryRun?: boolean | undefined };

async function persist(ctx: WingPluginContext, patch: WingConfigPatch, opts: BridgeChangeHow = {}): Promise<BridgeChangeAnswer> {
  const current = ctx.getConfig();
  const fields = typeof patch === "function" ? patch(current) : patch;
  const next = { ...current, ...fields } as WingConfig;
  const routingIssue = bridgeRoutingIssue(next);
  // Only when this change brings it on: an unrelated save does not trip over a state saved while off.
  if (routingIssue && (bridgeRoutingIssue(current) === null || "bridgeProfiles" in fields || "bridgeDefaultConsole" in fields)) {
    throw new WingValueError(routingIssue);
  }
  const sources = { bridgeRouting: () => ctx.bridge.routingGate() };
  if (opts.dryRun) {
    // What the save would refuse, before the dashboard asks the operator anything (a port move drops apps).
    // Its schema and its checks beyond it (hosts, the HTTP port), over the config in force, every refusal at once.
    let parsed: WingConfig;
    try {
      parsed = ctx.parseConfigChange(next);
    } catch (err) {
      throw asConfigValueError(err);
    }
    // A port taken (by another program): tried for real, as the save would, on a socket closed at once.
    const taken = await ctx.bridge.probeListeners(bridgeSettingsFromConfig(parsed, ctx.httpListen));
    if (taken) {
      throw new WingConfigValueError([taken]);
    }
    return { ...ctx.bridge.getStatus(), asks: changeAsks({ previous: current, patch: fields }, sources) };
  }
  // Show mode: every config gate (wing-show-mode.ts); a bridge patch only ever finds the bridge gates' reasons.
  const clearance = clearConfigChange(
    { previous: current, patch: fields },
    sources,
    {
      confirm: opts.confirm,
      confirmedDevices: opts.confirmedDevices,
      confirmedAsks: opts.confirmedAsks,
      refuse: (texts, reasons, devices) => new WingBridgeConfirmRequiredError(texts, bridgeChangeEffect(reasons), devices),
    },
  );
  try {
    // Checked here (confirm given, or nothing re-pointed); the plugin checks again only if the config changed first.
    await ctx.updateConfig(patch, { clearance });
  } catch (err) {
    throw asConfigValueError(err);
  }
  return ctx.bridge.getStatus();
}

export function configureBridge(ctx: WingPluginContext, input: BridgeConfigureInput, told: Pick<Confirmation, "confirmedAsks"> = {}): Promise<BridgeChangeAnswer> {
  const patch: Partial<WingConfig> = {};
  if (input.enabled !== undefined) {
    patch.bridgeEnabled = input.enabled;
  }
  if (input.osc !== undefined) {
    patch.bridgeOsc = input.osc;
  }
  if (input.oscPort !== undefined) {
    patch.bridgeOscPort = input.oscPort;
  }
  if (input.native !== undefined) {
    patch.bridgeNative = input.native;
  }
  if (input.nativePort !== undefined) {
    patch.bridgeNativePort = input.nativePort;
  }
  if (input.discovery !== undefined) {
    patch.bridgeDiscovery = input.discovery;
  }
  if (input.name !== undefined) {
    patch.bridgeName = input.name.trim();
  }
  if (input.advertiseHost !== undefined) {
    patch.bridgeAdvertiseHost = input.advertiseHost.trim();
  }
  if (input.serialMode !== undefined) {
    patch.bridgeSerialMode = input.serialMode;
  }
  if (input.bindAddress !== undefined) {
    patch.bridgeBindAddress = input.bindAddress.trim();
  }
  if (input.protectGlobal !== undefined) {
    patch.bridgeProtectGlobal = input.protectGlobal;
  }
  if (input.safesMode !== undefined) {
    patch.bridgeSafesMode = input.safesMode;
  }
  if (input.safesScope !== undefined) {
    patch.bridgeSafesScope = input.safesScope;
  }
  if (input.defaultConsole !== undefined) {
    patch.bridgeDefaultConsole = input.defaultConsole;
  }
  if (Object.keys(patch).length === 0) {
    throw new WingValueError(`Nothing to change: pass at least one of ${Object.keys(BRIDGE_CONFIGURE_SHAPE).filter((k) => !HOW.has(k)).join(", ")}.`);
  }
  return persist(ctx, patch, { confirm: input.confirm, confirmedDevices: input.confirmedDevices, confirmedAsks: told.confirmedAsks, dryRun: input.dryRun });
}

/** What `wing_bridge_set_profiles` and the profile routes accept. */
export const BRIDGE_PROFILES_SHAPE = {
  mode: z
    .enum(["replace", "upsert", "remove"])
    .optional()
    .describe("replace (default): `profiles` becomes the whole list. upsert: add or update `profiles` by id. remove: delete the profiles whose id is in `ids`."),
  profiles: z.array(BridgeProfileSchema).optional(),
  ids: z.array(z.string()).optional(),
  confirm: z.boolean().optional().describe("Required while show mode is on when the change moves devices to another console (a profile's `console`), or leaves devices with fewer rights than before: a profile's own, a connected one (a profile added, removed, or with other criteria), or, by a profile without criteria, every device no other recognises."),
};

export type BridgeProfilesMode = "replace" | "upsert" | "remove";

export function applyProfilesChange(current: BridgeProfile[], mode: BridgeProfilesMode, profiles: BridgeProfile[] = [], ids: string[] = []): BridgeProfile[] {
  if (mode === "replace") {
    return profiles;
  }
  if (mode === "remove") {
    return current.filter((p) => !ids.includes(p.id));
  }
  const next = [...current];
  for (const profile of profiles) {
    const at = next.findIndex((p) => p.id === profile.id);
    if (at >= 0) {
      next[at] = profile;
    } else {
      next.push(profile);
    }
  }
  return next;
}

export function setBridgeProfiles(
  ctx: WingPluginContext,
  mode: BridgeProfilesMode,
  profiles?: BridgeProfile[],
  ids?: string[],
  opts: BridgeChangeHow = {},
): Promise<BridgeChangeAnswer> {
  if (mode === "remove" && !ids?.length) {
    throw new WingValueError("remove needs `ids`.");
  }
  if (mode !== "remove" && !profiles) {
    throw new WingValueError(`${mode} needs \`profiles\`.`);
  }
  const removed = [...new Set(mode === "remove" ? ids : [])];
  // Nothing to remove: not a save, which also starts the bridge's listeners again. One unknown among several: none is removed.
  const allKnown = (current: readonly BridgeProfile[]): void => {
    const unknown = removed.filter((id) => !current.some((p) => p.id === id));
    if (unknown.length > 0) {
      throw new WingNotFoundError(unknown.map((id) => `No device profile with the id "${id}" exists.`).join(" "));
    }
  };
  // "Only these strips" with none: the device could change nothing (the table said "only nothing").
  // Refused when sent new or changed; one stored as it is stays (a list resent whole still saves).
  const stored = ctx.getConfig().bridgeProfiles;
  const emptyAllow = (profiles ?? []).filter((p) => p.mode === "allow" && countSafes(p.allow) === 0 && !stored.some((s) => isDeepStrictEqual(s, p)));
  if (emptyAllow.length > 0) {
    const names = emptyAllow.map((p) => `"${p.name}"`).join(", ");
    throw new WingValueError(`${names}: "Only these strips" needs at least one strip; to protect strips instead, use "Extra safe strips".`);
  }
  // Before show mode's question, as the save would (configChangeProblems).
  const [noMac, ...others] = profileMacProblems(profiles ?? [], stored);
  if (noMac) {
    throw new WingConfigValueError([noMac, ...others]);
  }
  // From the list in force when the plugin saves it: a profile saved meanwhile is kept, one removed meanwhile unknown.
  return persist(
    ctx,
    (config) => {
      allKnown(config.bridgeProfiles);
      return { bridgeProfiles: applyProfilesChange(config.bridgeProfiles, mode, profiles, removed) };
    },
    opts,
  );
}

export function setBridgeSafes(ctx: WingPluginContext, mode: BridgeSafesMode, change: BridgeSafesChange, opts: BridgeChangeHow = {}): Promise<BridgeChangeAnswer> {
  return persist(ctx, (config) => ({ bridgeSafes: applySafesChange(config.bridgeSafes, mode, change) }), opts);
}
