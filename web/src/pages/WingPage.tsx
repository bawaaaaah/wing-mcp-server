import { Fragment, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type JSX } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useSearchParams } from "react-router-dom";
import { ApiError } from "../api/api-error.js";
import { useLiveStatus, useRta, useStripMeters } from "../api/useLive.js";
import {
  useClearLinkErrors,
  useLinkStatus,
  useMixerState,
  RTA_SOURCE_TYPES,
  RTA_TAP_VALUES,
  setWingValue,
  useDeletePreset,
  useLoadPreset,
  useMediaState,
  usePlayAction,
  usePluginConfig,
  useRecAction,
  useRecallScene,
  useRtaSource,
  useSavePreset,
  useSetRtaSource,
  useStepScene,
  dryRunPluginConfig,
  patchPluginConfig,
  storeRefusedConfigValues,
  storeSavedConfig,
  useWingDiscover,
  useWingPresets,
  useWingScenes,
  useWingState,
  WING_STRIP_TYPES,
  type RtaSourceType,
  type WingPlayAction,
  type WingPresetLoadResult,
  type WingStripType,
} from "../api/queries.js";
import { writeOutcome } from "../api/optimistic-writes.js";
import { TabList, tabPanelProps } from "../components/TabList.js";
import { useConfirm, useConfirmSceneRecall } from "../components/ConfirmDialog.js";
import { JsonSchemaForm, type JsonSchemaFieldHints } from "../components/JsonSchemaForm.js";
import { MeterGrid, MeterGridStore } from "../components/MeterGrid.js";
import { RtaSpectrum } from "../components/RtaSpectrum.js";
import { ConsoleOfflineBanner, useMetersOffReason } from "../components/ConsoleOffline.js";
import { WingAutoEqTab } from "./WingAutoEqTab.js";
import { WingBridgeTab } from "./WingBridgeTab.js";
import { useSyncEdits, WingSyncTab } from "./WingSyncTab.js";
import { WingIdentityTab } from "./WingIdentityTab.js";
import { WingPatchTab } from "./WingPatchTab.js";
import { WingMixerTab } from "./WingMixerTab.js";
import { canonicalWingSearch, DEFAULT_WING_TAB, WING_TAB_LABELS, wingTabFromAddress, wingTabsShown, type WingTabId } from "./wing-tabs.js";
import { LeaveGuard } from "../components/LeaveGuard.js";
import { signInUnconfirmed } from "../auth/draft-owner.js";
import { SignInCheckingStatus, useSignInUnconfirmed } from "../auth/OwnerScoped.js";
import { discardWingDrafts, patchDraftStore } from "./patch-draft.js";
import {
  configConflicts,
  configDraftAfterChange,
  configDraftPending,
  configDraftSettled,
  configDraftStore,
  configFormFields,
  configFormOnNewConfig,
  configFormOutOfStep,
  type ConfigFormMount,
  configFormSchema,
  configFormValue,
  ConfigSaveDeclinedError,
  configEditedDuringSave,
  configEditedSummary,
  configSaveErrorShown,
  configSaveInFlight,
  configFieldsChanged,
  configSaveFieldProblems,
  type ConfigSaveProblem,
  configSaveReconnects,
  isValueRefusal,
  patchConfirmingShowMode,
  refusedSettingValues,
  resolveConfigConflicts,
  saveConfigDraft,
  type ConfigDraft,
  type ConfigSaveStatus,
} from "./config-edits.js";
import type { ChangeAsks } from "../../../shared/change-asks.js";
import { disconnectingChangeOf, disconnectQuestion, disconnectText, LIST_HELP, LIST_OPTIONS, mayDisconnect, plural, SAID_OF_DISCONNECTING, SCOPE_HELP, SCOPE_OPTIONS } from "./bridge-tables.js";
import { sentToOther, showModeQuestion, showModeReasonsShown } from "./show-mode-confirm.js";

type Tab = WingTabId;
/** Labels and help for the wing config form — the schema itself carries only field names. */
export const CONFIG_HINTS: JsonSchemaFieldHints = {
  host: { label: "Console IP address", help: "The WING's address on the network. Use Discover above to find it." },
  oscPort: { label: "OSC port", help: "UDP control port. 2223 on every WING.", min: 1, max: 65535 },
  oscStrictSourcePort: {
    label: "Only accept replies from the OSC port",
    help: "Ignores UDP from the console's address unless it comes from its OSC port. Off: not yet confirmed that a WING always answers from it. Changing it reconnects.",
  },
  discoveryPort: { label: "Discovery port", help: "UDP port the WING? broadcast goes to.", min: 1, max: 65535 },
  meterTcpPort: { label: "Meter TCP port", help: "Port the metering subscription is opened on.", min: 1, max: 65535 },
  meterUdpPort: {
    label: "Meter UDP port",
    help: "Local port the console pushes meter frames to. Under Docker, publish it with the same number on both sides.",
    min: 1,
    max: 65535,
  },
  warmCacheOnConnect: { label: "Warm the cache on connect", help: "Reads the console's state as soon as it connects." },
  oscMirrorEnabled: { label: "Mirror OSC traffic", help: "Forwards every OSC message and meter packet to another host." },
  oscMirrorHost: { label: "Mirror host", shownWith: "oscMirrorEnabled" },
  oscMirrorPort: { label: "Mirror port", shownWith: "oscMirrorEnabled", min: 0, max: 65535, emptyMeans: "none" },
  showMode: {
    label: "Show mode",
    help: "Refuses any audible write (faders, mutes, sends, patch, scene recall…) unless the call confirms it. For running a show.",
  },
  bridgeEnabled: {
    label: "Bridge",
    help: "OSC apps connect to this server instead of the console, and cannot change the strips marked safe. Safe strips and live status are on the Bridge tab.",
  },
  bridgeOsc: { label: "Bridge OSC apps", shownWith: "bridgeEnabled" },
  bridgeOscPort: {
    label: "Bridge OSC port",
    help: "2223, like the console. Pick another (e.g. 3223) when the console runs on this machine.",
    shownWith: "bridgeEnabled",
    min: 1,
    max: 65535,
  },
  bridgeBindAddress: { label: "Bridge interface", help: "Address of the tablet-side interface. Empty: every interface.", shownWith: "bridgeEnabled" },
  bridgeProtectGlobal: {
    label: "Lock scenes and console config while anything is safe",
    help: "Bridged apps may not recall scenes or write /cfg while at least one strip is safe.",
    shownWith: "bridgeEnabled",
  },
  // The Bridge tab's words for the same settings.
  bridgeSafesMode: {
    label: "The strips marked on the Bridge tab are",
    options: LIST_OPTIONS,
    optionHelp: LIST_HELP,
    shownWith: "bridgeEnabled",
  },
  bridgeSafesScope: {
    label: "On the only strips writable",
    help: "What bridged apps may change on them. Not used while the marked strips are protected.",
    options: SCOPE_OPTIONS,
    optionHelp: SCOPE_HELP,
    shownWith: "bridgeEnabled",
  },
  bridgeNative: {
    label: "Bridge native apps (WING-Q, Co-Pilot, WING Edit)",
    help: "Serves the console's own apps, all on one connection to the console. Live status on the Bridge tab.",
    shownWith: "bridgeEnabled",
  },
  bridgeNativePort: {
    label: "Bridge native port",
    help: "TCP port native apps connect to: 2222, like the console. Pick another (e.g. 3222) when the console runs on this machine.",
    shownWith: "bridgeNative",
    min: 1,
    max: 65535,
  },
  bridgeDiscovery: { label: "Answer WING? discovery", help: "Native apps then list the bridge among the consoles they find (UDP, native port).", shownWith: "bridgeEnabled" },
  bridgeName: { label: "Bridge name", help: "Name apps see in discovery, 16 characters max. Empty: the console's name followed by -BR.", shownWith: "bridgeDiscovery" },
  bridgeAdvertiseHost: { label: "Advertised address", help: "Address discovery replies announce. Empty: the interface facing each app.", shownWith: "bridgeDiscovery" },
  bridgeSerialMode: {
    label: "Serial number announced",
    help: "derived (default) adds -BR to the console's, so apps keep the bridge and the console apart; real repeats it.",
    shownWith: "bridgeDiscovery",
  },
  bridgeDefaultConsole: {
    label: "Devices no profile matches",
    help: "The console that serves them on the bridge. Console B is the Sync tab's second console (its host must be set). Per device: the profiles on the Bridge tab.",
    options: { A: "Console A", B: "Console B" },
    shownWith: "bridgeEnabled",
  },
};

