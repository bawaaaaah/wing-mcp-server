// Characterization matrix of show mode's config gates: every path that saves a config change, every
// kind of change, show mode off / on / toggled in the same save, confirm absent / present. It pins
// what the current code does, so the planned refactor (one registry of gates, a branded clearance
// instead of the `syncSaved` / `bridgeConfirmed` booleans, a shared error base) cannot change a
// refusal, a message, a status or a write without a red row here.
//
// Paths (the plan's numbering):
//   P1 wing_sync_configure · P2 wing_sync_strip_set · P3 PUT /sync/config · P4 wing_sync_now ·
//   P5 POST /sync/now · P6 wing_bridge_configure · P7 wing_bridge_set_profiles ·
//   P8 wing_bridge_set_safes · P9 POST /bridge · P10 PUT/POST /bridge/safes ·
//   P11 PUT/POST/DELETE /bridge/profiles · P12 generic PUT /api/plugins/wing/config ·
//   P13 ctx.updateConfig(patch, opts) / plugin.setConfig(config, opts) and the tools built on them
//   (box map, OSC mirror) · P14 plugin start · P15 the generic audible-tool wrapper.
// Change kinds: K1 sync turned on · K2 master / direction · K3 peer host / port · K4 a strip starts,
//   gains an edge or a scope · K5 narrowing or sync off · K6 console A's host changed with sync on ·
//   K7 bridge default console · K8 profile added / console changed / criteria changed / removed /
//   reordered · K9 bridge turned on with another routing than it last ran with · K10 console B moved
//   while devices are routed to it · K11 unrelated (safes, box map, OSC mirror, a profile's name) ·
//   K12 console A's discovery port changed while the bridge answers discovery · K13 console A's host
//   changed, every device on B, while the bridge answers discovery in A's name · K14 console A's address
//   changed, every device on B, under the bridge's other listeners (their keys hold it: they restart) ·
//   K15 a listener turned back on for another console A than it last ran for (three saves) · K16 the
//   bridge's own ports, interface and announcement changed under a running listener · K17 the same,
//   changed while that listener was off, then turned back on · K18 the bridge or a part of it (OSC,
//   native apps, discovery) turned off, with devices connected to it or not · K19 what bridged apps may change
//   restricted (safes mode, scope, the scene lock) or opened, live or while the bridge was off.
//   K20 a device profile's rights restricted or opened · K21 where devices go changed while no listener of
//   the bridge runs, then one turned back on · K22 the web origins the native bridge lets in.
//   Turning sync OFF is never gated, nor the whole bridge with nobody connected to it.
//
// Everything runs on a real WingPlugin (loopback mock console + meter simulator), its MCP tools
// over an in-memory transport, and its HTTP routes through a real McpGatewayServer (auth, the
// generic config route's 403 mapping). `existing` names a test elsewhere that already covers the
// case, usually with a regex or a fake context (its rows end in "[E]" in the run): the rows here add
// the exact text, the status and body shape, and the persistence check on the real plugin. A saved
// row checks the whole config, persisted and applied: the keys it names hold their new values,
// show mode is as the column toggles it, and nothing else changed.
//
// Not gated today, pinned as such so that gating them is a visible decision: a stored config
// applied at start (P14: there is no config reload), the bridge turned on in a process where it
// never ran (no last routing to compare with: P6.K9-fresh, P12.K9-fresh), the strips marked safe (P8,
// P10: but the last of the only writable ones), and turning sync, the whole bridge, or a part of it nobody is connected to, off.
//
// ONE INTENDED BEHAVIOUR CHANGE, made in the refactor's step 2 (refactor plan, item 3, "behaviour
// changes"): `ctx.updateConfig({ sync })` derived `syncSaved: "sync" in patch`, so ANY caller that
// passed a `sync` section skipped the sync gate without having checked anything (no such caller
// exists in src: the only one, saveSyncConfig, checks first). Now only a ShowModeClearance issued
// by the gate for the patch saved skips the gates: `syncSaved` no longer touches them, and the raw
// options are gone (setConfig takes the config alone, updateConfig a clearance alone). The rows
// that changed are marked `// CHANGED IN STEP 2`: the `updateConfig({ sync })` row is that change;
// the two rows next to it (setConfig's raw `syncSaved` / `bridgeConfirmed` options and
// updateConfig's `{ bridgeConfirmed: true }`) are the same change seen through the options it
// replaced. Every other row is unchanged. A clearance meeting another change than its own (a save
// landing between the check and the apply) is in wing-show-mode-race.test.ts; its own message, M8,
// is pinned below.
//
// A LATER ONE, round 7 (docs/sync.md): PUT /sync/config's whole settings with enabled: false and
// confirm: true, sent while sync is off (an older Sync tab's OFF button), no longer confirm their
// edits; P3.K10's confirmed column is marked `// CHANGED IN ROUND 7`, and P3.K10-save is the Save
// that does confirm them. Round 8: that refusal is M1b, which says how to confirm them (M1 told
// to send the same body again, refused again); marked `// CHANGED IN ROUND 8`.
//
// THE STATUS HARMONISATION (400 malformed, 422 a value refused, 403 show mode): the generic config
// route's show-mode refusal (P12, M2/M4) is answered 403 without `reasons` (it has no confirm), no
// longer 400; marked `// CHANGED IN THE STATUS HARMONISATION`. Text, body and class are unchanged.

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { expect } from "chai";
import express, { type Router } from "express";
import dgram from "node:dgram";
import fs from "node:fs";
import net from "node:net";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { freeNativePort } from "./free-native-port.js";
import { bridgeRecord } from "./gate-reasons.js";
import { ConfigStore, type ScopedConfigStore } from "../../../src/core/config-store.js";
import { EventBus } from "../../../src/core/event-bus.js";
import { McpGatewayServer } from "../../../src/core/mcp-gateway-server.js";
import type { ConfigPatchError, McpPlugin, PluginHealth } from "../../../src/core/plugin.js";
import { configureBridge, setBridgeProfiles, setBridgeSafes, WingBridge, WingBridgeConfirmRequiredError } from "../../../src/plugins/wing/wing-bridge.js";
import { BridgeProfileSchema, bridgeConfigDefaults, syncTurnedOff, type WingConfig } from "../../../src/plugins/wing/wing-config.js";
import { WingConfirmRequiredError, WingError, WingValueError } from "../../../src/plugins/wing/wing-errors.js";
import type { WingPluginContext } from "../../../src/plugins/wing/wing-plugin.js";
import { WingPlugin } from "../../../src/plugins/wing/wing-plugin.js";
import {
  confirmedDevicesNote,
  WingBridgeOriginsShowModeGateError,
  WingBridgeRightsShowModeGateError,
  WingBridgeShowModeGateError,
  WingConfigChangedMeanwhileError,
  WingSyncShowModeGateError,
  type BridgeRoutingGateOptions,
} from "../../../src/plugins/wing/wing-show-mode.js";
import { saveSyncConfig, WingSyncConfirmRequiredError, WingSyncOffSettingsConfirmRequiredError } from "../../../src/plugins/wing/wing-sync-ops.js";
import { assertShowModeAllows } from "../../../src/plugins/wing/wing-write.js";
import { reason } from "./gate-reasons.js";
import { WingMeterSimulator } from "./wing-meter-simulator.js";
import { WingMockServer } from "./wing-mock-server.js";

// ---------------------------------------------------------------------------------------------
// The messages, byte for byte. Literal text on purpose: a refactor that rewords one fails here.
// ---------------------------------------------------------------------------------------------

type MessageId = "M1" | "M1b" | "M2a" | "M2b" | "M3" | "M3b" | "M3c" | "M3d" | "M3e" | "M3f" | "M4a" | "M4b" | "M4c" | "M4d" | "M4e" | "M4f" | "M4g" | "M4h" | "M4i" | "M4j" | "M4k" | "M4l" | "M5" | "M6" | "M7" | "M8";

/** `shown` is the reasons as the errors list them: "a; b" (the matrix rows stay under six reasons). */
const MESSAGE: Record<MessageId, (shown: string) => string> = {
  M1: (shown) =>
    `Show mode is on and this sync change makes one console follow the other live (${shown}). Confirm with the operator, then send it again with confirm: true.`,
  M1b: (shown) =>
    `Show mode is on and this sync change makes one console follow the other live (${shown}). With enabled: false, confirm: true only confirms turning sync off, and sync is off: confirm with the operator, then send the settings again without enabled, with confirm: true (as the Sync tab's Save does), or reload the Sync tab.`,
  M2a: (shown) =>
    `Show mode is on and this config change makes one console follow the other live (${shown}). Turn sync off (Sync tab, or PUT /api/plugins/wing/sync/config with enabled: false) or show mode off before changing console A's address.`,
  M2b: (shown) =>
    `Show mode is on and this config change makes one console follow the other live (${shown}). Change sync settings through the Sync tab (PUT /api/plugins/wing/sync/config with confirm: true), not the plugin config.`,
  M3: (shown) =>
    `Show mode is on and this bridge change moves devices to another console (${shown}). Confirm with the operator, then send it again with confirm: true.`,
  M4a: (shown) =>
    `Show mode is on and console A's address is changing while bridged devices are routed to it (${shown}). Turn show mode off or the bridge off to move console A, then turn it back on.`,
  M4b: (shown) =>
    `Show mode is on and this config change moves bridged devices to another console (${shown}). Change it through the Bridge tab or the wing_bridge_* tools with confirm: true, not the plugin config.`,
  M4c: (shown) =>
    `Show mode is on and console A's discovery port is changing while the bridge answers discovery with it (${shown}). Turn show mode off or the bridge off to change it, then turn it back on.`,
  M4d: (shown) =>
    `Show mode is on and console A's address is changing while the bridge answers discovery in its name (${shown}). Turn show mode off or the bridge off to move console A, then turn it back on.`,
  M3b: (shown) =>
    `Show mode is on and this bridge change restarts what devices are connected to, or changes how they find it (${shown}). Confirm with the operator, then send it again with confirm: true.`,
  M4e: (shown) =>
    `Show mode is on and console A's address is changing while the bridge runs with it (${shown}). Turn show mode off or the bridge off to move console A, then turn it back on.`,
  M4f: (shown) =>
    `Show mode is on and a part of the bridge is being turned back on for another console A than it last ran for (${shown}). Turn it on through the Bridge tab or the wing_bridge_* tools with confirm: true, not the plugin config.`,
  M4g: (shown) =>
    `Show mode is on and this config change restarts what bridged devices are connected to, or changes how they find it (${shown}). Change it through the Bridge tab or the wing_bridge_* tools with confirm: true, not the plugin config.`,
  M3c: (shown) =>
    `Show mode is on and this bridge change turns off a part of the bridge connected devices use (${shown}). Confirm with the operator, then send it again with confirm: true.`,
  M3d: (shown) =>
    `Show mode is on and this bridge change makes more of the console read-only for bridged apps (${shown}). Confirm with the operator, then send it again with confirm: true.`,
  M3e: (shown) =>
    `Show mode is on and this bridge change turns off a part of the bridge connected devices use and makes more of the console read-only for bridged apps (${shown}). Confirm with the operator, then send it again with confirm: true.`,
  M4h: (shown) =>
    `Show mode is on and this config change turns off a part of the bridge connected devices use (${shown}). Change it through the Bridge tab or the wing_bridge_* tools with confirm: true, not the plugin config.`,
  M4i: (shown) =>
    `Show mode is on and this config change makes more of the console read-only for bridged apps (${shown}). Change it through the Bridge tab or the wing_bridge_* tools with confirm: true, not the plugin config.`,
  M3f: (shown) =>
    `Show mode is on and this bridge change turns the bridge off under connected devices (${shown}). Confirm with the operator, then send it again with confirm: true.`,
  M4l: (shown) =>
    `Show mode is on and this config change stops letting in web pages the native bridge lets in (${shown}). Turn show mode off to change bridgeAllowedOrigins, then turn it back on.`,
  M4j: (shown) =>
    `Show mode is on and this config change turns the bridge off under connected devices (${shown}). Change it through the Bridge tab or the wing_bridge_* tools with confirm: true, not the plugin config.`,
  // The OSC bridge's own switch is on the Config tab.
  M4k: (shown) =>
    `Show mode is on and this config change moves bridged devices to another console (${shown}). Change it through the Bridge and Config tabs or the wing_bridge_* tools with confirm: true, not a PUT of the whole plugin config.`,
  M5: () => "Show mode is on and this write is audible (/sync (strip writes on both consoles)). Confirm with the operator, then call again with confirm: true.",
  M6: () => "Show mode is on: a real sync rewrites strips. Send confirm: true to proceed (or dryRun: true).",
  M7: () => "Show mode is on and wing_channel_set_fader changes the sound. Confirm with the operator, then call again with confirm: true.",
  M8: (shown) =>
    `Show mode is on and the settings this change depends on (console addresses, sync, bridge routing and rights, show mode) changed after it was confirmed: what it does now (${shown}) needs a new confirmation. Review it with the operator against the current settings, then send it again with confirm: true.`,
};

/** The error class behind each config-gate message, and whether it carries `reasons`. */
const MESSAGE_CLASS: Partial<Record<MessageId, abstract new (...args: never[]) => Error>> = {
  M1: WingSyncConfirmRequiredError,
  M1b: WingSyncOffSettingsConfirmRequiredError,
  M2a: WingSyncShowModeGateError,
  M2b: WingSyncShowModeGateError,
  M3: WingBridgeConfirmRequiredError,
  M4a: WingBridgeShowModeGateError,
  M4b: WingBridgeShowModeGateError,
  M4c: WingBridgeShowModeGateError,
  M4d: WingBridgeShowModeGateError,
  M3b: WingBridgeConfirmRequiredError,
  M4e: WingBridgeShowModeGateError,
  M4f: WingBridgeShowModeGateError,
  M4g: WingBridgeShowModeGateError,
  M3c: WingBridgeConfirmRequiredError,
  M3d: WingBridgeConfirmRequiredError,
  M3e: WingBridgeConfirmRequiredError,
  M3f: WingBridgeConfirmRequiredError,
  M4h: WingBridgeShowModeGateError,
  M4j: WingBridgeShowModeGateError,
  M4k: WingBridgeShowModeGateError,
  M4i: WingBridgeRightsShowModeGateError,
  M4l: WingBridgeOriginsShowModeGateError,
  M8: WingConfigChangedMeanwhileError,
};

const SEVEN = ["r1", "r2", "r3", "r4", "r5", "r6", "r7"];

