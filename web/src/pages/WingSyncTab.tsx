import { useId, useMemo, useState, type JSX } from "react";
import {
  useSaveWingSyncConfig,
  useWingSync,
  useWingSyncCompare,
  type SyncDirection,
  type SyncScope,
  type SyncSide,
  type SyncStripKind,
  type WingSyncConfig,
  type WingSyncStatus,
  type WingSyncStrip,
  type WingSyncStripStatus,
} from "../api/queries.js";
import { SyncPreviewDialog, type SyncPreviewRequest } from "./SyncPreviewDialog.js";
import {
  ADVANCED_SCOPES,
  BASIC_SCOPES,
  SCOPE_LABEL,
  STRIP_COUNTS,
  STRIP_KINDS,
  STRIP_KIND_LABEL,
  addStrip,
  applyDirection,
  compareTotals,
  directionArrow,
  edgeArrow,
  effectiveB,
  otherSide,
  removeStrips,
  stripKey,
  stripLabel,
  syncBadge,
  toggleScope,
  updateStrip,
  validateSyncConfig,
} from "./sync-model.js";
import { useConfirm } from "../components/ConfirmDialog.js";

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

function formatTime(iso: string | null): string {
  if (!iso) return "never";
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleTimeString();
}

/**
 * Keeps a second WING (console B) in step with this server's console (A): global settings, a table of
 * strip mappings and overrides, a compare, and a "sync now" that previews its dry run first.
 * Built for a tablet held in portrait or landscape: every control is 44px tall and rows wrap.
 */
export function WingSyncTab(): JSX.Element {
  const overview = useWingSync();
  const [edits, setEdits] = useState<WingSyncConfig | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [preview, setPreview] = useState<SyncPreviewRequest | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const save = useSaveWingSyncConfig();
  const compare = useWingSyncCompare();

  if (overview.isLoading) return <p>Loading sync…</p>;
  if (overview.isError) return <p className="error">{(overview.error as Error).message}</p>;
  if (!overview.data) return <></>;

  const saved = overview.data.config ?? EMPTY_CONFIG;
  const draft = edits ?? saved;
  const dirty = edits !== null && JSON.stringify(edits) !== JSON.stringify(saved);
  const status = overview.data.status;
  const statusStrips = compare.data?.status.strips ?? status.strips;
  const problems = validateSyncConfig(draft);

  function change(next: WingSyncConfig): void {
    setNotice(null);
    setEdits(next);
  }

  function commit(): void {
    if (problems.length > 0) return;
    save.mutate(draft, {
      onSuccess: () => {
        setEdits(null);
        compare.reset();
        setNotice("Saved.");
      },
    });
  }

  const selectedList = draft.strips.filter((s) => selected.has(stripKey(s.kind, s.a)));
  const canAct = draft.enabled && !dirty && saved.enabled && problems.length === 0;

  return (
    <>
      <ConnectionCard
        draft={draft}
        status={status}
        saved={!dirty}
        onChange={change}
      />
      <SettingsCard draft={draft} onChange={change} />
      <StripsCard
        draft={draft}
        statusStrips={statusStrips}
        selected={selected}
        setSelected={setSelected}
        onChange={change}
      />

      <section className="card sync-actions" aria-label="Sync actions">
        {problems.length > 0 && (
          <ul className="sync-problems error" role="alert">
            {problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        )}
        {save.isError && <p className="error" role="alert">{save.error.message}</p>}
        {compare.isError && <p className="error" role="alert">{compare.error.message}</p>}
        {notice && <p className="sync-notice" role="status">{notice}</p>}
        {compare.data && <CompareSummary strips={compare.data.status.strips} />}
        <div className="sync-actions__row">
          <button type="button" className="button--primary" disabled={!dirty || problems.length > 0 || save.isPending} onClick={commit}>
            {save.isPending ? "Saving…" : "Save changes"}
          </button>
          <button type="button" disabled={!dirty || save.isPending} onClick={() => { setEdits(null); setNotice(null); }}>
            Discard
          </button>
          <span className="sync-actions__spacer" />
          <button type="button" disabled={!canAct || compare.isPending} onClick={() => { setNotice(null); compare.mutate(); }}>
            {compare.isPending ? "Comparing…" : "Compare"}
          </button>
          <button
            type="button"
            className="button--primary"
            disabled={!canAct}
            onClick={() =>
              setPreview({ strips: selectedList.length > 0 ? selectedList.map((s) => ({ kind: s.kind, a: s.a })) : undefined })
            }
          >
            {selectedList.length > 0 ? `Sync ${selectedList.length} selected…` : "Sync now…"}
          </button>
        </div>
        {!canAct && (
          <p className="card-hint">
            {dirty ? "Save your changes before comparing or syncing." : !draft.enabled ? "Turn sync on to compare or sync." : ""}
          </p>
        )}
      </section>

      {preview && (
        <SyncPreviewDialog
          request={preview}
          onClose={(applied) => {
            setPreview(null);
            if (applied) {
              compare.reset();
              setNotice("Sync applied. Run Compare to check the result.");
            }
          }}
        />
      )}
    </>
  );
}

function Switch({ checked, onChange, label, disabled }: { checked: boolean; onChange: (next: boolean) => void; label: string; disabled?: boolean }): JSX.Element {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      className="sync-switch"
      disabled={disabled}
      onClick={() => onChange(!checked)}
    >
      <span className="sync-switch__track" aria-hidden="true">
        <span className="sync-switch__thumb" />
      </span>
      <span className="sync-switch__label">{label}</span>
    </button>
  );
}

