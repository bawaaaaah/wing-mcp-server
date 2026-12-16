import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef } from "react";
import { useLiveTopic } from "../api/useLive.js";
import {
  MIXER_STATE_QUERY_KEY,
  useMixerState,
  type WingChannelStrip,
  type WingMixerState,
  type WingMutegroupStrip,
  type WingStageStrip,
} from "../api/queries.js";

export interface WingParamChange {
  path: string;
  shadow: boolean;
  value: number | string;
}

// No "$"-prefixed shadow variant needed here: real hardware only ever pushes subscription changes
// on the shadow address (e.g. "/ch/1/$fdr"), but the backend (wing-osc-client's
// canonicalizeShadowAddress) normalizes `change.path` back to the plain form before it reaches
// this stream, so these patterns only ever need to match the plain path.
const CHANNEL_FIELD_RE = /^\/ch\/(\d+)\/(fdr|mute|pan|name|col|icon|solosafe)$/;
const AUX_FIELD_RE = /^\/aux\/(\d+)\/(fdr|mute|pan|name|col|icon|solosafe)$/;
const BUS_FIELD_RE = /^\/bus\/(\d+)\/(fdr|mute|name|col|icon)$/;
const MAIN_FIELD_RE = /^\/main\/(\d+)\/(fdr|mute|name|col|icon)$/;
const MTX_FIELD_RE = /^\/mtx\/(\d+)\/(fdr|mute|name|col|icon)$/;
const DCA_FIELD_RE = /^\/dca\/(\d+)\/(fdr|mute|name|col|icon)$/;
const MGRP_FIELD_RE = /^\/mgrp\/(\d+)\/(mute|name)$/;
// The console's real OSC node for the "link customization to source" toggle is `clink` (a top-level
// leaf, sibling to name/col/icon) — corrected 2026-08-28 from a live packet capture; an earlier pass
// wrongly assumed `in/set/srcauto` (see wing-input-patch.ts).
const CHANNEL_SRCAUTO_RE = /^\/ch\/(\d+)\/clink$/;
const AUX_SRCAUTO_RE = /^\/aux\/(\d+)\/clink$/;
// A re-patch: which source a linked strip's name now comes from.
const INPUT_CONN_RE = /^\/(ch|aux)\/(\d+)\/in\/conn\/(grp|in)$/;

function sourcePatch(strip: WingChannelStrip, field: string, value: number | string): Partial<WingChannelStrip> {
  const group = field === "grp" ? String(value) : (strip.source?.group ?? "OFF");
  const index = field === "in" ? Number(value) : (strip.source?.index ?? 1);
  return { source: group === "OFF" ? null : { group, index } };
}

function patchByIndex<T extends { index: number }>(items: T[], index: number, patch: Partial<T>): T[] {
  let changed = false;
  const next = items.map((item) => {
    if (item.index !== index) {
      return item;
    }
    changed = true;
    return { ...item, ...patch };
  });
  return changed ? next : items;
}

/**
 * A mute push arrives on the shadow `$mute` (the console pushes nothing else, see wing-osc-client.ts),
 * which the protocol reference lists as 0..2: 2 is "muted by a DCA or mute group" (seen live), not
 * the strip's own switch, so it leaves that switch as it is. The group mute itself shows from the
 * groups' own state (see useGroupMutes in WingMixerTab.tsx).
 */
function muteFieldPatch(value: number | string): { muted?: boolean } {
  const n = Number(value);
  return n === 2 ? {} : { muted: n === 1 };
}

function applyChannelField(field: string, value: number | string): Partial<WingChannelStrip> {
  switch (field) {
    case "fdr":
      return { fader: Number(value) };
    case "mute":
      return muteFieldPatch(value);
    case "pan":
      return { pan: Number(value) };
    case "name":
      return { name: String(value) };
    case "col":
      return { col: Number(value) };
    case "icon":
      return { icon: Number(value) };
    case "solosafe":
      return { soloSafe: Number(value) === 1 };
    default:
      return {};
  }
}