const METER_TYPE_ORDER = ["channel", "aux", "bus", "main", "matrix", "dca"];

/** Entry keys are "type:index" (see WingMetersTab below); sorts by signal-flow type order first, then numerically by index within each type. */
function meterSortKey(key: string): [number, number] {
  const [type = "", indexStr] = key.split(":");
  const rank = METER_TYPE_ORDER.indexOf(type);
  return [rank === -1 ? METER_TYPE_ORDER.length : rank, Number(indexStr)];
}

function compareMeterKeys(a: string, b: string): number {
  const [aRank, aIndex] = meterSortKey(a);
  const [bRank, bIndex] = meterSortKey(b);
  return aRank - bRank || aIndex - bIndex;
}

/** The first dB reading of a frame — the input level, for strips. */
function extractDb(values: Record<string, number | null>): number {
  for (const [key, value] of Object.entries(values)) {
    if (key.endsWith("_dB") && typeof value === "number") {
      return value;
    }
  }
  return -144;
}

/**
 * The Wing page. Mounted again whenever the drafts change hands (App's OwnerScoped, around every
 * route; draft-owner.ts: another operator's token set in another browser tab while this one stays
 * open): its tabs hold edits of their own in React state (the Patch tab's rows, the Config form, the
 * Sync edits), which would otherwise keep showing, and offer to save, the previous operator's edits
 * under the new token.
 */
export function WingPage(): JSX.Element {
  const [params, setParams] = useSearchParams();
  const tab: Tab = wingTabFromAddress(params.get("tab")) ?? DEFAULT_WING_TAB;
  // The address as the page writes it: ?tab=Sync becomes ?tab=sync, a tab that is no tab leaves it.
  const search = params.toString();
  useEffect(() => {
    const canonical = canonicalWingSearch(search);
    if (canonical !== (search === "" ? "" : `?${search}`)) {
      setParams(new URLSearchParams(canonical), { replace: true });
    }
  }, [search, setParams]);
  // Held here, not in the tab: unsaved Sync and Config edits survive a look at another tab.
  const syncEdits = useSyncEdits();
  const configEdits = useConfigEdits();
  // The Patch tab's draft lives outside the tab and the page (patch-draft.ts): marked and guarded
  // here, the tab shown or not; registered as unsaved by its store, the page mounted or not (an
  // expired session keeps it). Dropped only when the operator leaves the page (onLeave) or signs out.
  const patchDirty = useSyncExternalStore(patchDraftStore.subscribe, patchDraftStore.pending, patchDraftStore.pending);
  const unsaved = useMemo(() => {
    const tabs = new Set<WingTabId>();
    if (syncEdits.dirty === true) {
      tabs.add("sync");
    }
    if (configEdits.dirty) {
      tabs.add("config");
    }
    if (patchDirty) {
      tabs.add("patch");
    }
    return tabs;
  }, [syncEdits.dirty, configEdits.dirty, patchDirty]);
  const unsavedNames = [...unsaved].map((id) => WING_TAB_LABELS[id]).join(" and ");
  // A top tab change starts that tab fresh: the mixer's section and the selected strip belong to the
  // tab they were picked in, so they leave the URL with it.
  function setTab(next: Tab): void {
    setParams(
      (prev) => {
        const updated = new URLSearchParams(prev);
        if (next === DEFAULT_WING_TAB) {
          updated.delete("tab");
        } else {
          updated.set("tab", next);
        }
        updated.delete("section");
        updated.delete("strip");
        return updated;
      },
      { replace: true },
    );
  }

  return (
    <div className="page">
      <div className="page__header">
        <div>
          <h1>Wing</h1>
          <p className="page__subtitle">Live control of the console: mixing, identity, metering, scenes and media.</p>
        </div>
      </div>
      <ConsoleOfflineBanner />
      <LeaveGuard
        when={unsaved.size > 0}
        onLeave={discardWingDrafts}
        title={`Leave with unsaved ${unsavedNames} settings?`}
        message={
          <p>
            The changes made on the {unsavedNames} {unsaved.size > 1 ? "tabs are" : "tab are"} not saved: leaving the Wing page loses them. Stay to
            save them first.
          </p>
        }
      />
      <TabList tabs={wingTabsShown(unsaved)} value={tab} onChange={setTab} label="Wing sections" idBase="wing" />

      <div {...tabPanelProps("wing", tab)}>
      {tab === "mixer" && <WingMixerTab />}
      {tab === "identity" && <WingIdentityTab />}
      {tab === "config" && <WingConfigTab held={configEdits} />}
      {tab === "meters" && <WingMetersTab />}
      {tab === "autoeq" && <WingAutoEqTab />}
      {tab === "scenes" && <WingScenesTab />}
      {tab === "media" && <WingMediaTab />}
      {tab === "presets" && <WingPresetsTab />}
      {tab === "bridge" && <WingBridgeTab />}
      {tab === "sync" && <WingSyncTab held={syncEdits} />}
      {tab === "patch" && <WingPatchTab />}
      </div>
    </div>
  );
}

/** The Config tab's edits not saved yet and its Save, held by the Wing page (see useConfigEdits). */
export interface ConfigEditsHolder {
  /** The edited settings and their bases (null: nothing edited since it was saved or opened). */
  draft: ConfigDraft | null;
  /** The draft holds an edit. */
  dirty: boolean;
  status: ConfigSaveStatus;
  /** Saves the draft (PATCH, its settings alone); a second call while one runs does nothing. */
  save: () => void;
  /** Forgets how the last Save went (a conflict settled: its error said to look at the note). */
  dismiss: () => void;
  /**
   * What the form made of the last refusal (422), kept here rather than in the form, which another
   * tab unmounts: back on the Config tab, a setting corrected is still corrected, and the value
   * refused still the one the Save sent. Absent: the form keeps it while mounted only.
   */
  refusal?: { current: ConfigRefusal | null };
}

/** The form's reading of a refused Save (see ConfigEditsHolder.refusal), for `status`. */
export interface ConfigRefusal {
  status: ConfigSaveStatus;
  /** The form as the refused Save sent it. */
  form: Record<string, unknown> | null;
  /** The settings corrected since. */
  corrected: ReadonlySet<string>;
  /** Any edit since. */
  editedSince: boolean;
}

/**
 * The question for the `devices` connected apps a Save of `edits` cuts off, with what else it does (`reasons`): the Bridge tab's
 * where it has one. `moving`: those of them that go to the other console, where they reconnect.
 */
function configDisconnectQuestion(
  edits: Parameters<typeof disconnectingChangeOf>[0],
  devices: number,
  { reasons, moving }: Pick<ChangeAsks, "reasons" | "moving">,
): { title: string; intro: string; reasons: readonly string[]; notes?: readonly string[]; confirmLabel?: string } {
  const change = disconnectingChangeOf(edits);
  const question = change && disconnectQuestion(change, devices);
  if (!change || !question) {
    const apps = plural(devices, "connected app");
    const moved = moving ? moving.A + moving.B : 0;
    const who = moved < devices ? `${moved} of them` : moved === 1 ? "It" : "They";
    // How many is the title's to say, not again by a reason that has them all.
    const shown = showModeReasonsShown(reasons).map((reason) => reason.replace(`: ${apps} will be disconnected`, ""));
    return {
      title: `Disconnect ${apps}?`,
      intro: `Saving these settings disconnects ${devices === 1 ? "it" : "them"}:`,
      reasons: shown,
      notes: moved === 0 ? [] : [sentToOther(who, moved, shown)],
    };
  }
  return { ...question, intro: disconnectText(change, devices), reasons: showModeReasonsShown(reasons.filter((reason) => !SAID_OF_DISCONNECTING.test(reason))) };
}

