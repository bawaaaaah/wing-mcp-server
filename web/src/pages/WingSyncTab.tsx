import { useEffect, useId, useMemo, useRef, useState, type Dispatch, type JSX, type SetStateAction } from "react";
import type { ConsoleFailure } from "../../../shared/console-failure.js";
import { ApiError, failureOf } from "../api/api-error.js";
import { useUnsavedWarning } from "../components/unsaved.js";
import {
  useCachedWingSync,
  useLatestSyncConfig,
  usePluginConfig,
  useSaveWingSyncConfig,
  useShowMode,
  useWingSync,
  useWingSyncCompare,
  type SaveWingSyncConfigRequest,
  type SyncDirection,
  type SyncScope,
  type SyncSide,
  type SyncStripKind,
  type WingSyncConfig,
  type WingSyncStatus,
  type WingSyncStrip,
  type WingSyncStripStatus,
} from "../api/queries.js";
import { SyncPreviewDialog, type SyncPreviewOutcome, type SyncPreviewRequest } from "./SyncPreviewDialog.js";
import {
  ADVANCED_SCOPES,
  BASIC_SCOPES,
  LIVE_IDLE,
  SCOPE_LABEL,
  STRIP_COUNTS,
  STRIP_KINDS,
  STRIP_KIND_LABEL,
  addStrip,
  applyDirection,
  compareHeadline,
  NO_STRIP_TO_SYNC,
  configIssueText,
  pausedKeysParts,
  repeatedSuffix,
  differPhrase,
  sameAsConfigIssue,
  stillRejectedText,
  skippedOffNote,
  resyncHint as resyncHintText,
  consoleBlockReason,
  consoleLinkLabel,
  compareTotals,
  directionArrow,
  edgeArrow,
  effectiveB,
  formatClock,
  friendlyError,
  humaniseSyncText,
  lastErrorMessage,
  liveBusy as isLiveBusy,
  liveShownOn,
  livePeerUnsavedReason,
  correctedSince,
  liveToggleLine,
  peerErrorLine,
  peerPillState,
  syncSaveProblems,
  otherSide,
  parseOptionalIndex,
  parseWhole,
  pruneSelection,
  queuedLiveStep,
  reduceLiveToggle,
  removeStrips,
  riskySyncChanges,
  showNum,
  statusNeedsResync,
  stripLastErrorPrefix,
  stripKey,
  stripLabel,
  syncBadge,
  syncProblems,
  syncSelectedLabel,
  syncableSelection,
  toggleScope,
  updateStrip,
  type LiveStep,
  type LiveToggleEvent,
  type LiveToggleState,
} from "./sync-model.js";
import type { ChangeAsks } from "../../../shared/change-asks.js";
import { askServerFirst, confirmation, sendWithShowModeConfirm, showModeQuestion, showModeReasonsOf, showModeReasonsShown } from "./show-mode-confirm.js";
import {
  editsFromAfterSave,
  offFailedLead,
  onBase,
  onOutcomeNotice,
  besideConsoleBLine,
  reasonsBesideSync,
  riskShowModeNote,
  sameSettings,
  syncDraftPending,
  saveOutcome,
  saveRisks,
  sendSyncOff,
  settingsToSaveOver,
} from "./sync-actions.js";
import { useConfirm } from "../components/ConfirmDialog.js";
import { signInUnconfirmed } from "../auth/draft-owner.js";
import { SignInCheckingStatus, useSignInUnconfirmed } from "../auth/OwnerScoped.js";

const EMPTY_CONFIG: WingSyncConfig = {
  enabled: false,
  peerHost: "",
  peerOscPort: 2223,
  master: "A",
  direction: "toSlave",
  scopes: ["eq", "dyn", "gate", "filters"],
  syncAll: false,
  strips: [],
};

const STATE_TEXT: Record<WingSyncStatus["peer"]["state"], string> = {
  disabled: "Off",
  connecting: "Connecting…",
  connected: "Connected",
  error: "Error",
};
const STATE_PILL: Record<WingSyncStatus["peer"]["state"], string> = {
  disabled: "",
  connecting: " status-pill--warn",
  connected: " status-pill--ok",
  error: " status-pill--error",
};

/** A compare older than this no longer describes the consoles: its badges are dropped. */
const COMPARE_TTL_MS = 60_000;


/** Moves focus to the input a problem is about (rows carry data-sync-field="b:<strip key>"). */
function focusField(field: string): void {
  document.querySelector<HTMLElement>(`[data-sync-field="${CSS.escape(field)}"]`)?.focus();
}

/** Console B's input the server refused (marked aria-invalid), the host first; null when none is. */
function refusedConsoleField(): HTMLElement | null {
  for (const field of ["host", "port"]) {
    const input = document.querySelector<HTMLElement>(`[data-sync-field="${field}"]`);
    if (input?.getAttribute("aria-invalid") === "true") {
      return input;
    }
  }
  return null;
}

/** A refused field brought to the middle of the screen (often far above the bar on a phone), and focused. */
function showRefusedField(field: "host" | "port"): void {
  const input = document.querySelector<HTMLElement>(`[data-sync-field="${field}"]`);
  input?.scrollIntoView?.({ block: "center" });
  input?.focus({ preventScroll: true });
}

/** An error as text for people: network failures in plain words, the raw message kept for a tooltip. */
function plainError(error: Error | null | undefined): { text: string; raw: string | null } {
  return friendlyError(error?.message ?? "", failureOf(error));
}

/** The unsaved edits of the Sync settings, and the server's settings they started from. */
export interface SyncEditsHolder {
  edits: WingSyncConfig | null;
  setEdits: Dispatch<SetStateAction<WingSyncConfig | null>>;
  /**
   * The server's settings the edits started from (set at the first edit, re-based by each Save the edits
   * outlive, cleared by Discard): a setting still as it was then is sent as the server's latest (see
   * settingsToSaveOver, editsFromAfterSave).
   */
  editsFrom: WingSyncConfig | null;
  setEditsFrom: Dispatch<SetStateAction<WingSyncConfig | null>>;
  /** The edits differ from the saved settings (syncDraftPending): the page marks the tab, and asks before it is left. */
  dirty?: boolean;
}

/**
 * Holds the Sync tab's unsaved edits. The Wing page holds them (and hands them to the tab), so they
 * survive a switch to another tab and back; the tab holds its own when rendered alone. While they
 * differ from the saved settings, leaving the page (reload, close, address bar) asks first, whichever
 * tab is shown.
 */
export function useSyncEdits(): SyncEditsHolder {
  const [edits, setEdits] = useState<WingSyncConfig | null>(null);
  const [editsFrom, setEditsFrom] = useState<WingSyncConfig | null>(null);
  const saved = useCachedWingSync()?.config;
  const dirty = syncDraftPending(edits, saved, editsFrom);
  useUnsavedWarning(dirty, "Sync settings");
  return { edits, setEdits, editsFrom, setEditsFrom, dirty };
}

/**
 * Keeps a second WING (console B) in step with this server's console (A): global settings, a table of
 * strip mappings and overrides, a compare, and a "sync now" that previews its dry run first.
 * Built for a tablet held in portrait or landscape: every control is 44px tall and rows wrap.
 */