function applyStageField(field: string, value: number | string): Partial<WingStageStrip> {
  switch (field) {
    case "fdr":
      return { fader: Number(value) };
    case "mute":
      return muteFieldPatch(value);
    case "name":
      return { name: String(value) };
    case "col":
      return { col: Number(value) };
    case "icon":
      return { icon: Number(value) };
    default:
      return {};
  }
}

/** How many pushes are kept while the snapshot loads. */
const MAX_EARLY_CHANGES = 5000;

/** One pushed change merged into the mixer snapshot; the snapshot itself when it concerns nothing shown. */
export function applyParamChange(prev: WingMixerState, change: WingParamChange): WingMixerState {
  const chMatch = CHANNEL_FIELD_RE.exec(change.path);
  if (chMatch) {
    const index = Number(chMatch[1]);
    return {
      ...prev,
      channels: patchByIndex(prev.channels, index, applyChannelField(chMatch[2] ?? "", change.value)),
    };
  }
  const auxMatch = AUX_FIELD_RE.exec(change.path);
  if (auxMatch) {
    const index = Number(auxMatch[1]);
    return { ...prev, auxes: patchByIndex(prev.auxes, index, applyChannelField(auxMatch[2] ?? "", change.value)) };
  }
  const chSrcAutoMatch = CHANNEL_SRCAUTO_RE.exec(change.path);
  if (chSrcAutoMatch) {
    const index = Number(chSrcAutoMatch[1]);
    return { ...prev, channels: patchByIndex(prev.channels, index, { srcAuto: Number(change.value) === 1 }) };
  }
  const auxSrcAutoMatch = AUX_SRCAUTO_RE.exec(change.path);
  if (auxSrcAutoMatch) {
    const index = Number(auxSrcAutoMatch[1]);
    return { ...prev, auxes: patchByIndex(prev.auxes, index, { srcAuto: Number(change.value) === 1 }) };
  }
  const connMatch = INPUT_CONN_RE.exec(change.path);
  if (connMatch) {
    const key = connMatch[1] === "ch" ? "channels" : "auxes";
    const index = Number(connMatch[2]);
    const existing = prev[key].find((s) => s.index === index);
    return existing ? { ...prev, [key]: patchByIndex(prev[key], index, sourcePatch(existing, connMatch[3] ?? "", change.value)) } : prev;
  }
  const busMatch = BUS_FIELD_RE.exec(change.path);
  if (busMatch) {
    const index = Number(busMatch[1]);
    return { ...prev, buses: patchByIndex(prev.buses, index, applyStageField(busMatch[2] ?? "", change.value)) };
  }
  const mainMatch = MAIN_FIELD_RE.exec(change.path);
  if (mainMatch) {
    const index = Number(mainMatch[1]);
    return { ...prev, mains: patchByIndex(prev.mains, index, applyStageField(mainMatch[2] ?? "", change.value)) };
  }
  const mtxMatch = MTX_FIELD_RE.exec(change.path);
  if (mtxMatch) {
    const index = Number(mtxMatch[1]);
    return { ...prev, matrices: patchByIndex(prev.matrices, index, applyStageField(mtxMatch[2] ?? "", change.value)) };
  }
  const dcaMatch = DCA_FIELD_RE.exec(change.path);
  if (dcaMatch) {
    const index = Number(dcaMatch[1]);
    return { ...prev, dcas: patchByIndex(prev.dcas, index, applyStageField(dcaMatch[2] ?? "", change.value)) };
  }
  const mgrpMatch = MGRP_FIELD_RE.exec(change.path);
  if (mgrpMatch) {
    const index = Number(mgrpMatch[1]);
    const field = mgrpMatch[2];
    const patch: Partial<WingMutegroupStrip> = field === "mute" ? { muted: Number(change.value) === 1 } : { name: String(change.value) };
    return { ...prev, mutegroups: patchByIndex(prev.mutegroups, index, patch) };
  }
  return prev;
}