/**
 * The Config tab's unsaved edits, held outside the tab and the page (configDraftStore): they survive
 * a look at another tab and an expired session, mark the tab ("Config •"), and leaving the page (in
 * the app, reload, close, Sign out) asks first. Toggles are not saved at once, since some (show mode,
 * the host, the bridge) act on a running show and the form saves them together, once reviewed. Save
 * sends only the edited settings, the server laying them over the config in force (config-edits.ts);
 * it runs here, in the page, so a save finishing after the tab was left still clears what it saved and
 * fills the cache with the config as saved.
 */
export function useConfigEdits(): ConfigEditsHolder {
  const draft = useSyncExternalStore(configDraftStore.subscribe, configDraftStore.get, configDraftStore.get);
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const [status, setStatus] = useState<ConfigSaveStatus>({ state: "idle" });
  const refusal = useRef<ConfigRefusal | null>(null);
  // Set from the click on (a ref: a second Save before the re-render is refused too).
  const saving = useRef(false);
  function save(): void {
    // Who a token set in another tab stands for is not known yet: nothing goes out with it (the bar
    // says so, Save held).
    if (saving.current || signInUnconfirmed()) {
      return;
    }
    saving.current = true;
    // What this Save sends: a 422 refused these values, not the ones typed while it was on its way.
    const sentDraft = configDraftStore.get();
    const reconnects = configSaveReconnects(sentDraft);
    setStatus({ state: "saving", reconnects });
    const askOperator = async ({ title, intro, reasons, notes = [], confirmLabel = "Confirm and save" }: { title: string; intro: string; reasons: readonly string[]; notes?: readonly string[]; confirmLabel?: string }): Promise<boolean> => {
      setStatus({ state: "saving", reconnects, asking: true });
      const yes = await confirm({
        title,
        message: (
          <>
            <p>{intro}</p>
            {reasons.length > 0 && (
              <ul>
                {reasons.map((reason) => (
                  <li key={reason}>{reason}</li>
                ))}
              </ul>
            )}
            {notes.map((note) => (
              <p key={note}>{note}</p>
            ))}
          </>
        ),
        confirmLabel,
        danger: true,
      });
      if (yes) {
        setStatus({ state: "saving", reconnects });
      }
      return yes;
    };
    saveConfigDraft(configDraftStore, (edits) =>
      patchConfirmingShowMode(edits, {
        patch: (sent, confirmation) => patchPluginConfig("wing", sent, confirmation),
        ask: (asked) => askOperator(showModeQuestion(asked, "Show mode is on. Saving these settings acts on the running show:")),
        // As the Bridge tab does. In show mode the server asks, all of it in its question: not twice.
        first: mayDisconnect(edits)
          ? {
              probe: () => dryRunPluginConfig("wing", edits),
              ask: async (asks) => (asks.showMode || !asks.devices ? null : askOperator(configDisconnectQuestion(edits, asks.devices, asks))),
            }
          : undefined,
      }),
    )
      .then(async (saved) => {
        if (saved) {
          await storeSavedConfig(queryClient, "wing", saved);
        }
        setStatus({ state: "saved" });
      })
      .catch(async (err: unknown) => {
        if (err instanceof ConfigSaveDeclinedError) {
          setStatus({ state: "idle" });
          return;
        }
        // Changed elsewhere since: the 409 names the settings and their values in force, which the
        // cache takes at once (the conflict note then says what and asks), the config read again too.
        const refused = err instanceof ApiError && err.status === 409 ? refusedSettingValues(err.body) : {};
        const conflict = Object.keys(refused).length > 0;
        if (conflict) {
          await storeRefusedConfigValues(queryClient, "wing", refused);
        }
        setStatus({
          state: "error",
          conflict,
          ...(err instanceof ApiError ? { httpStatus: err.status, problems: err.problems } : {}),
          ...(sentDraft ? { sent: sentDraft } : {}),
          message: conflict
            ? "Not saved: a setting you edited was changed elsewhere meanwhile."
            : err instanceof Error
              ? err.message
              : String(err),
        });
      })
      .finally(() => {
        saving.current = false;
      });
  }
  return { draft, dirty: configDraftPending(draft), status, save, dismiss: () => setStatus({ state: "idle" }), refusal };
}

/** The Config tab: the form over the config in force, and the console links (exported for the tests). */
export function WingConfigTab({ held }: { held: ConfigEditsHolder }): JSX.Element | null {
  const configQuery = usePluginConfig("wing");

  if (configQuery.isLoading) {
    return <p>Loading config...</p>;
  }
  if (configQuery.isError) {
    return <p className="error">{(configQuery.error as Error).message}</p>;
  }
  if (!configQuery.data) {
    return null;
  }

  return (
    <>
      <WingConfigForm held={held} current={configQuery.data.config as Record<string, unknown>} schema={configQuery.data.schema} />
      <LinkStatusCard />
    </>
  );
}

/** A setting's value as the conflict note says it. */
function shownValue(value: unknown): string {
  if (value === null || value === undefined || value === "") {
    return "(default)";
  }
  if (typeof value === "boolean") {
    return value ? "on" : "off";
  }
  return typeof value === "string" ? `“${value}”` : JSON.stringify(value);
}

/**
 * Why a Save was refused, in the bar: each setting named by a button that goes to it (its field is often far
 * above). Several on a phone or a tablet: the names only, so the sticky bar stays low; why is said under
 * each field. By how many the Save was refused for (`refused`), not how many are left:
 * the bar does not grow back to the long words as they are corrected.
 */
function ConfigRefusals({ parts, refused, onShow }: { parts: readonly ConfigSaveProblem[]; refused: number; onShow: (key: string) => void }): JSX.Element {
  return (
    <span className={`config-refusals${refused > 1 ? " config-refusals--many" : ""}`}>
      Not saved:
      {parts.map((part, i) => (
        <Fragment key={i}>
          {" "}
          {part.field === null ? (
            part.said
          ) : (
            <span className="config-refusals__one">
              <button type="button" className="link-button" onClick={() => onShow(part.field)}>
                {part.label}
              </button>
              <span className="config-refusals__why">: {part.said}</span>
            </span>
          )}
        </Fragment>
      ))}
    </span>
  );
}