describe("show-mode matrix: the messages, byte for byte", () => {
  const cases: { name: string; make: (reasons: string[]) => Error & { reasons: string[] }; one: string[]; oneText: string; sevenText: string; className: string; confirmable: boolean }[] = [
    {
      name: "M1 WingSyncConfirmRequiredError",
      make: (r) => new WingSyncConfirmRequiredError(r),
      one: ["turns sync on"],
      oneText:
        "Show mode is on and this sync change makes one console follow the other live (turns sync on). Confirm with the operator, then send it again with confirm: true.",
      sevenText:
        "Show mode is on and this sync change makes one console follow the other live (r1; r2; r3; r4; r5; … 2 more). Confirm with the operator, then send it again with confirm: true.",
      className: "WingSyncConfirmRequiredError",
      confirmable: true,
    },
    {
      name: "M1b WingSyncOffSettingsConfirmRequiredError, the whole settings with enabled: false and confirm: true while sync is off",
      make: (r) => new WingSyncOffSettingsConfirmRequiredError(r),
      one: ["console B moved (10.0.0.2 -> 10.0.0.3) while devices are routed to it"],
      oneText:
        "Show mode is on and this sync change makes one console follow the other live (console B moved (10.0.0.2 -> 10.0.0.3) while devices are routed to it). With enabled: false, confirm: true only confirms turning sync off, and sync is off: confirm with the operator, then send the settings again without enabled, with confirm: true (as the Sync tab's Save does), or reload the Sync tab.",
      sevenText:
        "Show mode is on and this sync change makes one console follow the other live (r1; r2; r3; r4; r5; … 2 more). With enabled: false, confirm: true only confirms turning sync off, and sync is off: confirm with the operator, then send the settings again without enabled, with confirm: true (as the Sync tab's Save does), or reload the Sync tab.",
      className: "WingSyncOffSettingsConfirmRequiredError",
      confirmable: true,
    },
    {
      name: "M2a WingSyncShowModeGateError, console A's host only",
      make: (r) => new WingSyncShowModeGateError(r.map((text) => reason(text, "sync-console-a"))),
      one: ["console A host changed"],
      oneText:
        "Show mode is on and this config change makes one console follow the other live (console A host changed). Turn sync off (Sync tab, or PUT /api/plugins/wing/sync/config with enabled: false) or show mode off before changing console A's address.",
      sevenText: "",
      className: "WingSyncShowModeGateError",
      confirmable: false,
    },
    {
      name: "M2b WingSyncShowModeGateError",
      make: (r) => new WingSyncShowModeGateError(r.map((text) => reason(text))),
      one: ["turns sync on"],
      oneText:
        "Show mode is on and this config change makes one console follow the other live (turns sync on). Change sync settings through the Sync tab (PUT /api/plugins/wing/sync/config with confirm: true), not the plugin config.",
      sevenText:
        "Show mode is on and this config change makes one console follow the other live (r1; r2; r3; r4; r5; … 2 more). Change sync settings through the Sync tab (PUT /api/plugins/wing/sync/config with confirm: true), not the plugin config.",
      className: "WingSyncShowModeGateError",
      confirmable: false,
    },
    {
      name: "M3 WingBridgeConfirmRequiredError",
      make: (r) => new WingBridgeConfirmRequiredError(r),
      one: ["default console A -> B"],
      oneText:
        "Show mode is on and this bridge change moves devices to another console (default console A -> B). Confirm with the operator, then send it again with confirm: true.",
      sevenText:
        "Show mode is on and this bridge change moves devices to another console (r1; r2; r3; r4; r5; … 2 more). Confirm with the operator, then send it again with confirm: true.",
      className: "WingBridgeConfirmRequiredError",
      confirmable: true,
    },
    {
      name: "M4a WingBridgeShowModeGateError, console A moving",
      make: (r) => new WingBridgeShowModeGateError(r.map((text) => reason(text, "console-a"))),
      one: ["console A moved (10.0.0.1 -> 10.0.0.9) while devices are routed to it"],
      oneText:
        "Show mode is on and console A's address is changing while bridged devices are routed to it (console A moved (10.0.0.1 -> 10.0.0.9) while devices are routed to it). Turn show mode off or the bridge off to move console A, then turn it back on.",
      sevenText: "",
      className: "WingBridgeShowModeGateError",
      confirmable: false,
    },
    {
      name: "M4b WingBridgeShowModeGateError",
      make: (r) => new WingBridgeShowModeGateError(r.map((text) => reason(text))),
      one: ["default console A -> B"],
      oneText:
        "Show mode is on and this config change moves bridged devices to another console (default console A -> B). Change it through the Bridge tab or the wing_bridge_* tools with confirm: true, not the plugin config.",
      sevenText:
        "Show mode is on and this config change moves bridged devices to another console (r1; r2; r3; r4; r5; … 2 more). Change it through the Bridge tab or the wing_bridge_* tools with confirm: true, not the plugin config.",
      className: "WingBridgeShowModeGateError",
      confirmable: false,
    },
    {
      name: "M8 WingConfigChangedMeanwhileError, a confirmed change that a save landing first made another one for the gates",
      make: (r) => new WingConfigChangedMeanwhileError(r),
      one: ["turns sync on"],
      oneText:
        "Show mode is on and the settings this change depends on (console addresses, sync, bridge routing and rights, show mode) changed after it was confirmed: what it does now (turns sync on) needs a new confirmation. Review it with the operator against the current settings, then send it again with confirm: true.",
      sevenText:
        "Show mode is on and the settings this change depends on (console addresses, sync, bridge routing and rights, show mode) changed after it was confirmed: what it does now (r1; r2; r3; r4; r5; … 2 more) needs a new confirmation. Review it with the operator against the current settings, then send it again with confirm: true.",
      className: "WingConfigChangedMeanwhileError",
      confirmable: true,
    },
  ];

  for (const c of cases) {
    it(`${c.name}: text with one reason${c.sevenText ? " and with seven" : ""}, name, reasons, class chain`, () => {
      const one = c.make(c.one);
      expect(one.message).to.equal(c.oneText);
      expect(one.name).to.equal(c.className);
      expect(one.reasons).to.deep.equal(c.one);
      if (c.sevenText) {
        expect(c.make(SEVEN).message).to.equal(c.sevenText);
      }
      expect(one).to.be.instanceOf(WingValueError).and.instanceOf(WingError);
      // The generic route has no confirm: its refusals must never become a "send it again with confirm" 403.
      if (c.confirmable) {
        expect(one).to.be.instanceOf(WingConfirmRequiredError);
      } else {
        expect(one).to.not.be.instanceOf(WingConfirmRequiredError);
      }
    });
  }

  it("the variant of M2 is chosen by the reasons: host-only gives M2a, anything else with it gives M2b", () => {
    const host = reason("console A host changed", "sync-console-a");
    expect(new WingSyncShowModeGateError([host, host]).message).to.equal(MESSAGE.M2a("console A host changed; console A host changed"));
    expect(new WingSyncShowModeGateError([host, reason("master A -> B")]).message).to.equal(MESSAGE.M2b("console A host changed; master A -> B"));
  });

  it("the variant of M4 is chosen by the reasons: any 'console A moved' gives M4a", () => {
    const moved = "console A moved (a -> b) while devices are routed to it";
    expect(new WingBridgeShowModeGateError([reason("default console A -> B"), reason(moved, "console-a")]).message).to.equal(MESSAGE.M4a(`default console A -> B; ${moved}`));
  });

  it("the builders above agree with the literal texts (a sanity check of the table itself)", () => {
    for (const c of cases) {
      const id = c.name.slice(0, c.name.indexOf(" ")) as MessageId;
      expect(MESSAGE[id](c.one.join("; ")), id).to.equal(c.oneText);
      expect(c.make(c.one), id).to.be.instanceOf(MESSAGE_CLASS[id]!);
    }
  });

  it("M5 (assertShowModeAllows, wing_sync_now): five paths shown, then ', …'; a plain WingValueError", () => {
    const ctx = { getConfig: () => ({ showMode: true }) } as unknown as WingPluginContext;
    const thrown = (paths: string[]): Error => {
      try {
        assertShowModeAllows(ctx, paths, undefined);
      } catch (err) {
        return err as Error;
      }
      throw new Error("not refused");
    };
    expect(thrown(["/sync (strip writes on both consoles)"]).message).to.equal(MESSAGE.M5(""));
    const six = thrown(["/a", "/b", "/c", "/d", "/e", "/f"]);
    expect(six.message).to.equal("Show mode is on and this write is audible (/a, /b, /c, /d, /e, …). Confirm with the operator, then call again with confirm: true.");
    expect(six).to.be.instanceOf(WingValueError).and.not.instanceOf(WingConfirmRequiredError);
    expect(six.name).to.equal("WingValueError");
    expect(() => assertShowModeAllows(ctx, ["/a"], true)).to.not.throw();
    expect(() => assertShowModeAllows({ getConfig: () => ({ showMode: false }) } as unknown as WingPluginContext, ["/a"], undefined)).to.not.throw();
  });
});

// ---------------------------------------------------------------------------------------------
// The rig: a real plugin per row, its tools, and its routes behind a real gateway.
// ---------------------------------------------------------------------------------------------

async function freeUdpPort(): Promise<number> {
  const socket = dgram.createSocket("udp4");
  await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", () => resolve()));
  const { port } = socket.address() as AddressInfo;
  await new Promise<void>((resolve) => socket.close(() => resolve()));
  return port;
}

function memoryStore(initial: unknown): ScopedConfigStore & { stored: () => WingConfig } {
  let stored = initial;
  return {
    get: () => stored,
    set: async (config: unknown) => {
      stored = config;
    },
    stored: () => stored as WingConfig,
  };
}

/**
 * The gateway is built once, with its plugin list fixed; this stands in for "the wing plugin" and
 * forwards to the WingPlugin of the current row, its routes included. It also keeps the error the
 * generic config route got, to check its class (the route itself answers 403 with the text only).
 */
class CurrentWingPlugin implements McpPlugin {
  readonly id = "wing";
  readonly name = "WING (show-mode matrix)";
  plugin: WingPlugin | null = null;
  lastSetConfigError: unknown = undefined;
  private router: Router = express.Router();

  use(plugin: WingPlugin): void {
    this.plugin = plugin;
    this.lastSetConfigError = undefined;
    const router = express.Router();
    plugin.registerHttpRoutes(router);
    this.router = router;
  }
  private get current(): WingPlugin {
    if (!this.plugin) {
      throw new Error("no plugin booted");
    }
    return this.plugin;
  }
  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  getHealth(): Promise<PluginHealth> {
    return this.current.getHealth();
  }
  registerTools(server: McpServer): void {
    this.current.registerTools(server);
  }
  getConfigSchema(): object {
    return this.current.getConfigSchema();
  }
  getConfig(): unknown {
    return this.current.getConfig();
  }
  async setConfig(config: unknown): Promise<void> {
    try {
      await this.current.setConfig(config);
    } catch (err) {
      this.lastSetConfigError = err;
      throw err;
    }
  }
  configRefusal(err: unknown): ConfigPatchError | undefined {
    return this.current.configRefusal(err);
  }
  registerHttpRoutes(router: Router): void {
    router.use((req, res, next) => this.router(req, res, next));
  }
}

const AUTH = "show-mode-matrix-token";

// ---- fixtures -------------------------------------------------------------------------------

const SYNC_ON = {
  enabled: true,
  peerHost: "10.0.0.2",
  peerOscPort: 2223,
  master: "A",
  direction: "toSlave",
  scopes: ["eq"],
  syncAll: false,
  strips: [{ kind: "ch", a: 1, direction: "inherit", scopes: "inherit" }],
} as const;
const SYNC_OFF = { ...SYNC_ON, enabled: false, strips: [] };
/** SYNC_OFF as the Sync tab's Save sends it: the whole settings, `enabled` left out. */
const SYNC_OFF_SETTINGS: Record<string, unknown> = Object.fromEntries(Object.entries(SYNC_OFF).filter(([key]) => key !== "enabled"));
const MON_B = { id: "mon", name: "Monitors", match: { ip: "10.0.0.7" }, mode: "safes", console: "B" } as const;
const KEYS_A = { id: "keys", name: "Keys", match: { ip: "10.0.0.8" }, mode: "safes", console: "A" } as const;
const DRUMS_A = { id: "drums", name: "Drums", match: { ip: "10.0.0.9" }, mode: "safes", console: "A" } as const;
/** A profile or a strip as saved: the schema's defaults filled in. */
const PROFILE = (profile: Json): Json => BridgeProfileSchema.parse(profile);
const STRIP = (kind: string, a: number): Json => ({ kind, a, direction: "inherit", scopes: "inherit" });
/** The bridge on, a device routed to console B (sync off: B is only the bridge's second console). */
const ROUTED_TO_B = { bridgeEnabled: true, sync: SYNC_OFF, bridgeProfiles: [MON_B] };
/** The native bridge on, answering discovery as console A (its port: boot's bridgeNativePort). */
const BRIDGE_DISCOVERY = { bridgeEnabled: true, bridgeNative: true, bridgeDiscovery: true, discoveryPort: 2222, sync: SYNC_OFF };
/** The same, every device routed to console B. */
const DISCOVERY_ALL_ON_B = { ...BRIDGE_DISCOVERY, bridgeDefaultConsole: "B" };
const BRIDGE_ON = { bridgeEnabled: true, sync: SYNC_OFF };

// ---- rows -----------------------------------------------------------------------------------

type Json = Record<string, unknown>;
type Show = "off" | "on" | "off->on" | "on->off";
/** How `confirm` rides: absent, `confirm: true` where the path takes it, a string, or the query. */
type Confirm = "absent" | "true" | 'string "true"' | "?confirm=1" | "?confirm=true" | "?confirm=yes";

type Send =
  | { kind: "tool"; name: string; args: Json }
  | { kind: "http"; method: "PUT" | "POST" | "DELETE"; route: string; body?: Json }
  /** P12: PUT /api/plugins/wing/config with the stored config edited. */
  | { kind: "generic"; edit: (c: WingConfig) => Json }
  /** P13: the plugin context's updateConfig, with whatever options are given. */
  | { kind: "update"; patch: (c: WingConfig) => Json; opts?: unknown }
  /** P13: plugin.setConfig, handed the options it took before step 2 (it takes the config alone now). */
  | { kind: "setConfig"; edit: (c: WingConfig) => Json; opts: unknown };

type Expect =
  | { saved: [string, unknown][] }
  /** wing_sync_now / POST /sync/now: went past the gate (the report itself is not the point). */
  | { ran: true }
  | { refused: MessageId; reasons: string[] };

interface Column {
  show: Show;
  confirm: Confirm;
  expect: Expect;
  /** Marks a row whose expectation the refactor's step 2 changed on purpose (see the header). */
  changedInStep2?: true;
}

interface Case {
  id: string;
  path: string;
  change: string;
  /** Stored config at boot, laid over the base (show mode comes from the column). */
  given: Json;
  /** Run before the row, confirmed, to reach a state a boot cannot give (the bridge's last routing). */
  prepare?: Send[];
  /** Devices connected to the bridge for real, after `prepare`: OSC apps (a datagram each) and tablets (a TCP connection each). */
  connect?: { osc?: number; native?: number };
  /** Of them, those the change cuts off: the HTTP refusal says how many. */
  cutOff?: number;
  send: Send;
  columns: Column[];
  /** What a save records of the parts of the bridge that do not run after it but did before (bridgeRecord). */
  offParts?: (before: WingConfig) => Parameters<typeof bridgeRecord>[1];
  /** E: an existing test elsewhere already covers this case (where, and how loosely). */
  existing?: string;
}

const saved = (...pairs: [string, unknown][]): Expect => ({ saved: pairs });
const refused = (message: MessageId, ...reasons: string[]): Expect => ({ refused: message, reasons });
const RAN: Expect = { ran: true };
const off = (outcome: Expect): Column => ({ show: "off", confirm: "absent", expect: outcome });
const on = (outcome: Expect): Column => ({ show: "on", confirm: "absent", expect: outcome });
const onConfirmed = (outcome: Expect): Column => ({ show: "on", confirm: "true", expect: outcome });
const at = (show: Show, confirm: Confirm, outcome: Expect): Column => ({ show, confirm, expect: outcome });

const tool = (name: string, args: Json): Send => ({ kind: "tool", name, args });
const http = (method: "PUT" | "POST" | "DELETE", route: string, body?: Json): Send => ({ kind: "http", method, route, ...(body ? { body } : {}) });
const generic = (edit: (c: WingConfig) => Json): Send => ({ kind: "generic", edit });
const withSync = (c: WingConfig, sync: Json): Json => ({ ...c, sync: { ...c.sync, ...sync } });

const CONSOLE_B_MOVED = "console B moved (10.0.0.2 -> 10.0.0.3) while devices are routed to it";
const CONSOLE_A_CLEARED = "console A moved (127.0.0.1 -> none) while devices are routed to it";
const CONSOLE_A_CLEARED_DISCOVERY = "console A moved (127.0.0.1 -> none) while tablets find the bridge through it";

const CONSOLE_A_CLEARED_LISTENERS = "console A moved (127.0.0.1 -> none) while the bridge runs with its address (OSC bridge, native bridge): connected devices are cut off";
const consoleABackOn = (parts: string): string => `console A moved (127.0.0.1 -> 127.0.0.2) since the bridge last ran with its address (${parts}, turned back on)`;
/** Several settings in one step: show mode off, `change`, show mode on again. */
const withShowModeOff = (change: Json): Send[] => [generic((c) => ({ ...c, showMode: false })), generic((c) => ({ ...c, ...change })), generic((c) => ({ ...c, showMode: true }))];

const DISCOVERY_MOVED = "console A's discovery port changed (2222 -> 2300): tablets no longer find the bridge in their list unless the console answers there, but connected ones stay connected";
const DISCOVERY_BACK_ON = "console A's discovery port changed (2222 -> 2300) since discovery last ran: tablets no longer find the bridge in their list unless the console answers there, but connected ones stay connected";