export interface UseWingMixerResult {
  state: WingMixerState | undefined;
  isLoading: boolean;
  isError: boolean;
  error: unknown;
  refresh: () => void;
  setChannelLocal: (index: number, patch: Partial<WingChannelStrip>) => void;
  setAuxLocal: (index: number, patch: Partial<WingChannelStrip>) => void;
  setStageLocal: (kind: "buses" | "mains" | "matrices" | "dcas", index: number, patch: Partial<WingStageStrip>) => void;
  setMutegroupLocal: (index: number, patch: Partial<WingMutegroupStrip>) => void;
}

/**
 * Loads the full mixer snapshot once (~92 dumps server-side, see /mixer-state) and keeps it live
 * afterward by merging the "wing:param-change" WebSocket topic — the same OSC subscription that feeds the
 * server's own state cache. Also exposes setLocal* updaters for the controls to show what they
 * wrote: the console pushes changes made at the desk, never the dashboard's own writes (verified on
 * a WING Rack, 2026-10-28), so nothing else would.
 */
export function useWingMixer(): UseWingMixerResult {
  const query = useMixerState();
  const queryClient = useQueryClient();
  // One state for every view of the mixer (Mixer tab, Identity tab), kept in the snapshot's own cache
  // entry: the console does not push back the dashboard's own writes, so a change made in one view
  // would otherwise never reach the other.
  const state = query.data;
  const setState = useCallback(
    (update: (prev: WingMixerState | undefined) => WingMixerState | undefined) =>
      queryClient.setQueryData<WingMixerState>(MIXER_STATE_QUERY_KEY, update),
    [queryClient],
  );

  // Changes pushed while the connection was down were never seen: reload rather than drift.
  const reload = () => void query.refetch();
  // Pushes that arrive before the snapshot has loaded have nothing to merge into: they wait here and
  // are replayed over it once it is in, rather than being lost.
  const early = useRef<WingParamChange[]>([]);
  useLiveTopic<WingParamChange>(
    "wing:param-change",
    (change) => {
      if (!queryClient.getQueryData<WingMixerState>(MIXER_STATE_QUERY_KEY)) {
        early.current.push(change);
        // A snapshot that never loads must not grow this without bound: the newest pushes matter.
        if (early.current.length > MAX_EARLY_CHANGES) {
          early.current.shift();
        }
        return;
      }
      setState((prev) => (prev ? applyParamChange(prev, change) : prev));
    },
    reload,
  );
  useEffect(() => {
    if (!state || early.current.length === 0) {
      return;
    }
    const changes = early.current.splice(0);
    setState((prev) => (prev ? changes.reduce(applyParamChange, prev) : prev));
  }, [state, setState]);

  function setChannelLocal(index: number, patch: Partial<WingChannelStrip>) {
    setState((prev) => (prev ? { ...prev, channels: patchByIndex(prev.channels, index, patch) } : prev));
  }

  function setAuxLocal(index: number, patch: Partial<WingChannelStrip>) {
    setState((prev) => (prev ? { ...prev, auxes: patchByIndex(prev.auxes, index, patch) } : prev));
  }

  function setStageLocal(kind: "buses" | "mains" | "matrices" | "dcas", index: number, patch: Partial<WingStageStrip>) {
    setState((prev) => (prev ? { ...prev, [kind]: patchByIndex(prev[kind], index, patch) } : prev));
  }

  function setMutegroupLocal(index: number, patch: Partial<WingMutegroupStrip>) {
    setState((prev) => (prev ? { ...prev, mutegroups: patchByIndex(prev.mutegroups, index, patch) } : prev));
  }

  return {
    state,
    isLoading: query.isLoading,
    isError: query.isError,
    error: query.error,
    refresh: () => void query.refetch(),
    setChannelLocal,
    setAuxLocal,
    setStageLocal,
    setMutegroupLocal,
  };
}
