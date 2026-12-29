// Show mode's gate reasons for the tests: typed ones to build a refusal from, and what a gate finds,
// in words.

import * as showMode from "../../../src/plugins/wing/wing-show-mode.js";
import type { GateReason } from "../../../src/plugins/wing/wing-show-mode.js";

/** A reason of a given kind (without a port of its own). */
export const reason = (text: string, kind: Exclude<GateReason["kind"], "port"> = "other"): GateReason => ({ kind, text });
export const portReason = (port: "native" | "discovery", text: string, backOn = false): GateReason => ({ kind: "port", port, backOn, text });

const texts = (reasons: readonly GateReason[]): string[] => reasons.map((r) => r.text);

export const bridgeRoutingChangesNeedingConfirm = (...args: Parameters<typeof showMode.bridgeRoutingChangesNeedingConfirm>): string[] =>
  texts(showMode.bridgeRoutingChangesNeedingConfirm(...args));

export const syncChangesNeedingConfirm = (...args: Parameters<typeof showMode.syncChangesNeedingConfirm>): string[] => texts(showMode.syncChangesNeedingConfirm(...args));
