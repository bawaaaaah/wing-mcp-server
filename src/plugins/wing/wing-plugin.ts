import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { normalizeBoxMap, stableStringify, validateBoxMap } from "./patch-sheet/box-map-validation.js";
import type { Router } from "express";
import fs from "node:fs";
import nodePath from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { OscArgument } from "osc";
import { z } from "zod";
import type { ScopedConfigStore } from "../../core/config-store.js";
import type { EventBus } from "../../core/event-bus.js";
import { getEnvString } from "../../core/env.js";
import type { ChangeAsks, Confirmation } from "#shared/change-asks.js";
import { ConfigConflictError, ConfigPatchError, sameSettingValue, type ConfigConflict, type ConfigLeafEdit, type LiveTopic, type McpPlugin, type PluginHealth } from "../../core/plugin.js";
import { throttleMerge } from "../../core/throttle.js";
import type { PluginToolCatalogue } from "../../core/tool-catalogue.js";
import { registerWingHttpRoutes } from "./http-routes/index.js";
import { AUX_COUNT, BUS_COUNT, CHANNEL_COUNT, DCA_COUNT, MAIN_COUNT, MATRIX_COUNT, channelPath } from "./wing-node-paths.js";
import { WingMicCalibrationStore } from "./wing-mic-calibration-store.js";
import { WingPresetStore } from "./wing-preset-store.js";
import { registerWingResources } from "./resources.js";
import { buildWingToolCatalogue } from "./tool-catalogue.js";
import { registerWingTools } from "./tools/index.js";
import { warmNames } from "./tools/names.js";
import { CONFIG_PORT_FIELDS, bridgeBindFamilyProblem, bridgeHttpPortClash, configLeafSettings, meterUdpPortClashes, configRequiredSettings, defaultWingConfigFromEnv, effectiveStrictSourcePort, hostFormatProblem, isPort, parseStoredWingConfig, peerHostFormatProblem, routingRecordLost, syncTurnedOff, WingBoxMapInputSchema, WingBoxMapSchema, WingConfigSchema, wingConfigJsonSchema, type HttpListen, type WingBoxMap, type WingConfig, type WingSyncConfig } from "./wing-config.js";
import { WingMeterClient } from "./wing-meter-client.js";
import { mergeMeterSnapshots } from "./wing-meter-protocol.js";
import type { MeterFrame, MeterRequest, MeterSnapshot } from "./wing-meter-types.js";
import { WingOscMirror } from "./wing-osc-mirror.js";
import { WingBridge, bridgeNeedsPeer, bridgeRoutingIssue, bridgeSettingsFromConfig } from "./wing-bridge.js";
import { profileMacProblems } from "./wing-bridge-settings.js";
import {
  WingOscClient,
  type WingParamChange,
  type WingSubscriptionGap,
  type WingSubscriptionHandle,
} from "./wing-osc-client.js";
import { judgedAsSavedNote, type JUDGED_HOSTS } from "#shared/field-problem.js";
import { errorMessage, WingConfigValueError, WingPluginStoppingError, zodIssueProblem, type FieldProblem, WingRequestError, WingSyncOffNotSavedError } from "./wing-errors.js";
import { consoleAddress, consoleHost } from "./wing-console-address.js";
import { errnoCode, isLocalSocketError, statusOf } from "./wing-error-status.js";
import { TimerSet } from "../../core/timer-set.js";
import { WingStateCache } from "./wing-state-cache.js";
import { WingWriteJournal } from "./wing-write-journal.js";
import { PeerConsoleLink } from "./wing-peer-link.js";
import { WingSyncEngine } from "./wing-sync.js";
import { assertConfigChangeAllowed, changeAsks, clearConfigChange, lastActiveRoutingFor, WingConfigPatchConfirmRequiredError, type ShowModeClearance } from "./wing-show-mode.js";
import { wingLiveTopics } from "./wing-live-topics.js";

/**
 * Where the files this plugin keeps live by default: next to the config file, so they follow
 * `--config` / `MCP_CONFIG_PATH` instead of the working directory of whichever process launched the
 * server (a desktop client's cwd is not the repository's).
 */
export function besideConfig(name: string): string {
  return nodePath.join(nodePath.dirname(getEnvString("MCP_CONFIG_PATH", "./data/config.json")), name);
}

/**
 * `envName` when set, else `besideConfig(name)`. These directories used to be `./data/<name>` under
 * the working directory: when that one still holds files and the new one does not, say so, rather
 * than let saved presets or calibrations look lost after an upgrade.
 */
export function dataDir(envName: string, name: string): string {
  const override = getEnvString(envName, "");
  if (override) {
    return override;
  }
  const dir = besideConfig(name);
  const legacy = nodePath.join("data", name);
  if (nodePath.resolve(dir) !== nodePath.resolve(legacy) && hasFiles(legacy) && !hasFiles(dir)) {
    console.warn(
      `[wing-plugin] ${name}/ now lives next to the config file, at ${nodePath.resolve(dir)}. ` +
        `${nodePath.resolve(legacy)} still holds files from before: move them there, or set ${envName}.`,
    );
  }
  return dir;
}

function hasFiles(dir: string): boolean {
  try {
    return fs.readdirSync(dir).length > 0;
  } catch {
    return false;
  }
}

/**
 * What ctx.updateConfig() lays over the config in force: the fields to set, or a function of that
 * config returning them, for a change computed from it (a profile added to the list). A function is
 * called up to three times, each time with the config in force then: by the path itself, to check
 * and clear the change (the bridge's persist(), the sync saves); when the update is made, to refuse
 * an invalid one at once; and when it applies. So it must be pure: no side effect, the same fields
 * for the same config.
 */
export type WingConfigPatch = Partial<WingConfig> | ((current: WingConfig) => Partial<WingConfig>);

/** `patch` laid over `current` (the env's defaults before start()): what applyConfig() saves for it. */
function patchedConfig(current: WingConfig | null, patch: WingConfigPatch): { config: WingConfig; patch: Partial<WingConfig> } {
  const base = current ?? defaultWingConfigFromEnv();
  const fields = typeof patch === "function" ? patch(base) : patch;
  return { config: { ...base, ...fields }, patch: fields };
}

/** `config`'s fields by name, for one that is not known until run time (an edit's path). A fresh object: writing to it leaves `config` as it is. */
function configFields(config: WingConfig): Record<string, unknown> {
  return { ...config };
}

/**
 * A whole plugin config sent to setConfig(), laid over `current`, the config in force when its turn
 * in the queue comes: each top-level field the body sends as it was in `arrivedOver` (the config in
 * force when it arrived) is taken from `current`, so a save that landed in between (sync turned off,
 * show mode turned on, safes set) is kept; the fields it changed are its own. Compared as parsed,
 * defaults filled in: `{}` for empty safes, or a sync strip without its defaults, is as it was.
 * `sync` one level deeper: each sync setting sent as it was is taken from the settings in force too,
 * so a body that changes syncAll does not turn back on a sync turned off meanwhile (the strips are
 * one setting: changed, the whole list is the body's). The body as sent when nothing landed in
 * between, or when it does not parse (refused by the parse in the queue).
 */
function bodyOverConfigInForce(body: unknown, arrivedOver: WingConfig | null, current: WingConfig | null): unknown {
  if (arrivedOver === null || current === null || current === arrivedOver) {
    return body;
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return body;
  }
  let parsed: WingConfig;
  try {
    parsed = parseWingConfig(body);
  } catch {
    return body;
  }
  const fields: Record<string, unknown> = { ...(body as Record<string, unknown>) };
  const sent = configFields(parsed);
  const before = configFields(arrivedOver);
  const now = configFields(current);
  for (const key of Object.keys(fields)) {
    if (isDeepStrictEqual(sent[key], before[key])) {
      if (Object.hasOwn(now, key)) {
        fields[key] = now[key];
      } else {
        delete fields[key];
      }
    } else if (key === "sync" && parsed.sync && arrivedOver.sync && current.sync) {
      const was = arrivedOver.sync;
      const changed = Object.entries(parsed.sync).filter(([name, value]) => !isDeepStrictEqual(value, was[name as keyof WingSyncConfig]));
      fields.sync = { ...current.sync, ...Object.fromEntries(changed) };
    }
  }
  return fields;
}

/**
 * What a PATCH edit sets (see WingPlugin.patchConfig): one of the Config tab's settings, the Patch
 * tab's box map (whole), or one of its presets (by name). A box map or preset sent comes with its
 * value already checked against the input schema (`value`, null for none), never the raw body.
 */
type PatchTarget = { kind: "leaf"; key: string } | { kind: "boxMap"; value: WingBoxMap | null } | { kind: "boxPreset"; name: string; value: WingBoxMap | null };

/**
 * One console host either way (consoleHost): a stored host retyped in another case is not new. Any
 * other spelling ("::ffff:127.0.0.1", "127.1" for a stored 127.0.0.1) is, and meets the format checks.
 */
const sameHost = (a: string | undefined, b: string | undefined): boolean => a !== undefined && b !== undefined && consoleHost(a) === consoleHost(b);

const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** A preset's name, at most (the stored schema's bound on boxPresets' keys). */
export const MAX_PRESET_NAME_LENGTH = 60;
/**
 * Why `name` cannot name a new preset, or null: blank, whitespace around it ("A" and " A " would be
 * two presets that read the same; trim() takes tabs and no-break spaces too), or too long. A name
 * stored before the rule is kept, and can be deleted (presetNameRefusal).
 */
export function presetNameProblem(name: string): string | null {
  if (name.trim() === "") {
    return "a preset's name may not be blank.";
  }
  if (name !== name.trim()) {
    return `a preset's name may not start or end with whitespace ("${name.trim()}", not "${name}").`;
  }
  if (name.length > MAX_PRESET_NAME_LENGTH) {
    return `a preset's name is at most ${MAX_PRESET_NAME_LENGTH} characters (this one has ${name.length}).`;
  }
  return null;
}

/**
 * The one rule for a preset's name, whichever route saves it (PATCH's boxPresets.<name>, the
 * whole-config PUT, any other save: the same function in each): why the preset `name` holding `map`
 * may not be saved over the presets `stored` (the config in force), the presets saved with it being
 * `names`; null when it may.
 *
 * - __proto__ never: the presets are an object, whose prototype it would name (a JSON body's own
 *   "__proto__" key, which the schema's parse would drop without a word, included).
 * - Kept as it is stored (the same name, the same boxes once normalised): never refused, whatever
 *   its name, so a name stored before the rule (" Old ", blank, over 60 characters) never blocks the
 *   rest of a save. Deleting one is never refused either (not checked: it is not saved).
 * - New, or replaced (other boxes): its name must pass presetNameProblem, so a preset stored under a
 *   name the rule refuses cannot be replaced under it (saved under a proper name, the old one
 *   deleted); and it may not read as another preset saved with it (the same once trimmed: "A" next to
 *   a stored " A ").
 */
function presetNameRefusal(name: string, map: unknown, stored: Readonly<Record<string, unknown>> | undefined, names: readonly string[]): string | null {
  if (name === "__proto__") {
    return "a preset may not be named __proto__.";
  }
  const storedKey = stored !== undefined && Object.hasOwn(stored, name) ? boxMapKey(stored[name], "none") : null;
  if (storedKey !== null && storedKey === boxMapKey(map, "none")) {
    return null;
  }
  const problem = presetNameProblem(name);
  if (problem !== null) {
    return problem;
  }
  const twin = names.find((other) => other !== name && other.trim() === name);
  return twin === undefined ? null : `a preset's name may not read as another's: "${name}" and "${twin}" (delete or rename that one first).`;
}

/** presetNameRefusal for each preset of `presets` (as sent or as it will be saved) over `stored`: the refusals. */
function presetNamesRefused(presets: unknown, stored: Readonly<Record<string, unknown>> | undefined): FieldProblem[] {
  if (!isPlainObject(presets)) {
    return [];
  }
  const names = Object.keys(presets);
  return names.flatMap((name) => {
    const refusal = presetNameRefusal(name, presets[name], stored, names);
    return refusal === null ? [] : [{ field: "boxPresets", message: refusal }];
  });
}

/**
 * A box map or preset that is being changed must be sound; one already saved is left alone, so an
 * old map with a bad range never blocks an unrelated setting (compared with sorted keys, so a
 * client that re-sends it in another order is not taken for a change).
 */
function boxMapProblems(next: Pick<WingConfig, "boxMap" | "boxPresets">, previous: WingConfig | null): FieldProblem[] {
  // A stored map that cannot be read equals none.
  const unchanged = (map: WingBoxMap | undefined, saved: WingBoxMap | undefined): boolean => boxMapKey(map, "{}") !== null && boxMapKey(map, "{}") === boxMapKey(saved, "{}");
  // A preset may be named "constructor".
  const savedPreset = (name: string): WingBoxMap | undefined => (previous?.boxPresets && Object.hasOwn(previous.boxPresets, name) ? previous.boxPresets[name] : undefined);
  return [
    ...(unchanged(next.boxMap, previous?.boxMap) ? [] : validateBoxMap(next.boxMap).map((message) => ({ field: "boxMap", message }))),
    ...Object.entries(next.boxPresets ?? {}).flatMap(([name, map]) =>
      unchanged(map, savedPreset(name)) ? [] : validateBoxMap(map).map((message) => ({ field: "boxPresets", message: `Preset "${name}": ${message}` })),
    ),
  ];
}

/** At most this many presets: one more is refused (a preset replaced, or deleted, is not one more). */
export const MAX_BOX_PRESETS = 64;
/**
 * The largest config (as JSON) a PATCH may grow it to: the whole-config PUT, and the Config tab's
 * reads, take a body of 100 KiB at most (express.json()'s default); a config past it could no longer
 * be saved whole. A change that does not grow it is not refused, so an oversized one can shrink.
 */
export const MAX_CONFIG_JSON_BYTES = 90 * 1024;

/** `value`'s size as JSON in UTF-8 bytes, what a body limit counts (not UTF-16 units: a CJK character is 3 bytes). */
const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), "utf8");