function WingConfigForm({ held, current, schema }: { held: ConfigEditsHolder; current: Record<string, unknown>; schema: Parameters<typeof JsonSchemaForm>[0]["schema"] }) {
  const discover = useWingDiscover();
  const { draft, status } = held;
  // Only the tab's own settings: no `sync` fieldset (the Sync tab's), no list or map another tab owns.
  const formSchema = useMemo(() => configFormSchema(schema), [schema]);
  const fields = useMemo(() => configFormFields(schema), [schema]);

  // JsonSchemaForm initializes its state once from `value`, on mount: `mounted` is that value, what a
  // setting the form still reads unchanged is compared with. The form mounts again (a new key) when the
  // config changes (a save, here or elsewhere, read back) where it shows a setting not edited here
  // otherwise than in force (configFormOutOfStep: not otherwise, which would lose the focus and cursor
  // of the field being typed in), on the config as it is with the draft over it; and when the draft is
  // changed from outside the form (a discovered console picked, a conflict settled). `formShows`: what the
  // form shows now (its last change, else what it mounted with).
  const [mounted, setMounted] = useState<ConfigFormMount>(() => ({ key: 0, current, value: configFormValue(current, draft) }));
  const formShows = useRef<Record<string, unknown> | null>(null);
  // The settings corrected since the last Save was refused (422): their value differs from the one
  // refused (`refusedForm`: the form as that Save sent it), so their errors are no longer shown; typed
  // back to it, they show again (the last one corrected too: the refusal is kept, not dismissed).
  // `editedSince`: any edit since, which takes out the errors that name no setting.
  // Kept by the page (held.refusal) for the status it was read for: the tab mounted again (a look at
  // another tab) finds it as it was left.
  const kept = held.refusal?.current?.status === status ? held.refusal.current : null;
  const [corrected, setCorrected] = useState<ReadonlySet<string>>(() => kept?.corrected ?? new Set());
  const [editedSince, setEditedSince] = useState(() => kept?.editedSince ?? false);
  const refusedForm = useRef<Record<string, unknown> | null>(kept?.form ?? null);
  if (mounted.current !== current) {
    const next = configFormOnNewConfig(mounted, current, formShows.current, configDraftStore.get(), fields);
    if (next.key !== mounted.key) {
      formShows.current = null;
    }
    setMounted(next);
  }
  function setDraftAndRemount(next: ConfigDraft | null): void {
    configDraftStore.set(next);
    formShows.current = null;
    setMounted((prev) => ({ key: prev.key + 1, current, value: configFormValue(current, next) }));
  }
  /** The form reads `value`: the draft follows; a setting typed back out of the draft shows what is in force. */
  function formChanged(value: Record<string, unknown>): void {
    // A refused value being corrected: its error goes (under its field and in the bar), the other
    // settings' stay until they are corrected too; typed back to the value refused, it shows again,
    // the last one too (the refusal is kept until the next Save). Any other error (a 502, no answer)
    // no longer describes the form.
    if (status.state === "error" && !status.conflict) {
      if (!isValueRefusal(status, fields)) {
        held.dismiss();
      } else {
        setCorrected(new Set(configFieldsChanged(refusedForm.current ?? mounted.value, value, fields)));
        setEditedSince(true);
      }
    }
    const next = configDraftAfterChange(configDraftStore.get(), mounted.value, value, fields, configSaveInFlight(configDraftStore));
    if (configFormOutOfStep(value, current, next, fields)) {
      setDraftAndRemount(next);
    } else {
      formShows.current = value;
      configDraftStore.set(next);
    }
  }
  // An edit the config in force now holds (the same value set elsewhere, a save whose answer was
  // lost) is done: out of the draft. On a new config only, not on each keystroke.
  useEffect(() => {
    const now = configDraftStore.get();
    const settled = configDraftSettled(now, current);
    if (settled !== now) {
      configDraftStore.set(settled);
    }
  }, [current]);
  function settleConflicts(choice: "mine" | "theirs"): void {
    setDraftAndRemount(resolveConfigConflicts(configDraftStore.get(), current, choice));
    held.dismiss();
    // The buttons pressed are gone: the focus goes to Save, not to the page.
    focusNext.current = "save";
  }
  function discardEdits(): void {
    if (!held.dirty || status.state === "saving") {
      return;
    }
    setDraftAndRemount(null);
    held.dismiss();
    focusNext.current = "save";
  }

  // Where the focus goes once the next render is done (a control pressed is gone or moved): the
  // Patch tab's pendingFocus pattern.
  const formId = useId();
  const saveRef = useRef<HTMLButtonElement>(null);
  const noteRef = useRef<HTMLDivElement>(null);
  const errorRef = useRef<HTMLParagraphElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const focusNext = useRef<"save" | "note" | "error" | null>(null);
  useEffect(() => {
    const target = focusNext.current;
    if (!target) {
      return;
    }
    focusNext.current = null;
    const el = target === "save" ? saveRef.current : target === "note" ? noteRef.current : errorRef.current;
    if (!el) {
      return;
    }
    // A 422: the message (in the bar, always on screen) takes the focus, and the first setting it
    // refused is scrolled to the middle of the page, often far above the bar on a phone.
    const refusedField = target === "error" ? document.getElementById(formId)?.querySelector<HTMLElement>('[aria-invalid="true"]') : null;
    if (refusedField) {
      refusedField.scrollIntoView?.({ block: "center" });
    } else {
      el.scrollIntoView?.({ block: target === "note" ? "center" : "nearest" });
    }
    el.focus({ preventScroll: true });
  });
  // A Save that failed: what it says is shown, and the focus taken there (a conflict's note is above
  // the form, often far above the bar). A Save that ended while another tab was shown is read when
  // the tab mounts (what it refused), without taking the focus from the tab chosen.
  const [lastStatus, setLastStatus] = useState<ConfigSaveStatus | null>(() => (kept || held.refusal === undefined ? status : null));
  if (lastStatus !== status) {
    const seen = lastStatus !== null;
    setLastStatus(status);
    // The form as the Save sent it (its draft over the config), not as it is when the answer comes:
    // a setting corrected while the Save was on its way is corrected already.
    const refusedNow = status.state !== "error" ? null : status.sent ? configFormValue(current, status.sent) : (formShows.current ?? mounted.value);
    const correctedNow = refusedNow === null ? [] : configFieldsChanged(refusedNow, formShows.current ?? mounted.value, fields);
    setCorrected(new Set(correctedNow));
    setEditedSince(correctedNow.length > 0);
    refusedForm.current = refusedNow;
    // A host saved as it was in force already, typed with a space: no new config comes to mount the form on.
    if (status.state === "saved" && configFormOutOfStep(formShows.current ?? mounted.value, current, configDraftStore.get(), fields)) {
      setDraftAndRemount(configDraftStore.get());
    }
    if (seen && status.state === "error") {
      focusNext.current = status.conflict && configConflicts(draft, current).length > 0 ? "note" : "error";
    }
  }
  // Kept by the page as it is now, for when the tab mounts again.
  useEffect(() => {
    if (held.refusal) {
      held.refusal.current = { status, form: refusedForm.current, corrected, editedSince };
    }
  });
  // The sticky bar covers the bottom of the page: tell the browser how much, so a focused control
  // that scrolls into view is never left hidden under it (the Sync tab's bar does the same).
  useEffect(() => {
    const bar = barRef.current;
    if (!bar || typeof ResizeObserver === "undefined") {
      return;
    }
    const root = document.documentElement;
    const publish = (): void => root.style.setProperty("--sync-bar-h", `${Math.ceil(bar.getBoundingClientRect().height)}px`);
    publish();
    const observer = new ResizeObserver(publish);
    observer.observe(bar);
    return () => {
      observer.disconnect();
      root.style.removeProperty("--sync-bar-h");
    };
  }, []);

  /** A setting refused, from its name in the bar: in the middle of the page (the bar covers its bottom), and focused. */
  function showField(key: string): void {
    const field = document.getElementById(formId)?.querySelector<HTMLElement>(`[data-field="${CSS.escape(key)}"]`);
    field?.scrollIntoView?.({ block: "center" });
    field?.focus({ preventScroll: true });
  }

  const conflicts = configConflicts(draft, current);
  const edited = useMemo(() => new Set(Object.keys(draft ?? {})), [draft]);
  const label = (key: string): string => CONFIG_HINTS[key]?.label ?? key;
  const isSaving = status.state === "saving";
  const checkingSignIn = useSignInUnconfirmed();
  const blocked = isSaving || !held.dirty || conflicts.length > 0 || checkingSignIn;
  // A 422: by setting, under its field, and in the bar in the form's own words (labels, not keys).
  const problems = configSaveFieldProblems(status, conflicts.length, fields, label, corrected, editedSince);
  // How many were refused, corrected since or not: the bar keeps the words it started with as they are corrected.
  const refusedCount = configSaveFieldProblems(status, conflicts.length, fields, label)?.parts.length ?? 0;
  const conflictShown = status.state === "error" && status.conflict && conflicts.length > 0;
  // A 422 whose every refused value is corrected: nothing left to say (the bar says what is unsaved),
  // until one is typed back.
  const refusalCorrected = isValueRefusal(status, fields) && problems === null;
  const savingLabel = (saving: { reconnects: boolean; asking?: boolean }): string =>
    saving.asking ? "Waiting for your confirmation…" : saving.reconnects ? "Reconnecting to the console…" : "Saving…";
  const saveLabel = status.state === "saving" ? savingLabel(status) : "Save";
  // On a phone, the whole sentence is beside the button already: said twice, the bar took a line more.
  const saveButton = status.state === "saving" && status.asking ? "Waiting…" : saveLabel;
  const editedDuringSave = isSaving ? configEditedDuringSave(draft, configSaveInFlight(configDraftStore)) : null;
  const announced = status.state === "saving" ? saveLabel : status.state === "saved" && !held.dirty ? "Saved." : "";

  return (
    <>
      <section className="card">
        <div className="discover">
          <button type="button" onClick={() => discover.mutate()} disabled={discover.isPending}>
            {discover.isPending ? "Searching..." : "Discover on network"}
          </button>
          {discover.isError && <p className="error">{(discover.error as Error).message}</p>}
          {discover.isSuccess && discover.data.length === 0 && (
            <p>No WING console responded (it may be on a different subnet, or broadcast may be blocked).</p>
          )}
          {discover.isSuccess && discover.data.length > 0 && (
            <ul className="discover-list">
              {discover.data.map((result) => (
                <li key={result.ip}>
                  <button
                    type="button"
                    onClick={() => {
                      const shown = configFormValue(current, configDraftStore.get());
                      setDraftAndRemount(configDraftAfterChange(configDraftStore.get(), shown, { ...shown, host: result.ip }, fields));
                    }}
                  >
                    {result.name} — {result.model} ({result.ip})
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>

        {conflicts.length > 0 && (
          <div className="config-conflict" role="alert" ref={noteRef} tabIndex={-1} id={`${formId}-conflict`}>
            <p>
              <strong>Changed elsewhere since you edited {conflicts.length === 1 ? "it" : "them"}.</strong> Save is held until you choose.
            </p>
            <ul>
              {conflicts.map((c) => (
                <li key={c.key}>
                  {label(c.key)}: now {shownValue(c.current)} (it was {shownValue(c.base)}); yours: {shownValue(c.mine)}
                </li>
              ))}
            </ul>
            <div className="config-conflict__actions">
              <button type="button" onClick={() => settleConflicts("mine")}>
                Keep my edits
              </button>
              <button type="button" onClick={() => settleConflicts("theirs")}>
                Use the new values
              </button>
            </div>
          </div>
        )}

        <JsonSchemaForm
          key={mounted.key}
          id={formId}
          hideSubmit
          schema={formSchema}
          value={mounted.value}
          hints={CONFIG_HINTS}
          edited={edited}
          errors={problems?.byField}
          submitDisabled={blocked}
          onChange={formChanged}
          onSubmit={(value) => {
            formChanged(value);
            held.save();
          }}
        />
      </section>

      {/* Save stays on screen, as on the Sync tab: a long form, and what a save says, never out of reach. */}
      <div className="card config-actions" id="config-actions" ref={barRef}>
        <div className="config-actions__line">
          {conflictShown ? (
            <p className="error" ref={errorRef} tabIndex={-1}>
              {/* On a phone, "Not saved. Show what changed": one line, the bar kept low (the note above says the rest). */}
              Not saved<span className="config-actions__long">: changed elsewhere meanwhile</span>.{" "}
              <button
                type="button"
                className="link-button"
                aria-controls={`${formId}-conflict`}
                onClick={() => {
                  noteRef.current?.scrollIntoView?.({ block: "center" });
                  noteRef.current?.focus({ preventScroll: true });
                }}
              >
                Show what changed
              </button>
            </p>
          ) : status.state === "error" && configSaveErrorShown(status, conflicts.length) && !refusalCorrected ? (
            <p className="error" ref={errorRef} tabIndex={-1}>
              {problems ? <ConfigRefusals parts={problems.parts} refused={refusedCount} onShow={showField} /> : status.message}
            </p>
          ) : isSaving ? (
            // What the draft holds is on its way (saved, or the console reconnecting to it): not "Unsaved";
            // only what was typed since is.
            <p>
              {saveLabel}
              {editedDuringSave ? ` · ${configEditedSummary(editedDuringSave)} since` : ""}
            </p>
          ) : held.dirty ? (
            <p>
              <span className="sync-badge sync-badge--warn">Unsaved</span> {configEditedSummary(draft)}
              {conflicts.length > 0 ? " · choose above which values to keep" : ""}
            </p>
          ) : status.state === "saved" ? (
            <p className="success">Saved.</p>
          ) : (
            <p className="card-hint">No unsaved changes.</p>
          )}
        </div>
        {/* Mounted all along (a live region): read out when Save is held, and named by it. */}
        <SignInCheckingStatus id={`${formId}-checking`} shown={checkingSignIn && held.dirty && !isSaving} className="card-hint config-actions__checking" />
        <div className="config-actions__row">
          {/* aria-disabled, not disabled: the button the operator just pressed keeps the focus. */}
          <button type="submit" form={formId} ref={saveRef} className="button--primary config-actions__save" data-pending={isSaving || undefined} aria-disabled={blocked} aria-describedby={checkingSignIn && held.dirty && !isSaving ? `${formId}-checking` : undefined}>
            {saveButton}
          </button>
          <button type="button" aria-disabled={!held.dirty || isSaving} onClick={discardEdits}>
            Discard
          </button>
        </div>
        <span className="visually-hidden" role="status">
          {announced}
        </span>
      </div>
    </>
  );
}

/** A port with nothing plugged in reads "-" (see wing-link-status.ts). */
function linkUp(state: string): boolean {
  return state.trim() !== "" && state.trim() !== "-";
}

/** AES50 A/B/C + StageConnect link diagnostics — read-only status plus a per-port error-counter reset. */
function LinkStatusCard() {
  const linkStatus = useLinkStatus();
  const clearErrors = useClearLinkErrors();

  return (
    <section className="card">
      <h2>AES50 / StageConnect link status</h2>
      {linkStatus.isLoading && <p>Loading link status...</p>}
      {linkStatus.isError && <p className="error">{(linkStatus.error as Error).message}</p>}
      {linkStatus.data && (
        <>
          <ul className="scene-list">
            {linkStatus.data.ports.map((port) => (
              <li key={port.port} className="scene-list__item">
                <span className="scene-list__label">
                  <span>
                    <strong>AES50 {port.port}</strong> <span className={"state-chip" + (linkUp(port.state) ? " state-chip--on" : "")}>{linkUp(port.state) ? port.state : "no link"}</span>
                    {port.device ? ` ${port.device}` : ""}
                    {port.remoteName ? ` → "${port.remoteName}"` : ""}
                  </span>
                  <small className={port.errorsUncorrected > 0 ? "link-errors link-errors--bad" : "link-errors"}>
                    {port.errorsCorrected} corrected · {port.errorsUncorrected} uncorrected
                  </small>
                </span>
                <button
                  type="button"
                  aria-label={`Reset AES50 ${port.port} error counters`}
                  disabled={clearErrors.isPending || port.errorsCorrected + port.errorsUncorrected === 0}
                  onClick={() => clearErrors.mutate(port.port)}
                >
                  Reset
                </button>
              </li>
            ))}
          </ul>
          <dl className="kv-list">
            <dt>StageConnect</dt>
            <dd>
              {linkStatus.data.stageConnect.status.trim() || "—"} · up {linkStatus.data.stageConnect.upstreamCount}, down{" "}
              {linkStatus.data.stageConnect.downstreamCount}
              {linkStatus.data.stageConnect.devices ? ` (${linkStatus.data.stageConnect.devices})` : ""}
            </dd>
          </dl>
        </>
      )}
      {clearErrors.isError && <p className="error">{(clearErrors.error as Error).message}</p>}
    </section>
  );
}

const RTA_SOURCE_INDEX_MAX: Record<RtaSourceType, number> = { channel: 40, aux: 8, bus: 16, main: 4, matrix: 8 };

/**
 * Lets the RTA be pointed at a different strip. Deliberately not pre-filled from the console's
 * current selection — the raw rtasrc→strip mapping is inferred, not officially documented (see
 * wing-rta-source.ts on the server), so this shows the current source as read-only text and keeps
 * "pick a new one" as a separate, explicit action rather than risking a stale/incorrect prefill.
 */
function RtaSourceSelector() {
  const sourceQuery = useRtaSource();
  const setSource = useSetRtaSource();
  const [type, setType] = useState<RtaSourceType>("channel");
  const [index, setIndex] = useState(1);
  const [tap, setTap] = useState("");

  const current = sourceQuery.data;
  const currentLabel = sourceQuery.isLoading
    ? "loading..."
    : current?.source
      ? `${current.source.type} ${current.source.index}`
      : `not a channel, aux, bus, main or matrix (console value ${current?.rawIndex ?? "?"})`;

  return (
    <div className="rta-source">
      <p className="meters-status">
        Current source: {currentLabel}
        {current?.tap ? ` — tap ${current.tap}` : ""}
      </p>
      <div className="param-field">
        <select
          aria-label="RTA source type"
          value={type}
          onChange={(event) => {
            const nextType = event.target.value as RtaSourceType;
            setType(nextType);
            setIndex((prevIndex) => Math.min(prevIndex, RTA_SOURCE_INDEX_MAX[nextType]));
          }}
        >
          {RTA_SOURCE_TYPES.map((t) => (
            <option key={t} value={t}>
              {t}
            </option>
          ))}
        </select>
        <input
          type="number"
          aria-label={`RTA source ${type} number`}
          min={1}
          max={RTA_SOURCE_INDEX_MAX[type]}
          value={index}
          onChange={(event) => setIndex(Math.min(RTA_SOURCE_INDEX_MAX[type], Math.max(1, Number(event.target.value) || 1)))}
        />
        <select aria-label="RTA tap point" value={tap} onChange={(event) => setTap(event.target.value)}>
          <option value="">(keep tap)</option>
          {RTA_TAP_VALUES.map((t) => (
            <option key={t} value={t}>
              {t}
            </option>
          ))}
        </select>
        <button type="button" disabled={setSource.isPending} onClick={() => setSource.mutate({ type, index, tap: tap || undefined })}>
          Set RTA source
        </button>
      </div>
      {setSource.isError && <p className="error">{(setSource.error as Error).message}</p>}
    </div>
  );
}

/** Short meter labels for strips with no name: the meter grid has room for ~7 characters. */
const METER_TYPE_SHORT: Record<string, string> = { channel: "Ch", aux: "Aux", bus: "Bus", main: "Main", matrix: "Mtx", dca: "DCA" };
const METER_GROUP_TITLES: Record<string, string> = { channel: "Channels", aux: "Aux", bus: "Buses", main: "Mains", matrix: "Matrices", dca: "DCAs" };
/** No meter frame for this long (the console sends about ten a second): none are coming. */
const METERS_SILENT_MS = 3_000;

export function WingMetersTab(): JSX.Element {
  const stateQuery = useWingState();
  // Names for every strip type come from the full mixer snapshot (already loaded by the Mixer tab
  // in most sessions); the lighter state cache only knows the channels it has warmed.
  const mixerQuery = useMixerState();

  const nameByKey = useMemo(() => {
    const map = new Map<string, string>();
    for (const channel of stateQuery.data ?? []) {
      map.set(`channel:${channel.index}`, channel.name);
    }
    const mixer = mixerQuery.data;
    if (mixer) {
      const lists: [string, { index: number; name: string }[]][] = [
        ["channel", mixer.channels],
        ["aux", mixer.auxes],
        ["bus", mixer.buses],
        ["main", mixer.mains],
        ["matrix", mixer.matrices],
        ["dca", mixer.dcas],
      ];
      for (const [type, strips] of lists) {
        for (const strip of strips) {
          if (strip.name) {
            map.set(`${type}:${strip.index}`, strip.name);
          }
        }
      }
    }
    return map;
  }, [stateQuery.data, mixerQuery.data]);
  const nameByKeyRef = useRef(nameByKey);
  nameByKeyRef.current = nameByKey;

  const status = useLiveStatus("stream");
  // The stream is this server's: open with the console off too, when "connected" would be read as the console's.
  const metersOff = useMetersOffReason();
  // Whether meters come now: a console gone silent is told by the health only after a while (15 s, then the
  // next read of it), and one that is back as late.
  const lastMeters = useRef(Number.NEGATIVE_INFINITY);
  const [flowing, setFlowing] = useState(false);
  useEffect(() => {
    const timer = setInterval(() => setFlowing(performance.now() - lastMeters.current < METERS_SILENT_MS), 1000);
    return () => clearInterval(timer);
  }, []);
  const pill =
    status !== "open"
      ? { tone: "warn", text: "Connecting to the live stream…" }
      : flowing
        ? { tone: "ok", text: "Live stream connected" }
        : metersOff !== null
          ? { tone: "error", text: metersOff.startsWith("Meters are off") ? metersOff : `No meters: ${metersOff.charAt(0).toLowerCase()}${metersOff.slice(1)}` }
          : { tone: "warn", text: "Waiting for the console's meters…" };
  const rta = useRta();

  // Readings go straight into each group's canvas store — no React render per meter frame. State
  // only changes when a strip type is seen for the first time.
  const stores = useMemo(() => new Map<string, MeterGridStore>(), []);
  const [types, setTypes] = useState<string[]>([]);

  useStripMeters("all", (readings) => {
    lastMeters.current = performance.now();
    setFlowing(true);
    const touched = new Set<MeterGridStore>();
    let newType = false;
    for (const reading of readings) {
      let store = stores.get(reading.type);
      if (!store) {
        store = new MeterGridStore();
        stores.set(reading.type, store);
        newType = true;
      }
      const key = reading.type + ":" + reading.index;
      const name = nameByKeyRef.current.get(key);
      store.set(key, name || `${METER_TYPE_SHORT[reading.type] ?? reading.type} ${reading.index}`, extractDb(reading.values));
      touched.add(store);
    }
    for (const store of touched) {
      store.commit(compareMeterKeys);
    }
    if (newType) {
      setTypes([...stores.keys()].sort((a, b) => meterSortKey(a + ":0")[0] - meterSortKey(b + ":0")[0]));
    }
  });

  return (
    <section className="card">
      <p className={"status-pill status-pill--" + pill.tone}>
        <span className="status-pill__dot" />
        <span>{pill.text}</span>
      </p>

      <h2>RTA</h2>
      <RtaSourceSelector />
      {rta.hasData ? <RtaSpectrum frameRef={rta.frameRef} signal={rta.signal} /> : <p>Waiting for RTA data...</p>}

      <h2>Levels</h2>
      {types.length > 0 ? (
        types.map((type) => {
          const store = stores.get(type);
          return (
            store && (
              <div className="meter-group" key={type}>
                <h3 className="subheading meter-group__title">{METER_GROUP_TITLES[type] ?? type}</h3>
                <MeterGrid store={store} />
              </div>
            )
          );
        })
      ) : (
        <p>Waiting for meter data...</p>
      )}
    </section>
  );
}

/**
 * Verified against real hardware: describing the $scenes *leaf* directly never replies, but
 * describing its *parent branch* ("/$ctl/lib") does, and that reply's inline enum for $scenes is
 * the actual full scene list in order — array position matches $actidx. See the matching route doc
 * in http-routes.ts.
 */
function WingScenesTab() {
  const scenesQuery = useWingScenes();
  const recallScene = useRecallScene();
  const stepScene = useStepScene();
  const confirmRecall = useConfirmSceneRecall();
  const [tagTarget, setTagTarget] = useState("");
  const tagFieldId = useId();

  if (scenesQuery.isLoading) {
    return <p>Loading scenes...</p>;
  }
  if (scenesQuery.isError) {
    return <p className="error">{(scenesQuery.error as Error).message}</p>;
  }
  if (!scenesQuery.data) {
    return null;
  }

  const current = scenesQuery.data.current as { index: number | null; name: string; show: string; tagId: number | null };
  const scenes = scenesQuery.data.scenes;
  const at = scenes.findIndex((scene) => scene.index === current.index);
  const sceneLabel = (scene: { index: number; name: string } | undefined, fallback: string) =>
    scene ? `scene ${scene.index} “${scene.name}”` : fallback;

  async function step(direction: "prev" | "next") {
    const neighbour = at < 0 ? undefined : scenes[direction === "prev" ? at - 1 : at + 1];
    if (!(await confirmRecall(sceneLabel(neighbour, direction === "prev" ? "the previous scene" : "the next scene")))) {
      return;
    }
    stepScene.mutate(direction);
  }

  return (
    <section className="card">
      <dl className="kv-list">
        <dt>Show</dt>
        <dd>{current.show || "—"}</dd>
        <dt>Active snap</dt>
        <dd>{current.name || "—"}</dd>
      </dl>

      <div className="mixer-fade-actions">
        <button disabled={stepScene.isPending} onClick={() => void step("prev")}>
          ← Previous
        </button>
        <button disabled={stepScene.isPending} onClick={() => void step("next")}>
          Next →
        </button>
      </div>
      {stepScene.isError && <p className="error">{(stepScene.error as Error).message}</p>}

      <ul className="scene-list">
        {scenes.map((scene) => (
          <li
            key={scene.index}
            className={scene.index === current.index ? "scene-list__item scene-list__item--current" : "scene-list__item"}
          >
            <span className="scene-list__label">
              <span>
                <span className="scene-list__index">{scene.index}</span> {scene.name}
              </span>
              {scene.index === current.index && <small>Active</small>}
            </span>
            <button
              disabled={recallScene.isPending}
              aria-label={`Recall scene ${scene.index} ${scene.name}`}
              onClick={() => void (async () => {
                if (await confirmRecall(sceneLabel(scene, ""))) {
                  recallScene.mutate({ target: scene.index });
                }
              })()}
            >
              Recall
            </button>
          </li>
        ))}
      </ul>
      {recallScene.isError && <p className="error">{(recallScene.error as Error).message}</p>}

      <div className="param-field scene-tag">
        <label className="param-field__label" htmlFor={tagFieldId}>
          Recall by tag
        </label>
        <input id={tagFieldId} type="text" value={tagTarget} onChange={(event) => setTagTarget(event.target.value)} placeholder="e.g. 1..16384" />
        <button
          disabled={!tagTarget || recallScene.isPending}
          aria-label={`Recall the scene tagged ${tagTarget}`}
          onClick={() => void (async () => {
            if (await confirmRecall(`the scene tagged ${tagTarget}`)) {
              recallScene.mutate({ target: tagTarget, byTag: true });
            }
          })()}
        >
          Recall
        </button>
      </div>
    </section>
  );
}

function parsePresetIndices(text: string): number[] {
  return text
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .map(Number)
    .filter((n) => Number.isInteger(n) && n > 0);
}

function presetSectionOutcomeLabel(section: WingPresetLoadResult["results"][number]["sections"][number]): string {
  return section.status === "applied" ? section.section : `${section.section}(${section.status}${section.detail ? `: ${section.detail}` : ""})`;
}

/**
 * Save/load/delete strip presets — the web counterpart of the wing_preset_save/load/list/delete MCP
 * tools (src/plugins/wing/tools/presets.ts), both backed by the same performPresetSave/Load/Delete
 * orchestration in wing-preset-engine.ts so this UI and an LLM client behave identically.
 */
function WingPresetsTab() {
  const presetsQuery = useWingPresets();
  const savePreset = useSavePreset();
  const loadPreset = useLoadPreset();
  const deletePreset = useDeletePreset();

  const [name, setName] = useState("");
  const [type, setType] = useState<WingStripType>("channel");
  const [indicesText, setIndicesText] = useState("");
  const [overwrite, setOverwrite] = useState(false);
  const [loadTargets, setLoadTargets] = useState<Record<string, string>>({});
  const [lastLoadResult, setLastLoadResult] = useState<WingPresetLoadResult | null>(null);

  const parsedIndices = parsePresetIndices(indicesText);
  const confirm = useConfirm();
  const fieldId = useId();

  function handleSave() {
    if (!name || parsedIndices.length === 0) {
      return;
    }
    savePreset.mutate(
      { name, type, indices: parsedIndices, overwrite },
      {
        onSuccess: () => {
          setName("");
          setIndicesText("");
          setOverwrite(false);
        },
      },
    );
  }

  async function handleLoad(preset: { name: string; type: string; sourceIndices: number[] }) {
    const presetName = preset.name;
    const targetText = (loadTargets[presetName] ?? "").trim();
    const targetIndex = targetText ? Number(targetText) : undefined;
    // Where it lands: the strips it was saved from, or shifted as a block to start at the target.
    const first = Math.min(...preset.sourceIndices);
    const targets = targetIndex === undefined || !Number.isFinite(first) ? preset.sourceIndices : preset.sourceIndices.map((i) => i - first + targetIndex);
    const ok = await confirm({
      title: `Load preset “${presetName}”?`,
      message: (
        <p>
          It overwrites {preset.type} {targets.length === 1 ? "strip" : "strips"} {targets.join(", ")} on the console at once — what those
          strips have now is replaced, and the audience hears the change.
        </p>
      ),
      confirmLabel: "Load",
      danger: true,
    });
    if (!ok) {
      return;
    }
    loadPreset.mutate(
      { name: presetName, targetIndex },
      { onSuccess: (result) => setLastLoadResult(result) },
    );
  }

  async function handleDelete(presetName: string) {
    const ok = await confirm({ title: `Delete preset “${presetName}”?`, message: <p>This cannot be undone.</p>, confirmLabel: "Delete", danger: true });
    if (!ok) {
      return;
    }
    deletePreset.mutate(presetName, {
      onSuccess: () => {
        if (lastLoadResult?.name === presetName) {
          setLastLoadResult(null);
        }
      },
    });
  }

  return (
    <section className="card">
      <h2>Save a new preset</h2>
      <div className="param-panel form-stack">
      <div className="param-field">
        <label className="param-field__label" htmlFor={`${fieldId}-name`}>
          Name
        </label>
        <input id={`${fieldId}-name`} type="text" value={name} onChange={(event) => setName(event.target.value)} placeholder='e.g. "Morgane Micro KSM9"' />
      </div>
      <div className="param-field">
        <label className="param-field__label" htmlFor={`${fieldId}-type`}>
          Type
        </label>
        <select id={`${fieldId}-type`} value={type} onChange={(event) => setType(event.target.value as WingStripType)}>
          {WING_STRIP_TYPES.map((stripType) => (
            <option key={stripType} value={stripType}>
              {stripType}
            </option>
          ))}
        </select>
      </div>
      <div className="param-field">
        <label className="param-field__label" htmlFor={`${fieldId}-indices`}>
          Indices
        </label>
        <input
          id={`${fieldId}-indices`}
          type="text"
          value={indicesText}
          onChange={(event) => setIndicesText(event.target.value)}
          placeholder="e.g. 1 or 17,18,19,20,21,22,23,24"
        />
      </div>
      <label className="param-field param-field--check">
        <span className="param-field__label" />
        <input type="checkbox" checked={overwrite} onChange={(event) => setOverwrite(event.target.checked)} />
        <span>Overwrite a preset with the same name</span>
      </label>
      </div>
      <button className="button--primary form-stack__submit" data-pending={savePreset.isPending || undefined} disabled={!name || parsedIndices.length === 0 || savePreset.isPending} onClick={handleSave}>
        Save preset
      </button>
      {savePreset.isError && <p className="error">{(savePreset.error as Error).message}</p>}

      <h2 className="card__section-title">Saved presets</h2>
      {presetsQuery.isLoading && <p>Loading presets...</p>}
      {presetsQuery.isError && <p className="error">{(presetsQuery.error as Error).message}</p>}
      {presetsQuery.data && presetsQuery.data.presets.length === 0 && <p>No presets saved yet.</p>}

      <ul className="scene-list">
        {presetsQuery.data?.presets.map((preset) => (
          <li key={preset.name} className="scene-list__item">
            <span className="scene-list__label">
              <strong>{preset.name}</strong>
              <small>
                {preset.type} · {preset.slotCount} strip(s) [{preset.sourceIndices.join(", ")}] · updated {new Date(preset.updatedAt).toLocaleString()}
              </small>
            </span>
            <input
              type="text"
              placeholder="target index (optional)"
              aria-label={`Target index for ${preset.name} (optional)`}
              value={loadTargets[preset.name] ?? ""}
              onChange={(event) => setLoadTargets((prev) => ({ ...prev, [preset.name]: event.target.value }))}
            />
            <button disabled={loadPreset.isPending} aria-label={`Load preset ${preset.name}`} onClick={() => void handleLoad(preset)}>
              Load
            </button>
            <button disabled={deletePreset.isPending} aria-label={`Delete preset ${preset.name}`} onClick={() => void handleDelete(preset.name)}>
              Delete
            </button>
          </li>
        ))}
      </ul>
      {loadPreset.isError && <p className="error">{(loadPreset.error as Error).message}</p>}
      {deletePreset.isError && <p className="error">{(deletePreset.error as Error).message}</p>}

      {lastLoadResult && (
        <section className="card">
          <h3 className="subheading">
            Load result: {lastLoadResult.name} — {lastLoadResult.summary.ok}/{lastLoadResult.summary.total} fully applied
            {lastLoadResult.summary.partial || lastLoadResult.summary.failed
              ? `, ${lastLoadResult.summary.partial} partial, ${lastLoadResult.summary.failed} failed`
              : ""}
          </h3>
          <ul>
            {lastLoadResult.results.map((result) => (
              <li key={`${result.sourceIndex}-${result.targetIndex}`}>
                {result.sourceIndex} → {result.targetIndex}: {result.status}
                {result.error ? ` (${result.error})` : ""}
                {result.sections.length > 0 ? ` [${result.sections.map(presetSectionOutcomeLabel).join(", ")}]` : ""}
              </li>
            ))}
          </ul>
        </section>
      )}
    </section>
  );
}

/**
 * The console's single USB player/recorder module — verified against real hardware (a WING Rack
 * unit) that there is no separate SD-card module; whatever's plugged into the one USB port is what
 * both `/play` and `/rec` operate on. Polls every 3s (not pushed, unlike the Mixer tab) since
 * these fields don't currently push subscription updates the way channel/bus params do.
 */
/** 214.5 → "3:34", 4000 → "1:06:40". */
function formatClock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) {
    return "—";
  }
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

function WingMediaTab() {
  const mediaQuery = useMediaState();
  const playAction = usePlayAction();
  const recAction = useRecAction();
  const [playFile, setPlayFile] = useState("");
  const [repeatError, setRepeatError] = useState<string>();

  if (mediaQuery.isLoading) {
    return <p>Loading USB media module state...</p>;
  }
  if (mediaQuery.isError) {
    return <p className="error">{(mediaQuery.error as Error).message}</p>;
  }
  if (!mediaQuery.data) {
    return null;
  }

  const { usb, play, rec } = mediaQuery.data;

  function setRepeat(on: boolean) {
    setRepeatError(undefined);
    void writeOutcome(setWingValue("/play/repeat", on ? 1 : 0)).then((error) => {
      setRepeatError(error);
      // The button shows the console's state: read it now rather than at the next poll.
      void mediaQuery.refetch();
    });
  }

  return (
    <div className="mixer-stage-groups">
      <section className="card">
        <h2>USB</h2>
        <dl className="kv-list">
          <dt>State</dt>
          <dd>{usb.state || "—"}</dd>
          <dt>Volume</dt>
          <dd>{usb.volumeName.trim() || "none plugged in"}</dd>
        </dl>
      </section>

      <section className="card">
        <h2>Player</h2>
        <dl className="kv-list">
          <dt>State</dt>
          <dd>
            <span className={"state-chip" + (play.state === "PLAY" ? " state-chip--on" : "")}>{play.state || "—"}</span>
          </dd>
          <dt>File</dt>
          <dd>{play.file || "—"}</dd>
          <dt>Track</dt>
          <dd>{[play.artist, play.song].filter(Boolean).join(" — ") || "—"}{play.album ? ` (${play.album})` : ""}</dd>
          <dt>Position</dt>
          <dd className="media-progress">
            <span className="media-progress__time">
              {formatClock(play.pos.seconds)} / {formatClock(play.total.seconds)}
            </span>
            {play.total.seconds > 0 && (
              <span className="media-progress__track" role="progressbar" aria-valuemin={0} aria-valuemax={play.total.seconds} aria-valuenow={play.pos.seconds}>
                <span className="media-progress__fill" style={{ width: `${Math.min(100, (play.pos.seconds / play.total.seconds) * 100)}%` }} />
              </span>
            )}
          </dd>
          <dt>Format</dt>
          <dd>
            {play.format} {play.resolution}-bit {play.rate}kHz {play.channels}ch
          </dd>
        </dl>
        <div className="mixer-fade-actions">
          <button onClick={() => playAction.mutate({ action: "PREV" as WingPlayAction })} disabled={playAction.isPending}>
            Prev
          </button>
          <button
            className={play.state === "PLAY" ? "mixer-mute mixer-mute--on" : "mixer-mute"}
            onClick={() => playAction.mutate({ action: "PLAY" as WingPlayAction })}
            disabled={playAction.isPending}
          >
            Play
          </button>
          <button onClick={() => playAction.mutate({ action: "PAUSE" as WingPlayAction })} disabled={playAction.isPending}>
            Pause
          </button>
          <button onClick={() => playAction.mutate({ action: "STOP" as WingPlayAction })} disabled={playAction.isPending}>
            Stop
          </button>
          <button onClick={() => playAction.mutate({ action: "NEXT" as WingPlayAction })} disabled={playAction.isPending}>
            Next
          </button>
          <button
            className={play.repeat ? "mixer-mute mixer-mute--on" : "mixer-mute"}
            onClick={() => setRepeat(!play.repeat)}
          >
            Repeat: {play.repeat ? "On" : "Off"}
          </button>
        </div>
        {playAction.isError && <p className="error">{(playAction.error as Error).message}</p>}
        {repeatError && <p className="error">Repeat — {repeatError}</p>}

        {play.songs.length > 0 && (
          <ul className="scene-list">
            {play.songs.map((track) => (
              <li
                key={track.index}
                className={track.index === play.currentIndex ? "scene-list__item scene-list__item--current" : "scene-list__item"}
              >
                <span className="scene-list__label">
                  <span>
                    <span className="scene-list__index">{track.index}</span> {track.name}
                  </span>
                  {track.index === play.currentIndex && <small>{play.state === "PLAY" ? "Playing" : "Loaded"}</small>}
                </span>
                <button
                  disabled={playAction.isPending}
                  onClick={() => playAction.mutate({ action: "PLAY" as WingPlayAction, index: track.index })}
                >
                  Play
                </button>
              </li>
            ))}
          </ul>
        )}

        <label className="param-field">
          <span className="param-field__label">Play file</span>
          <input type="text" value={playFile} onChange={(event) => setPlayFile(event.target.value)} placeholder="path on the USB stick" />
          <button
            onClick={() => playAction.mutate({ action: "PLAYFILE" as WingPlayAction, file: playFile })}
            disabled={!playFile || playAction.isPending}
          >
            Play file
          </button>
        </label>
      </section>

      <section className="card">
        <h2>Recorder</h2>
        <dl className="kv-list">
          <dt>State</dt>
          <dd>
            <span className={"state-chip" + (rec.state === "REC" ? " state-chip--rec" : "")}>{rec.state || "—"}</span>
          </dd>
          <dt>File</dt>
          <dd>{rec.file || "—"}</dd>
          <dt>Path</dt>
          <dd>{rec.path || "—"}</dd>
          <dt>Elapsed</dt>
          <dd>{formatClock(rec.time.seconds)}</dd>
          <dt>Format</dt>
          <dd>
            {rec.resolution}-bit {rec.channels}ch
          </dd>
        </dl>
        <div className="mixer-fade-actions">
          <button
            className={rec.state === "REC" ? "mixer-mute mixer-mute--active" : "mixer-mute"}
            onClick={() => recAction.mutate("REC")}
            disabled={recAction.isPending}
          >
            Rec
          </button>
          <button onClick={() => recAction.mutate("PAUSE")} disabled={recAction.isPending}>
            Pause
          </button>
          <button onClick={() => recAction.mutate("STOP")} disabled={recAction.isPending}>
            Stop
          </button>
          <button onClick={() => recAction.mutate("NEWFILE")} disabled={recAction.isPending}>
            New File
          </button>
        </div>
        {recAction.isError && <p className="error">{(recAction.error as Error).message}</p>}
      </section>
    </div>
  );
}
