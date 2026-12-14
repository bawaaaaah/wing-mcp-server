// Compile-time contract of show mode's clearance and refusals (wing-show-mode.ts). Checked by `npm run
// typecheck` (the root tsconfig includes test/**); nothing here runs. Each `@ts-expect-error` is a
// mistake the types must refuse: if one compiles, the directive itself fails the build.

import { WingBridgeConfirmRequiredError } from "../../../src/plugins/wing/wing-bridge.js";
import type { WingConfig } from "../../../src/plugins/wing/wing-config.js";
import type { WingPlugin, WingPluginContext } from "../../../src/plugins/wing/wing-plugin.js";
import {
  clearConfigChange,
  WingBridgeShowModeGateError,
  WingSyncShowModeGateError,
  type ConfigChange,
  type ConfigGate,
  type ConfigGateSources,
  type ConfigPatchChange,
  type ShowModeClearance,
} from "../../../src/plugins/wing/wing-show-mode.js";
import { WingSyncConfirmRequiredError } from "../../../src/plugins/wing/wing-sync-ops.js";

const sources: ConfigGateSources = { bridgeRouting: () => ({}) };

// Only clearConfigChange() makes a clearance.
// @ts-expect-error -- a literal is not a clearance
export const literalClearance: ShowModeClearance = { confirmed: true };

export function updateWithLiteral(ctx: WingPluginContext): Promise<WingConfig> {
  // @ts-expect-error -- a literal is not a clearance
  return ctx.updateConfig({}, { clearance: { confirmed: true } });
}

export function updateWithLookAlike(ctx: WingPluginContext): Promise<WingConfig> {
  // @ts-expect-error -- a type of the same shape is not a clearance either
  return ctx.updateConfig({}, { clearance: {} as { confirmed: boolean } });
}

// The generic route's setConfig() takes the config alone: no clearance, no raw flag.
export function setConfigWithClearance(plugin: WingPlugin, clearance: ShowModeClearance): Promise<void> {
  // @ts-expect-error -- setConfig has no options
  return plugin.setConfig({}, { clearance });
}

// The raw flag that skipped the routing gate is gone: only a clearance skips the gates.
export function updateWithRawFlag(ctx: WingPluginContext): Promise<WingConfig> {
  // @ts-expect-error -- `bridgeConfirmed` no longer exists
  return ctx.updateConfig({ bridgeDefaultConsole: "B" }, { bridgeConfirmed: true });
}

// A clearance is issued for a patch over the config in force, not for a whole config.
export function clearWholeConfig(change: ConfigChange): ShowModeClearance {
  // @ts-expect-error -- { previous, next } is what the gates see, not what a path clears
  return clearConfigChange(change, sources, { confirm: undefined, refuse: (reasons) => new WingSyncConfirmRequiredError(reasons) });
}

export function editClearance(clearance: ShowModeClearance): void {
  // @ts-expect-error -- a clearance records what was checked; nobody edits it
  clearance.confirmed = true;
}

// A confirmable path refuses with a WingConfirmRequiredError (403 on a route: send it again with
// confirm), the generic route with a WingShowModeGateError (400: no confirm exists there). Same shape,
// never interchangeable.
export function refuseWithGateError(change: ConfigPatchChange): ShowModeClearance {
  // @ts-expect-error -- the generic route's refusal on a confirmable path
  return clearConfigChange(change, sources, { confirm: undefined, refuse: (reasons) => new WingSyncShowModeGateError(reasons) });
}

export const gateRefusingWithConfirm: ConfigGate = {
  id: "bridge-routing",
  reasons: () => [],
  // @ts-expect-error -- a confirmable refusal on the generic route
  refusal: (reasons) => new WingBridgeConfirmRequiredError(reasons),
};

export const unknownGate: ConfigGate = {
  // @ts-expect-error -- a gate the registry does not know
  id: "osc-mirror",
  reasons: () => [],
  refusal: (reasons) => new WingBridgeShowModeGateError(reasons),
};

// What compiles: each path with its own refusal, the clearance handed on with the patch it cleared.
export function saveCleared(ctx: WingPluginContext, change: ConfigPatchChange): Promise<WingConfig> {
  const clearance = clearConfigChange(change, sources, { confirm: true, refuse: (reasons) => new WingSyncConfirmRequiredError(reasons) });
  return ctx.updateConfig(change.patch, { clearance });
}