/**
 * A box map sent as a PATCH value (`name`: the edit's path, for the reasons): checked against the
 * input schema (WingBoxMapInputSchema: a device name of 60 characters at most, 64 boxes a group),
 * then normalised as the schema's parse would store it. A group named __proto__ is refused by name:
 * the parse would drop it without a word.
 */
function boxMapValue(value: unknown, name: string): WingBoxMap {
  if (!isPlainObject(value)) {
    throw new WingConfigValueError([{ field: name, message: "a box map (an object by console group) or null is expected." }]);
  }
  if (Object.hasOwn(value, "__proto__")) {
    throw new WingConfigValueError([{ field: name, message: "a console group may not be named __proto__." }]);
  }
  const parsed = WingBoxMapInputSchema.safeParse(value);
  if (!parsed.success) {
    throw WingConfigValueError.fromIssues(parsed.error.issues.map((issue) => ({ ...issue, path: [name, ...issue.path] })), name);
  }
  return normalizeBoxMap(parsed.data);
}

/** What a PATCH edit sets, or why it may not be set there: a path it does not edit (WingRequestError), or a value refused (WingConfigValueError). */
function patchTarget(edit: ConfigLeafEdit): PatchTarget {
  const [key, ...deeper] = edit.path;
  const name = edit.path.join(".");
  const value = edit.value;
  if (key === "sync") {
    throw new WingRequestError(`${name}: change sync settings from the Sync tab (PUT /api/plugins/wing/sync/config), not the plugin config.`);
  }
  if (key === "boxMap" && deeper.length === 0) {
    return { kind: "boxMap", value: value === null ? null : boxMapValue(value, name) };
  }
  if (key === "boxPresets" && deeper.length === 1) {
    const preset = deeper[0] as string;
    // Stored in a plain object (the config, then its JSON): __proto__ would be its prototype, not a preset.
    if (preset === "__proto__") {
      throw new WingConfigValueError([{ field: "boxPresets", message: "a preset may not be named __proto__." }]);
    }
    // Its name is checked over the presets in force (presetNameRefusal, in patchConfig's build): one
    // stored before the rule (a name " " included, which the stored schema allows) can still be
    // deleted, or saved as it is, by its name.
    return { kind: "boxPreset", name: preset, value: value === null ? null : boxMapValue(value, name) };
  }
  if (key === undefined || deeper.length > 0 || !configLeafSettings().has(key)) {
    throw new WingRequestError(
      `${name} is not a setting this route edits: it sets the config's own strings, numbers and booleans (${[...configLeafSettings()].join(", ")}), boxMap and boxPresets.<name>.`,
    );
  }
  if (value !== null && typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
    throw new WingConfigValueError([{ field: name, message: "a string, a number, a boolean or null (back to the default) is expected." }]);
  }
  // null is the schema's default: a setting the schema requires (host) has none to go back to.
  if (value === null && configRequiredSettings().has(key)) {
    throw new WingConfigValueError([{ field: name, message: `${name} has no default: give it a value.` }]);
  }
  return { kind: "leaf", key };
}

/**
 * Each edit with what it sets, and why each other one is refused: every value refused is told with the
 * rest's (patchConfig), a path this route does not edit alone (the request cannot be read).
 */
function patchTargets(edits: readonly ConfigLeafEdit[]): { sets: { edit: ConfigLeafEdit; target: PatchTarget }[]; refused: FieldProblem[] } {
  const sets: { edit: ConfigLeafEdit; target: PatchTarget }[] = [];
  const refused: FieldProblem[] = [];
  for (const edit of edits) {
    try {
      sets.push({ edit, target: patchTarget(edit) });
    } catch (err) {
      if (!(err instanceof WingConfigValueError)) {
        throw err;
      }
      refused.push(...err.problems);
    }
  }
  return { sets, refused };
}

/** What the setting `key` holds once `value` is saved, as its schema normalises it (" 10.0.0.9 " is 10.0.0.9); `value` itself when the schema refuses it. */
function normalisedSetting(key: string, value: unknown): { value: unknown; refused: boolean } {
  const parsed = (WingConfigSchema.shape as Record<string, z.ZodType>)[key]?.safeParse(value);
  return parsed?.success ? { value: parsed.data, refused: false } : { value, refused: parsed !== undefined };
}

/** The letters of the scripts whose words are spelt with joiners: Persian's, and the Indic ones. */
const JOINED_LETTER =
  String.raw`[[\p{L}\p{M}]&&[\p{Script=Arabic}\p{Script=Devanagari}\p{Script=Bengali}\p{Script=Gurmukhi}\p{Script=Gujarati}\p{Script=Oriya}\p{Script=Tamil}\p{Script=Telugu}\p{Script=Kannada}\p{Script=Malayalam}\p{Script=Sinhala}]]`;
/**
 * What takes no room on a screen, or only a blank: spaces, control and format characters, those a font draws nothing for
 * (U+3164, U+FE0F), the Braille blank. Not a joiner (U+200C, U+200D) between two of those letters: a machine's name may have one.
 */
const UNSEEN = new RegExp(String.raw`(?!(?<=${JOINED_LETTER})[\u200c\u200d]${JOINED_LETTER})[\s\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]`, "gv");

/** At most how long a refused interface is quoted, and how much of it before what it is refused for. */
const QUOTED_MAX = 70;
const QUOTED_BEFORE = 30;

/** `shown`, or QUOTED_MAX of it (a page was pasted) with what is `at` that character in it: no character is cut in two, nor the code one is told by. */
function quoted(shown: string, at: number): string {
  const before = [...shown.slice(0, at)];
  // Told by its code, that one is nine long at most.
  const from = at + 9 <= QUOTED_MAX ? 0 : before.length - QUOTED_BEFORE;
  const parts = [...before.slice(from), ...(shown.slice(at).match(/\\u\{[\dA-F]+\}|\\u[\dA-F]{4}|./gsu) ?? [])];
  let kept = "";
  for (const part of parts) {
    if (kept.length + part.length > QUOTED_MAX) {
      break;
    }
    kept += part;
  }
  return `${from > 0 ? "…" : ""}${kept}${kept.length < parts.join("").length ? "…" : ""}`;
}

/**
 * A bridge interface with a space inside it, or a character nobody sees (a zero-width space, pasted from a page):
 * neither an address nor a machine's name (which the listeners take too). New only, so a stored one never blocks a save.
 */