export function WingSyncTab({ held }: { held?: SyncEditsHolder } = {}): JSX.Element {
  const overview = useWingSync();
  const confirm = useConfirm();
  // The risk dialogs send confirm: true once accepted: they say so while show mode is on.
  const showMode = useShowMode();
  // Console A's address (the plugin config): Console B the same console is refused before anything is asked.
  const wingConfig = usePluginConfig("wing").data?.config as { host?: unknown; oscPort?: unknown } | undefined;
  const consoleA = typeof wingConfig?.host === "string" && typeof wingConfig.oscPort === "number" ? { host: wingConfig.host, oscPort: wingConfig.oscPort } : null;
  const latestConfig = useLatestSyncConfig();
  const own = useSyncEdits();
  const { edits, setEdits, editsFrom, setEditsFrom } = held ?? own;
  const [selectedRaw, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [preview, setPreview] = useState<SyncPreviewRequest | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // Live sync not turned on for a problem of Console B's address (B is A itself): said as an alert and
  // under its field, while the address it was found in is still the one typed.
  const [onRefusal, setOnRefusal] = useState<{ message: string; field: "host" | "port"; peerHost: string; peerOscPort: number } | null>(null);
  const [comparedAt, setComparedAt] = useState<number | null>(null);
  // The Live switch's sequence (see reduceLiveToggle): the state for the render, the ref for the loop that must not wait for one.
  const [liveState, setLiveState] = useState<LiveToggleState>(LIVE_IDLE);
  const liveRef = useRef<LiveToggleState>(LIVE_IDLE);
  // A repair of rejected settings was saved: the old "last sync error" is then resolved, not current.
  const [repair, setRepair] = useState<{ at: number; issue: string } | null>(null);
  const issueRef = useRef<HTMLElement>(null);
  const save = useSaveWingSyncConfig();
  const live = useSaveWingSyncConfig();
  const compare = useWingSyncCompare();
  const resetCompare = compare.reset;
  const syncNowRef = useRef<HTMLButtonElement>(null);
  const saveRef = useRef<HTMLButtonElement>(null);
  const barRef = useRef<HTMLElement>(null);
  /** The bar's failure message: a 422 naming a field puts the focus there (see commit). */
  const alertRef = useRef<HTMLParagraphElement>(null);
  /**
   * The save (with its confirmations) in flight: resolves with the settings it saved, null when it saved
   * nothing. An ON waits for it; an OFF does not (the server applies the two in the order they arrive).
   */
  const savingRef = useRef<Promise<WingSyncConfig | null> | null>(null);
  /** `edits` as of the last render, for a step that reads them after an await (the OFF's notice). */
  const editsRef = useRef<WingSyncConfig | null>(null);
  /** OFFs sent so far: a save that sees one sent while it ran leaves the line to the OFF, which says what became of it. */
  const offsSentRef = useRef(0);
  /** The queued OFF made the pending save give up (its edits stay on screen, unsaved). */
  const abandonedRef = useRef(false);
  /** The last save failed with an error (not a declined dialog): an OFF then says the edits were not saved. */
  const saveFailedRef = useRef(false);
  /** The last OFF failed: the next ON reads the settings again first (see onBase). */
  const offFailedRef = useRef(false);
  const hasData = overview.data !== undefined;
  // A token set in another tab is being checked: the Saves are held meanwhile (commit refuses too).
  const checkingSignIn = useSignInUnconfirmed();
  const checkingId = useId();
  const liveBlockedId = useId();

  const saved = overview.data?.config ?? EMPTY_CONFIG;
  // `enabled` is the Live switch's alone: the draft always says what the server says, edits or not.
  const draft = useMemo(() => (edits ? { ...edits, enabled: saved.enabled } : saved), [edits, saved]);
  const dirty = edits !== null && !sameSettings(edits, saved);
  const selected = useMemo(() => pruneSelection(selectedRaw, draft), [selectedRaw, draft]);

  useEffect(() => {
    editsRef.current = edits;
  }, [edits]);

  // Leaving the page with unsaved edits asks first: useSyncEdits, where the edits are held.

  // Compare badges expire: a minute later they no longer say anything reliable about the consoles.
  useEffect(() => {
    if (comparedAt === null) {
      return;
    }
    const timer = window.setTimeout(() => {
      resetCompare();
      setComparedAt(null);
      setNotice("The compare result expired. Run Compare again.");
    }, COMPARE_TTL_MS);
    return () => window.clearTimeout(timer);
  }, [comparedAt, resetCompare]);

  // The sticky bar covers the bottom of the page: tell the browser how much, so a focused control
  // that scrolls into view is never left hidden under it.
  useEffect(() => {
    const bar = barRef.current;
    if (!bar) {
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
  }, [hasData]);

  if (overview.isLoading) {
    return <p>Loading sync…</p>;
  }
  if (!overview.data) {
    return overview.isError ? <p className="error">{plainError(overview.error).text}</p> : <></>;
  }

  const status = overview.data.status;
  // A failed refetch keeps the last data on screen; say how old it is.
  const stale = overview.isError;
  const needsResync = statusNeedsResync(status);
  const compareStrips = compare.data && comparedAt !== null ? compare.data.status.strips : null;
  const statusStrips = compare.data?.status.strips ?? status.strips;
  const problemList = syncProblems(draft, consoleA);
  // A new Console B typed but not saved: Live sync cannot start toward the saved one meanwhile. Not
  // while a Save is in flight: it may be the one saving it, and an ON waits for it (turnOn checks again).
  const peerUnsaved = !saved.enabled && !save.isPending ? livePeerUnsavedReason(draft, saved) : null;
  const problems = problemList.map((p) => p.message);
  const peerState = status.peer.state;
  // The display notion of busy: false while the "Turn live sync on?" dialog is open (the gate, liveRef.current.running, is up).
  const liveBusy = isLiveBusy(liveState, live.isPending);
  // What the switch shows is the operator's LAST tap, even while a save or a request is still in flight.
  const liveOn = liveShownOn(liveState, live.isPending && live.variables ? (live.variables.config.enabled ?? null) : null, saved.enabled);

  function change(next: WingSyncConfig): void {
    setNotice(null);
    if (edits === null) {
      setEditsFrom(saved);
    }
    setEdits(next);
  }

  /** The server's reasons in plain words; the intro is ours, never the API's own sentence. */
  function confirmBody(lines: readonly string[], intro?: string, footer?: string, note?: string | null): JSX.Element {
    return (
      <>
        {note && (
          <p className="sync-dialog__show-mode" role="note">
            {note}
          </p>
        )}
        {intro && <p>{intro}</p>}
        {lines.length > 0 && (
          <ul>
            {lines.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        )}
        {footer && <p>{footer}</p>}
      </>
    );
  }

  /**
   * Saves `config` through `mutation`. `confirm: true` goes out only after the operator accepted a
   * dialog: ours (the edit looks risky) or, whenever the server answers 403 in show mode (after
   * `confirm: true` too: the settings the change depends on changed since), one that shows the
   * server's own reasons (see sendWithShowModeConfirm). `risks`: what the
   * change does over given settings of the server's, `base` first (the page's copy). When it does something, the
   * server is asked what it does (nothing saved), show mode on or off as far as the page knows, and our dialog
   * shown once: the risks over the settings in force there (the page's copy is seconds old: a strip another client
   * took out meanwhile is put back by this save), and what the server adds. Resolves with the settings the server
   * answered once saved, null when nothing was saved.
   */
  async function persist(
    mutation: typeof save,
    config: SaveWingSyncConfigRequest["config"],
    base: WingSyncConfig,
    risks: (base: WingSyncConfig) => string[],
    labels: { title: string; confirmLabel: string; intro?: string },
  ): Promise<WingSyncConfig | null> {
    // The operator already hit the panic OFF: it must not wait behind a question about this save.
    const offWanted = (): boolean => {
      if (liveRef.current.offWanted) {
        abandonedRef.current = true;
      }
      return liveRef.current.offWanted;
    };
    const askOwn = (said: readonly string[], showModeOn: boolean): Promise<boolean> =>
      confirm({
        title: labels.title,
        message: confirmBody(
          said,
          labels.intro,
          "Sync is live: the next change on a strip may overwrite values on the other console.",
          riskShowModeNote(showModeOn, labels.confirmLabel),
        ),
        confirmLabel: labels.confirmLabel,
        danger: true,
      });
    /** What the server said the change does, for the yes to our question to say what it is given to. */
    let told: ChangeAsks | undefined;
    if (risks(base).length > 0) {
      const probed = await askServerFirst(() => mutation.mutateAsync({ config, confirm: false, dryRun: true }), () => mutation.reset());
      if (probed === null) {
        saveFailedRef.current ||= mutation === save;
        return null;
      }
      if (offWanted()) {
        return null;
      }
      const lines = risks(probed.config);
      const said = [...lines, ...besideConsoleBLine(lines, showModeReasonsShown(reasonsBesideSync(probed.asks.reasons)), probed.asks.devices)];
      // Nothing left of it (the same change made elsewhere meanwhile): sent as one that never asked.
      if (said.length > 0) {
        told = probed.asks;
        if (!(await askOwn(said, showMode || told.showMode))) {
          return null;
        }
      }
    }
    let answered: WingSyncConfig | null = null;
    const outcome = await sendWithShowModeConfirm({
      confirmed: told !== undefined,
      devices: told?.devices,
      told: told?.told,
      reasons: told?.reasons,
      send: async (withConfirm, devices, asked) => {
        const { confirmedDevices, confirmedAsks } = confirmation(withConfirm, devices, asked);
        answered = (await mutation.mutateAsync({ config, confirm: withConfirm, confirmedDevices, confirmedAsks })).config;
      },
      refusalOf: showModeReasonsOf,
      reset: () => mutation.reset(),
      ask: async (asked) => {
        if (offWanted()) {
          return false;
        }
        const { title, intro, reasons, notes } = showModeQuestion(asked, "Show mode is on. This change needs your confirmation for these reasons:");
        return confirm({
          title,
          message: confirmBody(reasons, intro, notes.join(" ")),
          confirmLabel: "Confirm and save",
          danger: true,
        });
      },
    });
    if (outcome === "failed" && mutation === save) {
      saveFailedRef.current = true;
    }
    return outcome === "saved" ? answered : null;
  }

  async function commit(): Promise<void> {
    // Who a token set in another tab stands for is not known yet: nothing goes out with it (the bar
    // says so, Save held), with a dialog to answer or without.
    if (problems.length > 0 || savingRef.current || liveRef.current.running !== null || signInUnconfirmed()) {
      return;
    }
    abandonedRef.current = false;
    saveFailedRef.current = false;
    // The settings without `enabled`: the server keeps sync as it is when the Save lands (an ON or an
    // OFF landed since this page read it included), and the switch alone turns it on or off. `base`: the
    // server's settings it is made over, to tell what it changed from what changed elsewhere meanwhile.
    // A setting left as it was when the edits started is sent as `base` has it: a change made elsewhere
    // while they were made is not reverted.
    const base = latestConfig() ?? saved;
    const started = editsFrom ?? base;
    const offsBefore = offsSentRef.current;
    const sent = settingsToSaveOver(draft, started, base);
    const run = persist(save, sent, base, (over) => saveRisks(sent, over), { title: "Change a running sync?", confirmLabel: "Save changes" });
    savingRef.current = run;
    let answered: WingSyncConfig | null = null;
    try {
      answered = await run;
    } finally {
      savingRef.current = null;
    }
    if (!answered) {
      // A refusal naming Console B's host or port (422), as the Config tab answers one: the field is
      // brought to the middle of the screen, the bar's message (always on screen) takes the focus.
      if (saveFailedRef.current) {
        window.setTimeout(() => {
          const refused = refusedConsoleField();
          if (!refused) {
            return;
          }
          refused.scrollIntoView?.({ block: "center" });
          alertRef.current?.focus({ preventScroll: true });
        }, 30);
      }
      return;
    }
    const outcome = saveOutcome(sent, base, answered, started);
    // Edits typed while the save was in flight stay: only an exact match with what was saved from is dropped.
    // Another change that landed first made the server's settings differ from the screen: the edits stay as well.
    if (!outcome.keepEdits) {
      setEdits((current) => (current !== null && !sameSettings(current, draft) ? current : null));
    }
    // Edits that stay now start from what this Save saved (none left: the next edit starts afresh).
    setEditsFrom(editsFromAfterSave(started, draft, answered));
    resetCompare();
    setComparedAt(null);
    // A repair of rejected settings: the server decides whether it is repaired, so look at what it says now.
    const issueBefore = configIssueText(overview.data?.status.configIssue) !== null ? (overview.data?.status.configIssue ?? "") : null;
    let issueAfter: string | null = null;
    if (issueBefore !== null) {
      try {
        const fresh = await overview.refetch();
        issueAfter = configIssueText(fresh.data?.status.configIssue) !== null ? (fresh.data?.status.configIssue ?? "") : null;
      } catch {
        issueAfter = issueBefore;
      }
      if (issueAfter === null) {
        setRepair({ at: Date.now(), issue: issueBefore });
      }
    }
    // An OFF sent while this save ran says what became of it ("Your changes were saved."): its line stays.
    if (offsSentRef.current === offsBefore) {
      setNotice(issueAfter !== null ? stillRejectedText(issueAfter) : outcome.notice);
    }
    // Focus never falls to <body>. Still rejected: on the warning card, which says why. Otherwise on Save (it is
    // aria-disabled now): never hand it to a control that acts without asking, such as the Live sync switch, where a
    // stray Enter would turn the sync off. The line below says "Saved.".
    window.setTimeout(() => {
      if (issueAfter !== null && issueRef.current) {
        issueRef.current.focus({ preventScroll: false });
        return;
      }
      const active = document.activeElement;
      if (!active || active === document.body || !active.isConnected) {
        saveRef.current?.focus({ preventScroll: true });
      }
    }, 30);
  }

  /** One writer for both: the loop reads the ref at once, the render reads the state. */
  function sendLive(event: LiveToggleEvent): void {
    liveRef.current = reduceLiveToggle(liveRef.current, event);
    setLiveState(liveRef.current);
  }

  /**
   * The panic button: OFF always wins. It skips validation and every confirmation, and sends
   * `{ enabled: false }` alone with confirm:true at once, never after this page's own save in flight:
   * the server applies the two in the order they arrive and turns off the settings in force when the
   * OFF applies (that save's, or another client's ON, included), never a stale copy from the screen,
   * so it cannot be overridden or override a save. Turning ON asks the usual questions.
   */
  async function setLive(enabled: boolean): Promise<void> {
    if (liveRef.current.running !== null) {
      // The last tap wins and none is dropped. During an ON request: OFF queues behind it, ON cancels a queued OFF.
      // During an OFF: ON queues behind it (asking its usual question once the OFF is done), OFF cancels that.
      sendLive({ type: "tap", enabled, saving: savingRef.current !== null });
      return;
    }
    setNotice(null);
    setOnRefusal(null);
    // Never toward the saved Console B while another one is typed: turnOn checks it over the settings
    // it starts from, once the Save in flight (which may be the one saving it) has settled, and for an
    // ON queued behind an OFF as well.
    try {
      let next: LiveStep | null = enabled ? "on" : "off";
      while (next !== null) {
        // The first step raises the gate in the tick of the tap, before any await: that is what makes a double tap queue.
        sendLive({ type: "step", step: next, saving: savingRef.current !== null });
        if (next === "on") {
          await turnOn();
          // No await between this read and the end of the step: a tap cannot slip in unseen.
          next = queuedLiveStep(liveRef.current, "on");
          sendLive({ type: "on-settled" });
        } else {
          await turnOff();
          // An ON tapped meanwhile runs now, the OFF failed or not: a failed OFF may have left sync off all the
          // same (in force, not saved: see offFailedLead), so that ON reads the settings again first and asks its
          // question over them (onBase); an ON over sync still on changes nothing.
          next = queuedLiveStep(liveRef.current, "off");
          sendLive({ type: "off-settled" });
        }
      }
    } finally {
      sendLive({ type: "finished" });
    }
  }

  async function turnOff(): Promise<void> {
    // `{ enabled: false }` alone, sent at once (see sendSyncOff): the server turns off its settings in force when
    // the OFF applies (an ON saved meanwhile elsewhere, or this page's save in flight, included), never refused,
    // and answers them. Never a copy of ours. The page's save in flight is awaited only for what it says.
    offsSentRef.current++;
    const result = await sendSyncOff({
      send: (request) => live.mutateAsync(request),
      // What the page last read from the server, to tell whether the settings the OFF answers are others.
      shown: latestConfig() ?? saved,
      saving: savingRef.current,
      after: () => ({
        hasEdits: editsRef.current !== null && !sameSettings(editsRef.current, latestConfig() ?? saved),
        abandoned: abandonedRef.current,
        failedSave: saveFailedRef.current,
      }),
    });
    offFailedRef.current = !result.ok;
    if (!result.ok) {
      return; // the error is shown in the bar; the switch goes back to what the server has
    }
    resetCompare();
    setComparedAt(null);
    abandonedRef.current = false; // said once: an OFF sent again later (the "not saved" card's) gave up no save
    if (saveFailedRef.current) {
      saveFailedRef.current = false;
      save.reset(); // the "Not saved." alert gives way to the confirmation below
    }
    setNotice(result.notice);
  }

  async function turnOn(): Promise<void> {
    abandonedRef.current = false;
    await savingRef.current;
    sendLive({ type: "save-awaited" });
    // An OFF tapped while this waited for the save wins: no question is asked for an ON nobody wants any more.
    if (liveRef.current.offWanted) {
      return;
    }
    const afterFailedOff = offFailedRef.current;
    offFailedRef.current = false;
    const base = await onBase({
      latest: () => latestConfig() ?? saved,
      afterFailedOff,
      refresh: async () => {
        const read = await overview.refetch();
        return read.isSuccess ? read.data.config : null;
      },
    });
    // Likewise for an OFF tapped while the settings were read again.
    if (liveRef.current.offWanted) {
      return;
    }
    // Never toward the saved Console B while another one is typed (the switch says so; a tap is refused):
    // read here, over the settings it would start from, after the Save in flight settled. The edits as
    // last rendered: a Save that just saved them leaves the same Console B in `base`.
    const typed = editsRef.current;
    const peerUnsavedNow = typed ? livePeerUnsavedReason(typed, base) : null;
    if (peerUnsavedNow) {
      setNotice(peerUnsavedNow);
      return;
    }
    const next = { ...base, enabled: true };
    const bad = syncProblems(next, consoleA);
    const firstBad = bad[0];
    if (firstBad) {
      if (firstBad.field === "host" || firstBad.field === "port") {
        setOnRefusal({ message: firstBad.message, field: firstBad.field, peerHost: next.peerHost, peerOscPort: next.peerOscPort });
      } else {
        setNotice(firstBad.message);
      }
      return;
    }
    const answered = await persist(live, next, base, (over) => riskySyncChanges(over, next), {
      title: "Turn live sync on?",
      confirmLabel: "Turn live sync on",
      // The console it starts toward, always named: the one saved, which the page shows.
      intro: `Console B: ${next.peerHost.trim()}:${next.peerOscPort}.`,
    });
    abandonedRef.current = false; // an ON the queued OFF cancelled is not "edits that were not saved"
    if (!answered) {
      return;
    }
    resetCompare();
    setComparedAt(null);
    // Saved is not on: an OFF sent elsewhere before this ON landed wins over it (the server says which).
    setNotice(onOutcomeNotice(answered));
  }

  function closePreview(outcome: SyncPreviewOutcome): void {
    setPreview(null);
    if (outcome.applied) {
      resetCompare();
      setComparedAt(null);
      setNotice(outcome.ok ? "Sync applied. Run Compare to check the result." : "Some strips were not written, or not confirmed: run Compare.");
    } else if (outcome.failed) {
      resetCompare();
      setComparedAt(null);
      setNotice("The last apply failed and may be partly written: run Compare to see where the consoles stand.");
    }
    // The dialog is gone: give focus back to the button that opened it.
    window.setTimeout(() => syncNowRef.current?.focus(), 0);
  }

  const selectedList = draft.strips.filter((s) => selected.has(stripKey(s.kind, s.a)));
  // A partial sync counts and sends only the rows that sync: an "off" row is skipped, never "sync everything".
  const { syncable: syncList, off: offSelected } = syncableSelection(selectedList);
  const nothingSelectedToSync = selectedList.length > 0 && syncList.length === 0;
  // Problems come before "unsaved": an invalid draft is what blocks the actions, saving it would not help.
  const reason =
    problems.length > 0
      ? "Fix the problems to save, compare or sync."
      : dirty
        ? save.isPending
          ? "Saving…"
          : "Save your changes to compare or sync."
        : !saved.enabled
          ? "Turn Live sync on to compare or sync."
          : stale
            ? "The status could not be refreshed: wait for it before comparing or syncing."
            : consoleBlockReason(status, STATE_TEXT[peerState].toLowerCase());

  const canAct = reason === "";
  const compareDiffers = compareStrips !== null && (compareTotals(compareStrips).outOfSync > 0 || compareStrips.some((s) => s.error));
  const compareNothing = compareStrips !== null && !compareStrips.some((s) => s.outOfSync !== undefined || s.error);
  const turningOffFailed = live.isError && live.variables?.config.enabled === false;
  // No call to action while the switch is busy, or after an OFF that failed: the one thing to do is the OFF.
  const quiet = liveBusy || turningOffFailed;
  const emphasiseCompare = needsResync && canAct && comparedAt === null && !quiet;
  const emphasiseSync = canAct && !quiet && !emphasiseCompare && !(compareStrips !== null && !compareDiffers);
  const afterOutage = status.peer.error !== null || peerState === "error";
  const resyncHint = resyncHintText({ compared: compareStrips !== null, noStrip: compareNothing, differs: compareDiffers, afterOutage, reason: status.resyncReason, actionable: canAct });
  const issue = configIssueText(status.configIssue);

  // A refusal naming Console B's fields: by label, and under each field (as the Config tab does).
  // Each kept, there and in the bar, while its field still holds the value refused (as the Config tab does).
  const refusal = (failed: { isError: boolean; error: Error | null; variables: { config: object } | undefined }): ReturnType<typeof syncSaveProblems> | null =>
    failed.isError && failed.error
      ? syncSaveProblems(failed.error.message, failed.error instanceof ApiError ? failed.error.problems : null, correctedSince(failed.variables?.config, draft))
      : null;
  const saveRefusal = refusal(save);
  const liveRefusal = refusal(live);
  const onRefusalShown = onRefusal && !correctedSince(onRefusal, draft).has(onRefusal.field) ? onRefusal : null;
  // A problem found here about the host (B is A itself, sync on) marks it too, as a bad port marks the port.
  const hostProblem = problemList.find((p) => p.field === "host");
  const fieldErrors = {
    ...(hostProblem ? { host: hostProblem.message } : {}),
    ...(onRefusalShown ? { [onRefusalShown.field]: onRefusalShown.message } : {}),
    ...liveRefusal?.byField,
    ...saveRefusal?.byField,
  };
  // Every value refused corrected: nothing left to say, the bar says what is wrong or unsaved now.
  const saveError = saveRefusal?.text != null ? friendlyError(saveRefusal.text, failureOf(save.error)) : null;
  const liveError = liveRefusal?.text != null ? friendlyError(liveRefusal.text, failureOf(live.error)) : null;
  const compareError = compare.isError ? plainError(compare.error) : null;
  // A short sentence first; the detail (often a long server message) follows in smaller type. It wraps, never cut.
  const alert = liveError
    ? {
        lead: turningOffFailed ? offFailedLead(live.error) : "Live sync was not changed.",
        detail: liveError.text,
        raw: liveError.raw,
        aboutFields: true,
      }
    : onRefusalShown
      ? { lead: "Live sync was not turned on.", detail: onRefusalShown.message, raw: null, aboutFields: true }
      : saveError
        ? { lead: "Not saved.", detail: saveError.text, raw: saveError.raw, aboutFields: true }
        : compareError
          ? { lead: "Compare failed.", detail: compareError.text, raw: compareError.raw, aboutFields: false }
          : null;
  // The field a refusal in the bar is about (the Config tab's problems bar has a link the same way).
  const alertField: "host" | "port" | null = !alert?.aboutFields ? null : fieldErrors.host !== undefined ? "host" : fieldErrors.port !== undefined ? "port" : null;
  const first = problemList[0];
  const compareLine =
    compareStrips !== null && comparedAt !== null
      ? `Compared ${formatClock(comparedAt)}: ${compareHeadline(compareStrips)}${compareDiffers ? " →\u00a0Sync\u00a0now" : ""}`
      : null;
  const turningOn = live.isPending && live.variables?.config.enabled === true;
  const skipNote = syncList.length > 0 ? skippedOffNote(offSelected) : "";
  // The resync hint lives in the Console B card (one place); the bar keeps the compare and the skipped-strips note.
  const tail = [compareLine, skipNote].filter(Boolean).join(" ");
  // What the line says, in order of what matters: a queued OFF, a message, why the buttons are dead, then the compare.
  // The reason wins over an old compare: its result no longer describes what the buttons would act on.
  // Console B in error: said with any notice ("Saved." alone read as all well under a red pill).
  const peerDown = stale ? null : peerErrorLine(status.peer, status.peer.error ? friendlyError(status.peer.error, status.peer.failure).text : null, status.peer.failure);
  const lineText =
    problems.length > 0
      ? null
      : liveToggleLine(liveState, turningOn) ??
        (peerDown ? [notice, peerDown].filter(Boolean).join(" ") : null) ??
        notice ??
        (!canAct ? reason : nothingSelectedToSync ? "The selected strips are all off: nothing to sync." : tail);
  // Quiet confirmation when nothing else is worth saying: the line is never blank while Live sync is on.
  // Shown, not announced: it would only repeat what the switch already says.
  const idleLine = liveOn && !alert && problems.length === 0 && !lineText ? "Live sync is on." : "";
  const announce =
    problems.length > 0 && first
      ? `${problems.length === 1 ? "1 problem" : `${problems.length} problems`}: ${first.message}`
      : lineText
        ? `${dirty ? "Unsaved. " : ""}${lineText}`
        : "";

  return (
    <>
      <a
        href="#sync-actions"
        className="sync-skip"
        onClick={(event) => {
          event.preventDefault();
          barRef.current?.focus();
        }}
      >
        Jump to actions
      </a>
      {stale && (
        <p className="sync-stale" role="status" title={plainError(overview.error).raw ?? undefined}>
          <strong>Status is out of date</strong> (since {formatClock(overview.dataUpdatedAt)}). {plainError(overview.error).text} Showing the last known state; it
          updates by itself once the server answers.
        </p>
      )}
      {status.offNotSaved && (
        // Sync is off on the server, but its saved settings still say on: the switch shows off (what is in force);
        // this card says what is at stake and sends the OFF again (the switch, showing off, would send an ON).
        <section className="sync-warning sync-issue" role="alert" aria-label="Turning live sync off was not saved">
          <p>
            <strong>Live sync is off, but turning it off was not saved</strong> ({status.offNotSaved}). Retrying…
          </p>
          <p className="sync-issue__hint">
            The saved settings still say on: restarting the server before the OFF is saved would turn live sync back on. Send the OFF again to try now
            (saving any other change saves it too).
          </p>
          <button
            type="button"
            className="sync-issue__save"
            aria-disabled={liveBusy}
            onClick={() => {
              if (!liveBusy) {
                void setLive(false);
              }
            }}
          >
            Send the OFF again
          </button>
        </section>
      )}
      {!issue && status.configWarning && (
        <p className="sync-warning" role="status">
          {status.configWarning}
        </p>
      )}
      {issue && (
        <section ref={issueRef} tabIndex={-1} className="sync-warning sync-issue" aria-label="Saved sync settings were invalid">
          <p>
            <strong>{issue}</strong>
          </p>
          <p className="sync-issue__hint">Review the settings, then use Save repaired settings (live sync stays off until you turn it on).</p>
          <button
            type="button"
            className="sync-issue__save"
            aria-disabled={problems.length > 0 || save.isPending || liveBusy || checkingSignIn}
            aria-describedby={checkingSignIn ? checkingId : undefined}
            onClick={() => {
              if (problems.length === 0 && !save.isPending && !liveBusy && !checkingSignIn) {
                void commit();
              }
            }}
          >
            {save.isPending ? "Saving…" : "Save repaired settings"}
          </button>
        </section>
      )}
      {problems.length > 0 && (
        <section className="sync-warning sync-problems" aria-label="Problems to fix">
          <p>
            <strong>{problems.length === 1 ? "1 problem to fix" : `${problems.length} problems to fix`}</strong> before saving, comparing or syncing:
          </p>
          <ul>
            {problemList.map((p) => (
              <li key={p.message}>
                <button type="button" className="sync-link" onClick={() => focusField(p.field)}>
                  {p.message}
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      <ConnectionCard repair={repair} draft={draft} status={status} stale={stale} needsResync={needsResync} resyncHint={resyncHint} fieldErrors={fieldErrors} onChange={change} />
      <SettingsCard draft={draft} onChange={change} />
      <StripsCard
        draft={draft}
        statusStrips={statusStrips}
        selected={selected}
        setSelected={setSelected}
        onChange={change}
        liveOn={liveOn}
        compared={compareStrips !== null && comparedAt !== null ? { strips: compareStrips, at: comparedAt } : null}
      />

      <section ref={barRef} id="sync-actions" tabIndex={-1} className="card sync-actions" aria-label="Sync actions">
        {/* The text sits ABOVE the buttons: the bar is anchored at the bottom of the screen, so a message growing
            pushes the bar up and never moves the switch and buttons under a thumb. */}
        {/* A failure wraps onto as many lines as it needs (never cut, never wider than the screen): a short
            sentence first, the detail smaller. */}
        <div className="sync-bar__line sync-bar__alert" role="alert">
          {alert && (
            <p className="error" ref={alertRef} tabIndex={-1} title={alert.raw ?? alert.detail}>
              <span className="sync-alert__lead">{alert.lead}</span> <span className="sync-alert__detail">{alert.detail}</span>
              {alertField && (
                <>
                  {" "}
                  <button type="button" className="link-button" onClick={() => showRefusedField(alertField)}>
                    {alertField === "host" ? "Show the host" : "Show the port"}
                  </button>
                </>
              )}
            </p>
          )}
        </div>
        {/* The visible line is plain text; what a screen reader hears is a calmer copy (see AnnouncedStatus). */}
        <div className="sync-bar__line">
          {!alert && problems.length > 0 && first && (
            <p>
              {dirty && <span className="sync-badge sync-badge--warn">Unsaved</span>}
              <span className="sync-bar__text">
                <button type="button" className="sync-link" onClick={() => focusField(first.field)}>
                  {first.message}
                </button>
              </span>
              {problems.length > 1 && <span className="sync-bar__more">+{problems.length - 1} more</span>}
            </p>
          )}
          {!alert && problems.length === 0 && (lineText || idleLine) && (
            <p title={lineText || idleLine} className={peerDown && lineText?.endsWith(peerDown) ? "error" : undefined}>
              {dirty && <span className="sync-badge sync-badge--warn">Unsaved</span>}
              <span className="sync-bar__text">{lineText || idleLine}</span>
            </p>
          )}
          {/* Mounted all along (a live region): read out when the Saves are held, and named by them. */}
          <SignInCheckingStatus id={checkingId} shown={checkingSignIn && (dirty || issue !== null) && !save.isPending} className="sync-bar__checking" />
        </div>
        <AnnouncedStatus text={alert ? "" : announce} />
        {peerUnsaved && !liveOn && (
          <p id={liveBlockedId} className="sync-bar__line card-hint">
            {peerUnsaved}
          </p>
        )}
        <div className="sync-actions__row">
          <Switch checked={liveOn} label="Live sync" busy={liveBusy} panic blockedOnId={peerUnsaved && !liveOn ? liveBlockedId : undefined} onChange={(next) => void setLive(next)} />
          {/* aria-disabled, not disabled: the button the operator just pressed keeps the focus. */}
          <button
            type="button"
            ref={saveRef}
            className="button--primary sync-actions__save"
            data-pending={save.isPending || undefined}
            aria-disabled={!dirty || problems.length > 0 || save.isPending || liveBusy || checkingSignIn}
            aria-describedby={checkingSignIn && dirty ? checkingId : undefined}
            onClick={() => {
              if (dirty && problems.length === 0 && !save.isPending && !liveBusy && !checkingSignIn) {
                void commit();
              }
            }}
          >
            {save.isPending ? "Saving…" : "Save changes"}
          </button>
          <button
            type="button"
            className="sync-actions__discard"
            aria-disabled={!dirty || save.isPending || liveBusy}
            onClick={() => {
              if (!dirty || save.isPending || liveBusy) {
                return;
              }
              setEdits(null);
              setEditsFrom(null);
              setNotice(null);
            }}
          >
            Discard
          </button>
          <span className="sync-actions__spacer" />
          <button
            type="button"
            className={emphasiseCompare ? "button--primary sync-actions__compare" : "sync-actions__compare"}
            data-pending={compare.isPending || undefined}
            aria-disabled={!canAct || compare.isPending}
            onClick={() => {
              if (!canAct || compare.isPending) {
                return;
              }
              setNotice(null);
              compare.mutate(undefined, { onSuccess: () => setComparedAt(Date.now()) });
            }}
          >
            {compare.isPending ? "Comparing…" : "Compare"}
          </button>
          <button
            type="button"
            ref={syncNowRef}
            className={emphasiseSync && !nothingSelectedToSync ? "button--primary" : undefined}
            aria-disabled={!canAct || nothingSelectedToSync}
            onClick={() => {
              if (!canAct || nothingSelectedToSync) {
                return;
              }
              setPreview({ strips: syncList.length > 0 ? syncList.map((s) => ({ kind: s.kind, a: s.a })) : undefined });
            }}
          >
            {syncSelectedLabel(syncList.length, offSelected)}
          </button>
        </div>
      </section>

      {preview && <SyncPreviewDialog request={preview} onClose={closePreview} />}
    </>
  );
}
/**
 * The polite live region of the bar. It must not flip on every keystroke: while a text field has the focus
 * it holds back, and it settles a moment after the text stops changing. (Failures have their own role=alert.)
 */
function AnnouncedStatus({ text }: { text: string }): JSX.Element {
  const [announced, setAnnounced] = useState("");
  const [typing, setTyping] = useState(false);
  useEffect(() => {
    const isField = (target: EventTarget | null): boolean => target instanceof HTMLInputElement && target.type !== "checkbox";
    const onIn = (event: FocusEvent): void => setTyping(isField(event.target));
    const onOut = (): void => setTyping(false);
    document.addEventListener("focusin", onIn);
    document.addEventListener("focusout", onOut);
    return () => {
      document.removeEventListener("focusin", onIn);
      document.removeEventListener("focusout", onOut);
    };
  }, []);
  useEffect(() => {
    if (typing) {
      return;
    }
    const timer = window.setTimeout(() => setAnnounced(text), 600);
    return () => window.clearTimeout(timer);
  }, [text, typing]);
  return (
    <div className="sr-only" role="status">
      {announced}
    </div>
  );
}

function Switch({
  checked,
  onChange,
  label,
  busy,
  panic,
  buttonRef,
  blockedOnId,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  /** A change is under way: taps are ignored but the switch keeps the focus (aria-disabled, not disabled). */
  busy?: boolean;
  /** An OFF tap is accepted even while busy (it queues behind the change under way): the panic button. */
  panic?: boolean;
  buttonRef?: React.Ref<HTMLButtonElement>;
  /** It cannot be turned on now: the id of the line saying why (aria-disabled, the tap still says why). An OFF is never blocked. */
  blockedOnId?: string | undefined;
}): JSX.Element {
  // The label is fixed; aria-checked carries the state (a changing label would be announced as a new control).
  // A panic switch is never locked: every tap is the operator's newest intent and the caller queues it.
  const locked = busy === true && panic !== true;
  return (
    <button
      type="button"
      role="switch"
      ref={buttonRef}
      aria-checked={checked}
      aria-disabled={locked || (blockedOnId !== undefined && !checked) ? true : undefined}
      aria-describedby={blockedOnId !== undefined && !checked ? blockedOnId : undefined}
      className="sync-switch"
      aria-busy={busy ? true : undefined}
      onClick={() => {
        if (!locked) {
          onChange(!checked);
        }
      }}
    >
      <span className="sync-switch__track" aria-hidden="true">
        <span className="sync-switch__thumb" />
      </span>
      <span className="sync-switch__label">{label}</span>
    </button>
  );
}

/** An error in plain words; the raw message (a DNS or fetch failure) stays on screen as a quiet detail line and in the tooltip. */
function ErrorText({ message, failure }: { message: string; failure?: ConsoleFailure | null }): JSX.Element {
  const { text, raw } = friendlyError(message, failure);
  return (
    <span className="error sync-error-text" title={raw ?? undefined}>
      {text}
      {raw && <small className="sync-raw">{raw}</small>}
    </span>
  );
}

function ConnectionCard({
  repair,
  draft,
  status,
  stale,
  needsResync,
  resyncHint,
  fieldErrors = {},
  onChange,
}: {
  repair: { at: number; issue: string } | null;
  draft: WingSyncConfig;
  status: WingSyncStatus;
  stale: boolean;
  needsResync: boolean;
  resyncHint: string;
  /** The server's refusal by field (syncSaveProblems), shown under each input. */
  fieldErrors?: Partial<Record<"host" | "port", string>>;
  onChange: (next: WingSyncConfig) => void;
}): JSX.Element {
  const hostId = useId();
  const portId = useId();
  const peer = status.peer;
  // The server also files a rejected saved config as the last error: say it once, in the warning card.
  const lastError = status.lastError && sameAsConfigIssue(status.configIssue, stripLastErrorPrefix(status.lastError.message)) ? null : status.lastError;
  // The error that was the rejected settings, from before the operator's repair was saved: resolved, not current.
  const resolvedAt =
    lastError && repair && !status.configIssue && sameAsConfigIssue(repair.issue, stripLastErrorPrefix(lastError.message)) && new Date(lastError.at).getTime() <= repair.at
      ? repair.at
      : null;
  const [now, setNow] = useState(() => Date.now());
  const pausedAny = status.pausedKeys.length > 0;
  // A pause lasts seconds: tick while one is listed so the countdown (and its end) shows without a refetch.
  useEffect(() => {
    if (!pausedAny) {
      return;
    }
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [pausedAny]);
  const paused = pausedKeysParts(status.pausedKeys, now);
  const portErrorId = `${portId}-err`;
  const portBad = !Number.isInteger(draft.peerOscPort) || draft.peerOscPort < 1 || draft.peerOscPort > 65535;
  const hostErrorId = `${hostId}-err`;
  const hostRefused = fieldErrors.host;
  const portRefused = portBad ? undefined : fieldErrors.port;
  const pill = stale ? null : peerPillState(peer);
  const [portText, setPortText] = useState<string | null>(null);
  // Raw text is kept while it is not a valid number (the config holds NaN, validation flags it).
  const shownPort = portText !== null && Object.is(parseWhole(portText), draft.peerOscPort) ? portText : showNum(draft.peerOscPort);

  return (
    <section className="card" aria-labelledby={`${hostId}-h`}>
      <div className="mixer-processing-card__header">
        <h2 id={`${hostId}-h`}>Console B</h2>
        <span className="sync-pills">
          {needsResync && <span className="sync-badge sync-badge--warn">Needs resync</span>}
          {/* A failed refetch: the last known state is not the state any more, so it is not coloured as if it were. */}
          {/* "Connected" only once Console B has answered: an open client that never heard it is still connecting. */}
          <span className={"status-pill" + (pill === null ? "" : STATE_PILL[pill])} role="status">
            <span className="status-pill__dot" />
            {pill === null ? "Unknown (stale)" : STATE_TEXT[pill]}
          </span>
        </span>
      </div>
      <p className="card-hint sync-lead">
        Console A is the WING this server is connected to. Console B is the second WING kept in step with it.
      </p>
      {needsResync && <p className="sync-warning">{resyncHint}</p>}
      {/* The set of paused keys is announced when it changes; the ticking seconds are only shown. */}
      <span className="sr-only" role="status">
        {paused?.label ?? ""}
      </span>
      {paused && (
        <p className="sync-paused">
          {paused.label} <span aria-hidden="true">· {paused.secs} s left</span>
        </p>
      )}
      {/* Each field with its error right under it: on a phone the two stack, and an error belongs to its own. */}
      <div className="sync-grid">
        <div className="sync-grid__cell">
          <label className="sync-field" htmlFor={hostId}>
            <span>Host or IP address</span>
            <input
              id={hostId}
              data-sync-field="host"
              value={draft.peerHost}
              placeholder="192.168.1.51"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              inputMode="url"
              aria-invalid={hostRefused ? true : undefined}
              aria-describedby={hostRefused ? hostErrorId : undefined}
              onChange={(event) => onChange({ ...draft, peerHost: event.target.value })}
            />
          </label>
          {hostRefused && (
            <p id={hostErrorId} className="sync-field-error">
              {hostRefused}
            </p>
          )}
        </div>
        <div className="sync-grid__cell sync-grid__cell--narrow">
          <label className="sync-field sync-field--narrow" htmlFor={portId}>
            <span>OSC port</span>
            <input
              id={portId}
              data-sync-field="port"
              inputMode="numeric"
              value={shownPort}
              aria-invalid={portBad || portRefused !== undefined}
              aria-describedby={portBad || portRefused !== undefined ? portErrorId : undefined}
              onChange={(event) => {
                setPortText(event.target.value);
                onChange({ ...draft, peerOscPort: parseWhole(event.target.value) });
              }}
            />
          </label>
          {(portBad || portRefused !== undefined) && (
            <p id={portErrorId} className="sync-field-error">
              {portBad ? "The OSC port must be a whole number between 1 and 65535." : portRefused}
            </p>
          )}
        </div>
      </div>
      <dl className="kv-list">
        <dt>Connection</dt>
        <dd>
          {peer.host ? `${peer.host}:${peer.port}` : "not set"} · {consoleLinkLabel(status, "A")} · {consoleLinkLabel(status, "B")}
        </dd>
        <dt>Last activity</dt>
        <dd>{formatClock(peer.lastActivityAt)}</dd>
        <dt>Connection error</dt>
        <dd>{peer.error ? <ErrorText message={peer.error} failure={peer.failure} /> : "none"}</dd>
        <dt>Last sync error</dt>
        <dd>
          {!lastError && status.lastError ? (
            "Same as the settings warning above."
          ) : lastError ? (
            <>
              <span className="sync-last-error__when">
                {formatClock(lastError.at)}
                {lastError.edge ? ` · ${humaniseSyncText(lastError.edge)}` : ""}
                {lastError.strip ? ` · ${lastError.strip}` : ""}
              </span>{" "}
              {resolvedAt !== null ? (
                <span className="sync-resolved">
                  {lastErrorMessage(lastError.message, lastError.failure)} <strong>(resolved by your save at {formatClock(resolvedAt)})</strong>
                </span>
              ) : (
                <ErrorText message={stripLastErrorPrefix(lastError.message)} failure={lastError.failure} />
              )}
              {repeatedSuffix(lastError.repeated) && (
                <>
                  {" "}
                  <strong className="sync-repeated">({repeatedSuffix(lastError.repeated)} in a row)</strong>
                </>
              )}
            </>
          ) : (
            "none"
          )}
        </dd>
      </dl>
    </section>
  );
}

function ScopeChips({ value, onToggle, label }: { value: readonly SyncScope[]; onToggle: (scope: SyncScope) => void; label: string }): JSX.Element {
  const chip = (scope: SyncScope) => (
    <button
      key={scope}
      type="button"
      className={value.includes(scope) ? "sync-chip sync-chip--on" : "sync-chip"}
      aria-pressed={value.includes(scope)}
      onClick={() => onToggle(scope)}
    >
      {SCOPE_LABEL[scope]}
    </button>
  );
  return (
    <div className="sync-chips" role="group" aria-label={label}>
      {BASIC_SCOPES.map(chip)}
      {ADVANCED_SCOPES.map(chip)}
    </div>
  );
}

function PreampWarning(): JSX.Element {
  return (
    <p className="sync-warning" role="note">
      Preamp copies gain, +48V and pad. Each console's preamp follows its own physical source: syncing it can feed the
      wrong level (or phantom power) to a microphone on the other console. Leave it off unless both consoles have the same inputs.
    </p>
  );
}

function SettingsCard({ draft, onChange }: { draft: WingSyncConfig; onChange: (next: WingSyncConfig) => void }): JSX.Element {
  const master = draft.master;
  const slave = otherSide(master);
  // Open at the start when an advanced scope is on; after that the operator's own toggle rules
  // (it must not snap shut while chips are being used).
  const [advancedOpen, setAdvancedOpen] = useState(() => ADVANCED_SCOPES.some((s) => draft.scopes.includes(s)));
  return (
    <section className="card" aria-label="Global settings">
      <h2>Sync settings</h2>

      <fieldset className="sync-fieldset">
        <legend>Master console</legend>
        <div className="segmented sync-segmented">
          {(["A", "B"] as SyncSide[]).map((side) => (
            <button key={side} type="button" className="segmented__option" aria-pressed={master === side} onClick={() => onChange({ ...draft, master: side })}>
              Console {side} is master
            </button>
          ))}
        </div>
        <p className="card-hint">The master is the reference; the other console is the slave.</p>
      </fieldset>

      <fieldset className="sync-fieldset">
        <legend>Default direction</legend>
        <div className="segmented sync-segmented">
          {(["toSlave", "toMaster", "both"] as const).map((direction) => (
            <button
              key={direction}
              type="button"
              className="segmented__option sync-direction"
              aria-pressed={draft.direction === direction}
              onClick={() => onChange({ ...draft, direction })}
            >
              <span className="sync-direction__arrow">{directionArrow(direction, master)}</span>
              <span className="sync-direction__text">
                {direction === "toSlave" ? `master ${master} to slave ${slave}` : direction === "toMaster" ? `slave ${slave} to master ${master}` : "both ways"}
              </span>
            </button>
          ))}
        </div>
      </fieldset>

      <fieldset className="sync-fieldset">
        <legend>Default scopes</legend>
        <div className="sync-chips">
          {BASIC_SCOPES.map((scope) => (
            <button
              key={scope}
              type="button"
              className={draft.scopes.includes(scope) ? "sync-chip sync-chip--on" : "sync-chip"}
              aria-pressed={draft.scopes.includes(scope)}
              onClick={() => onChange({ ...draft, scopes: toggleScope(draft.scopes, scope) })}
            >
              {SCOPE_LABEL[scope]}
            </button>
          ))}
        </div>
        <details className="sync-advanced" open={advancedOpen} onToggle={(event) => setAdvancedOpen(event.currentTarget.open)}>
          <summary>Advanced scopes</summary>
          <div className="sync-chips" role="group" aria-label="Advanced scopes">
            {ADVANCED_SCOPES.map((scope) => (
              <button
                key={scope}
                type="button"
                className={draft.scopes.includes(scope) ? "sync-chip sync-chip--on" : "sync-chip"}
                aria-pressed={draft.scopes.includes(scope)}
                onClick={() => onChange({ ...draft, scopes: toggleScope(draft.scopes, scope) })}
              >
                {SCOPE_LABEL[scope]}
              </button>
            ))}
          </div>
          {draft.scopes.includes("preamp") && <PreampWarning />}
        </details>
      </fieldset>

      <Switch
        checked={draft.syncAll}
        label="Sync all channels and aux (ch 1–40, aux 1–8, same index on both)"
        onChange={(syncAll) => onChange({ ...draft, syncAll })}
      />
    </section>
  );
}

/** The lowest index of `kind` not yet listed on console A (1 when all are taken). */
function firstFree(strips: readonly WingSyncStrip[], kind: SyncStripKind): number {
  for (let i = 1; i <= STRIP_COUNTS[kind]; i++) {
    if (!strips.some((s) => s.kind === kind && s.a === i)) {
      return i;
    }
  }
  return 1;
}

function StripsCard({
  draft,
  statusStrips,
  selected,
  setSelected,
  onChange,
  liveOn,
  compared,
}: {
  draft: WingSyncConfig;
  statusStrips: readonly WingSyncStripStatus[];
  selected: ReadonlySet<string>;
  setSelected: (next: ReadonlySet<string>) => void;
  onChange: (next: WingSyncConfig) => void;
  /** What the Live switch shows (rows follow it, not the draft). */
  liveOn: boolean;
  /** The compare on screen, within its minute. */
  compared: { strips: readonly WingSyncStripStatus[]; at: number } | null;
}): JSX.Element {
  const confirm = useConfirm();
  const addErrorId = useId();
  const statusByKey = useMemo(() => new Map(statusStrips.map((s) => [stripKey(s.kind, s.a), s])), [statusStrips]);
  const keys = draft.strips.map((s) => stripKey(s.kind, s.a));
  const allSelected = keys.length > 0 && keys.every((k) => selected.has(k));
  const [bulk, setBulk] = useState<WingSyncStrip["direction"]>("toSlave");
  /** After a row's ✕: the key of the row whose ✕ takes the focus ("" = the Add button). */
  const focusAfterRemove = useRef<string | null>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const target = focusAfterRemove.current;
    if (target === null) {
      return;
    }
    focusAfterRemove.current = null;
    const button = target === "" ? addRef.current : document.querySelector<HTMLElement>(`[data-sync-remove="${CSS.escape(target)}"]`);
    button?.focus({ preventScroll: true });
  }, [draft.strips]);
  const [newKind, setNewKind] = useState<SyncStripKind>("ch");
  const [newIndex, setNewIndex] = useState(() => String(firstFree(draft.strips, "ch")));
  const master = draft.master;
  const index = parseWhole(newIndex);
  const addError =
    !Number.isInteger(index) || index < 1 || index > STRIP_COUNTS[newKind]
      ? `${STRIP_KIND_LABEL[newKind]} index must be 1 to ${STRIP_COUNTS[newKind]}.`
      : draft.strips.some((s) => s.kind === newKind && s.a === index)
        ? `${stripLabel(newKind, index)} is already listed.`
        : null;

  function toggle(key: string): void {
    const next = new Set(selected);
    if (next.has(key)) {
      next.delete(key);
    } else {
      next.add(key);
    }
    setSelected(next);
  }

  async function removeSelected(): Promise<void> {
    const ok = await confirm({
      title: `Remove ${selected.size} strip${selected.size === 1 ? "" : "s"} from sync?`,
      message: <p>They stop being kept in step. Nothing changes on the consoles.</p>,
      confirmLabel: "Remove",
      danger: true,
    });
    if (!ok) {
      return;
    }
    // The bulk bar goes away with the last row: the focus then moves to "Add" instead of falling to <body>.
    if (draft.strips.every((s) => selected.has(stripKey(s.kind, s.a)))) {
      focusAfterRemove.current = "";
    }
    onChange(removeStrips(draft, selected));
    setSelected(new Set());
  }

  return (
    <section className="card" aria-label="Strips">
      <div className="mixer-processing-card__header">
        <h2>Strips</h2>
        {/* The master is said once here, not on every row. */}
        <span className="sync-map__master">Console {master} is master</span>
      </div>
      <p className="card-hint sync-lead">
        {draft.syncAll
          ? "Every channel and aux is already synced with the settings above. List a strip here to change its direction, scopes or mapping, or to sync a bus, main or matrix."
          : "Only the strips listed here are synced. Each row maps a strip of Console A to a strip of Console B."}
      </p>

      {compared && <CompareSummary strips={compared.strips} at={compared.at} />}

      {draft.strips.length > 0 && (
        <div className="sync-bulk">
          <label className="sync-check">
            <input
              type="checkbox"
              checked={allSelected}
              onChange={() => setSelected(allSelected ? new Set() : new Set(keys))}
            />
            <span>Select all ({selected.size}/{keys.length})</span>
          </label>
          <label className="sync-field sync-field--inline">
            <span className="sr-only">Direction to apply</span>
            <select value={bulk} onChange={(event) => setBulk(event.target.value as WingSyncStrip["direction"])} aria-label="Direction to apply to the selected strips">
              <option value="toSlave">{directionArrow("toSlave", master)}</option>
              <option value="toMaster">{directionArrow("toMaster", master)}</option>
              <option value="both">{directionArrow("both", master)}</option>
              <option value="inherit">Inherit</option>
              <option value="off">Off</option>
            </select>
          </label>
          {/* aria-disabled, not disabled: the button that was just pressed (and may now be idle) keeps the focus. */}
          <button
            type="button"
            aria-disabled={selected.size === 0}
            onClick={() => {
              if (selected.size > 0) {
                onChange(applyDirection(draft, selected, bulk));
              }
            }}
          >
            Apply to selected
          </button>
          <button
            type="button"
            className="sync-bulk__remove"
            aria-disabled={selected.size === 0}
            onClick={() => {
              if (selected.size > 0) {
                void removeSelected();
              }
            }}
          >
            Remove selected
          </button>
        </div>
      )}

      {draft.strips.length === 0 ? (
        <p className="sync-empty">No strip listed{draft.syncAll ? ": channels and aux follow the global settings." : "."}</p>
      ) : (
        <ul className="sync-rows">
          {draft.strips.map((strip) => {
            const key = stripKey(strip.kind, strip.a);
            return (
              <StripRow
                key={key}
                strip={strip}
                master={master}
                defaultScopes={draft.scopes}
                checked={selected.has(key)}
                onCheck={() => toggle(key)}
                status={statusByKey.get(key)}
                globalDirection={draft.direction}
                syncEnabled={liveOn}
                onPatch={(patch) => onChange(updateStrip(draft, key, patch))}
                onRemove={() => {
                  // Focus goes to the next row's ✕ (the previous one at the end, "Add" when none is left).
                  const at = draft.strips.findIndex((s) => stripKey(s.kind, s.a) === key);
                  const neighbour = draft.strips[at + 1] ?? draft.strips[at - 1];
                  focusAfterRemove.current = neighbour ? stripKey(neighbour.kind, neighbour.a) : "";
                  onChange(removeStrips(draft, new Set([key])));
                  const next = new Set(selected);
                  next.delete(key);
                  setSelected(next);
                }}
              />
            );
          })}
        </ul>
      )}

      <form
        className="sync-add"
        onSubmit={(event) => {
          event.preventDefault();
          if (addError) {
            return;
          }
          onChange(addStrip(draft, newKind, index));
          setNewIndex(String(firstFree([...draft.strips, { kind: newKind, a: index, direction: "inherit", scopes: "inherit" }], newKind)));
        }}
      >
        <label className="sync-field sync-field--inline">
          <span>Add a strip</span>
          <select value={newKind} onChange={(event) => {
              const kind = event.target.value as SyncStripKind;
              setNewKind(kind);
              setNewIndex(String(firstFree(draft.strips, kind)));
            }}>
            {STRIP_KINDS.map((kind) => (
              <option key={kind} value={kind}>
                {STRIP_KIND_LABEL[kind]}
              </option>
            ))}
          </select>
        </label>
        <label className="sync-field sync-field--inline sync-field--index">
          <span>Index on A</span>
          <input
            inputMode="numeric"
            value={newIndex}
            onChange={(event) => setNewIndex(event.target.value)}
            aria-invalid={addError !== null}
            aria-describedby={addError ? addErrorId : undefined}
          />
        </label>
        <button type="submit" ref={addRef} className="sync-add__button" aria-disabled={addError !== null}>
          Add
        </button>
        {addError && <p id={addErrorId} className="card-hint sync-add__error">{addError}</p>}
      </form>
    </section>
  );
}

function StripRow({
  strip,
  master,
  defaultScopes,
  checked,
  onCheck,
  status,
  globalDirection,
  syncEnabled,
  onPatch,
  onRemove,
}: {
  strip: WingSyncStrip;
  master: SyncSide;
  defaultScopes: readonly SyncScope[];
  checked: boolean;
  onCheck: () => void;
  status: WingSyncStripStatus | undefined;
  globalDirection: SyncDirection;
  syncEnabled: boolean;
  onPatch: (patch: Partial<WingSyncStrip>) => void;
  onRemove: () => void;
}): JSX.Element {
  const name = stripLabel(strip.kind, strip.a);
  const badge = syncBadge(strip, status, syncEnabled);
  const customScopes = strip.scopes !== "inherit";
  const off = strip.enabled === false;
  const direction = off ? "off" : strip.direction;
  const max = STRIP_COUNTS[strip.kind];
  const [bText, setBText] = useState<string | null>(null);
  const bValue = effectiveB(strip);
  // Empty = same index as A (b left out); raw text stays while it is not a valid number.
  const shownB = bText !== null && Object.is(parseOptionalIndex(bText), strip.b) ? bText : showNum(strip.b);
  const inherited = strip.direction === "inherit" && !off;
  const ids = useId();
  const bLabelId = `${ids}-b`;
  const bErrorId = `${ids}-berr`;
  const bBad = !Number.isInteger(bValue) || bValue < 1 || bValue > max;

  return (
    <li className={"sync-row" + (checked ? " sync-row--selected" : "")}>
      <div className="sync-row__main">
        <label className="sync-check">
          <input type="checkbox" checked={checked} onChange={onCheck} aria-label={`Select ${name}`} />
        </label>
        <div className="sync-map">
          <span className="sync-map__side">
            <span className="sync-map__label">A</span>
            <span className="sync-map__value">
              {strip.kind} {strip.a}
            </span>
          </span>
          <span className={"sync-map__arrow" + (inherited ? " sync-map__arrow--inherited" : "")} aria-hidden="true">
            {edgeArrow(direction, master, globalDirection)}
          </span>
          <label className="sync-map__side">
            <span className="sync-map__label">B</span>
            <span id={bLabelId} className="sr-only">{`${STRIP_KIND_LABEL[strip.kind]} index on Console B for ${name}`}</span>
            <span className="sync-map__kind">{strip.kind}</span>
            <input
              className="sync-map__input"
              inputMode="numeric"
              data-sync-field={`b:${stripKey(strip.kind, strip.a)}`}
              value={shownB}
              placeholder={String(strip.a)}
              aria-labelledby={bLabelId}
              aria-invalid={bBad}
              aria-describedby={bBad ? bErrorId : undefined}
              onChange={(event) => {
                setBText(event.target.value);
                onPatch({ b: parseOptionalIndex(event.target.value) });
              }}
            />
          </label>
        </div>
        {badge.text && <span className={`sync-badge sync-badge--${badge.tone}`}>{badge.text}</span>}
        <button type="button" className="sync-row__remove" data-sync-remove={stripKey(strip.kind, strip.a)} aria-label={`Remove ${name}`} onClick={onRemove}>
          <span aria-hidden="true">✕</span>
        </button>
      </div>

      {bBad && (
        <p id={bErrorId} className="sync-field-error">
          {`${name}: the index on B must be 1 to ${max}.`}
        </p>
      )}

      <div className="sync-row__options">
        <label className="sync-field sync-field--inline">
          <span>Direction</span>
          <select
            aria-label={`Direction of ${name}`}
            value={direction}
            onChange={(event) => {
              const value = event.target.value as WingSyncStrip["direction"];
              onPatch({ direction: value, enabled: undefined });
            }}
          >
            <option value="inherit">Inherit</option>
            <option value="toSlave">{directionArrow("toSlave", master)} (master → slave)</option>
            <option value="toMaster">{directionArrow("toMaster", master)} (slave → master)</option>
            <option value="both">{directionArrow("both", master)} (both)</option>
            <option value="off">Off</option>
          </select>
        </label>
        <label className="sync-field sync-field--inline">
          <span>Scopes</span>
          <select
            aria-label={`Scopes of ${name}`}
            value={customScopes ? "custom" : "inherit"}
            onChange={(event) => onPatch({ scopes: event.target.value === "inherit" ? "inherit" : [...defaultScopes] })}
          >
            <option value="inherit">Inherit</option>
            <option value="custom">Custom</option>
          </select>
        </label>
        {!customScopes && <span className="sync-row__inherit">{defaultScopes.map((s) => SCOPE_LABEL[s]).join(", ") || "none"}</span>}
        {status?.error && <ErrorText message={status.error} failure={status.failure} />}
      </div>

      {customScopes && (
        <ScopeChips
          value={strip.scopes as SyncScope[]}
          label={`Custom scopes of ${name}`}
          onToggle={(scope) => onPatch({ scopes: toggleScope(strip.scopes as SyncScope[], scope) })}
        />
      )}
      {customScopes && (strip.scopes as SyncScope[]).includes("preamp") && <PreampWarning />}
    </li>
  );
}

/** How many compare rows are listed before "Show all": a syncAll compare can name 48 strips. */
const COMPARE_LIST_CAP = 8;

function CompareSummary({ strips, at }: { strips: readonly WingSyncStripStatus[]; at: number }): JSX.Element {
  const totals = compareTotals(strips);
  const failed = strips.filter((s) => s.error);
  // Failures first (they need a person), then the strips with the most differences.
  const differing = strips.filter((s) => (s.outOfSync ?? 0) > 0).sort((x, y) => (y.outOfSync ?? 0) - (x.outOfSync ?? 0));
  const listed = differing.length + failed.length;
  const [showAll, setShowAll] = useState(false);
  const rows = [
    ...failed.map((s) => ({ key: `f:${stripKey(s.kind, s.a)}`, failed: true, s })),
    ...differing.map((s) => ({ key: `d:${stripKey(s.kind, s.a)}`, failed: false, s })),
  ];
  const shown = showAll ? rows : rows.slice(0, COMPARE_LIST_CAP);
  if (totals.compared === 0 && failed.length === 0) {
    return (
      <div className="sync-compare" role="group" aria-label="Compare result">
        <p>
          <strong>Nothing to compare.</strong> {NO_STRIP_TO_SYNC}
        </p>
      </div>
    );
  }
  return (
    <div className="sync-compare" role="group" aria-label="Compare result">
      <p>
        <strong>Compared {formatClock(at)}</strong>: {totals.compared} strip{totals.compared === 1 ? "" : "s"},{" "}
        {totals.compared === 0 ? "nothing compared" : `${totals.outOfSync === 0 ? "everything is in sync" : differPhrase(totals.outOfSync, "value")} (${totals.inSync} match)`}
        {failed.length > 0 ? `, ${failed.length} could not be read` : ""}. Row badges are valid for about a minute.
      </p>
      {listed > 0 && (
        <details className="sync-compare__details" open={failed.length > 0 || undefined}>
          <summary>
            {failed.length > 0 ? `${failed.length} could not be read` : ""}
            {differing.length > 0 && failed.length > 0 ? ", " : ""}
            {differing.length > 0 ? differPhrase(differing.length, "strip") : ""}
          </summary>
          <ul className="sync-compare-list">
            {shown.map(({ key, failed: isFailed, s }) =>
              isFailed ? (
                <li key={key} className="error">
                  <strong>{stripLabel(s.kind, s.a)}</strong>: could not be read ({friendlyError(s.error ?? "", s.failure).text})
                </li>
              ) : (
                <li key={key}>
                  <strong>{stripLabel(s.kind, s.a)}</strong>: {differPhrase(s.outOfSync ?? 0)}
                  {s.differing && s.differing.length > 0 ? ` (${s.differing.slice(0, 4).join(", ")}${s.differing.length > 4 ? ", …" : ""})` : ""}
                </li>
              ),
            )}
          </ul>
          {rows.length > COMPARE_LIST_CAP && (
            <button type="button" className="sync-compare__more" aria-expanded={showAll} onClick={() => setShowAll((v) => !v)}>
              {showAll ? "Show fewer" : `Show all ${rows.length}`}
            </button>
          )}
        </details>
      )}
    </div>
  );
}