/** The native bridge as it ran before a save cleared console A's host, and its discovery with it. */
const nativeRan = (before: WingConfig, discovery: boolean): Parameters<typeof bridgeRecord>[1] => {
  const consoleA = { host: "127.0.0.1", oscPort: before.oscPort };
  return {
    lastNativePort: before.meterTcpPort,
    ...(discovery ? { lastDiscoveryPort: 2222 } : {}),
    lastConsoleA: { native: consoleA, ...(discovery ? { discovery: consoleA } : {}) },
    lastListeners: {
      native: { port: before.bridgeNativePort, bindAddress: "127.0.0.1" },
      ...(discovery ? { discovery: { name: "", advertiseHost: "", serialMode: "derived" } } : {}),
    },
  };
};

// The marked strips' and the scene lock's reasons (K19).
const ONLY_ONES = "the marked strips will be the only ones bridged apps can change: everything else will become read-only for them";
const NONE_MARKED = "only marked strips will be writable, and none is marked: everything will become read-only for bridged apps";
const NOW_PROTECTED = "the marked strips will be protected: they will become read-only for bridged apps, which will be able to change the others instead";
const MIX_ONLY = "bridged apps will only be able to mix on the marked strips: the rest of them (a channel's EQ and dynamics, a bus's own sends) will become read-only";
const SCENES_LOCKED = "scene recall and console config will be locked for bridged apps while any strip is safe";
/** Channel 1 marked. */
const CH1 = { bridgeSafes: { ch: [1], aux: [], bus: [], main: [], mtx: [], dca: [] } };

/** Bus 3 marked. */
const BUS3 = { bridgeSafes: { ...CH1.bridgeSafes, ch: [], bus: [3] } };
const EMPTIED = "no strip will be marked any more, and only marked strips are writable: everything will become read-only for bridged apps";
/** The profile of KEYS_A restricted (K20). */
const KEYS_ONLY_BUS3 = { ...KEYS_A, mode: "allow", allow: { bus: [3] } };
const KEYS_ALL_SAFE = { ...KEYS_A, safes: { ch: Array.from({ length: 40 }, (_, i) => i + 1) } };
const EVERYONE_BUS3 = { id: "all", name: "Everyone", match: {}, mode: "allow", allow: { bus: [3] }, console: "A" };
const ORIGINS_EMPTIED = "no web page's address will be allowed on the native bridge any more (https://ipad.local): an app that opens from there will be refused when it reconnects";
const KEYS_ONLY = 'profile "Keys" will let its devices change less: they will only be able to change the strips it lists';
const KEYS_LESS = 'profile "Keys" will let its devices change less: more of the console will become read-only for them';
const EVERYONE_ONLY = 'profile "Everyone" will apply to every device no other profile recognises: they will only be able to change the strips it lists';
const BRIDGE_OFF = (devices: string): string => `the bridge will be turned off: ${devices} will be disconnected`;
const LISTENER_BACK_ON = "a part of the bridge turned back on with a routing other than the one it last ran with";

/** The OSC bridge, or discovery, as it ran before a save turned it off alone. */
const oscRan = (before: WingConfig): Parameters<typeof bridgeRecord>[1] => ({
  lastConsoleA: { osc: { host: "127.0.0.1", oscPort: before.oscPort } },
  lastListeners: { osc: { port: before.bridgeOscPort, bindAddress: "127.0.0.1" } },
});
const discoveryRan = (before: WingConfig): Parameters<typeof bridgeRecord>[1] => ({
  lastDiscoveryPort: 2222,
  lastConsoleA: { discovery: { host: "127.0.0.1", oscPort: before.oscPort } },
  lastListeners: { discovery: { name: "", advertiseHost: "", serialMode: "derived" } },
});

