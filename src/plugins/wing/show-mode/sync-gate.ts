// Show mode's sync gate: what a change would newly carry from one console to the other, live, and its
// refusal on the whole-config route.

import { consoleAddress } from "../wing-console-address.js";
import { defaultSyncConfig, type WingSyncConfig } from "../wing-config.js";
import { shownReasons, WingShowModeGateError } from "../wing-errors.js";
import { listSyncedStrips } from "../wing-sync.js";
import { consoleAAddress, type ConsoleAAddress } from "./console-a.js";
import { other, textsOf, toldBy, type GateReason } from "./gate-reason.js";

const peerAddress = (sync: WingSyncConfig): string => consoleAddress(sync.peerHost, sync.peerOscPort);

/**
 * What going from `previous` to `next` would newly carry between the consoles, live: sync turned
 * on, master, global direction or peer console (host or port) changed while on, a strip that starts
 * syncing (or maps to another strip of B), a strip gaining an edge or any scope (processing and
 * cosmetic ones too: a scope gained on a running strip rewrites that section of the other console
 * at the next move), or, with `consoleA`, console A replaced (its host or OSC port changed) while sync
 * stays on.
 * Empty when the change only narrows sync (or leaves it off). In show mode each of these needs
 * `confirm: true`.
 */
export function syncChangesNeedingConfirm(
  previous: WingSyncConfig | null | undefined,
  next: WingSyncConfig,
  consoleA?: { before: ConsoleAAddress; after: ConsoleAAddress },
): GateReason[] {
  if (!next.enabled) {
    return [];
  }
  const before = previous ?? defaultSyncConfig();
  const reasons: GateReason[] = [];
  /** The two consoles, by their addresses: what a strip's own words do not say. */
  const consoles = [peerAddress(next), consoleA ? consoleAAddress(consoleA.after) : null];
  /** Which consoles, and which leads: what "turns sync on" does not say. */
  const between = [consoles, next.master, next.direction];
  if (!before.enabled) {
    reasons.push(other("turns sync on", between));
  } else {
    if (consoleA) {
      const was = consoleAAddress(consoleA.before);
      const now = consoleAAddress(consoleA.after);
      if (was.host !== now.host) {
        reasons.push({ kind: "sync-console-a", text: "console A host changed", told: toldBy("console A host changed", [was, now, between]) });
      } else if (was.oscPort !== now.oscPort) {
        const text = `console A OSC port changed (${was.oscPort} -> ${now.oscPort})`;
        reasons.push({ kind: "sync-console-a", text, told: toldBy(text, between) });
      }
    }
    if (before.master !== next.master) {
      reasons.push(other(`master ${before.master} -> ${next.master}`, between));
    }
    if (before.direction !== next.direction) {
      reasons.push(other(`direction ${before.direction} -> ${next.direction}`, between));
    }
    if (peerAddress(before) !== peerAddress(next)) {
      reasons.push(other(`peer changed (${before.peerHost}:${before.peerOscPort} -> ${next.peerHost}:${next.peerOscPort})`, between));
    }
  }
  const old = new Map(listSyncedStrips(before.enabled ? before : undefined).map((s) => [`${s.kind}:${s.a}`, s]));
  for (const s of listSyncedStrips(next)) {
    const label = `${s.kind} ${s.a}`;
    const was = old.get(`${s.kind}:${s.a}`);
    if (!was || was.b !== s.b) {
      reasons.push(other(`${label} starts syncing to ${s.kind} ${s.b}`, [consoles, s.edges, s.scopes]));
      continue;
    }
    const edges = s.edges.filter((e) => !was.edges.includes(e));
    if (edges.length > 0) {
      reasons.push(other(`${label} gains ${edges.join(", ")}`, [consoles, s.b, s.edges, s.scopes]));
    }
    const scopes = s.scopes.filter((sc) => !was.scopes.includes(sc));
    if (scopes.length > 0) {
      reasons.push(other(`${label} gains ${scopes.join(", ")}`, [consoles, s.b, s.edges, s.scopes]));
    }
  }
  return reasons;
}

/**
 * The whole-config route (PUT /api/plugins/wing/config) refusing, in show mode, a change that makes
 * one console follow the other live: that route has no `confirm`; the sync route and the Config tab's
 * PATCH (403, WingConfigPatchConfirmRequiredError) do.
 */
export class WingSyncShowModeGateError extends WingShowModeGateError {
  constructor(reasons: readonly GateReason[]) {
    const texts = textsOf(reasons);
    const shown = shownReasons(texts);
    const addressOnly = reasons.every((reason) => reason.kind === "sync-console-a");
    super(
      `Show mode is on and this config change makes one console follow the other live (${shown}). ` +
        (addressOnly
          ? "Turn sync off (Sync tab, or PUT /api/plugins/wing/sync/config with enabled: false) or show mode off before changing console A's address."
          : "Change sync settings through the Sync tab (PUT /api/plugins/wing/sync/config with confirm: true), not the plugin config."),
      texts,
    );
  }
}
