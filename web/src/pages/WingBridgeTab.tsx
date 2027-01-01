import { Fragment, useEffect, useRef, useState, type JSX, type KeyboardEvent } from "react";
import {
  useBridgeStatus,
  useShowMode,
  useConfigureBridge,
  useDeleteBridgeProfile,
  useSaveBridgeProfile,
  type BridgeClient,
  type BridgeConfigureRequest,
  type BridgeSafesRequest,
  type BridgeConsole,
  type BridgeProfile,
  type BridgeSafes,
  useMixerState,
  useSetBridgeSafes,
  type BridgeSafeKind,
  type BridgeStatus,
  type WingMixerState,
} from "../api/queries.js";
import { macProblem, PROFILE_NAME_MAX } from "../../../shared/device-match.js";
import { StableLabel } from "../components/StableLabel.js";
import { wingColorHex } from "../components/ParamPanel.js";
import { useConfirm, type ConfirmOptions } from "../components/ConfirmDialog.js";
import {
  affectedClients,
  afterProfileDeleted,
  clearSafesTitle,
  consoleState,
  friendlyError,
  portRefusal,
  reasonsBesideMove,
  plural,
  safesText,
  unreachableNote,
  routingProblems,
  routingProblemText,
  shortRouteError,
  SAID_OF_DISCONNECTING,
  LIST_HELP,
  LIST_OPTIONS,
  SCOPE_HELP,
  SCOPE_OPTIONS,
  tableLabel,
  tidyWarning,
  twoTables,
  consoleNotice,
  disconnectQuestion,
  disconnectText,
  droppedApps,
  globalListClients,
  normalizeConsoleNames,
  type ConsoleState,
  type DisconnectingChange,
  type PortField,
} from "./bridge-tables.js";
import type { ChangeAsks, ToldAsk } from "../../../shared/change-asks.js";
import { askServerFirst, confirmation, sendWithShowModeConfirm, showModeQuestion, showModeReasonsOf, showModeReasonsShown } from "./show-mode-confirm.js";

/** The profile the editor opens on: a new one (`isNew`, possibly from a connected app) or an existing one. */
interface Draft {
  profile: BridgeProfile;
  isNew: boolean;
  /** "192.168.20.9" or the model: the app a new profile was started from. */
  from?: string;
  key: number;
}

const SECTIONS: readonly { kind: BridgeSafeKind; list: keyof WingMixerState; title: string; short: string; count: number }[] = [
  { kind: "ch", list: "channels", title: "Channels", short: "Ch", count: 40 },
  { kind: "aux", list: "auxes", title: "Aux", short: "Aux", count: 8 },
  { kind: "bus", list: "buses", title: "Buses", short: "Bus", count: 16 },
  { kind: "main", list: "mains", title: "Mains", short: "Main", count: 4 },
  { kind: "mtx", list: "matrices", title: "Matrices", short: "Mtx", count: 8 },
  { kind: "dca", list: "dcas", title: "DCAs", short: "DCA", count: 16 },
];

const SAFE_HELP: Record<BridgeSafeKind, string> = {
  ch: "the strip and its patched input; its sends stay with their bus",
  aux: "the strip and its patched input; its sends stay with their bus",
  bus: "the bus and every send coming into it",
  main: "the main and every assign coming into it",
  mtx: "the matrix and every send coming into it",
  dca: "the DCA",
};

function time(ms: number): string {
  return new Date(ms).toLocaleTimeString();
}

/** A / B in a coloured pill, with the words for a screen reader; "—" or the refusal mark when there is no console. */
function TableBadge({ id, title, refused }: { id: BridgeConsole | null | undefined; title?: string; refused?: boolean }) {
  if (!id) {
    return (
      <span className={refused ? "table-badge table-badge--refused" : "table-badge table-badge--none"} title={title}>
        <span aria-hidden="true">{refused ? "✕" : "…"}</span>
        <span className="sr-only">{refused ? "Refused: no console serves this app" : "Identifying the device"}</span>
      </span>
    );
  }
  return (
    <span className={`table-badge table-badge--${id.toLowerCase()}`} title={title}>
      <span className="sr-only">Console </span>
      {id}
    </span>
  );
}

type AskConfirm = ReturnType<typeof useConfirm>;

/** A dry run's answer: the bridge as it is on the server now, and what the change would do. */
type ProbedStatus = BridgeStatus & { asks: ChangeAsks };

/**
 * A change of the bridge's, asked about first when the page has a question of its own (`ask`), then sent, with
 * `confirm: true` once the operator said yes to it. When the server answers show mode's 403 all the same, its reasons are shown and the operator
 * asked again, whatever the page asked before: show mode turned on since the config was read, or the
 * settings the change depends on changed after it was confirmed (see sendWithShowModeConfirm). That
 * 403 is a question, not an error, so the mutation is reset and nothing stays on screen after a
 * Cancel. A 403 without show mode's reasons (a token without the right) is an error, shown as one.
 * The page's question is never made of what the page read, which may be out of date (show mode, who is connected):
 * the server is asked first what the change does (`probe`, a dry run: nothing saved, all of it said, show mode on or
 * off). The question made from that answer is shown once, what the server adds in it (null: nothing to ask), and its
 * yes is sent as the confirmation of what the server said, which asks again if the change does more by then.
 */
async function confirmAndSend(
  confirm: AskConfirm,
  opts: {
    ask?: { probe: () => Promise<BridgeStatus & { asks?: ChangeAsks }>; question: (answer: ProbedStatus) => ConfirmOptions | null } | undefined;
    /** The connected apps a change of console moves; absent for a change that moves none (a port, discovery). */
    apps?: number;
    /** Said under show mode's reasons, instead of `apps`. */
    note?: string;
    send: (confirmed: boolean, devices?: number, told?: readonly ToldAsk[]) => Promise<unknown>;
    reset: () => void;
  },
): Promise<boolean> {
  const probed = opts.ask ? await askServerFirst(opts.ask.probe, opts.reset) : undefined;
  if (probed === null) {
    return false;
  }
  const question = probed && opts.ask ? opts.ask.question(probed) : null;
  if (question && !(await confirm(question))) {
    return false;
  }
  const outcome = await sendWithShowModeConfirm({
    confirmed: question !== null,
    devices: probed?.asks.devices,
    told: probed?.asks.told,
    reasons: probed?.asks.reasons,
    send: opts.send,
    reset: opts.reset,
    refusalOf: showModeReasonsOf,
    ask: (refusal) => {
      const { title, intro, reasons, notes } = showModeQuestion(refusal, "Show mode is on. This change acts on the running show:", { apps: opts.apps, note: opts.note });
      return confirm({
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
        confirmLabel: "Confirm and save",
        danger: true,
      });
    },
  });
  return outcome === "saved";
}

/**
 * The page's question `ask` with what the server says of the change beside it (`reasons`, of `asks`): what `ask` says
 * already left out. The names of the connected apps it moves, which `ask` counts, are not something else it does.
 */
function withServerReasons(ask: ConfirmOptions, asks: ChangeAsks, reasons: readonly string[], showMode: boolean): ConfirmOptions {
  const named = (reason: string): boolean => reason.startsWith("connected now and moving: ");
  const names = showModeReasonsShown(reasons.filter(named));
  const shown = showModeReasonsShown(reasons.filter((reason) => !named(reason)));
  return {
    ...ask,
    message: (
      <>
        {ask.message}
        {names.map((line) => (
          <p key={line}>{line}</p>
        ))}
        {asks.showMode && !showMode && <p>Show mode is on.</p>}
        {shown.length > 0 && (
          <>
            <p>What this change also does:</p>
            <ul>
              {shown.map((reason) => (
                <li key={reason}>{reason}</li>
              ))}
            </ul>
          </>
        )}
      </>
    ),
  };
}

/**
 * A bridge setting sent as it is picked, nothing asked up front: show mode's 403, when one comes (a
 * setting discovery announces, a part turned off under connected devices, the strips' mode or the scene
 * lock made stricter, a bridge turned on elsewhere meanwhile), is asked as any other.
 * Every change of the bridge's settings goes through this or confirmAndSend, never a bare mutate():
 * the API's "send it again with confirm: true" would be shown as an error, and nothing saved.
 */
function sendSetting(confirm: AskConfirm, configure: ReturnType<typeof useConfigureBridge>, change: BridgeConfigureRequest): Promise<boolean> {
  return confirmAndSend(confirm, {
    send: (confirmed, devices, told) => configure.mutateAsync({ ...change, ...confirmation(confirmed, devices, told) }),
    reset: configure.reset,
  });
}