const CASES: Case[] = [
  // ---- P1 wing_sync_configure -------------------------------------------------------------------
  {
    id: "P1.K1", path: "P1 wing_sync_configure", change: "K1 sync turned on",
    given: { sync: SYNC_OFF }, send: tool("wing_sync_configure", { enabled: true }),
    columns: [off(saved(["sync.enabled", true])), on(refused("M1", "turns sync on")), onConfirmed(saved(["sync.enabled", true]))],
    existing: "wing-sync-api.test.ts:164 (fake ctx, /Show mode is on/)",
  },
  {
    id: "P1.K2a", path: "P1 wing_sync_configure", change: "K2 master changed (the strip's toSlave edge flips)",
    given: { sync: SYNC_ON }, send: tool("wing_sync_configure", { master: "B" }),
    columns: [off(saved(["sync.master", "B"])), on(refused("M1", "master A -> B", "ch 1 gains B->A")), onConfirmed(saved(["sync.master", "B"]))],
    existing: "wing-sync-api.test.ts:164 (regex)",
  },
  {
    id: "P1.K2b", path: "P1 wing_sync_configure", change: "K2 direction changed (the inheriting strip gains an edge)",
    given: { sync: SYNC_ON }, send: tool("wing_sync_configure", { direction: "both" }),
    columns: [
      off(saved(["sync.direction", "both"])),
      on(refused("M1", "direction toSlave -> both", "ch 1 gains B->A")),
      onConfirmed(saved(["sync.direction", "both"])),
    ],
    existing: "wing-sync-api.test.ts:164 (regex)",
  },
  {
    id: "P1.K3", path: "P1 wing_sync_configure", change: "K3 peer host changed",
    given: { sync: SYNC_ON }, send: tool("wing_sync_configure", { peerHost: "10.0.0.3" }),
    columns: [
      off(saved(["sync.peerHost", "10.0.0.3"])),
      on(refused("M1", "peer changed (10.0.0.2:2223 -> 10.0.0.3:2223)")),
      onConfirmed(saved(["sync.peerHost", "10.0.0.3"])),
    ],
    existing: "wing-sync-api.test.ts:164 (regex)",
  },
  {
    id: "P1.K4", path: "P1 wing_sync_configure", change: "K4 a global scope widened",
    given: { sync: SYNC_ON }, send: tool("wing_sync_configure", { scopes: ["eq", "fader"] }),
    columns: [off(saved(["sync.scopes", ["eq", "fader"]])), on(refused("M1", "ch 1 gains fader")), onConfirmed(saved(["sync.scopes", ["eq", "fader"]]))],
    existing: "wing-sync-api.test.ts:164 (regex)",
  },
  {
    id: "P1.K5a", path: "P1 wing_sync_configure", change: "K5 scopes narrowed",
    given: { sync: { ...SYNC_ON, scopes: ["eq", "dyn"] } }, send: tool("wing_sync_configure", { scopes: ["eq"] }),
    columns: [off(saved(["sync.scopes", ["eq"]])), on(saved(["sync.scopes", ["eq"]])), onConfirmed(saved(["sync.scopes", ["eq"]]))],
    existing: "wing-sync-api.test.ts:164 (partly)",
  },
  {
    id: "P1.K5b", path: "P1 wing_sync_configure", change: "K5 sync turned off (never gated)",
    given: { ...ROUTED_TO_B, sync: SYNC_ON }, send: tool("wing_sync_configure", { enabled: false }),
    columns: [off(saved(["sync.enabled", false])), on(saved(["sync.enabled", false])), onConfirmed(saved(["sync.enabled", false]))],
    existing: "wing-sync-api.test.ts:164 (fake ctx, no bridge)",
  },
  {
    id: "P1.K10", path: "P1 wing_sync_configure", change: "K10 console B moved while a device is routed to it (sync off): the SYNC error class",
    given: ROUTED_TO_B, send: tool("wing_sync_configure", { peerHost: "10.0.0.3" }),
    cutOff: 0,
    columns: [off(saved(["sync.peerHost", "10.0.0.3"])), on(refused("M1", CONSOLE_B_MOVED)), onConfirmed(saved(["sync.peerHost", "10.0.0.3"]))],
    existing: "wing-plugin-bridge-config.test.ts:274 (/console B moved/)",
  },
  {
    id: "P1.K3+K10", path: "P1 wing_sync_configure", change: "K3 + K10 peer changed with sync on and a device on B: sync reasons first, then bridge ones",
    given: { ...ROUTED_TO_B, sync: SYNC_ON }, send: tool("wing_sync_configure", { peerHost: "10.0.0.3" }),
    cutOff: 0,
    columns: [on(refused("M1", "peer changed (10.0.0.2:2223 -> 10.0.0.3:2223)", CONSOLE_B_MOVED)), onConfirmed(saved(["sync.peerHost", "10.0.0.3"]))],
  },

  // ---- P2 wing_sync_strip_set -------------------------------------------------------------------
  {
    id: "P2.K4a", path: "P2 wing_sync_strip_set", change: "K4 a strip starts syncing",
    given: { sync: SYNC_ON }, send: tool("wing_sync_strip_set", { kind: "ch", a: 2 }),
    columns: [off(saved(["sync.strips.1", STRIP("ch", 2)])), on(refused("M1", "ch 2 starts syncing to ch 2")), onConfirmed(saved(["sync.strips.1", STRIP("ch", 2)]))],
    existing: "wing-sync-api.test.ts:164 (regex)",
  },
  {
    id: "P2.K4b", path: "P2 wing_sync_strip_set", change: "K4 a strip remapped to another strip of B",
    given: { sync: SYNC_ON }, send: tool("wing_sync_strip_set", { kind: "ch", a: 1, b: 5 }),
    columns: [off(saved(["sync.strips.0.b", 5])), on(refused("M1", "ch 1 starts syncing to ch 5")), onConfirmed(saved(["sync.strips.0.b", 5]))],
  },
  {
    id: "P2.K4c", path: "P2 wing_sync_strip_set", change: "K4 a strip gains an edge",
    given: { sync: SYNC_ON }, send: tool("wing_sync_strip_set", { kind: "ch", a: 1, direction: "both" }),
    columns: [off(saved(["sync.strips.0.direction", "both"])), on(refused("M1", "ch 1 gains B->A")), onConfirmed(saved(["sync.strips.0.direction", "both"]))],
  },
  {
    id: "P2.K4d", path: "P2 wing_sync_strip_set", change: "K4 a strip gains a scope",
    given: { sync: SYNC_ON }, send: tool("wing_sync_strip_set", { kind: "ch", a: 1, scopes: ["eq", "fader"] }),
    columns: [off(saved(["sync.strips.0.scopes", ["eq", "fader"]])), on(refused("M1", "ch 1 gains fader")), onConfirmed(saved(["sync.strips.0.scopes", ["eq", "fader"]]))],
    existing: "wing-sync-api.test.ts:164 (regex)",
  },
  {
    id: "P2.K5", path: "P2 wing_sync_strip_set", change: "K5 a strip removed",
    given: { sync: SYNC_ON }, send: tool("wing_sync_strip_set", { kind: "ch", a: 1, remove: true }),
    columns: [off(saved(["sync.strips", []])), on(saved(["sync.strips", []])), onConfirmed(saved(["sync.strips", []]))],
    existing: "wing-sync-api.test.ts:164",
  },

  // ---- P3 PUT /sync/config -----------------------------------------------------------------------
  {
    id: "P3.K1", path: "P3 PUT /sync/config", change: "K1 sync turned on (with a strip)",
    given: { sync: SYNC_OFF }, send: http("PUT", "/sync/config", { ...SYNC_ON }),
    columns: [
      off(saved(["sync.enabled", true], ["sync.strips", [STRIP("ch", 1)]])),
      on(refused("M1", "turns sync on", "ch 1 starts syncing to ch 1")),
      onConfirmed(saved(["sync.enabled", true], ["sync.strips", [STRIP("ch", 1)]])),
      at("on", 'string "true"', refused("M1", "turns sync on", "ch 1 starts syncing to ch 1")),
    ],
    existing: "wing-sync-api.test.ts:288 (fake ctx, regex); the string confirm is new",
  },
  {
    id: "P3.K2", path: "P3 PUT /sync/config", change: "K2 master changed (the strip's toSlave edge flips)",
    given: { sync: SYNC_ON }, send: http("PUT", "/sync/config", { ...SYNC_ON, master: "B" }),
    columns: [off(saved(["sync.master", "B"])), on(refused("M1", "master A -> B", "ch 1 gains B->A")), onConfirmed(saved(["sync.master", "B"]))],
  },
  {
    id: "P3.K3", path: "P3 PUT /sync/config", change: "K3 peer port changed",
    given: { sync: SYNC_ON }, send: http("PUT", "/sync/config", { ...SYNC_ON, peerOscPort: 2224 }),
    columns: [off(saved(["sync.peerOscPort", 2224])), on(refused("M1", "peer changed (10.0.0.2:2223 -> 10.0.0.2:2224)")), onConfirmed(saved(["sync.peerOscPort", 2224]))],
  },
  {
    id: "P3.K4", path: "P3 PUT /sync/config", change: "K4 a strip added",
    given: { sync: SYNC_ON }, send: http("PUT", "/sync/config", { ...SYNC_ON, strips: [...SYNC_ON.strips, { kind: "aux", a: 2, direction: "inherit", scopes: "inherit" }] }),
    columns: [off(saved(["sync.strips.1", STRIP("aux", 2)])), on(refused("M1", "aux 2 starts syncing to aux 2")), onConfirmed(saved(["sync.strips.1", STRIP("aux", 2)]))],
  },
  {
    id: "P3.K10", path: "P3 PUT /sync/config", change: "K10 console B moved while a device is routed to it",
    given: ROUTED_TO_B, send: http("PUT", "/sync/config", { ...SYNC_OFF, peerHost: "10.0.0.3" }),
    // CHANGED IN ROUND 7: sent while sync is off, the whole settings with enabled: false and
    // confirm: true are what an older Sync tab's OFF button sends; that confirm was taken for the edit
    // (saved). It is asked for again; the Save, which leaves enabled out, confirms it (P3.K10-save).
    // CHANGED IN ROUND 8: asked with M1b, which says so (M1 said to send it again with confirm: true).
    cutOff: 0,
    columns: [off(saved(["sync.peerHost", "10.0.0.3"])), on(refused("M1", CONSOLE_B_MOVED)), onConfirmed(refused("M1b", CONSOLE_B_MOVED))],
  },
  {
    id: "P3.K10-save", path: "P3 PUT /sync/config", change: "K10 console B moved, the whole settings without enabled (the Sync tab's Save)",
    given: ROUTED_TO_B, send: http("PUT", "/sync/config", { ...SYNC_OFF_SETTINGS, peerHost: "10.0.0.3" }),
    cutOff: 0,
    columns: [off(saved(["sync.peerHost", "10.0.0.3"])), on(refused("M1", CONSOLE_B_MOVED)), onConfirmed(saved(["sync.peerHost", "10.0.0.3"]))],
  },
  {
    id: "P3.K5a", path: "P3 PUT /sync/config", change: "K5 a bare { enabled: false } (the panic switch)",
    given: { sync: SYNC_ON }, send: http("PUT", "/sync/config", { enabled: false }),
    columns: [off(saved(["sync.enabled", false], ["sync.peerHost", "10.0.0.2"])), on(saved(["sync.enabled", false], ["sync.strips.0.a", 1]))],
    existing: "wing-sync-api.test.ts:307 (show off)",
  },
  {
    id: "P3.K5b", path: "P3 PUT /sync/config", change: "K5 the whole settings turning sync off, nothing else changed",
    given: { sync: SYNC_ON }, send: http("PUT", "/sync/config", { ...SYNC_ON, enabled: false }),
    columns: [off(saved(["sync.enabled", false], ["sync.scopes", ["eq"]])), on(saved(["sync.enabled", false], ["sync.scopes", ["eq"]])), onConfirmed(saved(["sync.enabled", false]))],
    existing: "wing-show-mode-race.test.ts E8 (saveSyncConfig: the races; with other changes refused, or the OFF with confirm: true)",
  },

  // ---- P4 wing_sync_now, P5 POST /sync/now (audible-write rule, not a config gate) ----------------
  {
    id: "P4", path: "P4 wing_sync_now", change: "a real run",
    given: { sync: SYNC_OFF }, send: tool("wing_sync_now", {}),
    columns: [off(RAN), on(refused("M5")), onConfirmed(RAN)],
    existing: "wing-sync-api.test.ts:146 (regex)",
  },
  {
    id: "P4.dry", path: "P4 wing_sync_now", change: "a dry run",
    given: { sync: SYNC_OFF }, send: tool("wing_sync_now", { dryRun: true }),
    columns: [off(RAN), on(RAN)],
    existing: "wing-sync-api.test.ts:146",
  },
  {
    id: "P5", path: "P5 POST /sync/now", change: "a real run: 403 WITHOUT a reasons key",
    given: { sync: SYNC_OFF }, send: http("POST", "/sync/now", {}),
    columns: [off(RAN), on(refused("M6", "every synced strip will be rewritten on the console its direction targets")), onConfirmed(RAN)],
    existing: "wing-sync-api.test.ts:373 (status only)",
  },
  {
    id: "P5.dry", path: "P5 POST /sync/now", change: "a dry run",
    given: { sync: SYNC_OFF }, send: http("POST", "/sync/now", { dryRun: true }),
    columns: [off(RAN), on(RAN)],
    existing: "wing-sync-api.test.ts:373",
  },

  // ---- P6 wing_bridge_configure, P9 POST /bridge ------------------------------------------------
  {
    id: "P6.K7", path: "P6 wing_bridge_configure", change: "K7 default console A -> B",
    given: BRIDGE_ON, send: tool("wing_bridge_configure", { defaultConsole: "B" }),
    columns: [off(saved(["bridgeDefaultConsole", "B"])), on(refused("M3", "default console A -> B")), onConfirmed(saved(["bridgeDefaultConsole", "B"]))],
  },
  {
    id: "P6.K9", path: "P6 wing_bridge_configure", change: "K9 turned back on with another routing than it last ran with",
    given: ROUTED_TO_B,
    prepare: [tool("wing_bridge_configure", { enabled: false }), tool("wing_bridge_set_profiles", { profiles: [{ ...MON_B, console: "A" }] })],
    send: tool("wing_bridge_configure", { enabled: true }),
    columns: [
      off(saved(["bridgeEnabled", true])),
      on(refused("M3", "bridge turned on with a routing other than the one it last ran with", 'profile "Monitors" console B -> A')),
      onConfirmed(saved(["bridgeEnabled", true])),
    ],
    existing: "wing-plugin-bridge-config.test.ts:278 (regex)",
  },
  {
    id: "P6.K9-fresh", path: "P6 wing_bridge_configure", change: "bridge turned on in a process where it never ran, devices routed to B: not gated (no last routing)",
    given: { ...ROUTED_TO_B, bridgeEnabled: false }, send: tool("wing_bridge_configure", { enabled: true }),
    columns: [off(saved(["bridgeEnabled", true])), on(saved(["bridgeEnabled", true]))],
  },
  {
    id: "P6.off", path: "P6 wing_bridge_configure", change: "bridge turned off with devices on B (never gated)",
    given: ROUTED_TO_B, send: tool("wing_bridge_configure", { enabled: false }),
    columns: [off(saved(["bridgeEnabled", false])), on(saved(["bridgeEnabled", false])), onConfirmed(saved(["bridgeEnabled", false]))],
  },
  {
    id: "P6.K11", path: "P6 wing_bridge_configure", change: "K11 the bridge's name, devices on B",
    given: ROUTED_TO_B, send: tool("wing_bridge_configure", { name: "FOH" }),
    columns: [off(saved(["bridgeName", "FOH"])), on(saved(["bridgeName", "FOH"])), onConfirmed(saved(["bridgeName", "FOH"]))],
  },
  {
    id: "P9.K7", path: "P9 POST /bridge", change: "K7 default console A -> B",
    given: BRIDGE_ON, send: http("POST", "/bridge", { defaultConsole: "B" }),
    columns: [
      off(saved(["bridgeDefaultConsole", "B"])),
      on(refused("M3", "default console A -> B")),
      onConfirmed(saved(["bridgeDefaultConsole", "B"])),
      // POST /bridge reads confirm from the body only.
      at("on", "?confirm=1", refused("M3", "default console A -> B")),
    ],
    existing: "wing-http-routes.test.ts:425-432 (fake ctx, status only)",
  },
  {
    id: "P9.off", path: "P9 POST /bridge", change: "bridge turned off with devices on B (never gated)",
    given: ROUTED_TO_B, send: http("POST", "/bridge", { enabled: false }),
    columns: [on(saved(["bridgeEnabled", false]))],
  },

  // ---- P7 wing_bridge_set_profiles, P11 /bridge/profiles ------------------------------------------
  {
    id: "P7.K8a", path: "P7 wing_bridge_set_profiles", change: "K8 a profile added on B",
    given: BRIDGE_ON, send: tool("wing_bridge_set_profiles", { profiles: [MON_B] }),
    columns: [off(saved(["bridgeProfiles", [PROFILE(MON_B)]])), on(refused("M3", 'new profile "Monitors" on console B')), onConfirmed(saved(["bridgeProfiles", [PROFILE(MON_B)]]))],
    existing: "wing-plugin-bridge-config.test.ts:256 (regex)",
  },
  {
    id: "P7.K8b", path: "P7 wing_bridge_set_profiles", change: "K8 a profile's console B -> A",
    given: ROUTED_TO_B, send: tool("wing_bridge_set_profiles", { mode: "upsert", profiles: [{ ...MON_B, console: "A" }] }),
    columns: [off(saved(["bridgeProfiles.0.console", "A"])), on(refused("M3", 'profile "Monitors" console B -> A')), onConfirmed(saved(["bridgeProfiles.0.console", "A"]))],
  },
  {
    id: "P7.K8c", path: "P7 wing_bridge_set_profiles", change: "K8 a B profile's criteria changed",
    given: ROUTED_TO_B, send: tool("wing_bridge_set_profiles", { mode: "upsert", profiles: [{ ...MON_B, match: { ip: "10.0.0.17" } }] }),
    columns: [
      off(saved(["bridgeProfiles.0.match.ip", "10.0.0.17"])),
      on(refused("M3", 'profile "Monitors" now matches other devices (console B)')),
      onConfirmed(saved(["bridgeProfiles.0.match.ip", "10.0.0.17"])),
    ],
  },
  {
    id: "P7.K8d", path: "P7 wing_bridge_set_profiles", change: "K8 a B profile removed",
    given: ROUTED_TO_B, send: tool("wing_bridge_set_profiles", { mode: "remove", ids: ["mon"] }),
    columns: [
      off(saved(["bridgeProfiles", []])),
      on(refused("M3", `profile "Monitors" removed: its devices go from console B to another profile's or A`)),
      onConfirmed(saved(["bridgeProfiles", []])),
    ],
  },
  {
    id: "P7.K8e", path: "P7 wing_bridge_set_profiles", change: "K8 profiles reordered, one on B",
    given: { ...ROUTED_TO_B, bridgeProfiles: [MON_B, KEYS_A] }, send: tool("wing_bridge_set_profiles", { profiles: [KEYS_A, MON_B] }),
    columns: [
      off(saved(["bridgeProfiles", [PROFILE(KEYS_A), PROFILE(MON_B)]])),
      on(refused("M3", "profiles reordered: a tie between equally specific profiles may now go the other way")),
      onConfirmed(saved(["bridgeProfiles", [PROFILE(KEYS_A), PROFILE(MON_B)]])),
    ],
  },
  {
    id: "P7.K11", path: "P7 wing_bridge_set_profiles", change: "K11 a B profile renamed",
    given: ROUTED_TO_B, send: tool("wing_bridge_set_profiles", { mode: "upsert", profiles: [{ ...MON_B, name: "Monitor desk" }] }),
    columns: [off(saved(["bridgeProfiles.0.name", "Monitor desk"])), on(saved(["bridgeProfiles.0.name", "Monitor desk"]))],
    existing: "wing-plugin-bridge-config.test.ts:264",
  },
  {
    id: "P7.K8-A-only", path: "P7 wing_bridge_set_profiles", change: "K8 a profile added with every device on A before and after: nobody moves console",
    given: { ...BRIDGE_ON, bridgeProfiles: [KEYS_A] }, send: tool("wing_bridge_set_profiles", { mode: "upsert", profiles: [DRUMS_A] }),
    columns: [off(saved(["bridgeProfiles", [PROFILE(KEYS_A), PROFILE(DRUMS_A)]])), on(saved(["bridgeProfiles", [PROFILE(KEYS_A), PROFILE(DRUMS_A)]]))],
  },
  {
    id: "P11.PUT.K8a", path: "P11 PUT /bridge/profiles", change: "K8 a profile added on B",
    given: BRIDGE_ON, send: http("PUT", "/bridge/profiles", { profiles: [MON_B] }),
    columns: [
      off(saved(["bridgeProfiles", [PROFILE(MON_B)]])),
      on(refused("M3", 'new profile "Monitors" on console B')),
      onConfirmed(saved(["bridgeProfiles", [PROFILE(MON_B)]])),
      // PUT reads confirm from the body only.
      at("on", "?confirm=1", refused("M3", 'new profile "Monitors" on console B')),
    ],
  },
  {
    id: "P11.POST.K8a", path: "P11 POST /bridge/profiles", change: "K8 a profile added on B",
    given: BRIDGE_ON, send: http("POST", "/bridge/profiles", { ...MON_B }),
    columns: [
      off(saved(["bridgeProfiles", [PROFILE(MON_B)]])),
      on(refused("M3", 'new profile "Monitors" on console B')),
      onConfirmed(saved(["bridgeProfiles", [PROFILE(MON_B)]])),
      at("on", "?confirm=1", saved(["bridgeProfiles", [PROFILE(MON_B)]])),
      at("on", "?confirm=true", saved(["bridgeProfiles", [PROFILE(MON_B)]])),
      at("on", "?confirm=yes", refused("M3", 'new profile "Monitors" on console B')),
    ],
    existing: "wing-http-routes.test.ts:425-429 (fake ctx, status only)",
  },
  {
    id: "P11.DELETE.K8d", path: "P11 DELETE /bridge/profiles/:id", change: "K8 a B profile removed",
    given: ROUTED_TO_B, send: http("DELETE", "/bridge/profiles/mon"),
    columns: [
      off(saved(["bridgeProfiles", []])),
      on(refused("M3", `profile "Monitors" removed: its devices go from console B to another profile's or A`)),
      at("on", "?confirm=1", saved(["bridgeProfiles", []])),
      at("on", "?confirm=true", saved(["bridgeProfiles", []])),
      at("on", "?confirm=yes", refused("M3", `profile "Monitors" removed: its devices go from console B to another profile's or A`)),
    ],
    existing: "wing-http-routes.test.ts:435-436 (fake ctx, ?confirm=1 status only)",
  },

  {
    id: "P6.K12", path: "P6 wing_bridge_configure", change: "K12 discovery turned back on at another port than it last ran with",
    given: BRIDGE_DISCOVERY,
    prepare: [tool("wing_bridge_configure", { discovery: false }), generic((c) => ({ ...c, discoveryPort: 2300 }))],
    send: tool("wing_bridge_configure", { discovery: true }),
    columns: [on(refused("M3", DISCOVERY_BACK_ON)), onConfirmed(saved(["bridgeDiscovery", true]))],
  },
  {
    id: "P9.K12", path: "P9 POST /bridge", change: "K12 discovery turned back on at another port than it last ran with",
    given: BRIDGE_DISCOVERY,
    prepare: [tool("wing_bridge_configure", { discovery: false }), generic((c) => ({ ...c, discoveryPort: 2300 }))],
    send: http("POST", "/bridge", { discovery: true }),
    columns: [on(refused("M3", DISCOVERY_BACK_ON)), onConfirmed(saved(["bridgeDiscovery", true]))],
  },

  // K15: three saves, each of which passed, moved console A under tablets on console B (K13, K14 in one).
  {
    id: "P6.K15-discovery", path: "P6 wing_bridge_configure", change: "K15 discovery turned back on in the name of another console A, every device on B",
    given: DISCOVERY_ALL_ON_B,
    prepare: [tool("wing_bridge_configure", { discovery: false }), ...withShowModeOff({ host: "127.0.0.2" })],
    send: tool("wing_bridge_configure", { discovery: true }),
    columns: [on(refused("M3", consoleABackOn("discovery"))), onConfirmed(saved(["bridgeDiscovery", true]))],
  },
  {
    id: "P6.K15-native", path: "P6 wing_bridge_configure", change: "K15 the native bridge (and its discovery) turned back on for another console A, every device on B",
    given: { ...DISCOVERY_ALL_ON_B, bridgeOsc: false },
    prepare: [tool("wing_bridge_configure", { native: false }), generic((c) => ({ ...c, host: "127.0.0.2" }))],
    send: tool("wing_bridge_configure", { native: true }),
    columns: [on(refused("M3", consoleABackOn("native bridge, discovery"))), onConfirmed(saved(["bridgeNative", true]))],
  },
  {
    id: "P6.K15-oscPort", path: "P6 wing_bridge_configure", change: "K15 the OSC bridge turned back on for another OSC port of console A, every device on B",
    given: { ...ROUTED_TO_B, bridgeDefaultConsole: "B", oscPort: 8971 },
    prepare: [tool("wing_bridge_configure", { osc: false }), generic((c) => ({ ...c, oscPort: 8972 }))],
    send: tool("wing_bridge_configure", { osc: true }),
    columns: [
      on(refused("M3", "console A moved (127.0.0.1:8971 -> 127.0.0.1:8972) since the bridge last ran with its address (OSC bridge, turned back on)")),
      onConfirmed(saved(["bridgeOsc", true])),
    ],
  },
  // K17: the bridge's own settings changed while the part using them was off (each save passed), then back on.
  {
    id: "P6.K17-osc", path: "P6 wing_bridge_configure", change: "K17 the OSC bridge turned back on at another port",
    given: { ...BRIDGE_ON, bridgeOscPort: 8973 },
    prepare: [tool("wing_bridge_configure", { osc: false, oscPort: 8974 })],
    send: tool("wing_bridge_configure", { osc: true }),
    columns: [
      on(refused("M3b", "the OSC bridge's port changed (8973 -> 8974) since it last ran: apps set to the old one will no longer reach it")),
      onConfirmed(saved(["bridgeOsc", true])),
    ],
  },
  {
    id: "P9.K17-discovery", path: "P9 POST /bridge", change: "K17 discovery turned back on under another name and address",
    given: BRIDGE_DISCOVERY,
    prepare: [http("POST", "/bridge", { discovery: false, name: "X", advertiseHost: "10.9.9.9" })],
    send: http("POST", "/bridge", { discovery: true }),
    columns: [
      on(
        refused(
          "M3b",
          "the bridge's name changed (default -> X) since it last ran: tablets find it under another name",
          "the bridge's advertised address changed (automatic -> 10.9.9.9) since it last ran: tablets find it at another address",
        ),
      ),
      onConfirmed(saved(["bridgeDiscovery", true])),
    ],
  },
  {
    id: "P12.K17-bridge", path: "P12 PUT /config", change: "K17 the whole bridge turned back on at another OSC port",
    given: { ...BRIDGE_ON, bridgeOscPort: 8973 },
    prepare: [generic((c) => ({ ...c, bridgeEnabled: false, bridgeOscPort: 8974 }))],
    send: generic((c) => ({ ...c, bridgeEnabled: true })),
    columns: [on(refused("M4g", "the OSC bridge's port changed (8973 -> 8974) since it last ran: apps set to the old one will no longer reach it"))],
  },
  {
    id: "P6.K15-back", path: "P6 wing_bridge_configure", change: "the same with console A put back: nothing moved",
    given: { ...DISCOVERY_ALL_ON_B, bridgeOsc: false },
    prepare: [tool("wing_bridge_configure", { native: false }), generic((c) => ({ ...c, host: "127.0.0.2" })), generic((c) => ({ ...c, host: "127.0.0.1" }))],
    send: tool("wing_bridge_configure", { native: true }),
    columns: [on(saved(["bridgeNative", true]))],
  },
  {
    id: "P6.K16", path: "P6 wing_bridge_configure", change: "K16 the name discovery announces",
    given: BRIDGE_DISCOVERY, send: tool("wing_bridge_configure", { name: "FOH" }),
    columns: [
      off(saved(["bridgeName", "FOH"])),
      on(refused("M3b", "the bridge's name changed (default -> FOH): tablets find it under another name")),
      onConfirmed(saved(["bridgeName", "FOH"])),
    ],
  },

  // K18: a part of the bridge turned off: asked only while a device it cuts off is connected.
  {
    id: "P6.K18-native", path: "P6 wing_bridge_configure", change: "K18 native apps turned off, two tablets connected",
    given: BRIDGE_DISCOVERY, connect: { native: 2 }, cutOff: 2, send: tool("wing_bridge_configure", { native: false }),
    offParts: (before) => nativeRan(before, true),
    columns: [
      off(saved(["bridgeNative", false])),
      on(refused("M3c", "native apps will no longer be served: 2 connected tablets will be disconnected")),
      onConfirmed(saved(["bridgeNative", false])),
    ],
  },
  {
    id: "P6.K18-nobody", path: "P6 wing_bridge_configure", change: "K18 native apps and discovery turned off, nobody but an OSC app connected",
    given: BRIDGE_DISCOVERY, connect: { osc: 1 }, send: tool("wing_bridge_configure", { native: false, discovery: false }),
    offParts: (before) => nativeRan(before, true),
    columns: [on(saved(["bridgeNative", false], ["bridgeDiscovery", false]))],
  },
  {
    id: "P9.K18-osc", path: "P9 POST /bridge", change: "K18 the OSC bridge turned off, one OSC app connected",
    given: BRIDGE_DISCOVERY, connect: { osc: 1, native: 1 }, cutOff: 1, send: http("POST", "/bridge", { osc: false }),
    offParts: oscRan,
    columns: [
      off(saved(["bridgeOsc", false])),
      on(refused("M3c", "the OSC bridge will be turned off: 1 connected OSC app will be disconnected")),
      onConfirmed(saved(["bridgeOsc", false])),
    ],
  },
  {
    id: "P9.K18-osc-nobody", path: "P9 POST /bridge", change: "K18 the OSC bridge turned off, only a tablet connected",
    given: BRIDGE_DISCOVERY, connect: { native: 1 }, send: http("POST", "/bridge", { osc: false }),
    offParts: oscRan,
    columns: [on(saved(["bridgeOsc", false]))],
  },
  {
    id: "P9.K18-discovery", path: "P9 POST /bridge", change: "K18 discovery turned off, a tablet connected",
    given: BRIDGE_DISCOVERY, connect: { native: 1 }, send: http("POST", "/bridge", { discovery: false }),
    offParts: discoveryRan,
    columns: [
      off(saved(["bridgeDiscovery", false])),
      on(refused("M3c", "the bridge will no longer appear in the apps' list: 1 connected tablet will not find it there again after a disconnection")),
      onConfirmed(saved(["bridgeDiscovery", false])),
    ],
  },
  {
    id: "P9.K18-discovery-nobody", path: "P9 POST /bridge", change: "K18 discovery turned off, only an OSC app connected",
    given: BRIDGE_DISCOVERY, connect: { osc: 1 }, send: http("POST", "/bridge", { discovery: false }),
    offParts: discoveryRan,
    columns: [on(saved(["bridgeDiscovery", false]))],
  },
  {
    id: "P6.K18-off", path: "P6 wing_bridge_configure", change: "K18 the whole bridge turned off (its parts too), devices connected",
    given: BRIDGE_DISCOVERY, connect: { osc: 1, native: 2 }, cutOff: 3, send: tool("wing_bridge_configure", { enabled: false, osc: false, native: false }),
    columns: [
      off(saved(["bridgeEnabled", false], ["bridgeOsc", false], ["bridgeNative", false])),
      on(refused("M3f", BRIDGE_OFF("1 connected OSC app and 2 connected tablets"))),
      onConfirmed(saved(["bridgeEnabled", false], ["bridgeOsc", false], ["bridgeNative", false])),
    ],
  },
  {
    id: "P9.K18-off", path: "P9 POST /bridge", change: "K18 the whole bridge turned off, a tablet connected",
    given: BRIDGE_DISCOVERY, connect: { native: 1 }, cutOff: 1, send: http("POST", "/bridge", { enabled: false }),
    columns: [on(refused("M3f", BRIDGE_OFF("1 connected tablet"))), onConfirmed(saved(["bridgeEnabled", false]))],
  },
  {
    id: "P9.K18-off-nobody", path: "P9 POST /bridge", change: "K18 the whole bridge turned off, nobody connected",
    given: BRIDGE_DISCOVERY, send: http("POST", "/bridge", { enabled: false }),
    columns: [on(saved(["bridgeEnabled", false]))],
  },
  {
    id: "P12.K18-off", path: "P12 PUT /config", change: "K18 the whole bridge turned off, an OSC app connected",
    given: BRIDGE_ON, connect: { osc: 1 }, send: generic((c) => ({ ...c, bridgeEnabled: false })),
    columns: [off(saved(["bridgeEnabled", false])), on(refused("M4j", BRIDGE_OFF("1 connected OSC app"))), at("on", "true", refused("M4j", BRIDGE_OFF("1 connected OSC app")))],
  },
  {
    id: "P12.K18", path: "P12 PUT /config", change: "K18 native apps turned off, a tablet connected",
    given: BRIDGE_DISCOVERY, connect: { native: 1 }, send: generic((c) => ({ ...c, bridgeNative: false })),
    offParts: (before) => nativeRan(before, true),
    columns: [
      off(saved(["bridgeNative", false])),
      on(refused("M4h", "native apps will no longer be served: 1 connected tablet will be disconnected")),
      at("on->off", "absent", refused("M4h", "native apps will no longer be served: 1 connected tablet will be disconnected")),
    ],
  },
  // K19: what bridged apps may change. Restricting asks, connected or not; opening does not.
  {
    id: "P6.K19-only", path: "P6 wing_bridge_configure", change: "K19 the marked strips become the only ones writable",
    given: { ...BRIDGE_ON, ...CH1 }, send: tool("wing_bridge_configure", { safesMode: "whitelist" }),
    columns: [off(saved(["bridgeSafesMode", "whitelist"])), on(refused("M3d", ONLY_ONES)), onConfirmed(saved(["bridgeSafesMode", "whitelist"]))],
  },
  {
    id: "P9.K19-only-none", path: "P9 POST /bridge", change: "K19 the same with no strip marked",
    given: BRIDGE_ON, send: http("POST", "/bridge", { safesMode: "whitelist" }),
    columns: [on(refused("M3d", NONE_MARKED)), onConfirmed(saved(["bridgeSafesMode", "whitelist"]))],
  },
  {
    id: "P9.K19-protected", path: "P9 POST /bridge", change: "K19 the marked strips, the only writable ones, become the protected ones",
    given: { ...BRIDGE_ON, ...CH1, bridgeSafesMode: "whitelist" }, send: http("POST", "/bridge", { safesMode: "blacklist" }),
    columns: [on(refused("M3d", NOW_PROTECTED)), onConfirmed(saved(["bridgeSafesMode", "blacklist"]))],
  },
  {
    id: "P9.K19-open", path: "P9 POST /bridge", change: "K19 the same with no strip marked: it only opens",
    given: { ...BRIDGE_ON, bridgeSafesMode: "whitelist" }, send: http("POST", "/bridge", { safesMode: "blacklist" }),
    columns: [on(saved(["bridgeSafesMode", "blacklist"]))],
  },
  {
    id: "P6.K19-mix", path: "P6 wing_bridge_configure", change: "K19 the writable strips reduced to their mix",
    given: { ...BRIDGE_ON, ...CH1, bridgeSafesMode: "whitelist", bridgeSafesScope: "full" }, send: tool("wing_bridge_configure", { safesScope: "mix" }),
    columns: [on(refused("M3d", MIX_ONLY)), onConfirmed(saved(["bridgeSafesScope", "mix"]))],
  },
  {
    id: "P6.K19-full", path: "P6 wing_bridge_configure", change: "K19 the writable strips opened to everything",
    given: { ...BRIDGE_ON, ...CH1, bridgeSafesMode: "whitelist" }, send: tool("wing_bridge_configure", { safesScope: "full" }),
    columns: [on(saved(["bridgeSafesScope", "full"]))],
  },
  {
    id: "P6.K19-lock", path: "P6 wing_bridge_configure", change: "K19 scene recall locked",
    given: { ...BRIDGE_ON, bridgeProtectGlobal: false }, send: tool("wing_bridge_configure", { protectGlobal: true }),
    columns: [off(saved(["bridgeProtectGlobal", true])), on(refused("M3d", SCENES_LOCKED)), onConfirmed(saved(["bridgeProtectGlobal", true]))],
  },
  {
    id: "P6.K19-unlock", path: "P6 wing_bridge_configure", change: "K19 scene recall unlocked",
    given: { ...BRIDGE_ON, ...CH1 }, send: tool("wing_bridge_configure", { protectGlobal: false }),
    columns: [on(saved(["bridgeProtectGlobal", false]))],
  },
  {
    id: "P6.K19-bridge-off", path: "P6 wing_bridge_configure", change: "K19 restricted while the bridge is off: nobody is on it",
    given: { ...BRIDGE_ON, bridgeEnabled: false }, send: tool("wing_bridge_configure", { safesMode: "whitelist" }),
    columns: [on(saved(["bridgeSafesMode", "whitelist"]))],
  },
  {
    id: "P6.K19-back-on", path: "P6 wing_bridge_configure", change: "K19 restricted while the bridge was off, then turned back on",
    given: { ...BRIDGE_ON, bridgeProtectGlobal: false },
    prepare: [tool("wing_bridge_configure", { enabled: false }), http("POST", "/bridge", { safesMode: "whitelist" }), http("POST", "/bridge", { protectGlobal: true })],
    send: tool("wing_bridge_configure", { enabled: true }),
    columns: [on(refused("M3d", NONE_MARKED)), onConfirmed(saved(["bridgeEnabled", true]))],
  },
  {
    id: "P6.K18+K19", path: "P6 wing_bridge_configure", change: "K18 + K19 the OSC bridge turned off and scene recall locked at once: both said",
    given: { ...BRIDGE_ON, bridgeProtectGlobal: false }, connect: { osc: 1 }, cutOff: 1, send: tool("wing_bridge_configure", { osc: false, protectGlobal: true }),
    columns: [on(refused("M3e", "the OSC bridge will be turned off: 1 connected OSC app will be disconnected", `${SCENES_LOCKED} (1 connected app now)`))],
  },
  {
    id: "P12.K19", path: "P12 PUT /config", change: "K19 the marked strips become the only ones writable, and scene recall locked",
    given: { ...BRIDGE_ON, ...CH1, bridgeProtectGlobal: false }, send: generic((c) => ({ ...c, bridgeSafesMode: "whitelist", bridgeProtectGlobal: true })),
    columns: [
      off(saved(["bridgeSafesMode", "whitelist"], ["bridgeProtectGlobal", true])),
      // Said once: both are among everything else.
      on(refused("M4i", ONLY_ONES)),
      at("off->on", "absent", refused("M4i", ONLY_ONES)),
    ],
  },
  {
    id: "P12.K22", path: "P12 PUT /config", change: "K22 the web origins the native bridge lets in emptied, or left out of the config sent",
    given: { ...BRIDGE_ON, bridgeNative: true, bridgeAllowedOrigins: ["https://ipad.local"] }, send: generic((c) => Object.fromEntries(Object.entries(c).filter(([key]) => key !== "bridgeAllowedOrigins"))),
    columns: [
      off(saved(["bridgeAllowedOrigins", []])),
      on(refused("M4l", ORIGINS_EMPTIED)),
      at("off->on", "absent", refused("M4l", ORIGINS_EMPTIED)),
      at("on->off", "absent", refused("M4l", ORIGINS_EMPTIED)),
    ],
  },
  {
    id: "P13.K19", path: "P13 updateConfig without a clearance", change: "K19 scene recall locked",
    given: { ...BRIDGE_ON, bridgeProtectGlobal: false }, send: { kind: "update", patch: () => ({ bridgeProtectGlobal: true }) },
    columns: [on(refused("M4i", SCENES_LOCKED))],
  },

  {
    id: "P6.K19-lock-only", path: "P6 wing_bridge_configure", change: "K19 scene recall locked while only marked strips are writable: it was read-only already",
    given: { ...BRIDGE_ON, ...CH1, bridgeSafesMode: "whitelist", bridgeProtectGlobal: false }, send: tool("wing_bridge_configure", { protectGlobal: true }),
    columns: [on(saved(["bridgeProtectGlobal", true]))],
  },

  // K20: a device profile's rights restricted. Opening them, or giving some devices their own, does not ask.
  {
    id: "P7.K20-allow", path: "P7 wing_bridge_set_profiles", change: "K20 a profile goes from extra safe strips to only these strips",
    given: { ...BRIDGE_ON, bridgeProfiles: [KEYS_A] }, send: tool("wing_bridge_set_profiles", { mode: "upsert", profiles: [KEYS_ONLY_BUS3] }),
    columns: [
      off(saved(["bridgeProfiles", [PROFILE(KEYS_ONLY_BUS3)]])),
      on(refused("M3d", KEYS_ONLY)),
      onConfirmed(saved(["bridgeProfiles", [PROFILE(KEYS_ONLY_BUS3)]])),
    ],
  },
  {
    id: "P7.K20-open", path: "P7 wing_bridge_set_profiles", change: "K20 the way back: it only opens",
    given: { ...BRIDGE_ON, bridgeProfiles: [KEYS_ONLY_BUS3] }, send: tool("wing_bridge_set_profiles", { mode: "upsert", profiles: [KEYS_A] }),
    columns: [on(saved(["bridgeProfiles", [PROFILE(KEYS_A)]]))],
  },
  {
    id: "P7.K20-new", path: "P7 wing_bridge_set_profiles", change: "K20 a profile added for one device: its own rights, not asked",
    given: BRIDGE_ON, send: tool("wing_bridge_set_profiles", { mode: "upsert", profiles: [KEYS_ONLY_BUS3] }),
    columns: [on(saved(["bridgeProfiles", [PROFILE(KEYS_ONLY_BUS3)]]))],
  },
  {
    id: "P11.POST.K20-everyone", path: "P11 POST /bridge/profiles", change: "K20 an \"only these strips\" profile added without criteria: every device",
    given: { ...BRIDGE_ON, bridgeProfiles: [KEYS_A] }, send: http("POST", "/bridge/profiles", EVERYONE_BUS3),
    columns: [
      off(saved(["bridgeProfiles", [PROFILE(KEYS_A), PROFILE(EVERYONE_BUS3)]])),
      on(refused("M3d", EVERYONE_ONLY)),
      onConfirmed(saved(["bridgeProfiles", [PROFILE(KEYS_A), PROFILE(EVERYONE_BUS3)]])),
    ],
  },
  {
    id: "P11.PUT.K20-full", path: "P11 PUT /bridge/profiles", change: "K20 a profile's extra safe strips extended to every channel: what the list is for",
    given: { ...BRIDGE_ON, bridgeProfiles: [KEYS_A] }, send: http("PUT", "/bridge/profiles", { profiles: [KEYS_ALL_SAFE] }),
    columns: [on(saved(["bridgeProfiles", [PROFILE(KEYS_ALL_SAFE)]]))],
  },
  {
    id: "P11.PUT.K20-mix", path: "P11 PUT /bridge/profiles", change: "K20 a profile's own strips reduced to their mix",
    given: { ...BRIDGE_ON, bridgeProfiles: [{ ...KEYS_ONLY_BUS3, scope: "full" }] }, send: http("PUT", "/bridge/profiles", { profiles: [KEYS_ONLY_BUS3] }),
    columns: [on(refused("M3d", KEYS_LESS))],
  },
  {
    id: "P11.PUT.K20-global", path: "P11 PUT /bridge/profiles", change: "K20 the global safe strips applied again to a profile: asked where one is its own",
    given: { ...BRIDGE_ON, ...BUS3, bridgeProfiles: [{ ...KEYS_ONLY_BUS3, applyGlobal: false }] }, send: http("PUT", "/bridge/profiles", { profiles: [KEYS_ONLY_BUS3] }),
    columns: [on(refused("M3d", KEYS_LESS))],
  },
  {
    id: "P11.PUT.K20-global-none", path: "P11 PUT /bridge/profiles", change: "K20 the same with no strip of its own safe: nothing changes for it",
    given: { ...BRIDGE_ON, ...CH1, bridgeProfiles: [{ ...KEYS_ONLY_BUS3, applyGlobal: false }] }, send: http("PUT", "/bridge/profiles", { profiles: [KEYS_ONLY_BUS3] }),
    columns: [on(saved(["bridgeProfiles", [PROFILE(KEYS_ONLY_BUS3)]]))],
  },
  {
    id: "P12.K20", path: "P12 PUT /config", change: "K20 a profile goes from extra safe strips to only these strips",
    given: { ...BRIDGE_ON, bridgeProfiles: [KEYS_A] }, send: generic((c) => ({ ...c, bridgeProfiles: [KEYS_ONLY_BUS3] })),
    columns: [off(saved(["bridgeProfiles", [PROFILE(KEYS_ONLY_BUS3)]])), on(refused("M4i", KEYS_ONLY)), at("on", "true", refused("M4i", KEYS_ONLY))],
  },
  {
    id: "P6.K20-back-on", path: "P6 wing_bridge_configure", change: "K20 a profile restricted while the bridge was off, then turned back on",
    given: { ...BRIDGE_ON, bridgeProfiles: [KEYS_A] },
    prepare: [tool("wing_bridge_configure", { enabled: false }), tool("wing_bridge_set_profiles", { profiles: [KEYS_ONLY_BUS3] })],
    send: tool("wing_bridge_configure", { enabled: true }),
    columns: [on(refused("M3d", KEYS_ONLY)), onConfirmed(saved(["bridgeEnabled", true]))],
  },

  // K21: where devices go changed while no listener of the bridge runs (nobody is on it: not asked), then one turned back on.
  {
    id: "P6.K21-idle", path: "P6 wing_bridge_configure", change: "K21 the default console changed while no listener runs: nobody to move",
    given: { ...BRIDGE_ON, bridgeOsc: false }, send: tool("wing_bridge_configure", { defaultConsole: "B" }),
    columns: [on(saved(["bridgeDefaultConsole", "B"]))],
  },
  {
    id: "P9.K21-default", path: "P9 POST /bridge", change: "K21 the OSC bridge turned back on under another default console",
    given: BRIDGE_ON,
    prepare: [tool("wing_bridge_configure", { osc: false }), tool("wing_bridge_configure", { defaultConsole: "B" })],
    send: http("POST", "/bridge", { osc: true }),
    columns: [on(refused("M3", LISTENER_BACK_ON, "default console A -> B")), onConfirmed(saved(["bridgeOsc", true]))],
  },
  {
    id: "P6.K21-peer", path: "P6 wing_bridge_configure", change: "K21 the OSC bridge turned back on for another console B",
    given: ROUTED_TO_B,
    prepare: [tool("wing_bridge_configure", { osc: false }), generic((c) => withSync(c, { peerHost: "10.0.0.3" }))],
    send: tool("wing_bridge_configure", { osc: true }),
    columns: [on(refused("M3", LISTENER_BACK_ON, CONSOLE_B_MOVED)), onConfirmed(saved(["bridgeOsc", true]))],
  },
  {
    id: "P12.K21-profile", path: "P12 PUT /config", change: "K21 the OSC bridge turned back on with a profile now on console B",
    given: { ...BRIDGE_ON, bridgeProfiles: [KEYS_A] },
    prepare: [tool("wing_bridge_configure", { osc: false }), tool("wing_bridge_set_profiles", { profiles: [{ ...KEYS_A, console: "B" }] })],
    send: generic((c) => ({ ...c, bridgeOsc: true })),
    columns: [on(refused("M4k", LISTENER_BACK_ON, 'profile "Keys" console A -> B'))],
  },
  {
    id: "P6.K21-back", path: "P6 wing_bridge_configure", change: "K21 the same with the default console put back: nothing moved",
    given: BRIDGE_ON,
    prepare: [tool("wing_bridge_configure", { osc: false }), tool("wing_bridge_configure", { defaultConsole: "B" }), tool("wing_bridge_configure", { defaultConsole: "A" })],
    send: tool("wing_bridge_configure", { osc: true }),
    columns: [on(saved(["bridgeOsc", true]))],
  },
  {
    id: "P6.K21-never", path: "P6 wing_bridge_configure", change: "K21 the default console changed, then the OSC bridge turned on, no listener having ever run",
    given: { ...BRIDGE_ON, bridgeOsc: false }, prepare: [tool("wing_bridge_configure", { protectGlobal: false }), tool("wing_bridge_configure", { defaultConsole: "B" })],
    send: tool("wing_bridge_configure", { osc: true }),
    columns: [on(saved(["bridgeOsc", true]))],
  },

  // ---- P8 wing_bridge_set_safes, P10 /bridge/safes: asked only when nothing is left writable ----------------
  {
    id: "P8.K19-empty", path: "P8 wing_bridge_set_safes", change: "K19 the last strip unmarked while only marked strips are writable",
    given: { ...BRIDGE_ON, ...CH1, bridgeSafesMode: "whitelist" }, send: tool("wing_bridge_set_safes", { mode: "remove", ch: [1] }),
    columns: [off(saved(["bridgeSafes.ch", []])), on(refused("M3d", EMPTIED)), onConfirmed(saved(["bridgeSafes.ch", []]))],
  },
  {
    id: "P10.PUT.K19-empty", path: "P10 PUT /bridge/safes", change: "K19 the list of the only writable strips emptied",
    given: { ...BRIDGE_ON, ...CH1, bridgeSafesMode: "whitelist" }, send: http("PUT", "/bridge/safes", {}),
    columns: [on(refused("M3d", EMPTIED)), onConfirmed(saved(["bridgeSafes.ch", []]))],
  },
  {
    id: "P12.K19-empty", path: "P12 PUT /config", change: "K19 the list of the only writable strips emptied",
    given: { ...BRIDGE_ON, ...CH1, bridgeSafesMode: "whitelist" }, send: generic((c) => ({ ...c, bridgeSafes: { ...c.bridgeSafes, ch: [] } })),
    columns: [on(refused("M4i", EMPTIED))],
  },
  {
    id: "P10.POST.K19-swap", path: "P10 POST /bridge/safes", change: "K19 one of two writable strips unmarked: it becomes read-only",
    given: { ...BRIDGE_ON, bridgeSafes: { ...CH1.bridgeSafes, ch: [1, 2] }, bridgeSafesMode: "whitelist" }, send: http("POST", "/bridge/safes", { mode: "remove", ch: [1] }),
    columns: [
      off(saved(["bridgeSafes.ch", [2]])),
      on(refused("M3d", "ch 1 will no longer be marked, and only marked strips are writable: it will become read-only for bridged apps")),
      onConfirmed(saved(["bridgeSafes.ch", [2]])),
    ],
  },
  {
    id: "P8.K19-protected", path: "P8 wing_bridge_set_safes", change: "K19 the last protected strip unmarked: it only opens",
    given: { ...BRIDGE_ON, ...CH1 }, send: tool("wing_bridge_set_safes", { mode: "replace" }),
    columns: [on(saved(["bridgeSafes.ch", []]))],
  },
  {
    id: "P8.K11", path: "P8 wing_bridge_set_safes", change: "K11 safes, devices on B",
    given: ROUTED_TO_B, send: tool("wing_bridge_set_safes", { ch: [1] }),
    columns: [off(saved(["bridgeSafes.ch", [1]])), on(saved(["bridgeSafes.ch", [1]]))],
  },
  {
    id: "P10.PUT.K11", path: "P10 PUT /bridge/safes", change: "K11 safes, devices on B",
    given: ROUTED_TO_B, send: http("PUT", "/bridge/safes", { ch: [2] }),
    columns: [off(saved(["bridgeSafes.ch", [2]])), on(saved(["bridgeSafes.ch", [2]]))],
  },
  {
    id: "P10.POST.K11", path: "P10 POST /bridge/safes", change: "K11 safes added, devices on B",
    given: ROUTED_TO_B, send: http("POST", "/bridge/safes", { bus: [3] }),
    columns: [on(saved(["bridgeSafes.bus", [3]]))],
  },

  // ---- P12 the generic config route: no confirm exists (a `confirm` key changes nothing) ------------
  {
    id: "P12.K1", path: "P12 PUT /config", change: "K1 sync turned on",
    given: { sync: SYNC_OFF }, send: generic((c) => withSync(c, { enabled: true })),
    columns: [off(saved(["sync.enabled", true])), on(refused("M2b", "turns sync on")), at("on", "true", refused("M2b", "turns sync on"))],
  },
  {
    id: "P12.K2", path: "P12 PUT /config", change: "K2 master changed (the strip's toSlave edge flips)",
    given: { sync: SYNC_ON }, send: generic((c) => withSync(c, { master: "B" })),
    columns: [off(saved(["sync.master", "B"])), on(refused("M2b", "master A -> B", "ch 1 gains B->A"))],
  },
  {
    id: "P12.K3", path: "P12 PUT /config", change: "K3 peer host changed",
    given: { sync: SYNC_ON }, send: generic((c) => withSync(c, { peerHost: "10.0.0.3" })),
    columns: [off(saved(["sync.peerHost", "10.0.0.3"])), on(refused("M2b", "peer changed (10.0.0.2:2223 -> 10.0.0.3:2223)"))],
  },
  {
    id: "P12.K4", path: "P12 PUT /config", change: "K4 a strip added",
    given: { sync: SYNC_ON },
    send: generic((c) => withSync(c, { strips: [...(c.sync?.strips ?? []), { kind: "ch", a: 2, direction: "inherit", scopes: "inherit" }] })),
    columns: [off(saved(["sync.strips.1", STRIP("ch", 2)])), on(refused("M2b", "ch 2 starts syncing to ch 2")), at("on", "true", refused("M2b", "ch 2 starts syncing to ch 2"))],
    existing: "wing-sync-live.test.ts:915 (regex)",
  },
  {
    id: "P12.K5", path: "P12 PUT /config", change: "K5 sync turned off",
    given: { ...ROUTED_TO_B, sync: SYNC_ON }, send: generic((c) => withSync(c, { enabled: false })),
    columns: [off(saved(["sync.enabled", false])), on(saved(["sync.enabled", false]))],
    existing: "wing-sync-live.test.ts:915",
  },
  {
    id: "P12.K6", path: "P12 PUT /config", change: "K6 console A's host changed (cleared) with sync on",
    given: { sync: SYNC_ON }, send: generic((c) => ({ ...c, host: "" })),
    columns: [off(saved(["host", ""])), on(refused("M2a", "console A host changed"))],
    existing: "wing-sync-live.test.ts:915 (regex)",
  },
  {
    id: "P12.K6+K2", path: "P12 PUT /config", change: "K6 + K2 host and master in one save: M2b, not the host-only text",
    given: { sync: SYNC_ON }, send: generic((c) => ({ ...withSync(c, { master: "B" }), host: "" })),
    columns: [on(refused("M2b", "console A host changed", "master A -> B", "ch 1 gains B->A"))],
  },
  {
    id: "P12.K6+bridge", path: "P12 PUT /config", change: "K6 with sync on and the bridge on: the sync refusal wins, bridge reasons left out",
    given: { bridgeEnabled: true, sync: SYNC_ON }, send: generic((c) => ({ ...c, host: "" })),
    columns: [on(refused("M2a", "console A host changed"))],
  },
  {
    id: "P12.A-moved", path: "P12 PUT /config", change: "console A's host changed (cleared) with the bridge on, sync off",
    given: BRIDGE_ON, send: generic((c) => ({ ...c, host: "" })),
    columns: [off(saved(["host", ""])), on(refused("M4a", CONSOLE_A_CLEARED))],
    existing: "wing-plugin-bridge-config.test.ts:325 (regex), wing-bridge-routing-review2.test.ts:273",
  },
  // ADDED: console A's discovery port, protected as its OSC and native ports are (docs/bridge.md).
  {
    id: "P12.K12", path: "P12 PUT /config", change: "K12 console A's discovery port changed while the bridge answers discovery",
    given: BRIDGE_DISCOVERY, send: generic((c) => ({ ...c, discoveryPort: 2300 })),
    columns: [off(saved(["discoveryPort", 2300])), on(refused("M4c", DISCOVERY_MOVED)), at("on", "true", refused("M4c", DISCOVERY_MOVED))],
  },
  {
    id: "P12.K12-off", path: "P12 PUT /config", change: "the discovery port changed while the bridge does not answer discovery: nothing live uses it",
    given: { ...BRIDGE_DISCOVERY, bridgeDiscovery: false }, send: generic((c) => ({ ...c, discoveryPort: 2300 })),
    columns: [on(saved(["discoveryPort", 2300]))],
  },
  {
    // ADDED: every device on console B: console A's host was not gated, alone or with its discovery port.
    id: "P12.K13", path: "P12 PUT /config", change: "K13 console A's host changed, every device on B, while the bridge answers discovery in A's name",
    given: DISCOVERY_ALL_ON_B, send: generic((c) => ({ ...c, host: "" })),
    offParts: (before) => nativeRan(before, true),
    columns: [off(saved(["host", ""])), on(refused("M4d", CONSOLE_A_CLEARED_DISCOVERY))],
  },
  {
    id: "P12.K13+K12", path: "P12 PUT /config", change: "K13 + K12 the host and the discovery port in one save",
    given: DISCOVERY_ALL_ON_B, send: generic((c) => ({ ...c, host: "", discoveryPort: 2300 })),
    columns: [on(refused("M4d", CONSOLE_A_CLEARED_DISCOVERY))],
  },
  {
    // CORRECTED: it was pinned as saved, "nothing live uses console A"; the OSC and native listeners'
    // keys hold its address, so they restart (the native one stops) and cut off the tablets on B.
    id: "P12.K14", path: "P12 PUT /config", change: "K14 the same host change while the bridge does not answer discovery",
    given: { ...DISCOVERY_ALL_ON_B, bridgeDiscovery: false }, send: generic((c) => ({ ...c, host: "" })),
    offParts: (before) => nativeRan(before, false),
    columns: [off(saved(["host", ""])), on(refused("M4e", CONSOLE_A_CLEARED_LISTENERS))],
  },
  {
    id: "P12.K14-oscPort", path: "P12 PUT /config", change: "K14 console A's OSC port changed, every device on B",
    given: { ...DISCOVERY_ALL_ON_B, oscPort: 8971 }, send: generic((c) => ({ ...c, oscPort: 8972 })),
    columns: [
      off(saved(["oscPort", 8972])),
      on(refused("M4e", "console A moved (127.0.0.1:8971 -> 127.0.0.1:8972) while the bridge runs with its address (OSC bridge): connected devices are cut off")),
    ],
  },
  {
    id: "P12.K14-off", path: "P12 PUT /config", change: "console A's host changed while no listener of the bridge runs: nothing live uses it",
    given: { ...DISCOVERY_ALL_ON_B, bridgeNative: false, bridgeOsc: false }, send: generic((c) => ({ ...c, host: "" })),
    columns: [on(saved(["host", ""]))],
  },
  {
    id: "P12.K15", path: "P12 PUT /config", change: "K15 the native bridge turned back on for another console A, every device on B",
    given: { ...DISCOVERY_ALL_ON_B, bridgeOsc: false },
    prepare: [tool("wing_bridge_configure", { native: false }), generic((c) => ({ ...c, host: "127.0.0.2" }))],
    send: generic((c) => ({ ...c, bridgeNative: true })),
    columns: [on(refused("M4f", consoleABackOn("native bridge, discovery")))],
  },
  {
    id: "P12.K16", path: "P12 PUT /config", change: "K16 the bridge's OSC port changed under its apps",
    given: { ...BRIDGE_ON, bridgeOscPort: 8973 }, send: generic((c) => ({ ...c, bridgeOscPort: 8974 })),
    columns: [off(saved(["bridgeOscPort", 8974])), on(refused("M4g", "the OSC bridge's port changed (8973 -> 8974): apps set to the old one will no longer reach it"))],
  },
  {
    id: "P12.K7", path: "P12 PUT /config", change: "K7 default console A -> B",
    given: BRIDGE_ON, send: generic((c) => ({ ...c, bridgeDefaultConsole: "B" })),
    columns: [off(saved(["bridgeDefaultConsole", "B"])), on(refused("M4b", "default console A -> B")), at("on", "true", refused("M4b", "default console A -> B"))],
    existing: "wing-plugin-bridge-config.test.ts:268 (regex)",
  },
  {
    id: "P12.K8a", path: "P12 PUT /config", change: "K8 a profile added on B",
    given: BRIDGE_ON, send: generic((c) => ({ ...c, bridgeProfiles: [MON_B] })),
    columns: [off(saved(["bridgeProfiles", [PROFILE(MON_B)]])), on(refused("M4b", 'new profile "Monitors" on console B'))],
  },
  {
    id: "P12.K8c", path: "P12 PUT /config", change: "K8 a B profile's criteria changed",
    given: ROUTED_TO_B, send: generic((c) => ({ ...c, bridgeProfiles: [{ ...MON_B, match: { ip: "10.0.0.17" } }] })),
    columns: [off(saved(["bridgeProfiles.0.match.ip", "10.0.0.17"])), on(refused("M4b", 'profile "Monitors" now matches other devices (console B)'))],
    existing: "wing-plugin-bridge-config.test.ts:283 (regex)",
  },
  {
    id: "P12.K10", path: "P12 PUT /config", change: "K10 console B moved while a device is routed to it (sync off)",
    given: ROUTED_TO_B, send: generic((c) => withSync(c, { peerHost: "10.0.0.3" })),
    columns: [off(saved(["sync.peerHost", "10.0.0.3"])), on(refused("M4b", CONSOLE_B_MOVED))],
  },
  {
    id: "P12.K9", path: "P12 PUT /config", change: "K9 bridge turned back on with another routing than it last ran with",
    given: ROUTED_TO_B,
    prepare: [tool("wing_bridge_configure", { enabled: false }), tool("wing_bridge_set_profiles", { profiles: [{ ...MON_B, console: "A" }] })],
    send: generic((c) => ({ ...c, bridgeEnabled: true })),
    columns: [on(refused("M4b", "bridge turned on with a routing other than the one it last ran with", 'profile "Monitors" console B -> A'))],
  },
  {
    id: "P12.K9-fresh", path: "P12 PUT /config", change: "bridge turned on in a process where it never ran, devices routed to B: not gated (no last routing)",
    given: { ...ROUTED_TO_B, bridgeEnabled: false }, send: generic((c) => ({ ...c, bridgeEnabled: true })),
    columns: [on(saved(["bridgeEnabled", true]))],
  },
  {
    id: "P12.off", path: "P12 PUT /config", change: "bridge and sync turned off in one save, devices on B (never gated)",
    given: { ...ROUTED_TO_B, sync: SYNC_ON }, send: generic((c) => ({ ...withSync(c, { enabled: false }), bridgeEnabled: false })),
    columns: [on(saved(["bridgeEnabled", false], ["sync.enabled", false]))],
  },
  {
    id: "P12.K11", path: "P12 PUT /config", change: "K11 unrelated field, sync on and devices on B",
    given: { ...ROUTED_TO_B, sync: SYNC_ON }, send: generic((c) => ({ ...c, bridgeName: "FOH" })),
    columns: [off(saved(["bridgeName", "FOH"])), on(saved(["bridgeName", "FOH"])), at("on", "true", saved(["bridgeName", "FOH"]))],
  },
  {
    id: "P12.no-sync-key", path: "P12 PUT /config", change: "a body without `sync`, sync on: kept as saved",
    given: { sync: SYNC_ON },
    send: generic((c) => {
      const body: Json = { ...c, bridgeName: "FOH" };
      delete body.sync;
      return body;
    }),
    columns: [off(saved(["sync.enabled", true], ["sync.strips.0.a", 1], ["bridgeName", "FOH"])), on(saved(["sync.enabled", true], ["sync.strips.0.a", 1], ["bridgeName", "FOH"]))],
    existing: "wing-sync-live.test.ts:915 (show on)",
  },
  {
    id: "P12.toggle-K1", path: "P12 PUT /config", change: "show mode toggled in the same save as K1: gated either way (previous || next)",
    given: { sync: SYNC_OFF }, send: generic((c) => withSync(c, { enabled: true })),
    columns: [at("off->on", "absent", refused("M2b", "turns sync on")), at("on->off", "absent", refused("M2b", "turns sync on"))],
  },
  {
    id: "P12.toggle-K7", path: "P12 PUT /config", change: "show mode toggled in the same save as K7: gated either way",
    given: BRIDGE_ON, send: generic((c) => ({ ...c, bridgeDefaultConsole: "B" })),
    columns: [at("off->on", "absent", refused("M4b", "default console A -> B")), at("on->off", "absent", refused("M4b", "default console A -> B"))],
  },
  {
    id: "P12.toggle-only", path: "P12 PUT /config", change: "show mode toggled alone, sync on and devices on B",
    given: { ...ROUTED_TO_B, sync: SYNC_ON }, send: generic((c) => ({ ...c })),
    columns: [at("off->on", "absent", saved(["showMode", true])), at("on->off", "absent", saved(["showMode", false]))],
  },

  // ---- P13 updateConfig / setConfig and the tools on them ----------------------------------------
  {
    id: "P13.box-map", path: "P13 wing_set_box_map (updateConfig, no options)", change: "K11 box map, sync on and devices on B",
    given: { ...ROUTED_TO_B, sync: SYNC_ON }, send: tool("wing_set_box_map", { boxMap: { A: [{ range: [1, 8], device: "DL16" }] } }),
    columns: [off(saved(["boxMap", { A: [{ range: [1, 8], device: "DL16" }] }])), on(saved(["boxMap", { A: [{ range: [1, 8], device: "DL16" }] }]))],
  },
  {
    id: "P13.osc-mirror", path: "P13 wing_set_osc_mirror (updateConfig, no options)", change: "K11 OSC mirror target, sync on and devices on B",
    given: { ...ROUTED_TO_B, sync: SYNC_ON }, send: tool("wing_set_osc_mirror", { host: "127.0.0.1", port: 9000 }),
    columns: [off(saved(["oscMirrorHost", "127.0.0.1"], ["oscMirrorPort", 9000])), on(saved(["oscMirrorHost", "127.0.0.1"], ["oscMirrorPort", 9000]))],
  },
  {
    id: "P13.update-K7", path: "P13 ctx.updateConfig(patch)", change: "K7 default console A -> B, no options: the generic route's refusal",
    given: BRIDGE_ON, send: { kind: "update", patch: () => ({ bridgeDefaultConsole: "B" }) },
    columns: [off(saved(["bridgeDefaultConsole", "B"])), on(refused("M4b", "default console A -> B"))],
  },
  {
    id: "P13.update-sync-K10", path: "P13 ctx.updateConfig({ sync })", change: "K10 console B moved via a sync patch, no options: the bridge gate still runs",
    given: ROUTED_TO_B, send: { kind: "update", patch: (c) => ({ sync: { ...c.sync, peerHost: "10.0.0.3" } }) },
    columns: [on(refused("M4b", CONSOLE_B_MOVED))],
  },
  {
    id: "P13.update-sync-K1", path: "P13 ctx.updateConfig({ sync })", change: "K1 sync turned on through updateConfig without having checked anything",
    given: { sync: SYNC_OFF }, send: { kind: "update", patch: (c) => ({ sync: { ...c.sync, enabled: true } }) },
    columns: [
      off(saved(["sync.enabled", true])),
      // CHANGED IN STEP 2: "sync" in patch skipped the sync gate (saved); without a clearance it is refused, as on the generic route.
      { ...on(refused("M2b", "turns sync on")), changedInStep2: true },
    ],
  },
  {
    id: "P13.update-bridgeConfirmed", path: "P13 ctx.updateConfig(patch, { bridgeConfirmed: true })", change: "K7 with the raw flag",
    given: BRIDGE_ON, send: { kind: "update", patch: () => ({ bridgeDefaultConsole: "B" }), opts: { bridgeConfirmed: true } },
    // CHANGED IN STEP 2: the flag skipped the bridge gate (saved); it is gone, only an issued clearance skips the gates.
    columns: [{ ...on(refused("M4b", "default console A -> B")), changedInStep2: true }],
  },
  {
    id: "P13.setConfig-flags", path: "P13 plugin.setConfig(config, { syncSaved, bridgeConfirmed })", change: "K1 + K7 with both raw flags",
    given: BRIDGE_ON, send: { kind: "setConfig", edit: (c) => ({ ...withSync(c, { enabled: true }), bridgeDefaultConsole: "B" }), opts: { syncSaved: true, bridgeConfirmed: true } },
    // CHANGED IN STEP 2: the flags skipped both gates (saved); `syncSaved` no longer touches them and `bridgeConfirmed` is gone (M2b first).
    columns: [{ ...on(refused("M2b", "turns sync on")), changedInStep2: true }],
  },
  {
    id: "P13.setConfig-forged", path: "P13 plugin.setConfig(config, { clearance: <forged> })", change: "K1 with a look-alike clearance object",
    given: { sync: SYNC_OFF },
    send: { kind: "setConfig", edit: (c) => withSync(c, { enabled: true }), opts: { clearance: Object.freeze({ confirmed: true }) } },
    columns: [on(refused("M2b", "turns sync on"))],
  },
];