function bindAddressSpaceProblem(address: string, stored: string | undefined): string | null {
  const [unseen] = address.match(UNSEEN) ?? [];
  if (unseen === undefined || address === stored) {
    return null;
  }
  const code = (char: string): string => (char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0");
  const shown = address.replace(UNSEEN, (char) => (char === " " ? char : code(char).length > 4 ? `\\u{${code(char)}}` : `\\u${code(char)}`));
  const what =
    unseen === " "
      ? "has a space inside it: enter this machine's address on that interface"
      : `has an invisible character in it (U+${code(unseen)}): clear the field and type this machine's address on that interface again`;
  // As far in what is shown as in the address: nothing before it is told otherwise.
  return `"${quoted(shown, address.search(UNSEEN))}" ${what} (e.g. 192.168.1.5), or leave it empty for every interface.`;
}

/**
 * Whether the setting `target` is refused `value` whatever the others hold: by its own schema (a port over
 * 65535, a name too long), or as a console host or a bridge interface that is none (unless it is the one stored),
 * judged as the schema normalises it (" 10.0.0.9 ", "[10.0.0.9]" are 10.0.0.9). The box maps are checked apart
 * (boxMapProblems).
 */
function refusedForItself(target: PatchTarget, sent: unknown, stored: WingConfig): boolean {
  if (target.kind !== "leaf" || sent === null) {
    return false;
  }
  const { value, refused } = normalisedSetting(target.key, sent);
  if (refused) {
    return true;
  }
  // The port range is checked by the whole schema, the host's format and the interface's beyond it.
  if ((CONFIG_PORT_FIELDS as readonly string[]).includes(target.key)) {
    return !isPort(value as number);
  }
  if (typeof value !== "string") {
    return false;
  }
  return target.key === "host"
    ? !sameHost(value, stored.host) && hostFormatProblem(value, "host") !== null
    : target.key === "bridgeBindAddress" && bindAddressSpaceProblem(value, stored.bridgeBindAddress) !== null;
}

/** `run`'s result, or what it is refused for (a ZodError or a WingConfigValueError) added to `problems`, none told twice; any other error is thrown. */
function withProblems<T>(problems: readonly FieldProblem[], run: () => T): T {
  let result: T | undefined;
  let own: readonly FieldProblem[] = [];
  try {
    result = run();
  } catch (err) {
    if (problems.length === 0) {
      throw err;
    }
    if (err instanceof WingConfigValueError) {
      own = err.problems;
    } else if (err instanceof z.ZodError) {
      own = err.issues.map((issue) => zodIssueProblem(issue, "config"));
    } else {
      throw err;
    }
  }
  const [first, ...rest] = [...problems, ...own];
  if (first) {
    throw new WingConfigValueError([first, ...rest]);
  }
  return result as T;
}

/**
 * A box map as compared (`expect`, what is stored): parsed with the stored schema, groups normalised,
 * as sorted-key JSON, so a client that sends its boxes' keys in another order sends the same map.
 * Absent (null) as `absent`; anything that is no box map as null: it equals no stored map.
 */
function boxMapKey(map: unknown, absent: string | null): string | null {
  if (map === null || map === undefined) {
    return absent;
  }
  const parsed = WingBoxMapSchema.safeParse(map);
  return parsed.success ? stableStringify(normalizeBoxMap(parsed.data)) : null;
}

/** What `target` holds in `fields` (null: absent). */
function targetValue(fields: Record<string, unknown>, target: PatchTarget): unknown {
  if (target.kind === "leaf") {
    return fields[target.key] ?? null;
  }
  if (target.kind === "boxMap") {
    return fields.boxMap ?? null;
  }
  const presets = fields.boxPresets;
  return isPlainObject(presets) && Object.hasOwn(presets, target.name) ? presets[target.name] : null;
}

/** Whether `a` and `b` are the same value of `target` (`a` as stored). */
function sameTargetValue(target: PatchTarget, a: unknown, b: unknown): boolean {
  if (target.kind === "leaf") {
    return sameSettingValue(a, b);
  }
  // An absent box map is an empty one; an absent preset is none.
  const absent = target.kind === "boxMap" ? "{}" : "none";
  const left = boxMapKey(a, absent);
  return left !== null && left === boxMapKey(b, absent);
}

/** `fields` with `value` set at `target` (null: back to its default; a preset deleted, none left: no presets). */
function setTarget(fields: Record<string, unknown>, target: PatchTarget, value: unknown): void {
  if (target.kind === "leaf") {
    if (value === null) {
      delete fields[target.key];
    } else {
      fields[target.key] = value;
    }
    return;
  }
  if (target.kind === "boxMap") {
    if (target.value === null) {
      delete fields.boxMap;
    } else {
      fields.boxMap = target.value;
    }
    return;
  }
  // Without a prototype: a preset named constructor or prototype is a key like any other.
  const presets: Record<string, unknown> = Object.assign(Object.create(null) as Record<string, unknown>, isPlainObject(fields.boxPresets) ? fields.boxPresets : {});
  if (target.value === null) {
    delete presets[target.name];
  } else {
    presets[target.name] = target.value;
  }
  if (Object.keys(presets).length === 0) {
    delete fields.boxPresets;
  } else {
    fields.boxPresets = presets;
  }
}

/** What `key` holds once PATCH's null puts it back to its default, over `fields` (null: none, or not known). */
function settingDefault(fields: Record<string, unknown>, key: string): unknown {
  const without = { ...fields };
  delete without[key];
  try {
    return configFields(parseWingConfig(without))[key] ?? null;
  } catch {
    return null;
  }
}

/** The config field a target lives in (what the show-mode gates are handed). */
const targetField = (target: PatchTarget): string => (target.kind === "leaf" ? target.key : target.kind === "boxMap" ? "boxMap" : "boxPresets");

/**
 * The seam handed to the tools/resources/HTTP-routes layer (owned by another
 * module): everything it needs to read/write console state, subscribe to
 * live updates, and report a snapshot, without reaching back into
 * `WingPlugin`'s private lifecycle/config-resolution logic.
 */
export interface WingPluginContext {
  client: WingOscClient;
  meterClient: WingMeterClient;
  cache: WingStateCache;
  eventBus: EventBus;
  getConfig(): WingConfig;
  /**
   * Merges `patch` into the plugin config and persists it (same path as the dashboard's Config tab),
   * laid over the config in force when its turn in the plugin's queue comes: a save that lands
   * first is kept, not overwritten. Resolves with the config saved.
   * In show mode the change meets every gate of wing-show-mode.ts, refused as on the generic config
   * route, unless `clearance` (clearConfigChange() on this patch over the config in force) covers
   * it: see assertConfigChangeAllowed.
   */
  updateConfig(patch: WingConfigPatch, opts?: { clearance?: ShowModeClearance }): Promise<WingConfig>;
  /**
   * Turns sync off (the panic OFF: saveSyncOff), the only save that can: the sync settings in force
   * when its turn in the plugin's queue comes, turned off, the rest of them kept (syncTurnedOff).
   * Sync stops now, not when its turn comes, and no save landing before it starts sync again. A write
   * that fails is tried again once; failing twice, the OFF stays in force without being saved (sync
   * off, the sync status's `offNotSaved` says why) until the next save of any setting, or a try in
   * the background, saves it, and this rejects with WingSyncOffNotSavedError. `clearance`: as for
   * updateConfig, on the patch `{ sync: syncTurnedOff(config) }`. With `ifAlreadyOff`, sync off in
   * the config in force when its turn comes is not turned off again: `ifAlreadyOff` is saved instead,
   * as updateConfig saves its patch (with `clearance`), and a failed write is its own error. Sync is
   * stopped until then all the same, so an ON landing before it does not start sync. Resolves with
   * the config saved.
   */
  turnSyncOff(opts?: { clearance?: ShowModeClearance; ifAlreadyOff?: WingConfigPatch }): Promise<WingConfig>;
  /** Undo journal and unsaved-changes tracker — see wing-write-journal.ts. */
  journal: WingWriteJournal;
  buildOverviewSnapshot(): Promise<unknown>;
  getLastRta(): RtaSnapshot | null;
  presetStore: WingPresetStore;
  /** Saved measurement mics and their calibration curves (auto-EQ). */
  micCalibrationStore: WingMicCalibrationStore;
  oscMirror: WingOscMirror;
  /** Tablets and OSC apps connected through this server, and the strips they may not change. */
  bridge: WingBridge;
  /** Where this server's own HTTP endpoint listens (null: not served): the native bridge may not take its port. */
  httpListen: HttpListen | null;
  /** parseConfigChange over the config in force: `next` as a save would take it, or everything it would be refused for (a ZodError or a WingConfigValueError). */
  parseConfigChange(next: unknown): WingConfig;
  /**
   * Two-console sync (wing-sync.ts). Always present; inert while `sync.enabled` is off. Only what
   * the sync tools and routes call (wing-sync-ops.ts); the plugin drives the rest.
   */
  sync: Pick<WingSyncEngine, "initialSync" | "status">;
}

/** The RTA (real-time spectrum analyzer) is a singleton, index-less meter group (token 0xaa) — see
 * `04-metering.md`. The console's protocol reference documents the 120-band word count but not each
 * band's center frequency, so bands are kept in their raw wire order (ascending frequency) rather
 * than labeled in Hz. */
export interface RtaSnapshot {
  bandsDb: number[];
  receivedAt: number;
}

type MeterClientStatus = "connected" | "disconnected" | "reconnecting";

/** No successful OSC request within this window (or none ever) is reported as unhealthy. */
const OSC_HEALTH_STALE_MS = 15_000;
/**
 * How often to poll a cheap, always-present leaf purely to prove the OSC link is alive. Needed
 * because the `/*S` subscription only pushes on an actual value *change* — verified against real
 * hardware that an idle console (nobody touching a control) produces zero subscription traffic —
 * so without an active heartbeat, `OSC_HEALTH_STALE_MS` would eventually trip on a perfectly
 * healthy, simply-quiet connection. Comfortably under `OSC_HEALTH_STALE_MS` to tolerate one missed
 * or timed-out cycle.
 */
const OSC_HEARTBEAT_INTERVAL_MS = 7_000;
/** Cheap, read-only, always-present leaf used for the heartbeat above — the console's model name. */
const OSC_HEARTBEAT_PATH = "/$syscfg/$cnsmdl";
/**
 * Pushes that mean a different scene is now loaded — from this server or from the console surface.
 * A scene load rewrites most of the console at once, so the cache is dropped rather than trusted to
 * have caught every individual push.
 */
const SCENE_CHANGE_PATHS = new Set(["/$ctl/lib/$actidx", "/$ctl/lib/$active", "/$ctl/lib/$activeid"]);
/**
 * Meter snapshots are high-rate; coalesce to at most one event-bus publish per this interval. Uses
 * `throttleMerge`/`mergeMeterSnapshots`, not a plain "keep the latest" throttle — a fast transient
 * (e.g. a compressor's gain-reduction meter dipping several dB for a few ms) can easily happen and
 * fully release again within one 100ms window, and a "latest sample" throttle would silently drop it.
 */
const METER_PUBLISH_THROTTLE_MS = 100;
/** Warm a small, fixed sample of channels on connect rather than all 40, to keep startup snappy. */
const WARM_CACHE_CHANNEL_SAMPLE = Math.min(8, CHANNEL_COUNT);
/** Upper bound on how long start() will wait for the cache-warming dumps before moving on. */
const WARM_CACHE_BUDGET_MS = 3_000;
/**
 * A fresh `subscribe()` appears to make the console replay an initial burst of current-value pushes
 * for every subscribed parameter — including names — over the same UDP socket `warmNames()` is about
 * to send its own live GETs on. The WING OSC protocol has no request/reply correlation ID, so
 * `wing-osc-client.ts`'s `handleMessage()` can only match an incoming message to our pending GET by
 * address: if one of that burst's pushes lands on the same address while our GET for it is the
 * current queue head, the push silently resolves our GET instead of the console's real reply —
 * verified live against real hardware that this can permanently poison a name in the cache (a mute
 * group whose name read back correctly via a direct `wing_get` stayed cached as empty through
 * `wing_list_names` for the rest of the session, since name fields are only re-pushed on an actual
 * rename, never on subscription renewal, so nothing ever naturally overwrites the bad value).
 * `waitForSubscriptionBurstToSettle()` below detects when that burst is actually done (rather than
 * guessing a fixed delay) so post-burst work like `warmNames()` can safely wait on it.
 */
const SUBSCRIPTION_BURST_QUIET_MS = 150;
/** Hard cap on `waitForSubscriptionBurstToSettle()` — a console under continuous live use may never
 * go fully quiet, so this bounds how long post-burst work stays deferred waiting for it. */
const SUBSCRIPTION_BURST_MAX_WAIT_MS = 2_000;

/** Pause before a panic OFF whose write failed is written again (see writeOffAgain): a file another program holds for a moment. */
const OFF_WRITE_RETRY_DELAY_MS = 100;
/** See WingPluginOptions.offSaveRetryDelaysMs. */
const OFF_SAVE_RETRY_DELAYS_MS: readonly [number, ...number[]] = [1_000, 2_000, 5_000, 30_000];
/** See WingPluginOptions.offSaveAtStopMs. */
const OFF_SAVE_AT_STOP_MS = 2_000;

export interface WingPluginOptions {
  /**
   * While a panic OFF in force is not saved (see writeOffAgain), the pause before each try to save
   * it in the background: the first after the OFF failed, the next after each of those tries that
   * failed, the last one repeating (default 1 s, 2 s, 5 s, then every 30 s).
   */
  offSaveRetryDelaysMs?: readonly [number, ...number[]];
  /** How long stop() waits for its last try to save such an OFF (default 2 s), see saveOffAtStop. */
  offSaveAtStopMs?: number;
  /**
   * Where this server's own HTTP endpoint listens (index.ts, when HTTP is served): the native bridge
   * never takes that port (refused at save time, not bound at startup). Absent or null: not served.
   */
  httpListen?: HttpListen | null;
}

/**
 * Resolves once `handle`'s push stream has gone quiet for `SUBSCRIPTION_BURST_QUIET_MS` — i.e. the
 * console's initial post-subscribe burst (or, absent one, simply the first idle moment) — or after
 * `SUBSCRIPTION_BURST_MAX_WAIT_MS` total, whichever comes first. See the doc comment above for why
 * racing that burst with our own live GETs is unsafe.
 */
function waitForSubscriptionBurstToSettle(handle: WingSubscriptionHandle): Promise<void> {
  return new Promise((resolve) => {
    let quietTimer: NodeJS.Timeout;
    const finish = () => {
      clearTimeout(quietTimer);
      clearTimeout(maxTimer);
      handle.off("change", onChange);
      resolve();
    };
    const onChange = () => {
      clearTimeout(quietTimer);
      quietTimer = setTimeout(finish, SUBSCRIPTION_BURST_QUIET_MS);
    };
    const maxTimer = setTimeout(finish, SUBSCRIPTION_BURST_MAX_WAIT_MS);
    quietTimer = setTimeout(finish, SUBSCRIPTION_BURST_QUIET_MS);
    handle.on("change", onChange);
  });
}

const range = (count: number): number[] => Array.from({ length: count }, (_, i) => i + 1);

/**
 * "Monitor a bit of everything" default: subscribe to every channel/aux/bus/main/matrix/DCA meter
 * on connect, rather than requiring a separate opt-in action before the dashboard's Meters tab (or
 * a gate/dyn status/auto-compress tool call against a matrix strip) shows anything. This is the one
 * place meter groups are requested — there is currently no tool/REST surface to change the
 * subscribed set at runtime.
 */
function buildDefaultMeterRequests(): MeterRequest[] {
  return [
    { type: "channel", indices: range(CHANNEL_COUNT) },
    { type: "aux", indices: range(AUX_COUNT) },
    { type: "bus", indices: range(BUS_COUNT) },
    { type: "main", indices: range(MAIN_COUNT) },
    { type: "matrix", indices: range(MATRIX_COUNT) },
    { type: "dca", indices: range(DCA_COUNT) },
    { type: "rta" },
  ];
}

/**
 * The schema's parse, with one spelling per box-map group whichever client sent it. A body's
 * `bridgeLastActiveRouting` is not read (the server keeps it, see lastActiveRoutingFor): one that is
 * not a record does not fail the save.
 */
function parseWingConfig(config: unknown): WingConfig {
  let body = config;
  if (typeof config === "object" && config !== null && !Array.isArray(config) && "bridgeLastActiveRouting" in config) {
    const fields: Record<string, unknown> = { ...config };
    delete fields.bridgeLastActiveRouting;
    body = fields;
  }
  const parsed = WingConfigSchema.parse(body);
  parsed.boxMap = normalizeBoxMap(parsed.boxMap);
  if (parsed.boxPresets) {
    parsed.boxPresets = Object.fromEntries(Object.entries(parsed.boxPresets).map(([n, m]) => [n, normalizeBoxMap(m)]));
  }
  return parsed;
}

/**
 * What a config change is refused for beyond the schema, the same for a save (saveInQueue) and a
 * bridge dry run (configureBridge's `dryRun`): on these checks, the two agree for the same config in
 * force. Throws WingValueError. Each refuses only what the change brings: a value already saved stays,
 * so that an unrelated save still goes through.
 *
 * The dry run and the save are not the same answer overall, either way:
 * - a dry run can refuse what the save takes: it also binds the listeners the change moves
 *   (probeListeners), and a save never refuses a port taken: it saves and reports the listener's
 *   listen error;
 * - a save can refuse what a dry run passed: it is judged over the config in force at its turn in the
 *   queue (another client may have saved meanwhile), meets show mode's gates (a 403 asking to
 *   confirm, which a dry run never asks), and a port free at the dry run may be taken by then.
 * So a dry run is a forecast for the dashboard to ask its questions early, never a promise.
 */
export function validateConfigChange(previous: WingConfig | null, next: WingConfig, http: HttpListen | null): void {
  const [first, ...rest] = configChangeProblems(previous, next, http);
  if (first) {
    throw new WingConfigValueError([first, ...rest]);
  }
}

/**
 * Routing a device to console B with no B to reach (bridgeRoutingIssue) is refused while the bridge is
 * on, from every path, when `next` brings it: the bridge turned on, the default console or what routes a
 * profile changed (a profile's name or safes edited does not send anyone to B). Allowed while the bridge is
 * off, to prepare it. Clearing B's host from the Sync tab is not refused: its devices are then turned away
 * (fail closed). Before any question of show mode: nobody is asked to confirm a change that is then refused.
 */
function routingProblem(previous: WingConfig | null, next: WingConfig): FieldProblem | null {
  // A body without `sync` keeps the settings in force (saveInQueue).
  const sync = next.sync ?? previous?.sync;
  const message = previous ? bridgeRoutingIssue(sync ? { ...next, sync } : next) : null;
  if (!previous || message === null) {
    return null;
  }
  const routes = (c: WingConfig) => c.bridgeProfiles.map(({ id, match, console: consoleId }) => ({ id, match, console: consoleId }));
  if (previous.bridgeDefaultConsole !== next.bridgeDefaultConsole) {
    return { field: "bridgeDefaultConsole", message };
  }
  if (!isDeepStrictEqual(routes(previous), routes(next))) {
    return { field: "bridgeProfiles", message };
  }
  return previous.bridgeEnabled ? null : { field: "bridgeEnabled", message };
}

/** validateConfigChange's refusals, every one of them (none: the change passes). */
export function configChangeProblems(previous: WingConfig | null, next: WingConfig, http: HttpListen | null): FieldProblem[] {
  const problems: FieldProblem[] = [];
  // A malformed console host is refused when new (as sync.peerHost is); one already saved stays.
  const hostFormat = hostFormatProblem(next.host, "host");
  if (hostFormat && !sameHost(next.host, previous?.host)) {
    problems.push({ field: "host", message: hostFormat });
  }
  // The same for console B's host, from this route too (the sync routes and tools check it in
  // validateSyncConfig): only a new one, so a stored one (a resolver may know it) never blocks a save.
  const peerHost = next.sync?.peerHost;
  const peerFormat = peerHost === undefined ? null : peerHostFormatProblem(peerHost);
  if (peerFormat && !sameHost(peerHost, previous?.sync?.peerHost)) {
    problems.push({ field: "sync.peerHost", message: peerFormat });
  }
  // The native bridge on this server's own HTTP port: refused when this change brings it (a stored one
  // stays, its listener not started, see bridgeSettingsFromConfig).
  const httpClash = bridgeHttpPortClash(next, http);
  if (httpClash && (!previous || bridgeHttpPortClash(previous, http) === null)) {
    problems.push({ field: "bridgeNativePort", message: httpClash });
  }
  // An IPv6 interface the OSC bridge cannot listen on: refused when new, as the hosts are.
  const bindFamily = bridgeBindFamilyProblem(next);
  if (bindFamily && (!previous || bridgeBindFamilyProblem(previous) !== bindFamily)) {
    problems.push({ field: "bridgeBindAddress", message: bindFamily });
  }
  const bindSpace = bindAddressSpaceProblem(next.bridgeBindAddress, previous?.bridgeBindAddress);
  if (bindSpace) {
    problems.push({ field: "bridgeBindAddress", message: bindSpace });
  }
  const routing = routingProblem(previous, next);
  if (routing) {
    problems.push(routing);
  }
  // A profile's MAC that is none: refused when new, as the hosts are.
  problems.push(...profileMacProblems(next.bridgeProfiles, previous?.bridgeProfiles ?? []));
  // The meter listen port on a UDP port the bridge or a console on this machine holds: refused when
  // this change brings it (the meter client would fail to bind and try again forever), a clash saved
  // already with another setting or on another port not excusing it.
  // Reported on the meter port when it moved (once), else on each setting that moved onto it.
  const before = previous ? meterUdpPortClashes(previous) : [];
  const clashes = meterUdpPortClashes(next).filter((clash) => !before.some((old) => old.other === clash.other && old.port === clash.port));
  const meterStayed = previous !== null && previous.meterUdpPort === next.meterUdpPort;
  for (const clash of meterStayed ? clashes : clashes.slice(0, 1)) {
    problems.push({ field: meterStayed ? clash.other : "meterUdpPort", message: clash.message });
  }
  return problems;
}

/**
 * A config change parsed (parseWingConfig) and checked beyond the schema (validateConfigChange), with
 * every refusal in one answer: a value the schema refuses no longer hides one the checks beyond it
 * would refuse (a bad host and a port clash used to take two saves to learn of). The checks beyond the
 * schema run over the change with each setting the schema refused put back as saved (`previous`; a port,
 * out of every other's way: see withRefusedPutBack), so that what they say is about the other settings; the same goes for a rule across settings that the
 * schema only judges once a setting it refused is valid (a bridge port on the console's own, which it
 * checks only for a console on this machine). Throws the ZodError as it was when nothing is added, so
 * a schema's refusal alone reads as before; else a ZodError with the issues found besides.
 */
export function parseConfigChange(previous: WingConfig | null, config: unknown, http: HttpListen | null): WingConfig {
  let parsed: WingConfig;
  try {
    parsed = parseWingConfig(config);
  } catch (err) {
    if (!(err instanceof z.ZodError)) {
      throw err;
    }
    const extra = problemsBesideSchema(previous, config, err.issues, http);
    if (extra.length === 0) {
      throw err;
    }
    throw new z.ZodError([...err.issues, ...extra.map((p): z.core.$ZodIssue => ({ code: "custom", path: p.field.split("."), message: p.message, input: undefined }))]);
  }
  validateConfigChange(previous, parsed, http);
  return parsed;
}

/** Where a refused setting sits: a top-level key, or one of a section's own (["sync", "peerHost"]). */
type SettingPath = readonly [string] | readonly [string, string];

/** The setting `issue` refuses, as `config` and `saved` hold it: one of a section both have, else the top-level key. Null: the root. */
function refusedSetting(issue: z.core.$ZodIssue, config: Record<string, unknown>, saved: Record<string, unknown>): SettingPath | null {
  const [key, sub] = issue.path;
  if (typeof key !== "string") {
    return null;
  }
  return typeof sub === "string" && isPlainObject(config[key]) && isPlainObject(saved[key]) ? [key, sub] : [key];
}

/** `target[key]` as `saved` has it (deleted when it has none). */
function putBack(target: Record<string, unknown>, saved: Record<string, unknown>, key: string): void {
  if (Object.hasOwn(saved, key)) {
    target[key] = saved[key];
  } else {
    delete target[key];
  }
}

/** The ports, whose saved value must not be judged in place of the one sent and refused. */
const PORT_SETTINGS: ReadonlySet<string> = new Set([...CONFIG_PORT_FIELDS, "sync.peerOscPort"]);

/**
 * The hosts, whose saved value is judged (whether a console runs on this machine), and said to be when a
 * refusal rests on it (judgedAsSavedNote): each, and a name of no console here, to tell that it does.
 */
const HOST_SETTINGS: Readonly<Record<string, { setting: keyof typeof JUDGED_HOSTS; elsewhere: string }>> = {
  host: { setting: "host", elsewhere: "console-a.invalid" },
  "sync.peerHost": { setting: "sync.peerHost", elsewhere: "console-b.invalid" },
};

/** "sync.peerHost" as its path. */
function settingPath(name: string): SettingPath {
  const [key = "", sub] = name.split(".");
  return sub === undefined ? [key] : [key, sub];
}

/** `config[...path]`, undefined when its section is missing. */
function settingAt(config: Record<string, unknown>, [key, sub]: SettingPath): unknown {
  const value = config[key];
  return sub === undefined ? value : isPlainObject(value) ? value[sub] : undefined;
}

/**
 * `config` with each refused setting put back as `saved` has it, but its ports: each on a port nothing
 * uses (this server's own HTTP port, `http`, included), as the saved one was not sent. Otherwise another setting sent on it was refused for a clash with
 * a port the client was replacing. `elsewhere`: the host settings given a console elsewhere instead.
 */
export function withRefusedPutBack(
  config: Record<string, unknown>,
  saved: Record<string, unknown>,
  refused: readonly SettingPath[],
  elsewhere: string | null,
  http: HttpListen | null,
): Record<string, unknown> {
  const used = new Set<unknown>([http?.port, ...[...PORT_SETTINGS].map(settingPath).flatMap((path) => [settingAt(config, path), settingAt(saved, path)])]);
  let free = 65535;
  const instead: Record<string, unknown> = { ...saved };
  for (const [key, sub] of refused) {
    const name = sub === undefined ? key : `${key}.${sub}`;
    let value: unknown;
    if (PORT_SETTINGS.has(name)) {
      while (used.has(free)) {
        free--;
      }
      value = free--;
    } else if (name === elsewhere) {
      value = HOST_SETTINGS[name]?.elsewhere;
    } else {
      continue;
    }
    const section = instead[key];
    instead[key] = sub === undefined ? value : { ...(isPlainObject(section) ? section : {}), [sub]: value };
  }
  return withSettingsAsSaved(config, instead, refused);
}

/** `config` with each of `settings` as `saved` has it. A fresh object, sections included. */
function withSettingsAsSaved(config: Record<string, unknown>, saved: Record<string, unknown>, settings: readonly SettingPath[]): Record<string, unknown> {
  const out = { ...config };
  for (const [key, sub] of settings) {
    const section = out[key];
    const savedSection = saved[key];
    if (sub !== undefined && isPlainObject(section) && isPlainObject(savedSection)) {
      const copy = { ...section };
      putBack(copy, savedSection, sub);
      out[key] = copy;
    } else {
      putBack(out, saved, key);
    }
  }
  return out;
}

/**
 * See parseConfigChange: the refusals the change also meets, with the settings the schema refused as
 * saved. A refusal that rests on a host as saved, its new value being refused, says so: the client did
 * not send that one.
 */
function problemsBesideSchema(previous: WingConfig | null, config: unknown, issues: readonly z.core.$ZodIssue[], http: HttpListen | null): FieldProblem[] {
  if (!previous || !isPlainObject(config)) {
    return [];
  }
  const saved = configFields(previous);
  const problems = problemsWithRefusedPutBack(previous, config, issues, http, null);
  if (problems.length === 0) {
    return problems;
  }
  const key = (p: FieldProblem): string => `${p.field}: ${p.message}`;
  const rests = Object.entries(HOST_SETTINGS)
    .filter(([name]) => issues.some((issue) => issue.path.join(".") === name))
    .map(([name, { setting }]) => {
      const without = new Set(problemsWithRefusedPutBack(previous, config, issues, http, name).map(key));
      const value = settingAt(saved, settingPath(name));
      return { on: (p: FieldProblem) => !without.has(key(p)), said: judgedAsSavedNote(setting, String(value)) };
    });
  return problems.map((p) => ({ field: p.field, message: p.message + rests.filter((r) => r.on(p)).map((r) => r.said).join("") }));
}

/**
 * problemsBesideSchema's refusals, as the checks word them (`elsewhere`: see withRefusedPutBack). Only the
 * setting refused is put back, not its whole section (a bad sync.peerHost does not hide
 * sync.peerOscPort's clash); what the schema refuses once they are is refused too, and put back in turn,
 * until the checks beyond the schema can run.
 */
function problemsWithRefusedPutBack(
  previous: WingConfig,
  config: Record<string, unknown>,
  issues: readonly z.core.$ZodIssue[],
  http: HttpListen | null,
  elsewhere: string | null,
): FieldProblem[] {
  const saved = configFields(previous);
  const refused: SettingPath[] = [];
  const isRefused = (path: readonly PropertyKey[]): boolean => refused.some(([key, sub]) => path[0] === key && (sub === undefined || path[1] === undefined || path[1] === sub));
  const refuse = (list: readonly z.core.$ZodIssue[]): void => {
    for (const issue of list) {
      const setting = refusedSetting(issue, config, saved);
      if (setting && !isRefused(setting)) {
        refused.push(setting);
      }
    }
  };
  refuse(issues);
  const problems: FieldProblem[] = [];
  const beyond = (next: WingConfig): FieldProblem[] => configChangeProblems(previous, next, http).filter((p) => !isRefused(p.field.split(".")));
  // Each turn puts back at least one more setting, or returns.
  while (refused.length > 0) {
    const asSaved = withRefusedPutBack(config, saved, refused, elsewhere, http);
    const again = WingConfigSchema.safeParse(asSaved);
    if (again.success) {
      return [...problems, ...beyond(again.data)];
    }
    const found = again.error.issues.filter((issue) => !isRefused(issue.path));
    const before = refused.length;
    problems.push(...found.map((issue) => zodIssueProblem(issue, "config")));
    refuse(found);
    if (refused.length === before) {
      // What is left is about settings put back already (a saved port that clashes too, now that the
      // bridge is on): every setting holds a value of its kind, so the other checks can read them.
      return found.some((issue) => typeof issue.path[0] !== "string") ? problems : [...problems, ...beyond({ ...previous, ...asSaved })];
    }
  }
  return problems;
}

/**
 * What applyConfig saves, built from the config in force at its turn in the queue (see applyConfig).
 * `clearance`: show mode's, issued for `patch` over that very config (PATCH's, in the queue).
 */
type ConfigBuild = (current: WingConfig | null) => { config: unknown; patch?: Partial<WingConfig>; panicOff?: boolean; clearance?: ShowModeClearance };

/**
 * A config save's refusal as the routes answer it (PATCH and PUT /api/plugins/wing/config,
 * ConfigPatchError): the conflict as it is (409); show mode's question 403 with its reasons, and show
 * mode's refusal on a save without a confirm (WingShowModeGateError: the whole-config PUT) 403 without
 * them; a body or path the route does not take 400 (WingRequestError: a whole config that is no
 * object, a PATCH path that is no setting it edits); an invalid change 422, a ZodError's issues
 * spelled out; the plugin stopping 503; the console
 * out of reach 502; anything else (the config not written) 500, with a message that says nothing of
 * the server's internals (the error itself is logged).
 */
function patchRefusal(err: unknown): unknown {
  if (err instanceof ConfigConflictError || err instanceof ConfigPatchError) {
    return err;
  }
  // The routes' own scale (statusOf), a socket error towards the console included (502).
  const answer = statusOf(err);
  // Not the error's own words (a path on the server, a stack's TypeError): those go to the log.
  if (answer.internal) {
    console.error("[wing-plugin] config: the change could not be saved:", err);
  }
  return new ConfigPatchError(answer.message, answer.status, {
    ...(answer.reasons === undefined ? {} : { reasons: answer.reasons }),
    ...(answer.devices === undefined ? {} : { devices: answer.devices }),
    ...(answer.moving === undefined ? {} : { moving: answer.moving }),
    ...(answer.told === undefined ? {} : { told: answer.told }),
    ...(answer.code === undefined ? {} : { code: answer.code }),
    ...(answer.showMode === undefined ? {} : { showMode: answer.showMode }),
    ...(answer.host === undefined ? {} : { host: answer.host }),
    ...(answer.errors === undefined ? {} : { errors: answer.errors }),
  });
}

/** Why the state cache no longer stands: the event of it says so. */
type CacheInvalidation = "scene-change" | "console-reconnected" | "subscription-renewal-gap";

export class WingPlugin implements McpPlugin {
  readonly id = "wing";
  readonly name = "Behringer WING";

  private config: WingConfig | null = null;
  private client: WingOscClient | null = null;
  private meterClient: WingMeterClient | null = null;
  private readonly cache = new WingStateCache();
  private readonly journal = new WingWriteJournal({
    file: getEnvString("WING_JOURNAL_FILE", besideConfig("journal.json")),
  });
  /** True while the heartbeat is failing — see `onHeartbeat`. */
  private heartbeatFailing = false;
  private readonly presetStore = new WingPresetStore({ dir: dataDir("WING_PRESETS_DIR", "presets") });
  private readonly micCalibrationStore = new WingMicCalibrationStore({
    dir: dataDir("WING_MIC_CALIBRATIONS_DIR", "mic-calibrations"),
  });
  private readonly oscMirror = new WingOscMirror();
  private readonly bridge = new WingBridge(this.cache);
  private subscriptionHandle: WingSubscriptionHandle | null = null;
  private readonly syncEngine = new WingSyncEngine();
  /** Console B's OSC client, while sync is on or the bridge routes a device to B (shared). No journal: undo is A's. */
  private readonly peer = new PeerConsoleLink<WingOscClient>({
    sync: this.syncEngine,
    bridge: this.bridge,
    heartbeatPath: OSC_HEARTBEAT_PATH,
    heartbeatIntervalMs: OSC_HEARTBEAT_INTERVAL_MS,
  });
  /** Saves turning sync off that have not landed or failed yet: sync stays off meanwhile (see withSyncStopped). */
  private syncOffsWaiting = 0;
  /** Why the panic OFF in force could not be saved (see writeOffAgain), null when nothing is pending. */
  private offNotSaved: string | null = null;
  /** The next background try to save the OFF not saved, from when it is armed until its turn in the queue (see setOffNotSaved). */
  private offSaveTimer: NodeJS.Timeout | undefined;
  /** Background tries to save it that failed so far: which pause comes next. */
  private offSaveTries = 0;
  /**
   * From the moment stop() is called until start(): no save is taken (applyConfig) and no try in the
   * background armed (setOffNotSaved), so nothing outlives the shutdown; only stop()'s own last try
   * writes (saveOffAtStop).
   */
  private stopped = false;
  /**
   * The stored sync section the schema refused at load, as stored but turned off (`raw`, see
   * StoredWingConfig.syncInvalid), and the repaired one
   * the plugin runs with (`repaired`). While the sync settings are not saved again, every save
   * writes `raw` back in place of `repaired`: an unrelated save must not make the repair permanent.
   */
  private syncInvalid: { raw: unknown; repaired: WingConfig["sync"]; issue: string } | null = null;
  /**
   * Serializes start() and every setConfig(). Each of them tears the clients down and builds new
   * ones across several awaits (the OSC connect, up to 3s of cache warm-up); two of them interleaved
   * — two host changes saved in quick succession — used to leave the loser's subscription renewal
   * and heartbeat running forever against a closed client, and could overwrite the winner's handle.
   */
  private configChain: Promise<void> = Promise.resolve();
  private meterStatus: MeterClientStatus = "disconnected";
  /** Why the meter client cannot listen for meter frames (noteMeterListenError); null when it can, or has not tried. */
  private meterListenError: string | null = null;
  /** Console A's heartbeat (while its client is open) and the background tries to save a sync OFF. */
  private readonly timers = new TimerSet();
  private heartbeatTimer: NodeJS.Timeout | null = null;

  private readonly onParamChange = (change: WingParamChange): void => {
    if (SCENE_CHANGE_PATHS.has(change.path)) {
      // The sync engine also forgets what console A held (see SYNC_SCENE_CHANGE_PATHS in handleChange below).
      this.invalidateCache("scene-change", { path: change.path, value: change.value });
      this.journal.noteSceneEvent("load", String(change.value));
    } else {
      this.journal.noteChanged([change.path]);
    }
    this.cache.applyChange({ path: change.path, value: change.value, raw: change.raw });
    this.bridge.onParamChange(change);
    // With `shadow` (the "$" push, value after DCA/mute groups), which the engine ignores.
    this.syncEngine.handleChange("A", change);
    this.eventBus.publish({
      pluginId: this.id,
      type: "param-change",
      payload: change,
      timestamp: change.receivedAt,
    });
  };

  /**
   * The subscription went quiet for longer than the console tolerates, so it was dead for part of
   * that window and every change made meanwhile was never pushed. The subscription itself repairs
   * itself on the next renewal; the cache does not, and nothing would ever reveal the divergence —
   * the heartbeat keeps health green, and a name only gets re-pushed on an actual rename.
   *
   * So the cache is dropped rather than trusted. Reads fall back to the console until it refills,
   * and the names are warmed again in the background exactly as on connect, so this costs a
   * slightly slower next read instead of an answer that is quietly wrong.
   */
  private readonly onSubscriptionGap = (gap: WingSubscriptionGap): void => {
    console.warn(
      `[wing-plugin] subscription renewal was ${gap.gapMs}ms apart, past the console's ` +
        `${gap.inactivityTimeoutMs}ms inactivity timeout — dropping the state cache, which may have ` +
        "missed changes while the subscription was down",
    );
    this.invalidateCache("subscription-renewal-gap", { ...gap });
    this.syncEngine.invalidate("A");
  };

  /**
   * The heartbeat is the only thing that notices the *console* going away: renewals are
   * fire-and-forget, so while a console is switched off (or unplugged, or rebooting into a scene)
   * the server keeps renewing into the void and the cache keeps yesterday's names. Observed in real
   * use: after the console was power-cycled overnight, wing_list_names served the previous day's
   * names until something else happened to clear them. Everything the console did while unreachable
   * was never pushed, so the first successful heartbeat after a failure drops the cache. The bridge
   * does not wait for it: the FX and patches its rules were built from are forgotten at the first
   * failure already, and again (read once subscribed again) when the console is back. A success after a
   * success drops nothing, but has the bridge check which FX its strips hold: a single push may be lost,
   * or the subscription forgotten by the console, with nothing to show it.
   */
  private onHeartbeat(ok: boolean): void {
    // Sync keeps its own count (two misses in a row before console A is taken as down): A coming
    // back is then desynced like B, what it was thought to hold forgotten and a resync asked for.
    this.syncEngine.noteHeartbeat("A", ok);
    if (!ok) {
      if (!this.heartbeatFailing) {
        this.heartbeatFailing = true;
        this.bridge.pushesMayBeLost();
      }
      return;
    }
    if (this.heartbeatFailing) {
      this.heartbeatFailing = false;
      console.warn("[wing-plugin] console answered again after being unreachable — dropping the state cache");
      // The console may have forgotten the subscription: sent again now, or what changes between what
      // is read again below and the next renewal would go unheard.
      this.subscriptionHandle?.renew();
      this.invalidateCache("console-reconnected", {});
    } else {
      this.bridge.consoleAnswered();
    }
  }

  /** The bridge forgets, and reads again, what its rules were built from too: ahead of the names, a hundred reads. */
  private invalidateCache(reason: CacheInvalidation, detail: Record<string, unknown>): void {
    this.cache.clear();
    if (reason === "scene-change") {
      this.bridge.sceneLoaded();
    } else {
      this.bridge.pushesMayBeLost();
    }
    this.eventBus.publish({
      pluginId: this.id,
      type: "cache-invalidated",
      payload: { reason, ...detail },
      timestamp: Date.now(),
    });
    warmNames(this.buildContext()).catch((err) => {
      console.error(`[wing-plugin] failed to re-warm the name cache after ${reason}:`, err);
    });
  }

  private lastRtaSnapshot: RtaSnapshot | null = null;

  private readonly publishMeters = throttleMerge<MeterSnapshot>(METER_PUBLISH_THROTTLE_MS, mergeMeterSnapshots, (snapshot) => {
    this.eventBus.publish({ pluginId: this.id, type: "meters", payload: snapshot, timestamp: Date.now() });
  });

  private readonly onMeterSnapshot = (snapshot: MeterSnapshot): void => {
    this.publishMeters(snapshot);
    const rtaFrame = snapshot.frames.find((frame): frame is Extract<MeterFrame, { type: "rta" }> => frame.type === "rta");
    if (rtaFrame) {
      // Every spectrum the console sends, as it arrives — not throttled. The console streams one
      // every ~50 ms and the protocol has no setting to go faster, so there is nothing to coalesce:
      // a throttle could only add latency and, against the stream's jitter, drop frames (it did:
      // 17-19 of the console's 20.2 per second got through a 50 ms one). A slow client is the WebSocket
      // hub's business — it skips frames for that client alone.
      const rta: RtaSnapshot = { bandsDb: rtaFrame.bands_dB, receivedAt: snapshot.receivedAt };
      this.lastRtaSnapshot = rta;
      this.eventBus.publish({ pluginId: this.id, type: "rta", payload: rta, timestamp: Date.now() });
    }
  };

  private readonly onMeterStatus = (status: MeterClientStatus): void => {
    this.meterStatus = status;
    if (status === "connected") {
      this.meterListenError = null;
    }
    this.eventBus.publish({
      pluginId: this.id,
      type: "connection",
      payload: { meterStatus: status },
      timestamp: Date.now(),
    });
  };

  private readonly onMeterError = (err: Error): void => {
    console.error("[wing-plugin] meter client error:", err);
    this.noteMeterListenError(err);
  };

  /**
   * The meter client failing to bind its UDP listen port (meterUdpPort), in words for the health
   * (the dashboard's banner and header): the console is fine, this server's setting is not. Any other
   * error leaves it as it is; the next connection clears it (onMeterStatus), as a new client does.
   */
  private noteMeterListenError(err: unknown): void {
    if (!isLocalSocketError(err)) {
      return;
    }
    const bound = (err as { port?: unknown }).port;
    const port = typeof bound === "number" ? bound : this.config?.meterUdpPort;
    const code = errnoCode(err);
    const why =
      code === "EADDRINUSE"
        ? "another program, or another listener of this server, already uses it"
        : code === "EACCES"
          ? "this server is not allowed to use it"
          : err.message;
    this.meterListenError = `Meters are not received: this server cannot listen on UDP port ${port ?? "?"} (Meter UDP port): ${why}. Pick another meter UDP port in the Config tab.`;
  }

  private readonly onRawOscMessage = (msg: { address: string; args: OscArgument[] }): void => {
    this.oscMirror.mirrorOscMessage(msg.address, msg.args);
  };

  private readonly onRawMeterPacket = (buf: Buffer): void => {
    this.oscMirror.mirrorRawBuffer(buf);
  };

  constructor(
    private readonly configStore: ScopedConfigStore,
    private readonly eventBus: EventBus,
    private readonly opts: WingPluginOptions = {},
  ) {
    this.syncEngine.on("sync-error", (e) => {
      console.warn("[wing-plugin] sync error:", e);
      this.eventBus.publish({ pluginId: this.id, type: "sync-error", payload: e, timestamp: Date.now() });
    });
  }

  async start(): Promise<void> {
    this.stopped = false;
    await this.serialized(async () => {
      // The stored settings are the ones in force from here: an OFF not saved before is not pending.
      this.setOffNotSaved(null);
      const config = await this.resolveConfig();
      this.config = config;
      this.applyOscMirrorConfig(config);
      await this.applyBridgeConfig(config);
      await this.connectClients(config);
      await this.applySyncConfig(config);
      this.syncEngine.setConfigIssue(this.syncInvalid?.issue ?? null);
    });
  }

  private serialized<T>(fn: () => Promise<T>): Promise<T> {
    // Outside any journal batch: a config change may come from a tool call (wing_sync_configure),
    // and the clients, subscriptions and timers built here would otherwise inherit that call's
    // AsyncLocalStorage scope and record their writes into its batch for as long as they live.
    const run = this.configChain.then(() => this.journal.outsideBatch(fn));
    // A failed step must not wedge every later one behind a rejected promise.
    this.configChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async stop(): Promise<void> {
    // From now, not from this turn in the queue: a try due meanwhile (its time coming while this
    // waits) or a save made meanwhile would rebuild what this tears down, after it.
    this.stopped = true;
    this.timers.clear(this.offSaveTimer);
    this.offSaveTimer = undefined;
    // Behind any reconnect in progress, so nothing it is about to create outlives the shutdown.
    await this.serialized(async () => {
      await this.saveOffAtStop();
      await this.disconnectPeer();
      this.syncEngine.stop();
      await this.disconnectClients();
    });
    this.oscMirror.close();
    await this.bridge.close();
    // Whatever timer of the plugin's own is still pending (the heartbeat, a background try): none outlives stop().
    this.timers.clearAll();
    this.heartbeatTimer = null;
  }

  async getHealth(): Promise<PluginHealth> {
    const detail: Record<string, unknown> = {
      host: this.config?.host ?? null,
      bridge: this.bridgeHealth(),
    };

    if (!this.config?.host) {
      return {
        status: "ERROR",
        detail,
        errorMessage: "WING_HOST is not configured yet — set the console's IP address from the dashboard's Wing > Config tab.",
      };
    }

    const lastSuccessAt = this.client?.getLastSuccessAt() ?? null;
    // Staleness is judged on *any* OSC activity (including unsolicited subscription pushes), not
    // just request/response round trips — verified against real hardware that a live Mixer session
    // can go many seconds without issuing a single GET/dump/bulkSet once loaded, since it relies on
    // `/*S` pushes rather than polling. Using request success alone here would report a perfectly
    // healthy, actively-updating connection as an error.
    const lastActivityAt = this.client?.getLastActivityAt() ?? null;
    const queueDepth = this.client?.getQueueDepth() ?? 0;
    const oscStale = lastActivityAt === null || Date.now() - lastActivityAt > OSC_HEALTH_STALE_MS;

    detail.oscLastSuccessAt = lastSuccessAt !== null ? new Date(lastSuccessAt).toISOString() : null;
    detail.oscLastActivityAt = lastActivityAt !== null ? new Date(lastActivityAt).toISOString() : null;
    detail.oscQueueDepth = queueDepth;
    detail.meterStatus = this.meterStatus;
    if (this.meterListenError !== null) {
      detail.meterListenError = this.meterListenError;
    }
    detail.cacheWarm = this.cache.isWarm();

    if (oscStale) {
      return {
        status: "ERROR",
        detail,
        errorMessage:
          lastActivityAt === null
            ? "No OSC activity yet — console may be unreachable."
            : `No OSC activity in the last ${OSC_HEALTH_STALE_MS / 1000}s.`,
      };
    }

    if (this.meterStatus === "disconnected" || this.meterStatus === "reconnecting") {
      return { status: "DEGRADED", detail, errorMessage: this.meterListenError ?? `Meter client is ${this.meterStatus}.` };
    }

    return { status: "HEALTHY", detail };
  }

  /**
   * Returned to the client in `initialize`, so a model has this before its first call rather than
   * having to infer it from 130-odd tool names. Kept to what changes what a caller does — the split
   * between the generic escape hatch and the typed families, the batch reads worth preferring, and
   * the fact that every write lands on real hardware, often mid-show.
   */
  getInstructions(): string {
    return [
      "This server drives a physical Behringer WING mixing console over its OSC protocol. Writes take",
      "effect immediately: during a show, a fader move or a scene recall is heard by the audience.",
      "",
      "Audible vs cosmetic. Name, color, icon, scribble LED, free-form tags and clink (which name a strip",
      "displays) change nothing in the sound. Everything else does: fader, mute, pan, source/patch, sends,",
      "main assigns, DCA/mute-group membership (the #Dn/#Mn tokens in tags), bus mono, a source's",
      "mono/stereo mode, a user signal's link, processing. Write results say",
      "which (`audible`). During a show, confirm audible changes with the operator first. With the server's",
      "show mode on, every audible write, from any tool, is refused unless the call passes confirm: true.",
      "",
      "Writes are verified: wing_set, wing_bulk_set and the identity/patch tools read every key back and",
      "report {previous, sent, stored, match}, with status MISMATCH (not OK) when the console stored",
      "something else. Pass strings as-is (no added quotes); a name holds 16 UTF-8 bytes. `dryRun: true`",
      "shows current vs target without writing. Every tool call's writes are journaled: wing_history lists",
      "them, wing_undo restores a batch. None of this saves into a scene — the console has no OSC command",
      "for that; wing_status says how many parameters changed since the last scene load.",
      "",
      "Two overlapping ways to reach the console, and the choice matters:",
      "",
      "- The typed families (wing_channel_*, wing_bus_*, wing_dca_*, wing_scene_*, ...) are the default.",
      "  They validate ranges before writing, resolve the console's shadow (\"$\") addressing, and report",
      "  the console's acknowledgement, so a rejected write is visible rather than silent.",
      "- wing_get / wing_set / wing_dump / wing_describe are the escape hatch for the parts of the node",
      "  tree no family covers. They accept any path and are correspondingly unforgiving. Read the",
      "  wing-docs:// resources for the node tree before guessing a path.",
      "",
      "Prefer one batched read over a loop: wing_list_names returns every strip name in one call (add",
      "detail: true for own/source/effective names and the patch), wing_*_get_summary a whole strip,",
      "wing_input_patch / wing_output_patch / wing_usr_list / wing_source_list whole tables,",
      "wing_patch_export everything at once, and wing_get_many any list of paths. Calling a per-index",
      "tool N times is slower and no more accurate: everything funnels through one OSC queue anyway.",
      "Indexes are reported as the console displays them (1-based; a stereo pair by its first member,",
      "e.g. A9-10). A strip's displayed name is `effectiveName`; `nameLinkedToSource` is its clink.",
      "",
      "The automation tools (wing_auto_gain, wing_auto_compress, wing_auto_gate, wing_auto_eq_balance)",
      "measure live audio for several seconds and then move real controls, so they need program material",
      "actually playing. They refuse parameters that would make a single call run longer than a client",
      "will wait — if one is refused, lower the sampling window or the iteration count and run it again",
      "rather than trying to force it through.",
      "",
      "Doing that loses nothing: wing_auto_compress and wing_auto_eq_balance read the console's current",
      "setting at the start of every run, so calling one again continues from where the last call left off",
      "instead of starting over. A result whose stopReason is \"max-iterations\" is an invitation to call",
      "again, not a failure.",
    ].join("\n");
  }

  registerTools(server: McpServer): void {
    const ctx = this.buildContext();
    registerWingTools(server, ctx);
    registerWingResources(server, ctx);
  }

  getToolCatalogue(): Promise<PluginToolCatalogue> {
    return buildWingToolCatalogue();
  }

  liveTopics(): Record<string, LiveTopic> {
    return wingLiveTopics();
  }

  getConfigSchema(): object {
    return wingConfigJsonSchema();
  }

  getConfig(): unknown {
    return this.config;
  }

  /**
   * Saves the whole plugin config: the generic config route (PUT /api/plugins/wing/config). A body
   * without `sync` (a client that does not know about it) keeps the current sync settings. In show
   * mode a sync change that makes more follow live, console A's host changing while sync is on (see
   * WingSyncShowModeGateError), or bridged devices moving to another console (see
   * WingBridgeShowModeGateError) is refused: this path has no confirm (PATCH has: patchConfig).
   * A save that lands while this one waits in the queue is kept where the body sends a field as it
   * was when it arrived (see bodyOverConfigInForce). Which copy a client built its body from is not
   * known here: a body built from an older one still puts back what was saved since.
   */
  async setConfig(config: unknown): Promise<void> {
    // An array, a string or null is no config at all: malformed (400), not a value refused (422).
    if (!isPlainObject(config)) {
      throw new WingRequestError("config: the body must be a JSON object (the whole config).");
    }
    // A "__proto__" preset, by the body as sent: the parse drops it, so laid over the config in force
    // the presets could read as sent unchanged and be taken from that config, the name gone without a
    // word. Refused here, whatever save lands before this one's turn.
    if (isPlainObject(config) && isPlainObject(config.boxPresets) && Object.hasOwn(config.boxPresets, "__proto__")) {
      throw new WingConfigValueError([{ field: "boxPresets", message: presetNameRefusal("__proto__", null, undefined, []) ?? "" }]);
    }
    const arrivedOver = this.config;
    await this.applyConfig((current) => {
      // The body as it will be saved: laid over the config in force first, so presets sent as they
      // were when it arrived are the ones in force now (a legacy " Old " deleted meanwhile is not
      // sent again as a new name, refused). Its presets' names then checked by the rule the PATCH
      // follows (presetNameRefusal), still in the body's own object where it sends them: a
      // "__proto__" key is still there (the schema's parse drops it without a word), and the check
      // comes before that parse refuses a long name as an "Invalid key in record".
      const merged = bodyOverConfigInForce(config, arrivedOver, current);
      const [refused, ...others] = isPlainObject(merged) ? presetNamesRefused(merged.boxPresets, current?.boxPresets) : [];
      if (refused) {
        throw new WingConfigValueError([refused, ...others]);
      }
      return { config: merged };
    });
  }

  /**
   * Sets only the settings named (PATCH /api/plugins/wing/config: the Config tab's Save), each laid
   * over the config in force when this save's turn in the queue comes; every other field, `sync`
   * included, is that config's. The Config tab's own settings (configLeafSettings), each a string,
   * number or boolean, or null for its schema default (`host` has none); and the Patch tab's (Save
   * boxes, Save as preset, Delete): `boxMap` whole and `boxPresets.<name>` one preset (null deletes
   * it), compared with their groups normalised. An edit with `expect`
   * is refused, with the whole change (ConfigConflictError, nothing saved), when its setting is no
   * longer that value then (changed elsewhere since the client read it), unless it already holds the
   * value asked for; values compared as JSON carries them (sameSettingValue). The same checks as
   * setConfig, every value refused in one answer. A conflict alone is answered first, what else would be
   * refused depending on which values are kept; not one beside an edit that no config could take. Show mode's gates run in the queue, on the change applied: what they find is refused
   * with its reasons (403), and saved when sent again with `confirm: true`, as the Sync and Bridge
   * routes do; with `confirmedDevices` and `confirmedAsks` (what the refusal said), asked again when it does more than that.
   * Every refusal is a ConfigPatchError with the status the route answers (patchRefusal).
   */
  async patchConfig(edits: readonly ConfigLeafEdit[], opts: Confirmation = {}): Promise<void> {
    try {
      const build = this.patchBuild(edits);
      await this.applyConfig((current) => {
        const { config, patch, previous } = build(current);
        const clearance = clearConfigChange(
          { previous, patch },
          { bridgeRouting: () => this.bridge.routingGate() },
          { ...opts, refuse: (reasons, _typed, devices) => new WingConfigPatchConfirmRequiredError(reasons, devices) },
        );
        return { config, patch, clearance };
      });
    } catch (err) {
      throw patchRefusal(err);
    }
  }

  /**
   * PATCH's dry run (the Config tab, before it cuts connected apps off): what patchConfig would refuse, show
   * mode's question aside, and a bridge port another program holds, as the bridge's own dry run; else what the
   * change does, show mode on or off.
   */
  async dryRunPatch(edits: readonly ConfigLeafEdit[]): Promise<ChangeAsks> {
    try {
      if (this.stopped) {
        throw new WingPluginStoppingError("The Wing plugin is stopping: this change was not looked at.");
      }
      const { patch, previous, parsed } = this.patchBuild(edits)(this.config);
      const taken = await this.bridge.probeListeners(bridgeSettingsFromConfig(parsed, this.opts.httpListen ?? null));
      if (taken) {
        throw new WingConfigValueError([taken]);
      }
      return changeAsks({ previous, patch }, { bridgeRouting: () => this.bridge.routingGate() });
    } catch (err) {
      throw patchRefusal(err);
    }
  }

  /**
   * What `edits` make of the config they are laid over (`previous`: that config), every refusal but show mode's thrown.
   * Called twice for a save (see applyConfig): over the config of the moment, to refuse an invalid change at
   * once, then in the queue over the config in force at its turn, which is what is saved. Pure:
   * it reads `current` only and builds fresh objects (targets hold the checked values).
   */
  private patchBuild(edits: readonly ConfigLeafEdit[]): (current: WingConfig | null) => { config: Record<string, unknown>; patch: Partial<WingConfig>; previous: WingConfig; parsed: WingConfig } {
    const { sets, refused } = patchTargets(edits);
    return (current) => {
      const base = current ?? defaultWingConfigFromEnv();
      const fields = configFields(base);
      const conflicts: ConfigConflict[] = [];
      for (const { edit, target } of sets) {
        if (edit.expect === undefined) {
          continue;
        }
        const actual = targetValue(fields, target);
        // As it is stored, the spaces typed around it no part of it: what was expected, as what is asked for.
        const asStored = (value: unknown): unknown => (target.kind !== "leaf" || value === null ? value : normalisedSetting(target.key, value).value);
        // Already as asked (a save replayed after a lost answer): nothing of anyone's is overwritten.
        // null asks for the default: a reset replayed finds it.
        const asked = target.kind === "leaf" && edit.value === null ? settingDefault(fields, target.key) : asStored(edit.value);
        if (sameTargetValue(target, actual, edit.expect) || sameTargetValue(target, actual, asStored(edit.expect)) || sameTargetValue(target, actual, asked)) {
          continue;
        }
        conflicts.push({ path: edit.path, expected: edit.expect, actual });
      }
      const presetsBefore = isPlainObject(fields.boxPresets) ? Object.keys(fields.boxPresets) : [];
      const storedPresets = isPlainObject(fields.boxPresets) ? fields.boxPresets : undefined;
      const sizeBefore = jsonBytes(fields);
      sets.forEach(({ edit, target }) => setTarget(fields, target, edit.value));
      // The presets saved here, by the rule every route follows (presetNameRefusal): before the
      // schema's parse, whose "Invalid key in record" would say it otherwise.
      const savedPresets = isPlainObject(fields.boxPresets) ? fields.boxPresets : {};
      const names = Object.keys(savedPresets);
      const problems = [...refused];
      for (const { target } of sets) {
        const refusal = target.kind !== "boxPreset" || target.value === null ? null : presetNameRefusal(target.name, target.value, storedPresets, names);
        if (refusal !== null && target.kind === "boxPreset") {
          problems.push({ field: "boxPresets", message: refusal });
          // As stored for the checks that follow, which would say it otherwise.
          setTarget(fields, { ...target, value: targetValue({ boxPresets: storedPresets }, target) as WingBoxMap | null }, null);
        }
      }
      const presetsAfter = isPlainObject(fields.boxPresets) ? Object.keys(fields.boxPresets).length : 0;
      if (presetsAfter > MAX_BOX_PRESETS && presetsAfter > presetsBefore.length) {
        problems.push({ field: "boxPresets", message: `at most ${MAX_BOX_PRESETS} presets can be saved: delete one first.` });
      }
      // The box maps sent (each checked against the input schema already), as the save checks them.
      const sentPresets = sets.flatMap(({ target }) => (target.kind === "boxPreset" && target.value !== null ? [[target.name, target.value] as const] : []));
      const sentMap = sets.flatMap(({ target }) => (target.kind === "boxMap" && target.value !== null ? [target.value] : [])).at(-1);
      problems.push(...boxMapProblems({ boxMap: sentMap ?? {}, boxPresets: Object.fromEntries(sentPresets) }, { ...base, boxMap: sentMap ? base.boxMap : {} }));
      // A conflict is told once nothing sent is refused whatever is kept: a value no config could take.
      if (conflicts.length > 0 && problems.length === 0 && !sets.some(({ edit, target }) => refusedForItself(target, edit.value, base))) {
        throw new ConfigConflictError(conflicts);
      }
      // Every refusal at once (parseConfigChange), before show mode's question: a bad host
      // used to hide a port clash, a value of the wrong type every other one.
      const checked = withProblems(problems, () => parseConfigChange(current, fields, this.opts.httpListen ?? null));
      // Nothing refused after all: whatever refusedForItself made of the values, a conflict is never saved over.
      if (conflicts.length > 0) {
        throw new ConfigConflictError(conflicts);
      }
      const sizeAfter = jsonBytes(fields);
      if (sizeAfter > MAX_CONFIG_JSON_BYTES && sizeAfter > sizeBefore) {
        throw new ConfigPatchError(`The config would grow too large (over ${Math.round(MAX_CONFIG_JSON_BYTES / 1024)} KB): delete a preset or shorten its boxes' names first.`, 413);
      }
      // The settings as they will be saved (defaults filled in): what the gates compare.
      const parsed = configFields(checked);
      const patch = Object.fromEntries(sets.map(({ target }) => targetField(target)).map((key) => [key, parsed[key]])) as Partial<WingConfig>;
      return { config: fields, patch, previous: base, parsed: checked };
    };
  }

  /**
   * How the config routes answer what setConfig threw (the whole-config PUT): as PATCH answers it
   * (patchRefusal), so both routes use the same statuses. setConfig itself throws the plugin's own
   * errors, which its other callers (tools, tests) read by class.
   */
  configRefusal(err: unknown): ConfigPatchError | undefined {
    const refusal = patchRefusal(err);
    return refusal instanceof ConfigPatchError ? refusal : undefined;
  }

  /**
   * Saves the config `build` makes from the one in force when this save's turn in the queue comes
   * (null before start()), so that a save landing first is built upon, not overwritten: updateConfig()
   * lays its patch over that config, not over the one of the moment it was called. `patch`: the
   * fields updateConfig() laid over it; a `sync` among them was saved on purpose (the Sync tab, the
   * sync tools), so a stored section repaired at load is then replaced even when saved exactly as
   * shown; `panicOff`: it is a panic OFF (ctx.turnSyncOff), whose failed write is tried again (see
   * writeOffAgain). `clearance`: see assertConfigChangeAllowed. Resolves with the config saved.
   */
  private async applyConfig(build: ConfigBuild, clearance?: ShowModeClearance): Promise<WingConfig> {
    // Behind stop() in the queue, it would connect the clients and bind the bridge's ports again
    // after the shutdown. One queued before stop() is called is saved.
    if (this.stopped) {
      throw new WingPluginStoppingError("The Wing plugin is stopping: this change was not saved.");
    }
    // Also built and parsed before queueing, so an invalid config is refused at once rather than after
    // whatever reconnect is already in progress.
    const early = build(this.config).config;
    try {
      parseWingConfig(early);
    } catch (err) {
      if (err instanceof z.ZodError) {
        // Every refusal at once (parseConfigChange throws, the schema refusing it).
        parseConfigChange(this.config, early, this.opts.httpListen ?? null);
      }
      throw err;
    }
    return this.serialized(() => this.saveInQueue(build, clearance));
  }

  /** applyConfig's save, at its turn in the queue (serialized). */
  private async saveInQueue(build: ConfigBuild, clearance?: ShowModeClearance): Promise<WingConfig> {
    const previous = this.config;
    const { config, patch, panicOff, clearance: built } = build(previous);
    const parsed = parseConfigChange(previous, config, this.opts.httpListen ?? null);
    const syncSaved = patch !== undefined && "sync" in patch;
    const hasSync = typeof config === "object" && config !== null && (config as Record<string, unknown>).sync !== undefined;
    if (!hasSync && !syncSaved) {
      // A body without `sync` (a client that does not know about it) keeps the current settings.
      if (previous?.sync) {
        parsed.sync = previous.sync;
      } else {
        delete parsed.sync;
      }
    }
    // Show mode (wing-show-mode.ts), in the queue, where the config in force cannot change under the
    // check: a patch cleared over this very config passes; anything else meets every gate.
    const cleared = patch === undefined ? undefined : { clearance: built ?? clearance, patch };
    const confirmed = assertConfigChangeAllowed({ previous, next: parsed }, { bridgeRouting: () => this.bridge.routingGate() }, cleared);
    // A preset's name follows the same rule whichever route saves it (presetNameRefusal): a preset
    // kept as it is stored passes whatever its name, so a config holding a name stored before the
    // rule is still saved as it is.
    const [problem, ...others] = [...presetNamesRefused(parsed.boxPresets, previous?.boxPresets), ...boxMapProblems(parsed, previous)];
    if (problem) {
      throw new WingConfigValueError([problem, ...others]);
    }
    // The routing the bridge last ran with is the server's record (show-mode gate across restarts).
    const lastActiveRouting = lastActiveRoutingFor(previous, parsed, { confirmed });
    if (lastActiveRouting) {
      parsed.bridgeLastActiveRouting = lastActiveRouting;
    } else {
      delete parsed.bridgeLastActiveRouting;
    }
    const invalid = this.syncInvalid;
    const { stored, keepRaw } = this.storedForm(parsed, syncSaved);
    try {
      await this.configStore.set(stored);
    } catch (err) {
      if (!panicOff) {
        throw err;
      }
      await this.writeOffAgain(stored, previous, parsed, err);
    }
    // The config in force is on disk now: a panic OFF that could not be saved (still in force, as
    // every save is laid over it) is saved too.
    this.setOffNotSaved(null);
    // Only once the new settings are on disk: a failed write leaves the stored section (and the
    // issue that says it could not be used as saved) as it was.
    if (invalid && !keepRaw && this.syncInvalid === invalid) {
      this.syncInvalid = null;
      this.syncEngine.setConfigIssue(null);
    }
    this.config = parsed;
    this.applyOscMirrorConfig(parsed);
    await this.applyBridgeConfig(parsed);

    if (this.connectionSettingsChanged(previous, parsed)) {
      // Drop every cached name/mute/fader value before switching consoles — otherwise
      // cache-first reads (readEffectiveName in tools/names.ts) would keep serving the
      // previous console's stale patch/names, since an idle new console produces no
      // subscription traffic to naturally overwrite them.
      this.cache.clear();
      await this.disconnectClients();
      await this.connectClients(parsed);
      // Another console A while sync is on: neither side is known to match the other any more. Its
      // OSC port moving counts as another console too (the show-mode gate reads it so).
      const moved = previous && consoleAddress(previous.host, previous.oscPort) !== consoleAddress(parsed.host, parsed.oscPort);
      if (moved) {
        this.syncEngine.consoleReplaced();
      }
    }
    await this.applySyncConfig(parsed);
    return parsed;
  }

  registerHttpRoutes(router: Router): void {
    registerWingHttpRoutes(router, this.buildContext());
  }

  /**
   * Best-effort overview: channel strips from whatever the cache has warmed
   * up so far, plus a couple of scene reads. Never throws — a console that's
   * unreachable or slow just yields a sparser snapshot.
   */
  async buildOverviewSnapshot(): Promise<unknown> {
    const snapshot: Record<string, unknown> = {
      connected: this.client !== null,
      cacheWarm: this.cache.isWarm(),
      meterStatus: this.meterStatus,
      channels: this.cache.snapshotChannels(),
    };

    if (this.client) {
      try {
        const activeScene = await this.client.get("/$ctl/lib/$active");
        if (activeScene.kind === "leaf") {
          snapshot.activeScene = activeScene.value;
        }
      } catch (err) {
        console.error("[wing-plugin] overview snapshot: failed to read active scene:", err);
      }

      try {
        const activeSceneIndex = await this.client.get("/$ctl/lib/$actidx");
        if (activeSceneIndex.kind === "leaf") {
          snapshot.activeSceneIndex = activeSceneIndex.value;
        }
      } catch (err) {
        console.error("[wing-plugin] overview snapshot: failed to read active scene index:", err);
      }
    }

    return snapshot;
  }

  /**
   * Resolves the plugin's config from the store, falling back to
   * environment-derived defaults (and persisting them) on first boot or if
   * the persisted value is missing/invalid. Never throws.
   */
  private async resolveConfig(): Promise<WingConfig> {
    let stored: unknown;
    try {
      stored = this.configStore.get();
    } catch (err) {
      console.error("[wing-plugin] failed to read persisted config, falling back to env defaults:", err);
    }

    if (stored) {
      const loaded = parseStoredWingConfig(stored, defaultWingConfigFromEnv);
      if (loaded) {
        // Whatever was refused is repaired or reset in memory only; nothing is persisted here, so
        // the stored settings stay as they were until the next save, which is validated strictly
        // (and writes a still-untouched invalid sync section back as it was, see setConfig).
        if (loaded.otherIssue) {
          console.error(`[wing-plugin] PERSISTED CONFIG PARTLY INVALID: ${loaded.otherIssue} The other settings were kept; the next save rewrites them.`);
        }
        if (routingRecordLost(stored)) {
          console.warn(
            "[wing-plugin] persisted config: bridgeLastActiveRouting is not an object, so what the bridge last ran with is lost: with show mode on, turning the bridge on asks for a confirmation. The next save rewrites it.",
          );
        }
        this.syncInvalid = null;
        if (loaded.syncIssue && loaded.syncInvalid) {
          console.warn(`[wing-plugin] ${loaded.syncIssue}`);
          this.syncInvalid = { raw: loaded.syncInvalid.raw, repaired: loaded.config.sync, issue: loaded.syncIssue };
        }
        return loaded.config;
      }
      console.error(
        "[wing-plugin] persisted config failed validation, falling back to env defaults:",
        WingConfigSchema.safeParse(stored).error,
      );
    }

    const fromEnv = defaultWingConfigFromEnv();
    try {
      await this.configStore.set(fromEnv);
    } catch (err) {
      console.error("[wing-plugin] failed to persist default config:", err);
    }
    return fromEnv;
  }

  private connectionSettingsChanged(previous: WingConfig | null, next: WingConfig): boolean {
    if (!previous) {
      return true;
    }
    return (
      // Case and surrounding spaces aside: "WING.local" and "wing.local" are one console.
      consoleAddress(previous.host, previous.oscPort) !== consoleAddress(next.host, next.oscPort) ||
      // Effective values: a setting absent (a config saved before it existed) is the environment's.
      effectiveStrictSourcePort(previous) !== effectiveStrictSourcePort(next) ||
      previous.discoveryPort !== next.discoveryPort ||
      previous.meterTcpPort !== next.meterTcpPort ||
      previous.meterUdpPort !== next.meterUdpPort
    );
  }

  /**
   * Applies the persisted mirror settings (dashboard Config tab / config file / WING_OSC_MIRROR_*
   * env vars — see wing-config.ts) to the live oscMirror singleton. Deliberately independent of
   * connectionSettingsChanged()/connectClients(): the mirror has nothing to do with the console
   * connection, so a mirror-only config change never drops the cache or reconnects the clients.
   * WingConfigSchema's superRefine already rejects enabled=true with a missing/invalid host/port at
   * parse time, so `configure()` here should never actually throw — the try/catch is defense in
   * depth, consistent with the rest of this file's "config application never crashes start()" rule.
   */
  private applyOscMirrorConfig(config: WingConfig): void {
    try {
      this.oscMirror.configure({ enabled: config.oscMirrorEnabled, host: config.oscMirrorHost, port: config.oscMirrorPort });
    } catch (err) {
      console.error("[wing-plugin] failed to apply OSC mirror config:", err);
    }
  }

  /**
   * Same independence as the mirror: the bridge listens for its own clients and forwards on its own
   * sockets, so a bridge-only change (safes, ports, on/off) never reconnects the console clients.
   * It does follow the console address, which it forwards to. Never throws: a port already in use
   * is reported in the bridge's status, not as a failed start().
   */
  private async applyBridgeConfig(config: WingConfig): Promise<void> {
    try {
      await this.bridge.configure(bridgeSettingsFromConfig(config, this.opts.httpListen ?? null));
    } catch (err) {
      console.error("[wing-plugin] failed to apply bridge config:", err);
    }
  }

  /**
   * Like the mirror and the bridge, sync never reconnects console A: it only (re)connects console B
   * when its address changes, and hands the engine its new rules. Never throws: a peer that cannot
   * be reached is reported in the engine's status.
   *
   * Console B's OSC client is shared: it is open while sync is on, or while the bridge routes a
   * device to B (bridgeNeedsPeer) — the console takes one OSC subscriber, so the two must not each
   * open their own. Sync is attached to it only while sync is on.
   */
  private async applySyncConfig(config: WingConfig): Promise<void> {
    // While a panic OFF waits for its turn, a save landing before it does not start sync again.
    const sync = this.syncOffsWaiting > 0 && config.sync?.enabled ? { ...config.sync, enabled: false } : config.sync;
    this.syncEngine.configure(sync);
    const syncOn = !!(sync?.enabled && sync.peerHost);
    const forBridge = bridgeNeedsPeer(config);
    // The source-port check is part of the key: turning it on or off reopens B's client, as it does A's.
    const wanted = (syncOn || forBridge) && sync ? `${consoleAddress(sync.peerHost, sync.peerOscPort)}:${String(effectiveStrictSourcePort(config))}` : "";
    const create =
      wanted && sync
        ? () =>
            new WingOscClient({
              host: sync.peerHost,
              port: sync.peerOscPort,
              strictSourcePort: effectiveStrictSourcePort(config),
              subscriptionMode: "/*s",
            })
        : null;
    if (!(await this.peer.follow(wanted, create, syncOn))) {
      return;
    }
    // Decided after the connect: a panic OFF arriving while it ran has stopped sync (withSyncStopped
    // halts the engine; it stays off while that OFF waits, as every configure() meanwhile is off).
    this.peer.settleSync(syncOn && this.syncEngine.getConfig()?.enabled === true);
  }

  /**
   * Runs `save`, a panic OFF (ctx.turnSyncOff), with sync stopped from now, not from when its turn in
   * the queue comes: the saves queued before it (a slow reconnect) do not leave sync running
   * meanwhile. Until it has landed or failed, a save landing first that leaves sync on does not start
   * it again (applySyncConfig). Its write failing does not either: see writeOffAgain.
   */
  private async withSyncStopped<T>(save: () => Promise<T>): Promise<T> {
    this.syncOffsWaiting++;
    if (this.syncEngine.halt() && this.peer.syncIsAttached) {
      this.detachSyncPeer();
    }
    try {
      return await save();
    } finally {
      this.syncOffsWaiting--;
    }
  }

  /**
   * A panic OFF whose write failed (`first`): written again once, after a short pause (a file another
   * program holds for a moment). Failing again, if it turned sync off, or an OFF before it could not
   * be saved either, it stays in force without being saved: the config in force says off, so sync
   * stays off, every check reads it off (turning it on again needs confirm: true in show mode), and
   * every save after it, laid over it, saves it, as do the tries in the background (setOffNotSaved);
   * the sync status says why until then (`offNotSaved`), and WingSyncOffNotSavedError says so to the
   * sender. A restart before then reads the stored settings, still on. An OFF that changed nothing
   * rejects with the write's own error.
   */
  private async writeOffAgain(stored: unknown, previous: WingConfig | null, parsed: WingConfig, first: unknown): Promise<void> {
    console.error("[wing-plugin] failed to save the sync OFF, trying again:", first);
    await new Promise((resolve) => setTimeout(resolve, OFF_WRITE_RETRY_DELAY_MS));
    try {
      await this.configStore.set(stored);
    } catch (err) {
      if (!previous?.sync?.enabled && this.offNotSaved === null) {
        throw err;
      }
      console.error("[wing-plugin] failed to save the sync OFF again: sync stays off, not saved:", err);
      this.config = parsed;
      this.setOffNotSaved(errorMessage(err));
      await this.applySyncConfig(parsed);
      throw new WingSyncOffNotSavedError(errorMessage(err));
    }
  }

  /**
   * What a save of `parsed` writes. A sync section repaired at load goes back to disk as it was stored
   * (`keepRaw`) when the save leaves it as it is and does not save it on purpose (`syncSaved`); one
   * saved on purpose (even exactly as shown), or that changed, is the user's new settings, and the
   * issue is over.
   */
  private storedForm(parsed: WingConfig, syncSaved: boolean): { stored: unknown; keepRaw: boolean } {
    const invalid = this.syncInvalid;
    const keepRaw = invalid !== null && !syncSaved && isDeepStrictEqual(parsed.sync, invalid.repaired);
    return { stored: keepRaw ? { ...parsed, sync: invalid.raw } : parsed, keepRaw };
  }

  /**
   * `reason`: why the panic OFF in force could not be saved, again (foreground or background), or
   * null once it is saved. While it is not, it is tried again in the background (retryOffSave) on a
   * schedule (WingPluginOptions.offSaveRetryDelaysMs) until a save lands or the plugin stops: the
   * longer it stays unsaved, the likelier a restart (a crash, a supervisor) reads the stored
   * settings, still on, and turns sync back on. A failure while a try is due (the OFF sent again)
   * keeps that try at its time: only the tries in the background move the schedule on.
   */
  private setOffNotSaved(reason: string | null): void {
    this.offNotSaved = reason;
    this.syncEngine.setOffNotSaved(reason);
    if (reason === null) {
      this.timers.clear(this.offSaveTimer);
      this.offSaveTimer = undefined;
      this.offSaveTries = 0;
      return;
    }
    if (this.offSaveTimer !== undefined || this.stopped) {
      return;
    }
    const delays = this.opts.offSaveRetryDelaysMs ?? OFF_SAVE_RETRY_DELAYS_MS;
    const timer: NodeJS.Timeout = this.timers.timeout(() => void this.retryOffSave(timer), delays[Math.min(this.offSaveTries, delays.length - 1)]);
    this.offSaveTimer = timer;
  }

  /**
   * One background try (`timer`'s) to save the OFF in force not saved, at its turn in the queue: the
   * config in force saved again, as a save of any setting saves it. Nothing is done when it was
   * called off before its turn came: by a save that landed and saved it (setOffNotSaved(null)), or
   * by stop(), its time coming while stop() waits in the queue.
   */
  private retryOffSave(timer: NodeJS.Timeout): Promise<void> {
    return this.serialized(async () => {
      if (this.offSaveTimer !== timer) {
        return;
      }
      this.offSaveTimer = undefined;
      try {
        await this.saveInQueue((current) => ({ config: current }));
      } catch (err) {
        console.error("[wing-plugin] failed to save the sync OFF in the background (sync stays off; trying again):", err);
        this.offSaveTries++;
        this.setOffNotSaved(errorMessage(err));
      }
    });
  }

  /**
   * stop()'s last try to save the OFF in force not saved, at its turn in the queue (the tries in the
   * background end with stop()): a restart after the disk recovered then reads sync off, not the
   * settings saved before the OFF. Best effort, bounded (WingPluginOptions.offSaveAtStopMs): a write
   * still running then is left to end on its own (it saves the OFF, nothing more), and stop() goes on.
   */
  private async saveOffAtStop(): Promise<void> {
    if (this.offNotSaved === null || !this.config) {
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<Error>((resolve) => {
      timer = setTimeout(() => resolve(new Error("not written in time")), this.opts.offSaveAtStopMs ?? OFF_SAVE_AT_STOP_MS);
    });
    const written = this.configStore.set(this.storedForm(this.config, false).stored).then(
      () => null,
      (err: unknown) => err,
    );
    const failure = await Promise.race([written, timedOut]);
    clearTimeout(timer);
    if (failure === null) {
      this.setOffNotSaved(null);
    } else {
      console.error("[wing-plugin] stopping with the sync OFF not saved: the saved settings still say on, a restart turns sync back on:", failure);
    }
  }

  /** Sync turned off while the bridge still uses console B: the client (and its heartbeat) stays, sync lets go of it. */
  private detachSyncPeer(): void {
    this.peer.detachSync();
  }

  private disconnectPeer(): Promise<void> {
    return this.peer.disconnect();
  }

  private bridgeHealth(): Record<string, unknown> {
    const status = this.bridge.getStatus();
    return {
      enabled: status.enabled,
      oscListening: status.osc?.listening ?? false,
      clients: status.clients.length,
      safes: status.safeCount,
      safesState: status.safesState,
      blocked: status.osc?.blocked ?? 0,
      // A listener that should listen and does not (its port taken), then any other failure.
      lastError: [this.bridge.listenErrorSummary(), status.lastError].filter((e): e is string => e !== null).join(" ") || null,
      listenError: this.bridge.listenErrorSummary(),
    };
  }

  /**
   * Constructs and connects both clients, warms the cache (if configured),
   * and wires subscriptions/events. Never throws — every I/O step is
   * best-effort so a temporarily (or permanently) unreachable console never
   * prevents the plugin from starting/registering its tools.
   *
   * If `host` is empty (not configured yet — e.g. first boot with no
   * WING_HOST env var and nothing saved via the dashboard yet), skip
   * connecting entirely rather than pointlessly hammering an empty address;
   * `setConfig()` will call this again once a real host is saved.
   */
  private async connectClients(config: WingConfig): Promise<void> {
    if (!config.host) {
      this.client = null;
      this.meterClient = null;
      this.meterStatus = "disconnected";
      this.meterListenError = null;
      return;
    }

    const client = new WingOscClient({
      host: config.host,
      port: config.oscPort,
      strictSourcePort: config.oscStrictSourcePort,
      discoveryPort: config.discoveryPort,
      // "/*s", not the compact "/*S": verified against real hardware that a compact push of an
      // integer carries its offset from the parameter's minimum (a color set to 5 pushes 4), which
      // cannot be decoded without knowing the range. "/*s" pushes the display string alongside it.
      subscriptionMode: "/*s",
    });
    client.setJournal(this.journal);
    const meterClient = new WingMeterClient({
      host: config.host,
      tcpPort: config.meterTcpPort,
      udpListenPort: config.meterUdpPort,
    });

    this.client = client;
    this.meterClient = meterClient;
    this.meterStatus = "disconnected";
    this.meterListenError = null;

    client.on("raw", this.onRawOscMessage);
    meterClient.on("raw", this.onRawMeterPacket);
    this.bridge.attachClient(client);
    this.bridge.attachMeterClient(meterClient);

    try {
      await client.connect();
      // It could answer nothing before: asked now, ahead of what warms the caches.
      this.bridge.clientConnected();
    } catch (err) {
      console.error("[wing-plugin] failed to connect the WING OSC client:", err);
    }

    if (config.warmCacheOnConnect) {
      await this.warmCache(client);
    }

    const handle = client.subscribe();
    handle.on("change", this.onParamChange);
    handle.on("renewal-gap", this.onSubscriptionGap);
    this.subscriptionHandle = handle;
    // What was read before now (as the client connected, then during the warm-up) may have changed unheard.
    this.bridge.pushesMayBeLost();
    this.syncEngine.attach("A", client);

    // Fire-and-forget: seeds the name cache (see tools/names.ts) so the first `wing_list_names` call
    // or per-strip name lookup doesn't pay for ~100 sequential OSC round trips itself. The
    // subscription above is already live by this point, so any rename/re-patch/link toggle that
    // happens mid-warm-up still lands its own fresh push on top of whatever this fetches. Waits for
    // the initial subscription burst to settle first — see that function's doc for why racing it is
    // unsafe.
    waitForSubscriptionBurstToSettle(handle)
      .then(() => warmNames(this.buildContext()))
      .catch((err) => {
        console.error("[wing-plugin] failed to warm the name cache:", err);
      });

    this.heartbeatTimer = this.timers.interval(() => {
      client.get(OSC_HEARTBEAT_PATH, { ahead: true }).then(
        () => {
          // A read that outlived its client (a reconnect, stop()) says nothing about the console now.
          if (this.client === client) {
            this.onHeartbeat(true);
          }
        },
        // Not logged: a failed heartbeat simply means lastActivityAt won't advance, which
        // getHealth() already surfaces as ERROR — no need to also spam the log every cycle.
        () => {
          // Closing the client rejects the read in flight: that is not the console going away, and
          // would make the new client's first success drop the cache.
          if (this.client === client) {
            this.onHeartbeat(false);
          }
        },
      );
    }, OSC_HEARTBEAT_INTERVAL_MS);

    meterClient.on("snapshot", this.onMeterSnapshot);
    meterClient.on("status", this.onMeterStatus);
    meterClient.on("error", this.onMeterError);

    // Asked first: the client subscribes it on every connection it makes, this connect's or, when
    // that fails (the console off, the listen port held), the first one of its reconnect loop.
    void meterClient.subscribe(buildDefaultMeterRequests());
    // Not awaited: an unreachable console's TCP connect can sit on the OS-level timeout (tens of
    // seconds) before rejecting, and blocking start() on it would delay the HTTP server binding its
    // port — which is exactly when the dashboard is needed to fix a wrong WING_HOST. The client's own
    // reconnect loop (see wing-meter-client.ts) takes over from here regardless of how this settles.
    meterClient.connect().catch((err: unknown) => {
      if (this.meterClient === meterClient) {
        this.noteMeterListenError(err);
      }
      console.error("[wing-plugin] meter client failed to connect (it keeps trying; live metering starts once it connects):", err);
    });
  }

  private async disconnectClients(): Promise<void> {
    this.timers.clear(this.heartbeatTimer);
    this.heartbeatTimer = null;

    this.syncEngine.attach("A", null);
    if (this.subscriptionHandle) {
      this.subscriptionHandle.off("change", this.onParamChange);
      this.subscriptionHandle.off("renewal-gap", this.onSubscriptionGap);
      this.subscriptionHandle.close();
      this.subscriptionHandle = null;
    }

    if (this.client) {
      const client = this.client;
      this.client = null;
      client.off("raw", this.onRawOscMessage);
      this.bridge.attachClient(null);
      this.bridge.attachMeterClient(null);
      try {
        await client.close();
      } catch (err) {
        console.error("[wing-plugin] error closing WING OSC client:", err);
      }
    }

    if (this.meterClient) {
      const meterClient = this.meterClient;
      this.meterClient = null;
      meterClient.off("raw", this.onRawMeterPacket);
      meterClient.off("snapshot", this.onMeterSnapshot);
      meterClient.off("status", this.onMeterStatus);
      // Keep the 'error' listener attached until disconnect() has settled — an
      // EventEmitter with no 'error' listener throws on an emitted error, and a real
      // network error (e.g. ECONNRESET) during teardown is exactly when one can fire.
      try {
        await meterClient.disconnect();
      } catch (err) {
        console.error("[wing-plugin] error disconnecting WING meter client:", err);
      } finally {
        meterClient.off("error", this.onMeterError);
      }
    }
  }

  /**
   * Best-effort: dumps a small, fixed sample of channels into the state
   * cache so `buildOverviewSnapshot()`/tools have something useful
   * immediately, without waiting on the (change-driven) OSC subscription to
   * naturally observe every channel. Bounded by `WARM_CACHE_BUDGET_MS` so a
   * slow or unreachable console never blocks `start()` for long — any dumps
   * still in flight past the budget keep running in the background and
   * populate the cache whenever (if ever) they resolve.
   */
  private async warmCache(client: WingOscClient): Promise<void> {
    const dumps = Promise.allSettled(
      Array.from({ length: WARM_CACHE_CHANNEL_SAMPLE }, (_, i) => i + 1).map(async (n) => {
        const path = channelPath(n);
        const flat = await client.dump(path);
        for (const [key, value] of Object.entries(flat)) {
          // "name" is deliberately skipped here: `dump()` only ever returns the channel's own
          // literal name, never the "$name" shadow — which is the effective, source-link-aware
          // value `tools/names.ts`'s cache (this same `this.cache`, same "/ch/{n}/name" key) is
          // meant to hold. Applying the literal value here would race whichever of `warmCache()`/
          // `warmNames()` happens to run last, sometimes clobbering the correct value with the
          // wrong one. `warmNames()` (fired right after this) is the sole source of truth for names.
          if (key === "name") {
            continue;
          }
          this.cache.applyChange({ path: `${path}/${key.replace(/\./g, "/")}`, value });
        }
      }),
    );
    const budget = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, WARM_CACHE_BUDGET_MS);
      timer.unref?.();
    });
    await Promise.race([dumps, budget]);
  }

  private ensureClients(): { client: WingOscClient; meterClient: WingMeterClient } {
    if (!this.client || !this.meterClient) {
      // Expected whenever the host isn't configured yet (connectClients()
      // deliberately skips creating clients in that case), and also a safe
      // fallback if this were ever called before start() resolves. Tool
      // calls against this unconnected pair will simply time out with a
      // clear WingTimeoutError until a real host is set via setConfig().
      const fallbackConfig = this.config ?? defaultWingConfigFromEnv();
      this.client ??= new WingOscClient({
        host: fallbackConfig.host,
        port: fallbackConfig.oscPort,
        strictSourcePort: fallbackConfig.oscStrictSourcePort,
      });
      this.meterClient ??= new WingMeterClient({ host: fallbackConfig.host, tcpPort: fallbackConfig.meterTcpPort });
    }
    return { client: this.client, meterClient: this.meterClient };
  }

  /**
   * `registerHttpRoutes()` builds its context exactly once, at gateway startup, and closes over it
   * for the lifetime of the process — unlike `registerTools()`, which is called fresh per MCP
   * session. `client`/`meterClient` must therefore be live getters, not a one-time snapshot: a
   * `setConfig()` call replaces both fields with brand-new instances (see `connectClients()`), and
   * an HTTP route holding onto the original (by-then-disconnected) client would silently fail every
   * request afterward — verified live, this is exactly what made the dashboard go blank after
   * changing the console's host from the Config tab.
   */
  private buildContext(): WingPluginContext {
    const ensureClients = () => this.ensureClients();
    return {
      get client() {
        return ensureClients().client;
      },
      get meterClient() {
        return ensureClients().meterClient;
      },
      cache: this.cache,
      eventBus: this.eventBus,
      getConfig: () => this.config ?? defaultWingConfigFromEnv(),
      updateConfig: (patch, opts) => this.applyConfig((current) => patchedConfig(current, patch), opts?.clearance),
      turnSyncOff: (opts) =>
        this.withSyncStopped(() =>
          this.applyConfig((current) => {
            const base = current ?? defaultWingConfigFromEnv();
            const instead = opts?.ifAlreadyOff;
            if (instead !== undefined && !base.sync?.enabled) {
              return patchedConfig(base, instead);
            }
            return { ...patchedConfig(base, { sync: syncTurnedOff(base) }), panicOff: true };
          }, opts?.clearance),
        ),
      journal: this.journal,
      buildOverviewSnapshot: () => this.buildOverviewSnapshot(),
      getLastRta: () => this.lastRtaSnapshot,
      presetStore: this.presetStore,
      micCalibrationStore: this.micCalibrationStore,
      oscMirror: this.oscMirror,
      bridge: this.bridge,
      httpListen: this.opts.httpListen ?? null,
      parseConfigChange: (next) => parseConfigChange(this.config, next, this.opts.httpListen ?? null),
      sync: this.syncEngine,
    };
  }
}