/**
 * Turning the bridge or its native apps off, or moving a listener's port, drops the apps on it: the server is asked first who (a refusal,
 * a port taken say, is shown by its field, before any question), then the operator while one is connected, and the
 * yes is for those: should another connect meanwhile, the server asks again, show mode on or off. With none connected the page asks
 * nothing: in show mode the server does, when it has something to say (a port moved), and only then. Resolves
 * whether it was saved.
 */
function sendDisconnecting(confirm: AskConfirm, status: BridgeStatus, showMode: boolean, change: DisconnectingChange, request: BridgeConfigureRequest, configure: ReturnType<typeof useConfigureBridge>): Promise<boolean> {
  return confirmAndSend(confirm, {
    ask: {
      probe: () => configure.mutateAsync({ ...request, dryRun: true }),
      question: (answer) => {
        const dropped = answer.asks.devices ?? droppedApps(change, status.clients);
        const question = disconnectQuestion(change, dropped);
        return question && withServerReasons(
          {
            title: question.title,
            message: (
              <>
                <p>{disconnectText(change, dropped)}</p>
                {showMode && <p>Show mode is on.</p>}
              </>
            ),
            confirmLabel: question.confirmLabel,
            danger: true,
          },
          answer.asks,
          answer.asks.reasons.filter((reason) => !SAID_OF_DISCONNECTING.test(reason)),
          showMode,
        );
      },
    },
    send: (confirmed, devices, told) => configure.mutateAsync({ ...request, ...confirmation(confirmed, devices, told) }),
    reset: configure.reset,
  });
}

/**
 * Tablets and OSC apps connect to the server instead of the console. Strips marked safe here cannot
 * be changed from them (the dashboard and MCP tools are not restricted). Every change is saved in
 * the plugin config, like the Config tab.
 */
export function WingBridgeTab(): JSX.Element {
  const status = useBridgeStatus();
  // The profile being written, shared so a connected app's row can start one.
  const [draft, setDraft] = useState<Draft | null>(null);
  const dirtyRef = useRef(false);
  const counter = useRef(0);
  const confirm = useConfirm();

  /** Opens the editor on something; a half-typed one is not thrown away without asking. */
  async function openDraft(profile: BridgeProfile, isNew: boolean, from?: string): Promise<void> {
    if (draft && dirtyRef.current) {
      const ok = await confirm({
        title: "Discard the profile being edited?",
        message: <p>“{draft.profile.name.trim() || "New profile"}” has changes that are not saved. Opening another profile loses them.</p>,
        confirmLabel: "Discard and open",
        danger: true,
      });
      if (!ok) {
        return;
      }
    }
    dirtyRef.current = false;
    setDraft({ profile, isNew, ...(from ? { from } : {}), key: ++counter.current });
  }

  if (status.isLoading) {
    return <p>Loading bridge...</p>;
  }
  if (status.isError) {
    return <p className="error">{(status.error as Error).message}</p>;
  }
  if (!status.data) {
    return <></>;
  }

  return (
    <div className="bridge-tab">
      <RoutingBanner status={status.data} />
      <BridgeStatusCard status={status.data} />
      <SafeStripsCard status={status.data} />
      <BridgeClientsCard status={status.data} onProfile={(client) => void openDraft(profileFromClient(client, status.data.defaultConsole), true, client.identity.model ?? client.address)} />
      <DeviceProfilesCard
        status={status.data}
        draft={draft}
        openDraft={(profile, isNew) => void openDraft(profile, isNew)}
        closeDraft={() => {
          dirtyRef.current = false;
          setDraft(null);
        }}
        dirtyRef={dirtyRef}
      />
      <RecentBlocksCard status={status.data} />
    </div>
  );
}