function ConnectionCard({ draft, status, saved, onChange }: { draft: WingSyncConfig; status: WingSyncStatus; saved: boolean; onChange: (next: WingSyncConfig) => void }): JSX.Element {
  const hostId = useId();
  const portId = useId();
  const peer = status.peer;
  const state = saved ? peer.state : "disabled";
  const errorText = status.lastError?.message ?? peer.error;
  const [portText, setPortText] = useState<string | null>(null);

  return (
    <section className="card" aria-labelledby={`${hostId}-h`}>
      <div className="mixer-processing-card__header">
        <h3 id={`${hostId}-h`}>Console B</h3>
        <span className={"status-pill" + STATE_PILL[state]} role="status">
          <span className="status-pill__dot" />
          {STATE_TEXT[state]}
        </span>
      </div>
      <p className="card-hint sync-lead">
        Console A is the WING this server is connected to. Console B is the second WING kept in step with it.
      </p>
      <div className="sync-grid">
        <label className="sync-field" htmlFor={hostId}>
          <span>Host or IP address</span>
          <input
            id={hostId}
            value={draft.peerHost}
            placeholder="192.168.1.51"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            inputMode="url"
            onChange={(event) => onChange({ ...draft, peerHost: event.target.value })}
          />
        </label>
        <label className="sync-field sync-field--narrow" htmlFor={portId}>
          <span>OSC port</span>
          <input
            id={portId}
            inputMode="numeric"
            value={portText ?? String(draft.peerOscPort)}
            onChange={(event) => {
              setPortText(event.target.value);
              const n = Number(event.target.value);
              onChange({ ...draft, peerOscPort: event.target.value.trim() === "" ? Number.NaN : n });
            }}
            onBlur={() => setPortText(null)}
          />
        </label>
        <div className="sync-field sync-field--switch">
          <Switch checked={draft.enabled} label={draft.enabled ? "Sync on" : "Sync off"} onChange={(enabled) => onChange({ ...draft, enabled })} />
        </div>
      </div>
      <dl className="kv-list">
        <dt>Connection</dt>
        <dd>
          {peer.host ? `${peer.host}:${peer.port}` : "not set"} · console A {status.consoleAttached ? "attached" : "not attached"} · console B{" "}
          {status.peerAttached ? "attached" : "not attached"}
        </dd>
        <dt>Last activity</dt>
        <dd>{formatTime(peer.lastActivityAt)}</dd>
        <dt>Last error</dt>
        <dd>{errorText ? <span className="error">{errorText}</span> : "none"}</dd>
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

function SettingsCard({ draft, onChange }: { draft: WingSyncConfig; onChange: (next: WingSyncConfig) => void }): JSX.Element {
  const master = draft.master;
  const slave = otherSide(master);
  const advancedOn = ADVANCED_SCOPES.some((s) => draft.scopes.includes(s));
  return (
    <section className="card" aria-label="Global settings">
      <h3>Sync settings</h3>

      <fieldset className="sync-fieldset">
        <legend>Master console</legend>
        <div className="segmented sync-segmented" role="group" aria-label="Master console">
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
        <div className="segmented sync-segmented" role="group" aria-label="Default direction">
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
        <div className="sync-chips" role="group" aria-label="Default scopes">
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
        <details className="sync-advanced" open={advancedOn}>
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
          {draft.scopes.includes("preamp") && (
            <p className="sync-warning" role="note">
              Preamp copies gain, +48V and pad. Each console's preamp follows its own physical source: syncing it can feed the
              wrong level (or phantom power) to a microphone on the other console. Leave it off unless both consoles have the same inputs.
            </p>
          )}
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
  for (let i = 1; i <= STRIP_COUNTS[kind]; i++) if (!strips.some((s) => s.kind === kind && s.a === i)) return i;
  return 1;
}

function StripsCard({
  draft,
  statusStrips,
  selected,
  setSelected,
  onChange,
}: {
  draft: WingSyncConfig;
  statusStrips: readonly WingSyncStripStatus[];
  selected: ReadonlySet<string>;
  setSelected: (next: ReadonlySet<string>) => void;
  onChange: (next: WingSyncConfig) => void;
}): JSX.Element {
  const confirm = useConfirm();
  const statusByKey = useMemo(() => new Map(statusStrips.map((s) => [stripKey(s.kind, s.a), s])), [statusStrips]);
  const keys = draft.strips.map((s) => stripKey(s.kind, s.a));
  const allSelected = keys.length > 0 && keys.every((k) => selected.has(k));
  const [bulk, setBulk] = useState<WingSyncStrip["direction"]>("toSlave");
  const [newKind, setNewKind] = useState<SyncStripKind>("ch");
  const [newIndex, setNewIndex] = useState(() => String(firstFree(draft.strips, "ch")));
  const master = draft.master;
  const slave = otherSide(master);
  const index = Number(newIndex);
  const addError =
    !Number.isInteger(index) || index < 1 || index > STRIP_COUNTS[newKind]
      ? `${STRIP_KIND_LABEL[newKind]} index must be 1 to ${STRIP_COUNTS[newKind]}.`
      : draft.strips.some((s) => s.kind === newKind && s.a === index)
        ? `${stripLabel(newKind, index)} is already listed.`
        : null;

  function toggle(key: string): void {
    const next = new Set(selected);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    setSelected(next);
  }

  async function removeSelected(): Promise<void> {
    const ok = await confirm({
      title: `Remove ${selected.size} strip${selected.size === 1 ? "" : "s"} from sync?`,
      message: <p>They stop being kept in step. Nothing changes on the consoles.</p>,
      confirmLabel: "Remove",
      danger: true,
    });
    if (!ok) return;
    onChange(removeStrips(draft, selected));
    setSelected(new Set());
  }

  return (
    <section className="card" aria-label="Strips">
      <h3>Strips</h3>
      <p className="card-hint sync-lead">
        {draft.syncAll
          ? "Every channel and aux is already synced with the settings above. List a strip here to change its direction, scopes or mapping, or to sync a bus, main or matrix."
          : "Only the strips listed here are synced. Each row maps a strip of console A to a strip of console B."}
      </p>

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
          <button type="button" disabled={selected.size === 0} onClick={() => onChange(applyDirection(draft, selected, bulk))}>
            Apply to selected
          </button>
          <button type="button" className="sync-bulk__remove" disabled={selected.size === 0} onClick={() => void removeSelected()}>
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
                slave={slave}
                defaultScopes={draft.scopes}
                checked={selected.has(key)}
                onCheck={() => toggle(key)}
                status={statusByKey.get(key)}
                globalDirection={draft.direction}
                syncEnabled={draft.enabled}
                onPatch={(patch) => onChange(updateStrip(draft, key, patch))}
                onRemove={() => {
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
          if (addError) return;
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
          <input inputMode="numeric" value={newIndex} onChange={(event) => setNewIndex(event.target.value)} aria-invalid={addError !== null} />
        </label>
        <button type="submit" disabled={addError !== null}>
          Add
        </button>
        {addError && <p className="card-hint sync-add__error">{addError}</p>}
      </form>
    </section>
  );
}

function StripRow({
  strip,
  master,
  slave,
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
  slave: SyncSide;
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

  return (
    <li className={"sync-row" + (checked ? " sync-row--selected" : "")}>
      <div className="sync-row__main">
        <label className="sync-check">
          <input type="checkbox" checked={checked} onChange={onCheck} aria-label={`Select ${name}`} />
        </label>
        <div className="sync-map">
          <span className="sync-map__side">
            <span className="sync-map__label">A</span>
            <span className="sync-map__value" aria-label={`${STRIP_KIND_LABEL[strip.kind]} ${strip.a} on console A`}>
              {strip.kind} {strip.a}
            </span>
          </span>
          <span className="sync-map__arrow" aria-hidden="true">
            {edgeArrow(direction, master, globalDirection)}
          </span>
          <label className="sync-map__side">
            <span className="sync-map__label">B</span>
            <span className="sr-only">{`${STRIP_KIND_LABEL[strip.kind]} index on console B for ${name}`}</span>
            <span className="sync-map__kind">{strip.kind}</span>
            <input
              className="sync-map__input"
              inputMode="numeric"
              value={bText ?? String(bValue)}
              aria-invalid={!Number.isInteger(bValue) || bValue < 1 || bValue > max}
              onChange={(event) => {
                setBText(event.target.value);
                const n = Number(event.target.value);
                onPatch({ b: event.target.value.trim() === "" || !Number.isFinite(n) ? Number.NaN : n });
              }}
              onBlur={() => setBText(null)}
            />
          </label>
        </div>
        <span className={`sync-badge sync-badge--${badge.tone}`} role="status">
          {badge.text}
        </span>
        <button type="button" className="sync-row__remove" aria-label={`Remove ${name}`} onClick={onRemove}>
          <span aria-hidden="true">✕</span>
        </button>
      </div>

      <div className="sync-row__options">
        <label className="sync-field sync-field--inline">
          <span>Direction</span>
          <select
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
            value={customScopes ? "custom" : "inherit"}
            onChange={(event) => onPatch({ scopes: event.target.value === "inherit" ? "inherit" : [...defaultScopes] })}
          >
            <option value="inherit">Inherit</option>
            <option value="custom">Custom</option>
          </select>
        </label>
        {!customScopes && <span className="sync-row__inherit">{defaultScopes.map((s) => SCOPE_LABEL[s]).join(", ") || "none"}</span>}
        {status?.error && <span className="error sync-row__error">{status.error}</span>}
        <span className="sr-only">{`Master ${master}, slave ${slave}`}</span>
      </div>

      {customScopes && (
        <ScopeChips
          value={strip.scopes as SyncScope[]}
          label={`Scopes of ${name}`}
          onToggle={(scope) => onPatch({ scopes: toggleScope(strip.scopes as SyncScope[], scope) })}
        />
      )}
    </li>
  );
}

function CompareSummary({ strips }: { strips: readonly WingSyncStripStatus[] }): JSX.Element {
  const totals = compareTotals(strips);
  const failed = strips.filter((s) => s.error).length;
  return (
    <p className="sync-notice" role="status">
      Compared {totals.compared} strip{totals.compared === 1 ? "" : "s"}:{" "}
      {totals.outOfSync === 0 ? "everything is in sync" : `${totals.outOfSync} value${totals.outOfSync === 1 ? "" : "s"} differ`}
      {` (${totals.inSync} match)`}
      {failed > 0 ? `, ${failed} could not be read` : ""}.
    </p>
  );
}