// ---------------------------------------------------------------------------------------------

/** Sets `value` at the dotted path of `config` (every step but the last must exist). */
function put(config: Json, dotted: string, value: unknown): void {
  const keys = dotted.split(".");
  const last = keys.pop() as string;
  let node: unknown = config;
  for (const key of [...keys, last]) {
    expect(typeof node === "object" && node !== null, `${dotted}: the parent of ${key} exists`).to.equal(true);
    if (key === last) {
      (node as Record<string, unknown>)[key] = value;
    } else {
      node = (node as Record<string, unknown>)[key];
    }
  }
}

interface Outcome {
  /** Tool calls. */
  isError?: boolean;
  text?: string;
  /** HTTP calls. */
  status?: number;
  body?: Json;
  /** Direct calls, and the error the generic route got. */
  thrown?: unknown;
}

describe("show-mode matrix: every path that saves a change", function () {
  this.timeout(20000);

  let mock: WingMockServer;
  let meters: WingMeterSimulator;
  let oscPort: number;
  let meterTcpPort: number;
  let dir: string;
  let gateway: McpGatewayServer;
  let base: string;
  const current = new CurrentWingPlugin();

  let plugin: WingPlugin;
  let store: ReturnType<typeof memoryStore>;
  let mcp: Client;

  before(async () => {
    mock = new WingMockServer();
    ({ oscPort } = await mock.start());
    meters = new WingMeterSimulator();
    ({ tcpPort: meterTcpPort } = await meters.start());
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "wing-show-mode-matrix-"));
    const configStore = new ConfigStore({ filePath: path.join(dir, "config.json") });
    await configStore.load();
    gateway = new McpGatewayServer([current], { port: 0, authToken: AUTH, configStore, eventBus: new EventBus(), managePlugins: false, manageSignals: false, log: () => {} });
    await gateway.init();
    base = `http://127.0.0.1:${gateway.port}`;
  });

  after(async () => {
    await gateway.stop();
    fs.rmSync(dir, { recursive: true, force: true });
    await meters.stop();
    await mock.stop();
  });

  async function boot(stored: Json): Promise<void> {
    store = memoryStore({
      host: "127.0.0.1",
      oscPort,
      meterTcpPort,
      meterUdpPort: await freeUdpPort(),
      warmCacheOnConnect: false,
      bridgeOscPort: await freeUdpPort(),
      bridgeNativePort: await freeNativePort(),
      bridgeBindAddress: "127.0.0.1",
      ...stored,
    });
    plugin = new WingPlugin(store, new EventBus());
    await plugin.start();
    current.use(plugin);
    const server = new McpServer({ name: "show-mode-matrix", version: "0.0.0" });
    plugin.registerTools(server);
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    mcp = new Client({ name: "show-mode-matrix-client", version: "0.0.0" });
    await Promise.all([server.connect(serverTransport), mcp.connect(clientTransport)]);
  }

  async function shutdown(): Promise<void> {
    // Not waiting for the meter connection first any more: stop() aborts one still opening, which used
    // to reset later, uncaught (wing-meter-client-recovery.test.ts). The wait failed a case about saves
    // whenever the meter could not connect (its UDP port, found free by freeUdpPort(), taken meanwhile
    // by another program), and left that case's plugin running: its meter reconnect loop then kept
    // `npm test` (no --exit) alive after the run.
    try {
      await mcp.close();
    } finally {
      await plugin.stop();
    }
  }

  /** Connects `count` devices to the running bridge, each its own socket, and waits until it has them all. */
  async function connectDevices({ osc = 0, native = 0 }: { osc?: number; native?: number }): Promise<() => void> {
    const { bridgeOscPort, bridgeNativePort } = plugin.getConfig() as WingConfig;
    const apps = Array.from({ length: osc }, () => dgram.createSocket("udp4"));
    let failure: Error | undefined;
    // Kept, not swallowed: before they are connected, it is why they will never be.
    const tablets = Array.from({ length: native }, () => net.connect(bridgeNativePort, "127.0.0.1").on("error", (err) => (failure ??= err)));
    const connected = (): { osc: number; native: number } | undefined => ctx().bridge.routingGate().connected?.();
    const disconnect = (): void => {
      for (const app of apps) {
        app.close();
      }
      for (const tablet of tablets) {
        tablet.destroy();
      }
    };
    const until = Date.now() + 5000;
    while (connected()?.osc !== osc || connected()?.native !== native) {
      const { listenErrors } = ctx().bridge.getStatus();
      const why = (osc > 0 ? listenErrors.osc : null) ?? (native > 0 ? (listenErrors.native ?? failure?.message) : null) ?? (Date.now() > until ? "not in time" : null);
      if (why !== null) {
        // Left open, they would keep the test run from ending.
        disconnect();
        throw new Error(`the devices could not connect (${why}); connected: ${JSON.stringify(connected())}`);
      }
      for (const app of apps) {
        app.send(Buffer.from("/?\0\0,\0\0\0"), bridgeOscPort, "127.0.0.1");
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return disconnect;
  }

  const ctx = (): WingPluginContext => (plugin as unknown as { buildContext(): WingPluginContext }).buildContext();

  async function callTool(name: string, args: Json): Promise<Outcome> {
    const result = await mcp.callTool({ name, arguments: args });
    const text = (result.content as { text?: string }[]).map((part) => part.text ?? "").join("\n");
    return { isError: result.isError === true, text };
  }

  async function fetchJson(method: string, route: string, body?: Json): Promise<Outcome> {
    const res = await fetch(base + route, {
      method,
      headers: { Authorization: `Bearer ${AUTH}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: (await res.json()) as Json };
  }

  async function run(send: Send, confirm: Confirm, showTo: boolean | null): Promise<Outcome> {
    const stored = structuredClone(store.stored());
    const toggled = (body: Json): Json => (showTo === null ? body : { ...body, showMode: showTo });
    switch (send.kind) {
      case "tool": {
        expect(["absent", "true"], "a tool takes confirm: true only").to.include(confirm);
        expect(showTo, "a tool cannot toggle show mode").to.equal(null);
        return callTool(send.name, confirm === "true" ? { ...send.args, confirm: true } : send.args);
      }
      case "http": {
        expect(showTo, "a dedicated route cannot toggle show mode").to.equal(null);
        let route = `/api/plugins/wing${send.route}`;
        let body = send.body;
        if (confirm === "true") {
          body = { ...body, confirm: true };
        } else if (confirm === 'string "true"') {
          body = { ...body, confirm: "true" };
        } else if (confirm.startsWith("?")) {
          route += confirm;
        }
        return fetchJson(send.method, route, body);
      }
      case "generic": {
        const body = toggled(send.edit(stored));
        const out = await fetchJson("PUT", "/api/plugins/wing/config", confirm === "true" ? { ...body, confirm: true } : body);
        return { ...out, thrown: current.lastSetConfigError };
      }
      case "update": {
        expect(confirm).to.equal("absent");
        // Loosely typed on purpose: the refactor changes this parameter's type, not what is sent here.
        const context = ctx();
        const update = (patch: unknown, opts?: unknown): Promise<unknown> =>
          (context.updateConfig as (this: WingPluginContext, p: unknown, o?: unknown) => Promise<unknown>).call(context, patch, opts);
        try {
          await update(send.patch(stored), send.opts);
          return {};
        } catch (err) {
          return { thrown: err };
        }
      }
      case "setConfig": {
        expect(confirm).to.equal("absent");
        const setConfig = plugin.setConfig.bind(plugin) as (config: unknown, opts?: unknown) => Promise<void>;
        try {
          await setConfig(toggled(send.edit(stored)), send.opts);
          return {};
        } catch (err) {
          return { thrown: err };
        }
      }
    }
  }

  /** Where devices go changed under a running bridge: those it sends to the other console are cut off, nobody being connected here. */
  const REROUTED = /^(?:default console [AB] -> [AB]|new profile |profile ".*" (?:console [AB] -> [AB]|now matches other devices |removed: )|profiles reordered: )/;

  function checkRefused(send: Send, out: Outcome, id: MessageId, reasons: string[], cutOff?: number): void {
    const devices = cutOff ?? (reasons.some((each) => REROUTED.test(each)) && !reasons.some((each) => /^(?:bridge|a part of the bridge) turned (?:back )?on\b/.test(each)) ? 0 : undefined);
    // A bridge or sync path's refusal says how many to confirm it for, a tool's caller having only its words.
    const message = MESSAGE[id](reasons.join("; ")) + (/^M[13]/.test(id) ? confirmedDevicesNote(devices) : "");
    const cls = MESSAGE_CLASS[id];
    const checkThrown = (thrown: unknown) => {
      expect(thrown, "the thrown error").to.be.instanceOf(cls!);
      expect((thrown as Error).message).to.equal(message);
      expect((thrown as { reasons: string[] }).reasons).to.deep.equal(reasons);
      expect(thrown).to.not.be.instanceOf(WingConfirmRequiredError);
    };
    switch (send.kind) {
      case "tool":
        expect(out.isError, out.text).to.equal(true);
        expect(out.text).to.equal(message);
        return;
      case "http":
        expect(out.status, JSON.stringify(out.body)).to.equal(403);
        // The confirmable refusals carry their reasons.
        // With them, how many connected devices it cuts off, where it does.
        const { told, ...body } = out.body as Json;
        expect(body).to.deep.equal({ error: message, reasons, ...(devices === undefined ? {} : { devices }) });
        // What a yes to them is sent back with (confirmedAsks), one or more for each: not a real sync's, which no change is.
        if (send.kind === "http" && send.route.endsWith("/sync/now")) {
          expect(told).to.equal(undefined);
        } else {
          expect((told as { ask: string }[]).map(({ ask }) => typeof ask)).to.have.length.of.at.least(reasons.length).and.satisfy((types: string[]) => types.every((type) => type === "string"));
        }
        return;
      case "generic":
        // CHANGED IN THE STATUS HARMONISATION: 403 (show mode), no `reasons` (no confirm on this route); was 400.
        expect(out.status, JSON.stringify(out.body)).to.equal(403);
        expect(out.body).to.deep.equal({ error: message });
        checkThrown(out.thrown);
        return;
      case "update":
      case "setConfig":
        checkThrown(out.thrown);
        return;
    }
  }

  function checkSucceeded(send: Send, out: Outcome): void {
    if (send.kind === "tool") {
      expect(out.isError, out.text).to.equal(false);
    } else if (send.kind === "http" || send.kind === "generic") {
      expect(out.status, JSON.stringify(out.body)).to.equal(200);
    } else {
      expect(out.thrown, String(out.thrown)).to.equal(undefined);
    }
  }

  for (const c of CASES) {
    for (const col of c.columns) {
      const title =
        `${c.id} ${c.path} | ${c.change} | show ${col.show} | confirm ${col.confirm} -> ` +
        ("saved" in col.expect ? "saved" : "ran" in col.expect ? "ran" : `refused ${col.expect.refused}`) +
        (col.changedInStep2 ? " [CHANGED IN STEP 2]" : "") +
        (c.existing ? " [E]" : "");
      it(title, async () => {
        const [from, to] = col.show.split("->") as ["off" | "on", ("off" | "on")?];
        await boot({ ...c.given, showMode: from === "on" });
        let disconnect = (): void => undefined;
        try {
          for (const step of c.prepare ?? []) {
            const prepared = await run(step, "true", null);
            checkSucceeded(step, prepared);
          }
          if (c.connect) {
            disconnect = await connectDevices(c.connect);
          }
          const before = structuredClone(store.stored());
          const live = structuredClone(plugin.getConfig());
          const out = await run(c.send, col.confirm, to === undefined ? null : to === "on");
          const expectation = col.expect;
          if ("refused" in expectation) {
            checkRefused(c.send, out, expectation.refused, expectation.reasons, c.cutOff);
            expect(store.stored(), "nothing persisted").to.deep.equal(before);
            expect(plugin.getConfig(), "nothing applied").to.deep.equal(live);
          } else {
            checkSucceeded(c.send, out);
            if ("saved" in expectation) {
              // The whole config: what the row names changed, show mode as toggled, nothing else.
              const expected = structuredClone(live) as Json;
              if (to !== undefined) {
                expected.showMode = to === "on";
              }
              for (const [key, value] of expectation.saved) {
                put(expected, key, value);
              }
              // The routing the bridge last ran with is recorded with every save (bridgeRecord, not the server's own function).
              const ran = [expected, live as Json].find((config) => config.bridgeEnabled === true);
              if (ran) {
                expected.bridgeLastActiveRouting = bridgeRecord(ran as WingConfig, c.offParts?.(live as WingConfig));
              }
              expect(store.stored(), "persisted").to.deep.equal(expected);
              expect(plugin.getConfig(), "applied").to.deep.equal(expected);
            } else {
              expect(store.stored(), "a sync run saves nothing").to.deep.equal(before);
            }
          }
          // `confirm` is a request flag, never a setting.
          expect(JSON.stringify(store.stored())).to.not.include("confirm");
        } finally {
          disconnect();
          await shutdown();
        }
      });
    }
  }

  it("a test's devices that cannot connect fail it at once, with the bridge's own reason", async () => {
    const holder = net.createServer();
    await new Promise<void>((resolve) => holder.listen(0, "127.0.0.1", () => resolve()));
    const { port } = holder.address() as AddressInfo;
    await boot({ ...BRIDGE_DISCOVERY, bridgeNativePort: port });
    try {
      const started = Date.now();
      const err = await connectDevices({ native: 1 }).then(
        () => undefined,
        (thrown: unknown) => thrown,
      );
      expect((err as Error | undefined)?.message).to.include(`port ${port} is already in use`);
      expect(Date.now() - started, "not after the wait").to.be.lessThan(1000);
    } finally {
      await shutdown();
      await new Promise<void>((resolve) => holder.close(() => resolve()));
    }
  });

  // ---- P14 start, P15 the generic wrapper, the generic route's class through HTTP ---------------------

  it("P14 start: a stored config with show mode, sync on and a device on B starts as stored, nothing refused, the routing gate never read", async () => {
    let gateReads = 0;
    const proto = WingBridge.prototype as unknown as { routingGate: (this: WingBridge) => BridgeRoutingGateOptions };
    const original = proto.routingGate;
    proto.routingGate = function (this: WingBridge): BridgeRoutingGateOptions {
      gateReads += 1;
      return original.call(this);
    };
    try {
      await boot({ ...ROUTED_TO_B, sync: SYNC_ON, showMode: true });
      try {
        const config = plugin.getConfig() as WingConfig;
        expect(config).to.deep.include({ showMode: true, bridgeEnabled: true });
        expect(config.sync).to.deep.include({ enabled: true, peerHost: "10.0.0.2" });
        expect(config.bridgeProfiles[0]).to.deep.include({ id: "mon", console: "B" });
        expect(gateReads).to.equal(0);
      } finally {
        await shutdown();
      }
    } finally {
      proto.routingGate = original;
    }
  });

  it("P14 restart: a routing edited on disk between two runs is applied at the next start, ungated (no config reload exists)", async () => {
    await boot({ ...BRIDGE_ON, bridgeProfiles: [KEYS_A], showMode: true });
    const disk = store.stored();
    await shutdown();
    await boot({ ...disk, bridgeProfiles: [{ ...KEYS_A, console: "B" }], bridgeDefaultConsole: "B" });
    try {
      const config = plugin.getConfig() as WingConfig;
      expect(config.bridgeDefaultConsole).to.equal("B");
      expect(config.bridgeProfiles[0]).to.deep.include({ console: "B" });
    } finally {
      await shutdown();
    }
  });

  it("P15 the generic audible-tool wrapper: M7 without confirm in show mode, nothing sent; runs with confirm", async () => {
    await boot({ showMode: true });
    try {
      const before = mock.getParam("/ch/1/fdr");
      const out = await callTool("wing_channel_set_fader", { channel: 1, db: -10 });
      expect(out).to.deep.equal({ isError: true, text: MESSAGE.M7("") });
      expect(mock.getParam("/ch/1/fdr"), "nothing reached the console").to.equal(before);
      const confirmed = await callTool("wing_channel_set_fader", { channel: 1, db: -10, confirm: true });
      expect(confirmed.isError, confirmed.text).to.equal(false);
      expect(mock.getParam("/ch/1/fdr")).to.equal(-10);
    } finally {
      await shutdown();
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Laziness: a gate that cannot find anything reads nothing. The sync tests' fake context has no
// `bridge` at all, and wing-show-mode-coverage.test.ts builds every context member but the config
// as a proxy that throws on first use; a registry that reads `ctx.bridge` (or calls routingGate)
// eagerly breaks both. These rows pin when the running bridge is consulted, and how often.
// ---------------------------------------------------------------------------------------------

describe("show-mode matrix: the gates read the running bridge lazily", () => {
  function baseConfig(over: Partial<WingConfig>): WingConfig {
    return {
      host: "10.0.0.1", oscPort: 2223, discoveryPort: 2222, meterTcpPort: 2222, meterUdpPort: 14135,
      warmCacheOnConnect: false, oscMirrorEnabled: false, oscMirrorHost: "", oscMirrorPort: 0,
      showMode: false, boxMap: {}, ...bridgeConfigDefaults(), ...over,
    };
  }

  /**
   * A context whose `bridge` is either absent (as in wing-sync-api.test.ts) or counts every
   * routingGate() read; `getStatus` answers so the bridge paths can finish.
   */
  function fakeCtx(config: WingConfig, bridge: "absent" | "counted"): { ctx: WingPluginContext; reads: () => number; saved: () => WingConfig } {
    let current = config;
    let reads = 0;
    const ctx = {
      getConfig: () => current,
      updateConfig: async (patch: Partial<WingConfig>) => {
        current = { ...current, ...patch };
        return current;
      },
      turnSyncOff: async () => {
        current = { ...current, sync: syncTurnedOff(current) };
        return current;
      },
    } as unknown as WingPluginContext;
    if (bridge === "counted") {
      (ctx as { bridge: unknown }).bridge = {
        routingGate: (): BridgeRoutingGateOptions => {
          reads += 1;
          return { lastActive: null, movedClients: () => [] };
        },
        getStatus: () => ({}),
      };
    } else {
      Object.defineProperty(ctx, "bridge", {
        get() {
          throw new Error("show-mode matrix: ctx.bridge was read");
        },
      });
    }
    return { ctx, reads: () => reads, saved: () => current };
  }

  const SYNC = { ...SYNC_ON } as unknown as WingConfig["sync"];
  const SYNC_DISABLED = { ...SYNC_OFF } as unknown as WingConfig["sync"];

  interface LazyRow {
    id: string;
    what: string;
    config: Partial<WingConfig>;
    bridge: "absent" | "counted";
    act: (ctx: WingPluginContext) => Promise<unknown>;
    /** routingGate() reads expected (always 0 with an absent bridge, which throws when read). */
    reads: number;
    refused?: MessageId;
  }

  const LAZY: LazyRow[] = [
    {
      id: "L1", what: "sync path, show on, bridge off, K1: refused with no bridge in the context",
      config: { showMode: true, sync: SYNC_DISABLED }, bridge: "absent",
      act: (ctx) => saveSyncConfig(ctx, { ...SYNC_ON }), reads: 0, refused: "M1",
    },
    {
      id: "L2", what: "sync path, show off, bridge on with a device on B, K3: saved, bridge never read",
      config: { showMode: false, sync: SYNC, bridgeEnabled: true, bridgeProfiles: [MON_B as never] }, bridge: "absent",
      act: (ctx) => saveSyncConfig(ctx, { ...SYNC_ON, peerHost: "10.0.0.3" }), reads: 0,
    },
    {
      id: "L3", what: "sync path, show on, confirm true, bridge on with a device on B, K3: saved, bridge never read",
      config: { showMode: true, sync: SYNC, bridgeEnabled: true, bridgeProfiles: [MON_B as never] }, bridge: "absent",
      act: (ctx) => saveSyncConfig(ctx, { ...SYNC_ON, peerHost: "10.0.0.3" }, { confirm: true }), reads: 0,
    },
    {
      id: "L4", what: "sync path, show on, bridge on, K3: the running bridge read exactly once",
      config: { showMode: true, sync: SYNC, bridgeEnabled: true, bridgeProfiles: [MON_B as never] }, bridge: "counted",
      act: (ctx) => saveSyncConfig(ctx, { ...SYNC_ON, peerHost: "10.0.0.3" }), reads: 1, refused: "M1",
    },
    {
      id: "L5", what: "bridge path, show off, K7: saved, routingGate never called",
      config: { showMode: false, sync: SYNC_DISABLED, bridgeEnabled: true }, bridge: "counted",
      act: (ctx) => configureBridge(ctx, { defaultConsole: "B" }), reads: 0,
    },
    {
      id: "L6", what: "bridge path, show on, confirm true, K7: saved, routingGate never called",
      config: { showMode: true, sync: SYNC_DISABLED, bridgeEnabled: true }, bridge: "counted",
      act: (ctx) => configureBridge(ctx, { defaultConsole: "B", confirm: true }), reads: 0,
    },
    {
      id: "L7", what: "bridge path, show on, the bridge off before and after (a B profile prepared): routingGate never called",
      config: { showMode: true, sync: SYNC_DISABLED, bridgeEnabled: false }, bridge: "counted",
      act: (ctx) => setBridgeProfiles(ctx, "replace", [MON_B as never]), reads: 0,
    },
    {
      id: "L8", what: "bridge path, show on, safes only: who is connected read once at the check, for every gate (they lose nothing)",
      config: { showMode: true, sync: SYNC_DISABLED, bridgeEnabled: true, bridgeProfiles: [BridgeProfileSchema.parse(MON_B)] }, bridge: "counted",
      act: (ctx) => setBridgeSafes(ctx, "replace", { ch: [1] }), reads: 1,
    },
    {
      id: "L9", what: "bridge path, show on, K7: routingGate called exactly once",
      config: { showMode: true, sync: SYNC_DISABLED, bridgeEnabled: true }, bridge: "counted",
      act: (ctx) => configureBridge(ctx, { defaultConsole: "B" }), reads: 1, refused: "M3",
    },
  ];

  for (const row of LAZY) {
    it(`${row.id} ${row.what}`, async () => {
      const { ctx, reads, saved: savedConfig } = fakeCtx(baseConfig(row.config), row.bridge);
      const before = savedConfig();
      let thrown: unknown;
      try {
        await row.act(ctx);
      } catch (err) {
        thrown = err;
      }
      if (row.refused) {
        expect(thrown, String(thrown)).to.be.instanceOf(MESSAGE_CLASS[row.refused]!);
        expect(savedConfig()).to.equal(before);
      } else {
        expect(thrown, String(thrown)).to.equal(undefined);
        expect(savedConfig()).to.not.equal(before);
      }
      expect(reads()).to.equal(row.reads);
    });
  }

  it("L10 the generic route on the real plugin: show off or the bridge off reads nothing, show on with the bridge on reads once per save", async () => {
    const plugin = new WingPlugin(memoryStore({ host: "", showMode: false }), new EventBus());
    await plugin.start();
    let reads = 0;
    const bridge = (plugin as unknown as { bridge: WingBridge }).bridge;
    const original = bridge.routingGate.bind(bridge);
    bridge.routingGate = () => {
      reads += 1;
      return original();
    };
    try {
      const config = () => plugin.getConfig() as WingConfig;
      await plugin.setConfig({ ...config(), bridgeName: "A" });
      await plugin.setConfig({ ...config(), bridgeEnabled: true, bridgeOscPort: await freeUdpPort(), bridgeBindAddress: "127.0.0.1" });
      expect(reads, "show off").to.equal(0);
      await plugin.setConfig({ ...config(), showMode: true, bridgeEnabled: false });
      await plugin.setConfig({ ...config(), bridgeName: "B" });
      expect(reads, "show on, bridge turned off (who is connected), then off").to.equal(1);
      await plugin.setConfig({ ...config(), bridgeEnabled: true });
      expect(reads, "show on, bridge turned on (compared with how it last ran)").to.equal(2);
      await plugin.setConfig({ ...config(), bridgeName: "C" });
      expect(reads, "show on, bridge on, unrelated change").to.equal(3);
    } finally {
      await plugin.stop();
    }
  });
});