/** A profile or the default routed to a console that is unset or not answering (refused, or for OSC apps unanswered). */
function RoutingBanner({ status }: { status: BridgeStatus }) {
  const problems = status.enabled ? routingProblems(status) : [];
  const warnings = status.warnings;
  if (problems.length === 0 && warnings.length === 0) {
    return null;
  }
  return (
    <>
      {problems.length > 0 && (
        <div className="bridge-banner bridge-banner--error" role="alert">
          {problems.map((p) => (
            <p key={p.console}>{routingProblemText(p)}</p>
          ))}
        </div>
      )}
      {warnings.length > 0 && (
        <div className="bridge-banner bridge-banner--notes">
          <p>
            <strong>{warnings.length === 1 ? "Warning" : "Warnings"}</strong>
          </p>
          <ul>
            {warnings.map((w) => (
              <li key={w}>{tidyWarning(w)}</li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}

function BridgeStatusCard({ status }: { status: BridgeStatus }) {
  const configure = useConfigureBridge();
  // The native apps' section's own: held here so that a refusal of either port marks both fields.
  const nativeConfigure = useConfigureBridge();
  const confirm = useConfirm();
  const showMode = useShowMode();
  const [port, setPort] = useState(String(status.osc?.port ?? 2223));
  const listening = status.osc?.listening ?? false;
  const ports = portErrors(status, [configure, nativeConfigure]);
  const oscField = ports.osc;
  const pill = !status.enabled ? "" : listening ? " status-pill--ok" : " status-pill--error";
  const label = !status.enabled ? "Off" : listening ? `Listening for OSC on port ${status.osc?.port}` : "Not listening";

  return (
    <section className="card">
      <div className="mixer-processing-card__header">
        <h2>Bridge</h2>
        <span className={"status-pill" + pill}>
          <span className="status-pill__dot" />
          {label}
        </span>
      </div>
      <p className="card-hint">
        OSC apps (TouchOSC, Companion…) and the console's own apps (WING-Q, Co-Pilot, WING Edit) point at this server
        instead of the console. The console then sees a single connection per protocol, and the strips marked safe
        below cannot be changed from those apps. Safes only hold if the apps cannot reach the console directly: keep
        it on its own network, VLAN or behind a firewall.
      </p>
      <div className="mixer-fade-actions">
        {/* aria-disabled while a change is on its way, not disabled, here and on this tab's other settings: a
            disabled control loses the keyboard's focus to <body>. */}
        <button
          type="button"
          aria-disabled={configure.isPending}
          onClick={() => {
            if (configure.isPending) {
              return;
            }
            const enabled = !status.enabled;
            // Off: the connected apps are dropped, asked first (sendDisconnecting).
            if (!enabled) {
              void sendDisconnecting(confirm, status, showMode, { kind: "off" }, { enabled }, configure);
              return;
            }
            const send = (confirmed: boolean, devices?: number, told?: readonly ToldAsk[]) => configure.mutateAsync({ enabled, ...confirmation(confirmed, devices, told) });
            // Turning it on can move devices (another routing than the one it last ran with): in show mode the
            // server asks, and only its 403 does (nothing is asked up front), so it goes through show mode's question.
            void confirmAndSend(confirm, { note: "The bridge is off, so no app is connected now. The apps that reconnect are served as said above.", send, reset: configure.reset });
          }}
        >
          {status.enabled ? "Turn bridge off" : "Turn bridge on"}
        </button>
        <div className="bridge-port-group">
          <label className="json-schema-form__field">
            <span>OSC port</span>
            <input
              type="number"
              min={1}
              max={65535}
              value={port}
              aria-invalid={oscField.invalid ? true : undefined}
              aria-describedby={oscField.describedBy}
              onChange={(event) => {
                setPort(event.target.value);
                ports.clear();
              }}
            />
          </label>
          {/* aria-disabled, not disabled: it keeps the focus once its question is answered (busy, then
              nothing left to apply), instead of dropping it on <body>. */}
          <button
            type="button"
            aria-disabled={configure.isPending || parsePort(port) === undefined || parsePort(port) === status.osc?.port}
            onClick={() => {
              const oscPort = parsePort(port);
              if (configure.isPending || oscPort === undefined || oscPort === status.osc?.port) {
                return;
              }
              // Only a listening bridge has apps to drop.
              if (!status.enabled) {
                void sendSetting(confirm, configure, { oscPort });
              } else {
                void sendDisconnecting(confirm, status, showMode, { kind: "oscPort", from: status.osc?.port ?? 2223, to: oscPort }, { oscPort }, configure);
              }
            }}
          >
            Apply port
          </button>
        </div>
        <label className="json-schema-form__field json-schema-form__field--checkbox">
          <input
            type="checkbox"
            checked={status.protectGlobal}
            aria-disabled={configure.isPending}
            onChange={(event) => void (configure.isPending || sendSetting(confirm, configure, { protectGlobal: event.target.checked }))}
          />
          <span>Also lock scene recall and console config while anything is safe</span>
        </label>
      </div>
      <PortMessage id="bridge-osc-port-error" error={oscField} />
      {configure.isError && !portRefusal(configure.error, configure.variables) && <p className="error">{friendlyError(configure.error)}</p>}
      {/* Another failure (console B's meters); an older server's listener failures too (no listenErrors). */}
      {status.lastError && <p className="error">{friendlyError(status.lastError)}</p>}
      {status.osc && status.enabled && (
        <dl className="kv-list">
          <dt>Interface</dt>
          <dd>{status.bindAddress || "every interface"}</dd>
          <dt>Traffic</dt>
          <dd>
            {status.osc.messagesIn} in · {status.osc.forwarded} forwarded · {status.osc.pushesSent} pushed · {status.osc.blocked} blocked
          </dd>
        </dl>
      )}
      <NativeAppsSection status={status} configure={nativeConfigure} portError={ports.native} clearPortErrors={ports.clear} />
      <TablesSection status={status} />
    </section>
  );
}

/** What a port field shows: the words said by it, whether it is marked invalid, and what describes it. */
interface PortFieldError {
  said: string | null;
  /** `said` answers the port just applied, rather than its listener failing on the one saved. */
  refused: boolean;
  invalid: boolean;
  describedBy: string | undefined;
}

/**
 * Each port field's error: a refusal of the port typed there (said by it), a refusal of the other
 * port that names this one (marked, described by the other's words), or its listener failing on the
 * port saved. `clear` drops the refusals (a port edited: what was refused is no longer what is typed).
 */
function portErrors(
  status: BridgeStatus,
  mutations: readonly ReturnType<typeof useConfigureBridge>[],
): Record<PortField, PortFieldError> & { clear: () => void } {
  const refusals = mutations.flatMap((m) => {
    const refusal = m.isError ? portRefusal(m.error, m.variables, { osc: status.osc?.port, native: status.native.port }) : null;
    return refusal ? [refusal] : [];
  });
  const field = (name: PortField): PortFieldError => {
    const refusal = refusals.find((r) => r.typed === name)?.text;
    const said = refusal ?? status.listenErrors?.[name] ?? null;
    const other = refusals.find((r) => r.fields.has(name));
    const describedBy = said !== null ? `bridge-${name}-port-error` : other ? `bridge-${other.typed}-port-error` : undefined;
    return { said, refused: refusal !== undefined, invalid: describedBy !== undefined, describedBy };
  };
  return {
    osc: field("osc"),
    native: field("native"),
    clear: () => {
      for (const m of mutations) {
        if (m.isError && portRefusal(m.error, m.variables)) {
          m.reset();
        }
      }
    },
  };
}

/** What a port field says, under its card's settings: a refusal, on a phone below the screen's edge, comes into view. */
function PortMessage({ id, error: { said, refused } }: { id: string; error: PortFieldError }) {
  const ref = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (refused) {
      ref.current?.scrollIntoView?.({ block: "nearest" });
    }
  }, [refused, said]);
  return said === null ? null : (
    <p id={id} ref={ref} className="error" role="alert">
      {said}
    </p>
  );
}

/** A port typed in a field, or undefined when it is not one (empty, 0, a fraction, over 65535). */
export function parsePort(text: string): number | undefined {
  if (!/^\s*\d+\s*$/.test(text)) {
    return undefined;
  }
  const port = Number(text);
  return port >= 1 && port <= 65535 ? port : undefined;
}

/**
 * Two consoles: which one serves devices no profile matches, and each console's side of the bridge.
 * One bridge is advertised either way; each device sees one console at a time.
 */
function TablesSection({ status }: { status: BridgeStatus }) {
  const configure = useConfigureBridge();
  const confirm = useConfirm();
  const showMode = useShowMode();
  // The picked console waits here until "Apply": a stray tap or arrow key never moves devices.
  const [choice, setChoice] = useState<BridgeConsole | null>(null);
  const selectRef = useRef<HTMLSelectElement>(null);
  const consoles = status.consoles;
  if (!status.enabled) {
    return (
      <>
        <h3 className="subheading">Consoles</h3>
        <p className="card-hint">Console routing (A or B per device) applies once the bridge is on.</p>
      </>
    );
  }
  const shown = twoTables(status);
  const current = status.defaultConsole;
  const value = choice ?? current;
  const dirty = value !== current;
  const apps = affectedClients(status.clients, { noProfile: true });
  // The draft was B, then B lost its address: the choice cannot be applied.
  const choiceUnset = value === "B" && !consoles.B.configured;

  async function apply() {
    /** With the server's count (`answer`): the page's own is seconds old. */
    const question = (answer: ProbedStatus): ConfirmOptions => {
      const going = answer.asks.moving?.[value] ?? 0;
      const down = unreachableNote(answer, value, going);
      const own: ConfirmOptions = {
        title: `Serve unmatched devices from Console ${value}?`,
        message: (
          <>
            <p>
              {going === 0 ? (
                "No connected app is affected now."
              ) : (
                <>
                  <strong>{plural(going, "connected app")}</strong> will reconnect to {tableLabel(answer, value)}.
                </>
              )}
            </p>
            <p>
              Devices no profile matches, now and later, are served by Console {value}; they see that console only, and the global
              safes apply.{showMode ? " Show mode is on." : ""}
            </p>
            {down && <p className="error">{down}</p>}
          </>
        ),
        confirmLabel: "Apply",
        danger: true,
      };
      // The apps are named when they are not as many as the page counted.
      return withServerReasons(own, answer.asks, reasonsBesideMove(answer.asks.reasons, going !== apps), showMode);
    };
    const ok = await confirmAndSend(confirm, {
      ask: { probe: () => configure.mutateAsync({ defaultConsole: value, dryRun: true }), question },
      apps,
      send: (confirmed, devices, told) => configure.mutateAsync({ defaultConsole: value, ...confirmation(confirmed, devices, told) }),
      reset: configure.reset,
    });
    if (ok) {
      setChoice(null);
      // The Apply button is gone: the select it sat beside takes the focus.
      requestAnimationFrame(() => selectRef.current?.focus());
    }
  }

  return (
    <div className="bridge-consoles">
      <h3 className="subheading">Consoles</h3>
      <p className="card-hint">
        With a second console set in the Sync tab (sync may stay off), each device can be served by Console A (this
        server's console) or Console B, per profile. A device sees one console at a time, and never the other one: if
        its console has no address, it is refused; if that console does not answer, a native app (WING-Q) cannot
        connect and an app on OSC is let in but gets no answer, until it does.
      </p>
      <div className="mixer-fade-actions">
        <label className="json-schema-form__field bridge-select">
          <span>Devices no profile matches</span>
          <select
            ref={selectRef}
            value={value}
            aria-disabled={configure.isPending}
            aria-describedby={configure.isError ? "bridge-default-error" : choiceUnset ? "bridge-default-unset" : undefined}
            onChange={(e) => {
              if (configure.isPending) {
                return;
              }
              configure.reset();
              const next = e.target.value as BridgeConsole;
              setChoice(next === current ? null : next);
            }}
          >
            <option value="A">{tableLabel(status, "A")}</option>
            <option value="B" disabled={!consoles.B.configured}>
              {tableLabel(status, "B")}
            </option>
          </select>
        </label>
        {dirty && (
          <>
            {/* This card's mutation is only ever Apply's, so its pending state is Apply's own. */}
            <button
              type="button"
              className="button--primary"
              data-pending={configure.isPending || undefined}
              aria-disabled={configure.isPending || choiceUnset}
              onClick={() => void (configure.isPending || choiceUnset || apply())}
            >
              <StableLabel shown={configure.isPending ? "Applying…" : "Apply"} labels={["Apply", "Applying…"]} />
            </button>
            <button
              type="button"
              aria-disabled={configure.isPending}
              onClick={() => {
                if (configure.isPending) {
                  return;
                }
                configure.reset();
                setChoice(null);
                // This button goes with the choice: the select takes the focus.
                selectRef.current?.focus();
              }}
            >
              Cancel
            </button>
          </>
        )}
      </div>
      {dirty && choiceUnset && (
        <p id="bridge-default-unset" className="error">
          Console B has no address any more, so it cannot be applied. Set it in the Sync tab, or cancel.
        </p>
      )}
      {configure.isError && (
        <p id="bridge-default-error" role="alert" className="error">
          {friendlyError(configure.error)}
        </p>
      )}
      {shown && (
        <div className="table-scroll bridge-tables-wrap">
          <table className="plugin-table bridge-tables" role="table">
            <thead role="rowgroup">
              <tr role="row">
                <th role="columnheader">Console</th>
                <th role="columnheader">Address</th>
                <th role="columnheader">Status</th>
                <th role="columnheader">Apps</th>
                <th role="columnheader">Safes</th>
              </tr>
            </thead>
            <tbody role="rowgroup">
              {(["A", "B"] as const).map((id) => {
                const side = consoles[id];
                const state = consoleState(status, id);
                const notice = consoleNotice(status, id);
                return (
                  <tr key={id} role="row">
                    <td role="cell">
                      <TableBadge id={id} />
                      {side.isDefault && (
                        <>
                          {" "}
                          <small className="bridge-tables__default">default</small>
                        </>
                      )}
                    </td>
                    <td role="cell" className="bridge-tables__host" data-label="Address">{side.configured ? side.host : "—"}</td>
                    <td role="cell" className="bridge-tables__status" data-label="Status">
                      <span className={`console-state console-state--${state.kind}`}>{state.text}</span>
                      {/* Each piece an inline-block; the "·" ends the piece before it (CSS), so a wrapped line never starts with one. */}
                      {statusExtras(state, side.oscLastAnswerAt).map((extra) => (
                        <Fragment key={extra.text}>
                          {" "}
                          <small className={extra.error ? "console-state__extra error" : "console-state__extra"}>{extra.text}</small>
                        </Fragment>
                      ))}
                      {notice && (
                        <small className="console-notice">
                          {time(notice.at)} · {notice.message}
                        </small>
                      )}
                    </td>
                    <td role="cell" data-label="Apps">{side.clients}</td>
                    <td role="cell" data-label="Safes">{safesText(side)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/** The small pieces after a console's state, in order: its detail, the other fault, the last OSC answer, a past failure. */
function statusExtras(state: ConsoleState, oscLastAnswerAt: number | null): { text: string; error: boolean }[] {
  const extras: { text: string; error: boolean }[] = [];
  if (state.detail) {
    extras.push({ text: state.detail, error: state.kind === "unreachable" });
  }
  if (state.also) {
    extras.push({ text: state.also, error: true });
  }
  if ((state.kind === "unreachable" || state.also) && oscLastAnswerAt !== null) {
    extras.push({ text: `last OSC answer ${time(oscLastAnswerAt)}`, error: false });
  }
  if (state.note) {
    extras.push({ text: state.note, error: false });
  }
  return extras;
}

const MAP_STATE_TEXT: Record<string, string> = {
  idle: "not needed yet",
  walking: "mapping the safe strips… native writes wait until it is done",
  ready: "ready",
  error: "failed — native writes stay blocked while anything is safe",
};

/** WING-Q / Co-Pilot / WING Edit: one console connection for all of them, and WING? discovery. */
function NativeAppsSection({
  status,
  configure,
  portError,
  clearPortErrors,
}: {
  status: BridgeStatus;
  configure: ReturnType<typeof useConfigureBridge>;
  portError: PortFieldError;
  clearPortErrors: () => void;
}) {
  const confirm = useConfirm();
  const showMode = useShowMode();
  const proxy = status.native.proxy;
  const responder = status.discovery.responder;
  // The field shows the configured port (also while native apps are off) until it is edited; an edit
  // is kept across status refreshes, and dropped once applied.
  const [editedPort, setEditedPort] = useState<string | null>(null);
  const port = editedPort ?? String(status.native.port);
  const [name, setName] = useState(status.discovery.name);
  const defaultName = responder?.identity ? `${responder.identity.name}-BR` : "WING-BRIDGE";

  return (
    <>
      <h3 className="subheading">Native apps (WING-Q, Co-Pilot, WING Edit)</h3>
      <p className="card-hint">
        WING-Q (WebSocket) and WING Edit (raw) both work through it. All native apps share one connection to the
        console; their meters come from the server's own meter stream.
      </p>
      <div className="mixer-fade-actions">
        <label className="json-schema-form__field json-schema-form__field--checkbox">
          <input
            type="checkbox"
            checked={status.native.enabled}
            aria-disabled={configure.isPending}
            onChange={(event) => {
              if (configure.isPending) {
                return;
              }
              // Turned off with tablets connected, it asks as the port does; back on at another port than they last
              // used, show mode asks (the server's reasons, then confirm: true), as for any routing change.
              const native = event.target.checked;
              if (native || !status.enabled) {
                void sendSetting(confirm, configure, { native });
              } else {
                void sendDisconnecting(confirm, status, showMode, { kind: "nativeOff" }, { native }, configure);
              }
            }}
          />
          <span>Serve native apps</span>
        </label>
        <label className="json-schema-form__field json-schema-form__field--checkbox">
          <input
            type="checkbox"
            checked={status.discovery.enabled}
            disabled={!status.native.enabled}
            aria-disabled={configure.isPending}
            onChange={(event) => {
              if (configure.isPending) {
                return;
              }
              // Turned off with tablets connected, or back on after console A's discovery port moved, show mode asks too.
              const discovery = event.target.checked;
              void sendSetting(confirm, configure, { discovery });
            }}
          />
          <span>Answer discovery (apps list the bridge)</span>
        </label>
        <div className="bridge-port-group">
          <label className="json-schema-form__field">
            <span>Native port</span>
            <input
              type="number"
              min={1}
              max={65535}
              value={port}
              aria-invalid={portError.invalid ? true : undefined}
              aria-describedby={portError.describedBy}
              onChange={(event) => {
                setEditedPort(event.target.value);
                clearPortErrors();
              }}
            />
          </label>
          {/* aria-disabled: keeps the focus once confirmed (see the OSC port's). */}
          <button
            type="button"
            aria-disabled={configure.isPending || parsePort(port) === undefined || parsePort(port) === status.native.port}
            onClick={() => {
              const nativePort = parsePort(port);
              if (configure.isPending || nativePort === undefined || nativePort === status.native.port) {
                return;
              }
              if (!status.enabled || !status.native.enabled) {
                void sendSetting(confirm, configure, { nativePort }).then((saved) => saved && setEditedPort(null));
                return;
              }
              void sendDisconnecting(confirm, status, showMode, { kind: "nativePort", from: status.native.port, to: nativePort }, { nativePort }, configure).then((saved) => {
                if (saved) {
                  setEditedPort(null);
                }
              });
            }}
          >
            Apply port
          </button>
        </div>
        <div className="bridge-port-group">
          <label className="json-schema-form__field">
            <span>Discovery name</span>
            <input value={name} maxLength={16} placeholder={defaultName} onChange={(event) => setName(event.target.value)} />
          </label>
          <button
            type="button"
            aria-disabled={configure.isPending || name.trim() === status.discovery.name}
            onClick={() => {
              if (!configure.isPending && name.trim() !== status.discovery.name) {
                void sendSetting(confirm, configure, { name: name.trim() });
              }
            }}
            title="The name apps list the bridge under. Empty: the console's name followed by -BR."
          >
            Apply name
          </button>
        </div>
      </div>
      <PortMessage id="bridge-native-port-error" error={portError} />
      {status.listenErrors?.discovery && (
        <p className="error" role="alert">
          {status.listenErrors.discovery}
        </p>
      )}
      {configure.isError && !portRefusal(configure.error, configure.variables) && <p className="error">{friendlyError(configure.error)}</p>}
      {status.enabled && status.native.enabled && (
        <dl className="kv-list">
          <dt>Listener</dt>
          <dd>{proxy?.listening ? `TCP ${proxy.listenPort}` : "not listening"}</dd>
          <dt>{twoTables(status) ? "Console A link" : "Console link"}</dt>
          <dd>{proxy?.upstream ?? "disconnected"} (one connection for every native app)</dd>
          <dt>Node map</dt>
          <dd>
            {MAP_STATE_TEXT[proxy?.map.state ?? "idle"]}
            {proxy && proxy.map.nodes > 0 ? ` · ${proxy.map.nodes} nodes` : ""}
            {proxy?.map.lastError ? ` · ${proxy.map.lastError}` : ""}
          </dd>
          <dt>Meters</dt>
          <dd>
            {status.native.meters.streaming}/{status.native.meters.tablets} apps streaming · {status.native.meters.extraGroups} extra groups
          </dd>
          {status.discovery.enabled && (
            <>
              <dt>Discovery</dt>
              <dd>
                {responder?.advertised
                  ? `answering as “${responder.advertised.name}” (serial ${responder.advertised.serial}) · ${responder.queries} queries`
                  : (responder?.lastError ?? "waiting for the console's identity")}
              </dd>
            </>
          )}
          {proxy?.lastError && (
            <>
              <dt>Last error</dt>
              <dd className="error">{proxy.lastError}</dd>
            </>
          )}
        </dl>
      )}
    </>
  );
}

/** The arrows, Home and End in a toolbar of buttons: the focus moves, going round at the ends. */
function moveInToolbar(event: KeyboardEvent<HTMLDivElement>): void {
  const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button")];
  const at = buttons.indexOf(event.target as HTMLButtonElement);
  const next =
    event.key === "ArrowRight" || event.key === "ArrowDown" ? (at + 1) % buttons.length
    : event.key === "ArrowLeft" || event.key === "ArrowUp" ? (at - 1 + buttons.length) % buttons.length
    : event.key === "Home" ? 0
    : event.key === "End" ? buttons.length - 1
    : -1;
  if (at < 0 || next < 0 || event.altKey || event.ctrlKey || event.metaKey) {
    return;
  }
  event.preventDefault();
  buttons[next]?.focus();
}

/**
 * Every strip as a chip, with its name and colour from the console, grouped by kind; a click toggles
 * it. Shared by the global list and the profile editor. Each kind is one Tab stop (a toolbar): the
 * arrows, Home and End move between its strips, so that the keyboard crosses the grid in a few presses
 * rather than one per strip.
 */
function StripGrid({
  isOn,
  onToggle,
  onSetKind,
  describe,
  locks,
}: {
  isOn: (kind: BridgeSafeKind, index: number) => boolean;
  onToggle: (kind: BridgeSafeKind, index: number) => void;
  /** Sets a whole kind at once (`indexes` of it on, [] for none): "All" and "None" by each title. Absent: not offered. */
  onSetKind?: (kind: BridgeSafeKind, indexes: number[]) => void;
  /** Tooltip text for a chip that is on. */
  describe: (kind: BridgeSafeKind) => string;
  /** A chip that is on protects its strip (safes), rather than allowing it (an allow list): it shows a lock. */
  locks: boolean;
}) {
  const mixer = useMixerState();
  // The strip of each kind Tab goes to: the last one focused, the first until then.
  const [tabStop, setTabStop] = useState<Partial<Record<BridgeSafeKind, number>>>({});
  return (
    <>
      {SECTIONS.map(({ kind, list, title, short, count }) => {
        const strips: { index: number; name: string; col?: number }[] =
          (mixer.data?.[list] as { index: number; name: string; col?: number }[] | undefined) ??
          Array.from({ length: count }, (_, i) => ({ index: i + 1, name: "" }));
        const stop = strips.some((strip) => strip.index === tabStop[kind]) ? tabStop[kind] : strips[0]?.index;
        const onCount = strips.filter((strip) => isOn(kind, strip.index)).length;
        return (
          <div key={kind}>
            <div className="safe-chips__head">
              <h3 className="subheading safe-chips__title" title={`A safe ${title.toLowerCase()} entry locks ${SAFE_HELP[kind]}.`}>
                {title}
              </h3>
              {onSetKind && (
                <>
                  <button
                    type="button"
                    className="link-button"
                    aria-label={`Pick all ${title}`}
                    aria-disabled={onCount === strips.length}
                    onClick={() => {
                      if (onCount < strips.length) {
                        onSetKind(kind, strips.map((strip) => strip.index));
                      }
                    }}
                  >
                    All
                  </button>
                  <button type="button" className="link-button" aria-label={`Pick none of ${title}`} aria-disabled={onCount === 0} onClick={() => onCount > 0 && onSetKind(kind, [])}>
                    None
                  </button>
                </>
              )}
            </div>
            <div className="safe-chips" role="toolbar" aria-label={title} onKeyDown={moveInToolbar}>
              {strips.map((strip) => {
                const on = isOn(kind, strip.index);
                const hex = strip.col !== undefined ? wingColorHex(strip.col) : undefined;
                return (
                  <button
                    key={strip.index}
                    type="button"
                    className={on ? (locks ? "safe-chip safe-chip--on safe-chip--locked" : "safe-chip safe-chip--on") : "safe-chip"}
                    style={hex ? { borderLeftColor: hex } : undefined}
                    tabIndex={strip.index === stop ? 0 : -1}
                    onFocus={() => setTabStop((prev) => (prev[kind] === strip.index ? prev : { ...prev, [kind]: strip.index }))}
                    aria-pressed={on}
                    title={`${short} ${strip.index}${on ? ` — ${describe(kind)}` : ""}`}
                    onClick={() => onToggle(kind, strip.index)}
                  >
                    {strip.name || `${short} ${strip.index}`}
                  </button>
                );
              })}
            </div>
          </div>
        );
      })}
    </>
  );
}

function SafeStripsCard({ status }: { status: BridgeStatus }) {
  const setSafes = useSetBridgeSafes();
  const confirm = useConfirm();
  const showMode = useShowMode();
  const send = (change: BridgeSafesRequest) => (confirmed: boolean, _devices?: number, told?: readonly ToldAsk[]) =>
    setSafes.mutateAsync({ ...change, ...confirmation(confirmed, undefined, told) });
  // Shown at once; the server's answer then replaces it.
  const [pending, setPending] = useState<Map<string, boolean>>(new Map());

  const isSafe = (kind: BridgeSafeKind, index: number) => pending.get(`${kind}:${index}`) ?? status.safes[kind].includes(index);

  function flip(kind: BridgeSafeKind, index: number) {
    const key = `${kind}:${index}`;
    const on = !isSafe(kind, index);
    setPending((prev) => new Map(prev).set(key, on));
    // The last of the only writable strips unmarked makes everything read-only: show mode asks.
    void confirmAndSend(confirm, { send: send({ mode: on ? "add" : "remove", [kind]: [index] }), reset: setSafes.reset }).finally(() =>
      setPending((prev) => {
        const next = new Map(prev);
        next.delete(key);
        return next;
      }),
    );
  }

  const configure = useConfigureBridge();
  const whitelist = status.safesMode === "whitelist";
  const nothingToClear = status.safeCount === 0 || setSafes.isPending;
  const stateText =
    status.safesState === "resolving"
      ? "Reading the safe channels' input patch, retrying until the console answers… every input is locked until then."
      : whitelist
        ? `${status.safeCount} allowed`
        : `${status.safeCount} safe`;

  return (
    <section className="card">
      <div className="mixer-processing-card__header">
        <h2>{whitelist ? "Allowed strips" : "Safe strips"}</h2>
        <span className="card-hint">{stateText}</span>
        <button
          type="button"
          aria-disabled={nothingToClear}
          onClick={() => {
            if (nothingToClear) {
              return;
            }
            const question = (now: ProbedStatus): ConfirmOptions => {
              const apps = globalListClients(now.clients, now.profiles);
              const allowed = now.safesMode === "whitelist";
              return withServerReasons(
                {
                  title: clearSafesTitle(now.safeCount, allowed),
                  message: (
                    <>
                      <p>
                        {allowed
                          ? "With no strip allowed, bridged apps can change nothing until you mark strips again."
                          : "Bridged apps can then change every strip, including the ones protected now."}
                      </p>
                      {(showMode || now.asks.showMode) && (
                        <p>
                          Show mode is on. {apps === 0 ? "No connected app is affected now." : `${plural(apps, "connected app")} ${apps === 1 ? "is" : "are"} affected, at once.`}
                        </p>
                      )}
                    </>
                  ),
                  confirmLabel: "Clear all",
                  danger: true,
                },
                now.asks,
                // Said above, whoever is connected.
                now.asks.reasons.filter((reason) => !reason.startsWith("no strip will be marked any more, ")),
                true,
              );
            };
            void confirmAndSend(confirm, {
              ask: { probe: () => setSafes.mutateAsync({ mode: "replace", dryRun: true }), question },
              send: send({ mode: "replace" }),
              reset: setSafes.reset,
            });
          }}
        >
          Clear all
        </button>
      </div>
      <div className="bridge-list-choices">
        <label className="json-schema-form__field">
          <span>The strips marked here are</span>
          <select
            value={status.safesMode}
            aria-describedby="bridge-list-help"
            aria-disabled={configure.isPending}
            onChange={(e) => void (configure.isPending || sendSetting(confirm, configure, { safesMode: e.target.value as BridgeStatus["safesMode"] }))}
          >
            <option value="blacklist">{LIST_OPTIONS.blacklist}</option>
            <option value="whitelist">{LIST_OPTIONS.whitelist}</option>
          </select>
        </label>
        <p className="card-hint" id="bridge-list-help">
          {LIST_HELP[status.safesMode]}
        </p>
        {whitelist && (
          <label className="json-schema-form__field">
            <span>On them</span>
            <select
              value={status.safesScope}
              aria-describedby="bridge-scope-help"
              aria-disabled={configure.isPending}
              onChange={(e) => void (configure.isPending || sendSetting(confirm, configure, { safesScope: e.target.value as BridgeStatus["safesScope"] }))}
            >
              <option value="mix">{SCOPE_OPTIONS.mix}</option>
              <option value="full">{SCOPE_OPTIONS.full}</option>
            </select>
          </label>
        )}
        {whitelist && (
          <p className="card-hint" id="bridge-scope-help">
            {SCOPE_HELP[status.safesScope]}
          </p>
        )}
      </div>
      <p className="card-hint">
        Applies to devices no profile below matches{whitelist ? ", and to profiles that apply the global list." : ", and to profiles that apply the global safes."}
      </p>
      <StripGrid isOn={isSafe} onToggle={flip} locks={!whitelist} describe={(kind) => (whitelist ? "writable" : `safe: ${SAFE_HELP[kind]}`)} />
      {setSafes.isError && <p className="error">{friendlyError(setSafes.error)}</p>}
    </section>
  );
}

function emptySafes(): BridgeSafes {
  return { ch: [], aux: [], bus: [], main: [], mtx: [], dca: [] };
}

function slug(text: string): string {
  return (
    text
      .toLowerCase()
      .normalize("NFD")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32) || "device"
  );
}

/**
 * A new profile's rights: the global safes and nothing more, until strips are picked. It used to open on
 * "Only these strips" with none, which no Save takes.
 */
const NEW_PROFILE_RIGHTS = { mode: "safes", scope: "mix", applyGlobal: true, allow: emptySafes(), safes: emptySafes() } as const satisfies Partial<BridgeProfile>;

/** A slug from the name that no existing profile has. */
function uniqueId(name: string, existing: readonly BridgeProfile[]): string {
  let id = slug(name);
  for (let n = 2; existing.some((p) => p.id === id); n++) {
    id = `${slug(name)}-${n}`;
  }
  return id;
}

/** A new profile matching a connected app: its MAC when known (stable), else its IP, plus its model. */
function profileFromClient(client: BridgeClient, defaultConsole: BridgeConsole): BridgeProfile {
  const name = client.identity.model ?? client.address;
  const match = client.identity.mac ? { mac: client.identity.mac } : { ip: client.address };
  return {
    id: "", // computed when saved
    name,
    match: { ...match, ...(client.identity.model ? { model: client.identity.model } : {}) },
    ...NEW_PROFILE_RIGHTS,
    // Kept on the table it is on now: a profile is a change of rights, not of console.
    // A client being identified or refused has no console (null): the default table, as it would get.
    console: client.console ?? defaultConsole,
  };
}

function listText(safes: BridgeSafes): string {
  return SECTIONS.filter(({ kind }) => safes[kind].length > 0)
    .map(({ kind, short }) => `${short} ${safes[kind].join(", ")}`)
    .join(" · ");
}

function rightsText(profile: BridgeProfile): string {
  if (profile.mode === "safes") {
    return `extra safes: ${listText(profile.safes) || "none"}`;
  }
  const reach = profile.scope === "mix" ? "mix: the bus itself, levels/pan of its sends" : "everything";
  return `only ${listText(profile.allow) || "nothing"} — ${reach}${profile.applyGlobal ? "" : " (global safes ignored)"}`;
}

function matchText(match: BridgeProfile["match"]): string {
  const parts = [match.mac && `MAC ${match.mac}`, match.ip && `IP ${match.ip}`, match.model && `model ${match.model}`].filter(Boolean);
  return parts.length ? parts.join(" + ") : "any device (default)";
}

function BridgeClientsCard({ status, onProfile }: { status: BridgeStatus; onProfile: (client: BridgeClient) => void }) {
  const shown = twoTables(status);
  const profileName = (id: string | null | undefined) => (id === undefined ? "identifying…" : id === null ? "global safes" : (status.profiles.find((p) => p.id === id)?.name ?? id));
  return (
    <section className="card">
      <h2>Connected apps</h2>
      {status.clients.length === 0 ? (
        <p className="card-hint">No app has talked to the bridge recently.</p>
      ) : (
        <div className="table-scroll">
          <table className="plugin-table bridge-clients">
            <thead>
              <tr>
                <th>App</th>
                <th>Console</th>
                <th>Device</th>
                <th>Rights</th>
                <th>Writes</th>
                <th>Blocked</th>
                <th>Last seen</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {status.clients.map((client) => {
                const refused = client.console === null && !!client.routeError;
                const side = client.console ? status.consoles[client.console] : undefined;
                return (
                  <Fragment key={`${client.address}:${client.port}`}>
                    <tr className={refused ? "client-row client-row--refused" : "client-row"}>
                      <td className="client-app-cell">
                        {client.address}:{client.port} <small>{client.transport.toUpperCase()}</small>
                      </td>
                      <td className="client-table-cell">
                        <TableBadge
                          id={client.console}
                          refused={refused}
                          title={client.console ? tableLabel(status, client.console) : (client.routeError ?? "identifying…")}
                        />
                        {shown && side?.configured && (
                          <small className="client-table-cell__host" title={side.host}>
                            {side.host}
                          </small>
                        )}
                      </td>
                      <td>
                        {client.identity.model ?? "—"}
                        {client.identity.mac && <small> {client.identity.mac}</small>}
                      </td>
                      <td>{refused ? <span className="client-rights--refused">refused</span> : profileName(client.identity.profile)}</td>
                      <td>{client.writesForwarded}</td>
                      <td>{client.writesBlocked}</td>
                      <td className="client-nowrap">{new Date(client.lastSeenAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</td>
                      <td className="client-nowrap">
                        {!client.identity.profile && (
                          <button type="button" onClick={() => onProfile(client)} title="Give this device its own rights">
                            Profile…
                          </button>
                        )}
                      </td>
                    </tr>
                    {refused && client.routeError && (
                      <tr className="client-row__reason">
                        <td colSpan={8} className="error" title={client.routeError}>
                          {shortRouteError(client.routeError, client.routeRefusal)}
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

/** Per-device rights: who may change what, recognised by MAC, IP and/or model. */
function DeviceProfilesCard({
  status,
  draft,
  openDraft,
  closeDraft,
  dirtyRef,
}: {
  status: BridgeStatus;
  draft: Draft | null;
  openDraft: (profile: BridgeProfile, isNew: boolean) => void;
  closeDraft: () => void;
  dirtyRef: { current: boolean };
}) {
  const cardRef = useRef<HTMLElement>(null);
  const newRef = useRef<HTMLButtonElement>(null);
  /**
   * The profile whose row takes the focus once the editor is closed (saved, or cancelled: its Edit
   * button), "" for "New profile": the editor's buttons are gone, the focus must not fall to the page.
   * A row saved new may only be listed once the status is read again: "New profile" holds the focus
   * meanwhile (`held`), and gives up the row as soon as the operator is somewhere else (a new profile's
   * name being typed): the row appearing must not take the focus from there.
   */
  const focusAfterEditor = useRef<{ id: string; held: boolean } | null>(null);
  useEffect(() => {
    const wanted = focusAfterEditor.current;
    if (wanted === null) {
      return;
    }
    const active = document.activeElement;
    const nowhere = !active || active === document.body || !active.isConnected;
    if (wanted.held ? active !== newRef.current : !nowhere) {
      focusAfterEditor.current = null;
      return;
    }
    const edit = wanted.id === "" ? null : cardRef.current?.querySelector<HTMLButtonElement>(`[data-profile-edit="${CSS.escape(wanted.id)}"]`);
    (edit ?? newRef.current)?.focus();
    focusAfterEditor.current = edit || wanted.id === "" ? null : { id: wanted.id, held: true };
  });
  function editorDone(profileId: string): void {
    focusAfterEditor.current = { id: profileId, held: false };
    closeDraft();
  }
  const remove = useDeleteBridgeProfile();
  const confirm = useConfirm();
  const showMode = useShowMode();
  const tables = twoTables(status);

  /** One question: what goes, how many connected apps move, and (from the server) why show mode cares. */
  async function removeProfile(profile: BridgeProfile) {
    const index = status.profiles.findIndex((p) => p.id === profile.id);
    /** Of the bridge as it is on the server now (`answer`): who has the profile, and how many of them change console. */
    const question = (now: ProbedStatus): ConfirmOptions => {
      const apps = affectedClients(now.clients, { profileId: profile.id });
      const from = now.profiles.find((p) => p.id === profile.id)?.console ?? profile.console;
      const after = afterProfileDeleted(now, profile.id);
      const to = after.console;
      const moves = to !== from;
      const { moving } = now.asks;
      const going = moving ? moving.A + moving.B : 0;
      const where = to === null ? "change console" : `move to ${tableLabel(now, to)}`;
      const own: ConfirmOptions = {
        title: `Delete the profile “${profile.name}”?`,
        message: (
          <>
            <p>
              {apps === 0 && going === 0 ? (
                `No connected app uses it now. The devices it recognises fall back to ${after.rights}.`
              ) : going > 0 && going < apps ? (
                <>
                  <strong>{plural(apps, "connected app")}</strong> will fall back to {after.rights}: {going} will {where}, the others stay on Console {from}.
                </>
              ) : (
                <>
                  <strong>{plural(Math.max(apps, going), "connected app")}</strong> will {going === 0 ? `stay on Console ${from}` : where} and fall back to {after.rights}.
                </>
              )}
            </p>
            {moves && (
              <p>
                Devices matching it go from Console {from} to {to === null ? "another profile's console or the default one" : `Console ${to}${after.rights === "the global safes" ? " (the default)" : ""}`}.
                {showMode ? " Show mode is on." : ""}
              </p>
            )}
            <p>This cannot be undone.</p>
          </>
        ),
        confirmLabel: "Delete",
        danger: true,
      };
      // The apps that move are named when others than those of the profile the page showed do.
      const named = going > 0 && going !== affectedClients(status.clients, { profileId: profile.id });
      return withServerReasons(own, now.asks, reasonsBesideMove(now.asks.reasons, named), showMode);
    };
    const deleted = await confirmAndSend(confirm, {
      ask: { probe: () => remove.mutateAsync({ id: profile.id, dryRun: true }), question },
      send: (confirmed, devices, told) => remove.mutateAsync({ id: profile.id, ...confirmation(confirmed, devices, told) }),
      reset: remove.reset,
    });
    if (deleted) {
      // The row is gone: focus goes to the next row's Edit, else to "New profile".
      setTimeout(() => {
        const edits = cardRef.current?.querySelectorAll<HTMLButtonElement>("button[data-profile-edit]");
        (edits?.[index] ?? edits?.[edits.length - 1] ?? newRef.current)?.focus();
      }, 60);
    }
  }

  return (
    <section className="card" ref={cardRef}>
      <div className="mixer-processing-card__header">
        <h2>Device profiles</h2>
        <button
          type="button"
          ref={newRef}
          onClick={() =>
            openDraft({ id: "", name: "", match: {}, ...NEW_PROFILE_RIGHTS, console: status.defaultConsole }, true)
          }
        >
          New profile
        </button>
      </div>
      <p className="card-hint">
        Give one device its own rights, e.g. a musician's tablet that may only mix its in-ear bus. A device no profile
        matches gets the global safes above, which always apply on top.
      </p>
      {status.profiles.length > 0 && (
        <div className="table-scroll">
          <table className="plugin-table profile-list">
            <thead>
              <tr>
                <th>Name</th>
                {tables && <th>Console</th>}
                <th className="profile-match">Recognised by</th>
                <th>Rights</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {status.profiles.map((profile) => (
                <tr key={profile.id}>
                  <td>{profile.name}</td>
                  {tables && (
                    <td data-label="Console">
                      <TableBadge id={profile.console} title={tableLabel(status, profile.console)} />
                    </td>
                  )}
                  <td className="profile-match" data-label="Recognised by">
                    {matchText(profile.match)}
                    {!profile.match.mac && !profile.match.ip && profile.match.model && (
                      <small className="profile-flag" title="Matches every device of this model, not one device"> model only</small>
                    )}
                  </td>
                  <td data-label="Rights">{rightsText(profile)}</td>
                  <td className="profile-actions">
                    <button type="button" data-profile-edit={profile.id} aria-label={`Edit profile ${profile.name}`} onClick={() => openDraft(profile, false)}>
                      Edit
                    </button>
                    <button
                      type="button"
                      aria-label={`Delete profile ${profile.name}`}
                      aria-disabled={remove.isPending}
                      onClick={() => void (remove.isPending || removeProfile(profile))}
                    >
                      Delete
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {remove.isError && <p role="alert" className="error">{friendlyError(remove.error)}</p>}
      {draft && <ProfileEditor key={draft.key} initial={draft.profile} isNew={draft.isNew} from={draft.from} status={status} dirtyRef={dirtyRef} onDone={editorDone} />}
    </section>
  );
}

function ProfileEditor({
  initial,
  isNew,
  from: source,
  status,
  dirtyRef,
  onDone,
}: {
  initial: BridgeProfile;
  isNew: boolean;
  from?: string;
  status: BridgeStatus;
  dirtyRef: { current: boolean };
  /** Closed: `profileId` the profile saved (or edited, on Cancel), "" for none (a new one cancelled). */
  onDone: (profileId: string) => void;
}) {
  const save = useSaveBridgeProfile();
  const nameRef = useRef<HTMLInputElement>(null);
  /** Why Save did not send (a check of this form's own), said where the server's refusal is. */
  const [formError, setFormError] = useState<string | null>(null);
  // Opened (New profile, Edit, a device's Profile…): brought into view above the sticky bar, its first field focused.
  useEffect(() => {
    nameRef.current?.scrollIntoView?.({ block: "center" });
    nameRef.current?.focus({ preventScroll: true });
  }, []);
  const confirm = useConfirm();
  const showMode = useShowMode();
  const errorRef = useRef<HTMLParagraphElement>(null);
  const [profile, setProfile] = useState<BridgeProfile>(() => ({ ...initial }));
  // One set of strips, whichever the mode: switching mode keeps what was picked.
  const [strips, setStrips] = useState<BridgeSafes>(() => (initial.mode === "allow" ? initial.allow : initial.safes));
  const toggle = (kind: BridgeSafeKind, index: number) => {
    setFormError(null);
    setStrips((prev) => {
      const list = prev[kind].includes(index) ? prev[kind].filter((n) => n !== index) : [...prev[kind], index].sort((a, b) => a - b);
      return { ...prev, [kind]: list };
    });
  };
  const snapshot = useRef<string>("");
  if (snapshot.current === "") {
    snapshot.current = JSON.stringify([profile, strips]);
  }
  useEffect(() => {
    dirtyRef.current = JSON.stringify([profile, strips]) !== snapshot.current;
  }, [profile, strips, dirtyRef]);
  useEffect(() => () => void (dirtyRef.current = false), [dirtyRef]);
  const set = (patch: Partial<BridgeProfile>) => {
    setFormError(null);
    setProfile((p) => ({ ...p, ...patch }));
  };
  const setMatch = (key: "ip" | "mac" | "model", value: string) => set({ match: { ...profile.match, [key]: value.trim() || undefined } });

  // A server refusal appears next to the Save button; bring it into view (iPad portrait puts it below the fold).
  useEffect(() => {
    if (save.isError || formError !== null) {
      errorRef.current?.focus();
    }
  }, [save.isError, save.error, formError]);

  const table = profile.console;
  const tableMissing = table === "B" && !status.consoles.B.configured;
  const nothingAllowed = profile.mode === "allow" && SECTIONS.every(({ kind }) => strips[kind].length === 0);
  const blocked = save.isPending || !profile.name.trim() || tableMissing;
  /** Why the server would refuse a field, in the words of the form. A MAC saved as it is stays (the server leaves it too). */
  function fieldProblem(): string | null {
    const length = profile.name.length;
    if (length > PROFILE_NAME_MAX) {
      return `Name: at most ${PROFILE_NAME_MAX} characters (${length} now).`;
    }
    const mac = !isNew && profile.match.mac === initial.match.mac ? null : macProblem(profile.match.mac);
    return mac === null ? null : `MAC: ${mac}.`;
  }
  function submit() {
    if (blocked) {
      return;
    }
    const problem = fieldProblem();
    if (problem !== null) {
      setFormError(problem);
      return;
    }
    // "Only these strips" with none would let the device change nothing ("only nothing"): the server refuses it too.
    if (nothingAllowed) {
      setFormError("Pick at least one strip this device may change, or choose “Extra safe strips” to protect strips instead.");
      return;
    }
    setFormError(null);
    const id = isNew ? uniqueId(profile.name, status.profiles) : profile.id;
    const next = { ...profile, id, ...(profile.mode === "allow" ? { allow: strips, safes: emptySafes() } : { safes: strips, allow: emptySafes() }) };
    const from = initial.console;
    const to = profile.console;
    const apps = !isNew ? affectedClients(status.clients, { profileId: initial.id }) : 0;
    /**
     * A console change with devices connected is confirmed with the count, show mode or not: how many the server
     * says go there now, as the profile is written (the page's own is two seconds old, and counts the apps the
     * profile recognised before its criteria were edited).
     */
    const question = ({ asks }: ProbedStatus): ConfirmOptions => {
      const going = asks.moving?.[to] ?? 0;
      const down = going > 0 ? unreachableNote(status, to, going) : undefined;
      const own: ConfirmOptions = {
        title: `Move “${profile.name.trim() || initial.name}” to Console ${to}?`,
        message: (
          <>
            <p>
              {going === 0 ? (
                `No connected app goes to Console ${to} now.`
              ) : (
                <>
                  <strong>{plural(going, "connected app")}</strong> will reconnect to {tableLabel(status, to)}.
                </>
              )}
            </p>
            <p>
              The device sees Console {to} only, its rights included.{showMode ? " Show mode is on." : ""}
            </p>
            {down && <p className="error">{down}</p>}
          </>
        ),
        confirmLabel: "Move and save",
        danger: true,
      };
      // The apps are named when they are not the ones the page counted (or when others go the other way).
      const named = asks.moving !== undefined && asks.moving.A + asks.moving.B !== apps;
      return withServerReasons(own, asks, reasonsBesideMove(asks.reasons, named), showMode);
    };
    void confirmAndSend(confirm, {
      ...(!isNew && from !== to && apps > 0 ? { ask: { probe: () => save.mutateAsync({ ...next, dryRun: true }), question } } : {}),
      // Rights alone changed, or a new profile: no app is known to change console.
      ...(!isNew && from !== to ? { apps } : {}),
      send: (confirmed, devices, told) => save.mutateAsync({ ...next, ...confirmation(confirmed, devices, told) }),
      reset: save.reset,
    }).then((saved) => {
      if (saved) {
        onDone(id);
      }
    });
  }

  const NOT_SAVABLE = "Can't be saved until Console B has an address (Sync tab).";

  return (
    <div className="profile-editor">
      <h3 className="subheading">{isNew ? (source ? `New profile from ${source}` : "New profile") : `Edit “${initial.name}”`}</h3>
      <div className="mixer-fade-actions">
        <label className="json-schema-form__field">
          <span>Name</span>
          <input ref={nameRef} value={profile.name} onChange={(e) => set({ name: e.target.value })} placeholder="Drummer's tablet" />
        </label>
        <label className="json-schema-form__field">
          <span>MAC</span>
          <input value={profile.match.mac ?? ""} onChange={(e) => setMatch("mac", e.target.value)} placeholder="d2:e2:2d:b9:f4:86" />
        </label>
        <label className="json-schema-form__field">
          <span>IP</span>
          <input value={profile.match.ip ?? ""} onChange={(e) => setMatch("ip", e.target.value)} placeholder="192.168.20.20" />
        </label>
        <label className="json-schema-form__field">
          <span>Model</span>
          <input value={profile.match.model ?? ""} onChange={(e) => setMatch("model", e.target.value)} placeholder="SM-X700" />
        </label>
      </div>
      <p className="card-hint">
        The profile applies when every field filled matches: an IP alone matches that IP, a model alone every device of
        that model. All empty, it applies to every device no other profile matches. When several match, the one with the
        most fields filled wins.
      </p>
      <div className="mixer-fade-actions">
        <label className="json-schema-form__field bridge-select">
          <span>Console</span>
          <select value={table} onChange={(e) => set({ console: e.target.value as BridgeConsole })}>
            <option value="A">{tableLabel(status, "A")}</option>
            <option value="B" disabled={!status.consoles.B.configured && table !== "B"}>
              {tableLabel(status, "B")}
            </option>
          </select>
        </label>
      </div>
      <p className={tableMissing ? "error" : "card-hint"} role={tableMissing ? "alert" : undefined}>
        {tableMissing
          ? NOT_SAVABLE
          : table === "B"
            ? "Everything this device sends and sees goes to Console B only, its rights included. The strip names below are Console A's: Console B's inputs may differ."
            : "Everything this device sends and sees goes to this console only, its rights included."}
      </p>
      <div className="mixer-fade-actions">
        <label className="json-schema-form__field">
          <span>Rights</span>
          <select
            value={profile.mode}
            onChange={(e) => {
              setFormError(null);
              set({ mode: e.target.value as BridgeProfile["mode"] });
            }}
          >
            <option value="allow">Only these strips</option>
            <option value="safes">Extra safe strips</option>
          </select>
        </label>
        {profile.mode === "allow" && (
          <label className="json-schema-form__field">
            <span>On them</span>
            <select value={profile.scope} aria-describedby="profile-scope-help" onChange={(e) => set({ scope: e.target.value as BridgeProfile["scope"] })}>
              <option value="mix">{SCOPE_OPTIONS.mix}</option>
              <option value="full">{SCOPE_OPTIONS.full}</option>
            </select>
          </label>
        )}
      </div>
      {profile.mode === "allow" && (
        <p className="card-hint" id="profile-scope-help">
          {SCOPE_HELP[profile.scope]}
        </p>
      )}
      {profile.mode === "allow" && (
        <label className="json-schema-form__field json-schema-form__field--checkbox">
          <input type="checkbox" checked={profile.applyGlobal} onChange={(e) => set({ applyGlobal: e.target.checked })} />
          <span>Also apply the global safe strips (off: this list wins, even on strips safe for everyone else)</span>
        </label>
      )}
      <p className="card-hint">
        {profile.mode === "allow"
          ? "Strip numbers this device may change; everything else is read-only for it. For a bus, main or matrix that includes every send into it."
          : "Strip numbers this device may not change, on top of the global safes. None picked: the global safes only."}
        {nothingAllowed && <strong> None picked yet: pick at least one before saving.</strong>}
      </p>
      <StripGrid
        isOn={(kind, index) => strips[kind].includes(index)}
        onToggle={toggle}
        onSetKind={(kind, indexes) => {
          setFormError(null);
          setStrips((prev) => ({ ...prev, [kind]: indexes }));
        }}
        locks={profile.mode !== "allow"}
        describe={() => (profile.mode === "allow" ? "this device may change it" : "safe for this device")}
      />
      {(formError !== null || save.isError) && (
        <p ref={errorRef} tabIndex={-1} role="alert" className="error">
          {formError ?? friendlyError(save.error)}
        </p>
      )}
      {/* aria-disabled, not disabled: saving, then show mode's question answered no, it keeps the focus. */}
      <div className="mixer-fade-actions profile-editor__actions">
        <button type="button" className="button--primary" data-pending={save.isPending || undefined} aria-disabled={blocked} onClick={submit}>
          Save profile
        </button>
        <button type="button" onClick={() => onDone(isNew ? "" : initial.id)}>
          Cancel
        </button>
        {tableMissing && <small className="error">{NOT_SAVABLE}</small>}
      </div>
    </div>
  );
}

/** An app's address as the bridge says it, its port in one piece: a long address goes over two lines before it. */
function AppAddress({ client }: { client: string }) {
  const port = /:\d{1,5}(?=\s|$)/.exec(client);
  if (!port) {
    return <span className="blocks-table__app">{client}</span>;
  }
  return (
    <span className="blocks-table__app">
      {client.slice(0, port.index)}
      <span className="blocks-table__port">{port[0]}</span>
      {client.slice(port.index + port[0].length)}
    </span>
  );
}

/** Its roles are written out: on a phone its rows are laid out as lines (display), which takes a table's own away. */
function RecentBlocksCard({ status }: { status: BridgeStatus }) {
  return (
    <section className="card">
      <h2>Recently blocked writes</h2>
      {status.recentBlocks.length === 0 ? (
        <p className="card-hint">Nothing blocked yet.</p>
      ) : (
        <div className="table-scroll">
          <table role="table" aria-label="Recently blocked writes" className="plugin-table blocks-table">
            <thead role="rowgroup">
              <tr role="row">
                <th role="columnheader">Time</th>
                <th role="columnheader">App</th>
                <th role="columnheader">Path</th>
                <th role="columnheader">Reason</th>
              </tr>
            </thead>
            <tbody role="rowgroup">
              {status.recentBlocks.map((block, i) => (
                <tr role="row" key={`${block.at}-${i}`}>
                  <td role="cell">{time(block.at)}</td>
                  <td role="cell">
                    <AppAddress client={block.client} />
                    {block.console && <small> · Console {block.console}</small>}
                  </td>
                  <td role="cell">
                    <code>
                      {(block.path.match(/[^/]*\/|[^/]+$/g) ?? []).map((part, at) => (
                        <Fragment key={at}>
                          {part}
                          <wbr />
                        </Fragment>
                      ))}
                    </code>
                  </td>
                  <td role="cell">
                    {/* For the eye: the column's header says it to a screen reader. */}
                    <span className="blocks-table__label" aria-hidden="true">
                      Reason:{" "}
                    </span>
                    {normalizeConsoleNames(block.reason)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
