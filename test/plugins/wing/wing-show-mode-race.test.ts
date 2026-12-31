// Show mode's clearance on a real plugin (wing-show-mode.ts): it clears its patch over the config it
// was issued for, once. The confirmable paths (saveSyncConfig, the bridge's persist) check their
// patch over the config in force, then hand it to the plugin, whose queue may apply another save
// first. R1-R4, R9-R12 and the E8 races start two saves in the same tick, so the second is checked
// before the first is applied: the plugin lays it over the config then in force and, that config
// being another one, runs every gate again on the change it applies. What they find refuses it with
// the second path's own error (a 403 with the reasons on its route); after confirm: true it is
// refused (WingConfigChangedMeanwhileError, M8) unless what every gate reads is what it was for the
// change confirmed (R3), even when its reasons read the same (R9-R12: another console A or B, more
// devices behind B, another profile match). Turning sync off is never refused (E8): the sync
// settings in force when it applies are turned off. Settings that turn sync off and change anything
// else are no OFF without confirm: true: refused, nothing saved (a copy made before sync was turned
// on); with it (an older Sync tab's OFF button), they are the OFF, the changes not saved and named
// in the answer. R5, R6 and R8 hand a clearance over by hand: with another patch, a second time, or
// with its patch changed afterwards; R7 pins that an exact clearance is not evaluated again. The
// second block: saves made at the same time as an OFF or as another save (same tick, or while the
// first is being saved) each change what they changed, over the settings in force: a sync save or a
// whole plugin config made before an OFF never turns sync back on (P1, P4b, show mode off too), a
// strip excluded while sync was off does not cancel a confirmed ON (P2; with confirm: true and
// enabled: false, the whole settings are the OFF over that ON), two strip or settings edits both stay
// (invalid together: the second refused as made alone), and the OFF as asked for
// (`{ "enabled": false }` alone, wing_sync_configure with enabled: false, an older Sync tab's OFF)
// turns off an ON that lands first, from any path, show mode on or off (P5). The plugin config route compares a body as parsed, defaults filled in, and `sync`
// setting by setting (P4c). A panic OFF stops sync when it arrives, before the saves queued ahead of
// it land (an ON connecting console B when it arrives does not attach it once connected); its write
// is tried again once and, failing twice, the OFF stays in force without being saved, said so in the
// sync status, until a save of any setting, a try in the background or stop()'s last try saves it;
// nothing is saved or tried once stop() is called but that last try (P6). Each test checks the whole
// config saved, on disk and in force.
//
// Before step 2 of the refactor a clearance skipped the gates whatever it met, and was never spent:
// R1, R2, R4, R5, R6 and R8 were saved. A stale sync OFF put back the sync settings saved meanwhile
// (E8, console B moved or a strip added: the peer moved back under the bridged devices, the strip
// dropped); later such a copy turned sync off, its other changes dropped, so a page's Save made while
// sync was off turned off an ON landed meanwhile and answered "saved". Until the step 2 rework, an OFF
// body that differed from the settings in force was saved as sent: in show mode, one that moved
// console B under the bridged devices refused the OFF itself (sync left on), and with confirm: true it
// moved console B; a sync save was the whole section as its caller read it: P1 turned sync back on, P2
// turned it off, the second edit undid the first; a confirmed change passed when its reasons were
// among those confirmed: R9-R12 were saved; and the plugin config route saved its body as sent, over
// whatever had landed meanwhile (P4b). Before the OFF as asked for was carried into the queue, an OFF
// was told from an edit by the settings in force when it arrived: one sent while an ON was queued or
// being saved was an edit, saved over the ON, and answered with sync on (P5). The plugin config route
// compared what a body sent as sent (safes or a strip without their defaults put back over a save that
// landed meanwhile), and a sync section that changed one setting replaced the whole section (sync
// turned back on behind an OFF) (P4c). Sync kept running until the OFF's turn came, and after it when
// its write failed; later it stopped, but the next save of any setting started it again (show mode on
// too, with no confirm: true), and an ON connecting console B when the OFF arrived attached it once
// connected (P6). A try in the background due while stop() waited in the queue ran after it (writing,
// binding the bridge's port again), a save sent meanwhile too, stop() made no last try, and the OFF
// sent again and failing put the next try off (P6). Before enabled: false with confirm: true was
// taken as the OFF (what an older Sync tab's OFF button sends), the whole settings turning sync off
// with other changes were refused with it too (E8), and sent while an ON was queued they were an
// edit, saved over that ON and answered with sync on (P2, P5). Later, sent while sync was off, they
// were saved as a confirmed edit: an older tab's OFF moved console B under the bridged devices (E8).

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { expect } from "chai";
import dgram from "node:dgram";
import type { AddressInfo } from "node:net";
import { isDeepStrictEqual } from "node:util";
import { EventBus } from "../../../src/core/event-bus.js";
import { configureBridge, setBridgeProfiles, WingBridgeConfirmRequiredError, type WingBridge } from "../../../src/plugins/wing/wing-bridge.js";
import { BridgeProfileSchema, WingSyncConfigSchema, type WingConfig, type WingSyncConfig } from "../../../src/plugins/wing/wing-config.js";
import { WingSyncOffNotSavedError, WingUnavailableError, WingValueError, type WingConfirmRequiredError } from "../../../src/plugins/wing/wing-errors.js";
import { freeNativePort } from "./free-native-port.js";
import { bridgeRecord } from "./gate-reasons.js";
import { registerSyncTools } from "../../../src/plugins/wing/tools/sync.js";
import { WingOscClient } from "../../../src/plugins/wing/wing-osc-client.js";
import { WingPlugin, type WingPluginContext, type WingPluginOptions } from "../../../src/plugins/wing/wing-plugin.js";
import { clearConfigChange, type ConfigGateSources, WingBridgeShowModeGateError, WingConfigChangedMeanwhileError } from "../../../src/plugins/wing/wing-show-mode.js";
import {
  configureSync,
  putSyncConfig,
  saveSyncConfig,
  setSyncStrip,
  syncConfigFromBody,
  WingSyncConfirmRequiredError,
  WingSyncOffSettingsConfirmRequiredError,
} from "../../../src/plugins/wing/wing-sync-ops.js";

const SYNC_ON = WingSyncConfigSchema.parse({ enabled: true, peerHost: "10.0.0.2", scopes: ["eq"], strips: [{ kind: "ch", a: 1 }] });
const SYNC_OFF = { ...SYNC_ON, enabled: false, strips: [] };
/** SYNC_ON with a second strip. */
const SYNC_PLUS = WingSyncConfigSchema.parse({ ...SYNC_ON, strips: [{ kind: "ch", a: 1 }, { kind: "ch", a: 2 }] });
const MON_B = BridgeProfileSchema.parse({ id: "mon", name: "Monitors", match: { ip: "10.0.0.7" }, mode: "safes", console: "B" });
const MON_A = { ...MON_B, console: "A" as const };
/** Show mode on, the bridge on, a device routed to console B. */
const SHOW_ROUTED_TO_B = { showMode: true, bridgeEnabled: true, sync: SYNC_OFF, bridgeProfiles: [MON_B] };

const M1 = (shown: string) =>
  `Show mode is on and this sync change makes one console follow the other live (${shown}). Confirm with the operator, then send it again with confirm: true.`;
const M1b = (shown: string) =>
  `Show mode is on and this sync change makes one console follow the other live (${shown}). With enabled: false, confirm: true only confirms turning sync off, and sync is off: confirm with the operator, then send the settings again without enabled, with confirm: true (as the Sync tab's Save does), or reload the Sync tab.`;
const M3 = (shown: string) =>
  `Show mode is on and this bridge change moves devices to another console (${shown}). Confirm with the operator, then send it again with confirm: true.`;
const M4b = (shown: string) =>
  `Show mode is on and this config change moves bridged devices to another console (${shown}). Change it through the Bridge tab or the wing_bridge_* tools with confirm: true, not the plugin config.`;
const M8 = (shown: string) =>
  `Show mode is on and the settings this change depends on (console addresses, sync, bridge routing and rights, show mode) changed after it was confirmed: what it does now (${shown}) needs a new confirmation. Review it with the operator against the current settings, then send it again with confirm: true.`;

async function freeUdpPort(): Promise<number> {
  const socket = dgram.createSocket("udp4");
  await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", () => resolve()));
  const { port } = socket.address() as AddressInfo;
  await new Promise<void>((resolve) => socket.close(() => resolve()));
  return port;
}

/** Whether nothing holds `port` on loopback (it can be bound). */
async function udpPortFree(port: number): Promise<boolean> {
  const socket = dgram.createSocket("udp4");
  const free = await new Promise<boolean>((resolve) => {
    socket.once("error", () => resolve(false));
    socket.bind(port, "127.0.0.1", () => resolve(true));
  });
  if (free) {
    await new Promise<void>((resolve) => socket.close(() => resolve()));
  }
  return free;
}

interface Rig {
  plugin: WingPlugin;
  ctx: WingPluginContext;
  /** The config in force before the test's saves. */
  before: WingConfig;
  /** What was saved, nothing else: `before` with `changes`, on disk and in force. */
  expectSaved: (changes: Partial<WingConfig>) => void;
  /** What the bridge's paths hand clearConfigChange(). */
  sources: ConfigGateSources;
  /** routingGate() reads so far. */
  reads: () => number;
  /** Holds the next save's write until `release()`: that save is in the queue, not in force yet. */
  holdNextWrite: () => { started: Promise<void>; release: () => void };
  /** Makes the next `count` writes (default 1) fail with `err`: nothing written. */
  failNextWrite: (err: Error, count?: number) => void;
  /** What the store holds. */
  stored: () => unknown;
  /** When each write was tried (Date.now()), failed or not. */
  writeTimes: () => number[];
}

/** A real plugin with no console A (host unset, nothing to connect to), its bridge on loopback; `opts`: its own. */
async function withPlugin(initial: Record<string, unknown>, body: (rig: Rig) => Promise<void>, opts?: WingPluginOptions): Promise<void> {
  let disk: unknown = { host: "", bridgeOscPort: await freeUdpPort(), bridgeBindAddress: "127.0.0.1", ...initial };
  let hold: { started: () => void; released: Promise<void> } | null = null;
  let failures: { err: Error; left: number } | null = null;
  const writeTimes: number[] = [];
  const set = async (config: unknown): Promise<void> => {
    writeTimes.push(Date.now());
    const held = hold;
    hold = null;
    if (held) {
      held.started();
      await held.released;
    }
    const failing = failures;
    if (failing) {
      failing.left -= 1;
      if (failing.left === 0) {
        failures = null;
      }
      throw failing.err;
    }
    disk = config;
  };
  const plugin = new WingPlugin({ get: () => disk, set }, new EventBus(), opts);
  // Console B (10.0.0.2) answers nothing here: sync on only warns about it.
  const [warn, error] = [console.warn, console.error];
  console.warn = console.error = () => undefined;
  // Every write held by the test, released before the plugin stops (stop() waits for the queue): a
  // test failing while it holds one fails with its own message, not a timeout.
  const releases: (() => void)[] = [];
  await plugin.start();
  try {
    let reads = 0;
    const bridge = (plugin as unknown as { bridge: WingBridge }).bridge;
    const original = bridge.routingGate.bind(bridge);
    bridge.routingGate = () => {
      reads += 1;
      return original();
    };
    const ctx = (plugin as unknown as { buildContext(): WingPluginContext }).buildContext();
    const before = structuredClone(plugin.getConfig() as WingConfig);
    const stored0 = disk;
    const expectSaved = (changes: Partial<WingConfig>): void => {
      // Nothing written yet: the config the test gave; written: with the routing the bridge last ran with.
      const expected = disk === stored0 ? before : asSaved({ ...before, ...changes }, before);
      expect(plugin.getConfig(), "in force").to.deep.equal(expected);
      // Nothing written yet: the store still holds what the test gave it.
      if (disk === stored0) {
        expect(changes, "nothing saved").to.deep.equal({});
      } else {
        expect(disk, "saved").to.deep.equal(expected);
      }
    };
    const holdNextWrite = (): { started: Promise<void>; release: () => void } => {
      let started = (): void => undefined;
      let release = (): void => undefined;
      const begun = new Promise<void>((resolve) => (started = resolve));
      const released = new Promise<void>((resolve) => (release = resolve));
      hold = { started, released };
      releases.push(release);
      return { started: begun, release };
    };
    const failNextWrite = (err: Error, count = 1): void => {
      failures = { err, left: count };
    };
    const stored = (): unknown => disk;
    await body({
      plugin,
      ctx,
      before,
      expectSaved,
      sources: { bridgeRouting: () => ctx.bridge.routingGate() },
      reads: () => reads,
      holdNextWrite,
      failNextWrite,
      stored,
      writeTimes: () => [...writeTimes],
    });
  } finally {
    for (const release of releases) {
      release();
    }
    await plugin.stop();
    console.warn = warn;
    console.error = error;
  }
}

/**
 * Holds the next console connect (WingOscClient.connect, console B's here: console A has no host)
 * until `release()`, then lets it run. Released and restored before `body` returns or throws: call it
 * inside withPlugin's body, as the plugin's stop() waits for a save stuck in that connect.
 */
async function withNextConnectHeld(body: (connect: { started: Promise<void>; release: () => void }) => Promise<void>): Promise<void> {
  const prototype = WingOscClient.prototype;
  const original = Object.getOwnPropertyDescriptor(prototype, "connect");
  if (!original) {
    throw new Error("WingOscClient.prototype.connect not found");
  }
  let started = (): void => undefined;
  let release = (): void => undefined;
  const begun = new Promise<void>((resolve) => (started = resolve));
  const released = new Promise<void>((resolve) => (release = resolve));
  let armed = true;
  const connect = original.value as (this: WingOscClient) => Promise<void>;
  Object.defineProperty(prototype, "connect", {
    ...original,
    value: async function (this: WingOscClient): Promise<void> {
      if (armed) {
        armed = false;
        started();
        await released;
      }
      return connect.call(this);
    },
  });
  try {
    await body({ started: begun, release });
  } finally {
    release();
    Object.defineProperty(prototype, "connect", original);
  }
}

type ToolHandler = (args: Record<string, unknown>, extra: unknown) => Promise<{ isError?: boolean; content: { text?: string }[] }>;

/** The sync MCP tools' handlers, over `ctx`. */
/**
 * `config` as a save leaves it: with the routing the bridge last ran with (bridgeRecord),
 * its own while the bridge is on, else `previous`'s when that had it on.
 */
function asSaved(config: WingConfig, previous: WingConfig): WingConfig {
  const ran = config.bridgeEnabled ? config : previous.bridgeEnabled ? previous : null;
  return ran ? { ...config, bridgeLastActiveRouting: bridgeRecord(ran) } : config;
}

function syncTools(ctx: WingPluginContext): Map<string, ToolHandler> {
  const tools = new Map<string, ToolHandler>();
  const server = { registerTool: (name: string, _config: unknown, handler: ToolHandler) => void tools.set(name, handler) } as unknown as McpServer;
  registerSyncTools(server, ctx);
  return tools;
}

/** What `promise` threw, or undefined. */
const thrownBy = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => undefined,
    (err: unknown) => err,
  );

/** Resolves once `check` holds (polled every 10 ms), rejects after `timeoutMs`. */
async function waitUntil(check: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) {
      throw new Error("condition not met in time");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function expectRefused(err: unknown, cls: abstract new (...args: never[]) => Error, message: string, reasons: string[]): void {
  expect(err, String(err)).to.be.instanceOf(cls);
  expect((err as Error).message).to.equal(message);
  expect((err as { reasons: string[] }).reasons).to.deep.equal(reasons);
}

/** Said where console B moves, or devices go to another console, with nobody connected (confirmedDevicesNote). */
const NOBODY_CUT_OFF = " No connected device is cut off: send confirmedDevices: 0 with it, so that more by then are asked about again.";

const bridgeRefusal = (reasons: string[]): WingConfirmRequiredError => new WingBridgeConfirmRequiredError(reasons);

describe("show mode: a clearance clears its patch over the config it was issued for, once (a real plugin)", function () {
  this.timeout(10000);

  it("R1 show mode turned on by a save landing first: a sync change checked while it was off is refused (M1), only show mode saved", async () => {
    await withPlugin({ showMode: false, sync: SYNC_OFF }, async ({ plugin, ctx, before, expectSaved }) => {
      const showOn = plugin.setConfig({ ...before, showMode: true });
      // Checked now, with show mode still off; applied after the save above.
      const syncOn = thrownBy(saveSyncConfig(ctx, { ...SYNC_OFF, enabled: true }));
      await showOn;
      expectRefused(await syncOn, WingSyncConfirmRequiredError, M1("turns sync on"), ["turns sync on"]);
      expectSaved({ showMode: true });
    });
  });

  for (const [confirm, cls, message] of [
    [undefined, WingBridgeConfirmRequiredError, M3],
    // Confirmed while the bridge was off, it moved nobody: moving devices was not confirmed.
    [true, WingConfigChangedMeanwhileError, M8],
  ] as const) {
    it(`R2 the bridge turned on by a save landing first: a default console change checked while it was off moves devices now, refused${confirm ? " after confirm: true (M8)" : " (M3)"}`, async () => {
      await withPlugin({ showMode: true, sync: SYNC_OFF }, async ({ ctx, expectSaved }) => {
        // The bridge has not run in this process: turning it on moves nobody (P12.K9-fresh).
        const bridgeOn = configureBridge(ctx, { enabled: true });
        const defaultB = thrownBy(configureBridge(ctx, { defaultConsole: "B", confirm }));
        await bridgeOn;
        expectRefused(await defaultB, cls, message("default console A -> B") + NOBODY_CUT_OFF, ["default console A -> B"]);
        expectSaved({ bridgeEnabled: true });
      });
    });
  }

  type Save = (ctx: WingPluginContext) => Promise<unknown>;
  const moveMonToA: Save = (ctx) => setBridgeProfiles(ctx, "replace", [MON_A], undefined, { confirm: true });
  // Confirmed on the config before the first save: "default console A -> B", as it is after it.
  const confirmDefaultB: Save = (ctx) => configureBridge(ctx, { defaultConsole: "B", confirm: true });
  // Finds nothing, before the first save and after it.
  const rename: Save = (ctx) => configureBridge(ctx, { name: "FOH" });
  const LANDINGS: { first: string; second: string; given: Record<string, unknown>; saves: [Save, Save]; changes: Partial<WingConfig> }[] = [
    { first: "an unrelated save (the OSC mirror)", second: "a default console change confirmed", given: SHOW_ROUTED_TO_B, saves: [(ctx) => ctx.updateConfig({ oscMirrorPort: 9999 }), confirmDefaultB], changes: { oscMirrorPort: 9999, bridgeDefaultConsole: "B" } },
    { first: "a profile moved from console B to A (confirmed)", second: "a rename", given: SHOW_ROUTED_TO_B, saves: [moveMonToA, rename], changes: { bridgeProfiles: [MON_A], bridgeName: "FOH" } },
    { first: "sync turned off", second: "a rename", given: { showMode: true, sync: SYNC_ON }, saves: [(ctx) => saveSyncConfig(ctx, { ...SYNC_ON, enabled: false }), rename], changes: { sync: { ...SYNC_ON, enabled: false }, bridgeName: "FOH" } },
  ];
  for (const { first, second, given, saves, changes } of LANDINGS) {
    it(`R3 ${second}, checked before ${first} landed: what every gate reads is unchanged, or it finds nothing: both saved`, async () => {
      await withPlugin(given, async ({ ctx, expectSaved }) => {
        await Promise.all(saves.map((save) => save(ctx)));
        expectSaved(changes);
      });
    });
  }

  // A save landing first changes what a gate reads, but not the words of its reasons: what the
  // operator confirmed is not what the change does now. Each first save is one the gates let through
  // (nobody routed to B, sync off, the bridge off), the second was confirmed before it landed.
  const FOH_A = BridgeProfileSchema.parse({ id: "foh", name: "FOH", match: { ip: "10.0.0.21" }, mode: "safes", console: "A" });
  const monitorsOn = (ip: string) => ({ ...MON_B, match: { ip } });
  const MEANWHILE: { id: string; first: string; second: string; given: Record<string, unknown>; prepare?: Save; saves: [(rig: Rig) => Promise<unknown>, Save]; reasons: string[]; changes: Partial<WingConfig> }[] = [
    {
      id: "R9",
      first: "console B moved (sync off, nobody on B)",
      second: "a default console change to B confirmed",
      given: { showMode: true, bridgeEnabled: true, sync: SYNC_OFF },
      saves: [({ ctx }) => saveSyncConfig(ctx, { ...SYNC_OFF, peerHost: "10.0.0.9" }), confirmDefaultB],
      reasons: ["default console A -> B"],
      changes: { sync: { ...SYNC_OFF, peerHost: "10.0.0.9" } },
    },
    {
      id: "R9",
      first: "console B moved by the plugin config (sync off, nobody on B)",
      second: "a default console change to B confirmed",
      given: { showMode: true, bridgeEnabled: true, sync: SYNC_OFF },
      saves: [({ plugin, before }) => plugin.setConfig({ ...before, sync: { ...SYNC_OFF, peerHost: "10.0.0.9" } }), confirmDefaultB],
      reasons: ["default console A -> B"],
      changes: { sync: { ...SYNC_OFF, peerHost: "10.0.0.9" } },
    },
    {
      id: "R10",
      // Its host is wing-show-mode-registry.test.ts's (this rig has no console A to connect to).
      first: "console A's port changed by the plugin config (sync off)",
      second: "sync turned on confirmed",
      given: { showMode: true, sync: SYNC_OFF },
      saves: [({ plugin, before }) => plugin.setConfig({ ...before, oscPort: 2224 }), (ctx) => saveSyncConfig(ctx, SYNC_ON, { confirm: true })],
      reasons: ["turns sync on", "ch 1 starts syncing to ch 1"],
      changes: { oscPort: 2224 },
    },
    {
      id: "R10",
      first: "console B moved (sync off)",
      second: "sync turned on confirmed",
      given: { showMode: true, sync: SYNC_OFF },
      saves: [({ ctx }) => saveSyncConfig(ctx, { ...SYNC_OFF, peerHost: "10.0.0.9" }), (ctx) => saveSyncConfig(ctx, SYNC_ON, { confirm: true })],
      reasons: ["turns sync on", "ch 1 starts syncing to ch 1"],
      changes: { sync: { ...SYNC_OFF, peerHost: "10.0.0.9" } },
    },
    {
      id: "R11",
      first: "a profile pinning a device to console A removed (everything on A)",
      second: "a default console change to B confirmed",
      given: { showMode: true, bridgeEnabled: true, sync: SYNC_OFF, bridgeProfiles: [FOH_A] },
      saves: [({ ctx }) => setBridgeProfiles(ctx, "remove", undefined, ["foh"], {}), confirmDefaultB],
      reasons: ["default console A -> B"],
      changes: { bridgeProfiles: [] },
    },
    {
      id: "R11",
      first: "a profile moved from console B to A (confirmed)",
      second: "a default console change to B confirmed",
      given: SHOW_ROUTED_TO_B,
      saves: [({ ctx }) => moveMonToA(ctx), confirmDefaultB],
      reasons: ["default console A -> B"],
      changes: { bridgeProfiles: [MON_A] },
    },
    {
      id: "R12",
      // The bridge ran with Monitors on 10.0.0.7, was turned off, and Monitors moved to 10.0.0.60.
      first: "Monitors moved again, to 10.0.0.70 (the bridge off)",
      second: "the bridge turned on confirmed (over Monitors on 10.0.0.60)",
      given: SHOW_ROUTED_TO_B,
      prepare: async (ctx) => {
        await configureBridge(ctx, { enabled: false });
        await setBridgeProfiles(ctx, "replace", [monitorsOn("10.0.0.60")], undefined, {});
      },
      saves: [({ ctx }) => setBridgeProfiles(ctx, "replace", [monitorsOn("10.0.0.70")], undefined, {}), (ctx) => configureBridge(ctx, { enabled: true, confirm: true })],
      reasons: ["bridge turned on with a routing other than the one it last ran with", 'profile "Monitors" now matches other devices (console B)'],
      changes: { bridgeEnabled: false, bridgeProfiles: [monitorsOn("10.0.0.70")] },
    },
  ];
  for (const { id, first, second, given, prepare, saves, reasons, changes } of MEANWHILE) {
    it(`${id} ${second}, checked before ${first} landed: its reasons read the same, but what the gates read changed: refused (M8), the first saved`, async () => {
      await withPlugin(given, async (rig) => {
        await prepare?.(rig.ctx);
        const landing = saves[0](rig);
        const confirmed = thrownBy(saves[1](rig.ctx));
        await landing;
        expectRefused(await confirmed, WingConfigChangedMeanwhileError, M8(reasons.join("; ")) + (reasons[0]?.startsWith("default console") ? NOBODY_CUT_OFF : ""), reasons);
        rig.expectSaved(changes);
      });
    });
  }

  it("R4 sync turned off by a save landing first: a sync change confirmed before it is laid over the settings then in force, sync stays off", async () => {
    await withPlugin({ showMode: true, sync: SYNC_ON }, async ({ ctx, expectSaved }) => {
      const off = saveSyncConfig(ctx, { ...SYNC_ON, enabled: false });
      // Confirmed with sync on: one strip more. What it changes is the strip, not enabled.
      const plus = saveSyncConfig(ctx, SYNC_PLUS, { confirm: true });
      await off;
      const saved = { ...SYNC_PLUS, enabled: false };
      expect(await plus, "resolves with the settings saved").to.deep.equal(saved);
      expectSaved({ sync: saved });
    });
  });

  it("R5 a clearance handed over with another patch than the one checked: every gate on the change applied, refused with its path's error (M3)", async () => {
    await withPlugin({ showMode: true, bridgeEnabled: true, sync: SYNC_OFF }, async ({ ctx, sources, expectSaved }) => {
      const clearance = clearConfigChange({ previous: ctx.getConfig(), patch: { bridgeName: "FOH" } }, sources, { confirm: undefined, refuse: bridgeRefusal });
      const err = await thrownBy(ctx.updateConfig({ bridgeDefaultConsole: "B" }, { clearance }));
      expectRefused(err, WingBridgeConfirmRequiredError, M3("default console A -> B"), ["default console A -> B"]);
      expectSaved({});
    });
  });

  it("R6 a clearance serves one save: handed over again with its patch, over a config equal to the one it was issued for, it is none (M4b)", async () => {
    await withPlugin({ showMode: true, bridgeEnabled: true, sync: SYNC_OFF }, async ({ ctx, sources, expectSaved }) => {
      const clearance = clearConfigChange({ previous: ctx.getConfig(), patch: { bridgeDefaultConsole: "B" } }, sources, { confirm: true, refuse: bridgeRefusal });
      await ctx.updateConfig({ bridgeDefaultConsole: "B" }, { clearance });
      expectSaved({ bridgeDefaultConsole: "B" });
      await configureBridge(ctx, { defaultConsole: "A", confirm: true });
      expectSaved({});
      // Spent: the generic route's gates, which have no confirm.
      const err = await thrownBy(ctx.updateConfig({ bridgeDefaultConsole: "B" }, { clearance }));
      expectRefused(err, WingBridgeShowModeGateError, M4b("default console A -> B"), ["default console A -> B"]);
      expectSaved({});
    });
  });

  it("R7 a clearance for exactly the change applied: the plugin evaluates nothing again (the running bridge read once by the path, never when confirmed) but who is connected, when it turns something off (R7b)", async () => {
    await withPlugin(SHOW_ROUTED_TO_B, async ({ ctx, reads, expectSaved }) => {
      await configureBridge(ctx, { name: "FOH" });
      expect(reads(), "the path's own check").to.equal(1);
      await configureBridge(ctx, { defaultConsole: "B", confirm: true });
      expect(reads(), "confirmed").to.equal(1);
      expectSaved({ bridgeName: "FOH", bridgeDefaultConsole: "B" });
    });
  });

  for (const [what, change, reason] of [
    ["native apps", { native: false }, "native apps will no longer be served: 1 connected tablet will be disconnected"],
    ["the whole bridge", { enabled: false }, "the bridge will be turned off: 1 connected tablet will be disconnected"],
  ] as const) {
    it(`R7b ${what} turned off with nobody connected, a tablet connecting before it applies: asked, not cut off; confirmed, it is`, async () => {
      await withPlugin({ host: "127.0.0.1", oscPort: 1, showMode: true, bridgeEnabled: true, bridgeNative: true, bridgeNativePort: await freeNativePort(), sync: SYNC_OFF }, async ({ ctx, before, stored, holdNextWrite }) => {
        let native = 0;
        const gate = ctx.bridge.routingGate.bind(ctx.bridge);
        ctx.bridge.routingGate = () => ({ ...gate(), connected: () => ({ osc: 0, native }) });
        // Saves what is there (the first adds the routing's record): the config the change was checked over stays the one in force.
        await ctx.updateConfig({});
        const inQueue = holdNextWrite();
        const first = ctx.updateConfig({});
        await inQueue.started;
        const turningOff = thrownBy(configureBridge(ctx, change));
        native = 1;
        inQueue.release();
        await first;
        const err = await turningOff;
        expect(err, String(err)).to.be.instanceOf(WingBridgeConfirmRequiredError);
        expect((err as WingConfirmRequiredError).reasons).to.deep.equal([reason]);
        expect(stored(), "nothing turned off").to.deep.include({ bridgeEnabled: true, bridgeNative: true });
        await configureBridge(ctx, { ...change, confirm: true });
        expect(ctx.getConfig()).to.not.deep.include({ bridgeEnabled: before.bridgeEnabled, bridgeNative: before.bridgeNative });
      });
    });
  }

  it("R8 a patch changed after it was cleared: the plugin applies the patch it is given and checks it as another change (M3)", async () => {
    await withPlugin({ showMode: true, bridgeEnabled: true, sync: SYNC_OFF }, async ({ ctx, sources, expectSaved }) => {
      const patch: Partial<WingConfig> = { bridgeName: "FOH" };
      const clearance = clearConfigChange({ previous: ctx.getConfig(), patch }, sources, { confirm: undefined, refuse: bridgeRefusal });
      const saving = thrownBy(ctx.updateConfig(patch, { clearance }));
      // Before its turn in the queue.
      patch.bridgeDefaultConsole = "B";
      expectRefused(await saving, WingBridgeConfirmRequiredError, M3("default console A -> B"), ["default console A -> B"]);
      expectSaved({});
    });
  });

  const OFF_RACES: { landing: string; given: Record<string, unknown>; first: (rig: Rig) => Promise<unknown>; changes: Partial<WingConfig> }[] = [
    {
      landing: "a profile moved from console B to A (confirmed)",
      given: { ...SHOW_ROUTED_TO_B, sync: SYNC_ON },
      first: ({ ctx }) => setBridgeProfiles(ctx, "replace", [MON_A], undefined, { confirm: true }),
      changes: { bridgeProfiles: [MON_A], sync: { ...SYNC_ON, enabled: false } },
    },
    {
      landing: "console B moved under the devices routed to it (confirmed)",
      given: { ...SHOW_ROUTED_TO_B, sync: SYNC_ON },
      first: ({ ctx }) => saveSyncConfig(ctx, { ...SYNC_ON, peerHost: "10.0.0.3" }, { confirm: true }),
      changes: { sync: { ...SYNC_ON, peerHost: "10.0.0.3", enabled: false } },
    },
    {
      landing: "a strip added (confirmed)",
      given: { showMode: true, sync: SYNC_ON },
      first: ({ ctx }) => saveSyncConfig(ctx, SYNC_PLUS, { confirm: true }),
      changes: { sync: { ...SYNC_PLUS, enabled: false } },
    },
    {
      landing: "show mode turned on",
      given: { ...SHOW_ROUTED_TO_B, showMode: false, sync: SYNC_ON },
      first: ({ plugin, before }) => plugin.setConfig({ ...before, showMode: true }),
      changes: { showMode: true, sync: { ...SYNC_ON, enabled: false } },
    },
  ];
  for (const race of OFF_RACES) {
    for (const confirm of [undefined, true]) {
      it(`E8 turning sync off${confirm ? " (confirm: true)" : ""} behind ${race.landing}: saved, the settings in force turned off, that save kept`, async () => {
        await withPlugin(race.given, async (rig) => {
          const first = race.first(rig);
          // Built from the settings before that save, as the Sync tab's OFF button sends them.
          const off = saveSyncConfig(rig.ctx, { ...SYNC_ON, enabled: false }, { confirm });
          await first;
          expect(await off, "resolves with the settings saved").to.deep.equal(race.changes.sync);
          rig.expectSaved(race.changes);
        });
      });
    }
  }

  // Nothing lands first, but the body turning sync off is not the settings in force: a copy made
  // before a change saved from elsewhere (console B moved under the devices routed to it, a strip
  // added), or a page's Save made while sync was off, arriving after an ON landed. Saving that copy
  // would move console B back under the devices, or turn off an ON confirmed meanwhile and answer
  // "saved"; turning sync off without the rest would drop the edits it carries. Nothing tells the two
  // from a deliberate OFF with changes: refused, nothing saved, sync left on. The OFF alone is never
  // refused (P5, the races above), nor the settings without enabled (an edit, sync as it is). With
  // confirm: true (what an older Sync tab's OFF button sent) they are the OFF all the same: sync off,
  // nothing else saved, the answer naming the changes it did not save.
  const STALE_OFFS: { what: string; given: Record<string, unknown>; body: WingSyncConfig; others: string }[] = [
    {
      what: "another console B, devices routed to B",
      given: { ...SHOW_ROUTED_TO_B, sync: SYNC_ON },
      body: { ...SYNC_ON, peerHost: "10.0.0.3", enabled: false },
      others: "peerHost",
    },
    {
      what: "console B as it was before it moved, devices routed to B",
      given: { ...SHOW_ROUTED_TO_B, sync: { ...SYNC_ON, peerHost: "10.0.0.3" } },
      body: { ...SYNC_ON, enabled: false },
      others: "peerHost",
    },
    { what: "another strip list", given: { showMode: true, sync: SYNC_ON }, body: { ...SYNC_PLUS, enabled: false }, others: "strips" },
    {
      what: "every other setting changed, show mode off",
      given: { showMode: false, sync: SYNC_ON },
      body: { ...SYNC_PLUS, enabled: false, peerHost: "10.0.0.3", master: "B", direction: "both", scopes: ["eq", "dyn"], syncAll: true },
      others: "peerHost, master, direction, scopes, syncAll, strips",
    },
  ];
  for (const { what, given, body, others } of STALE_OFFS) {
    it(`E8 the whole settings turning sync off with other changes (${what}): refused, nothing saved, sync on`, async () => {
      await withPlugin(given, async ({ ctx, expectSaved }) => {
        const refused = await thrownBy(saveSyncConfig(ctx, body));
        expect(refused, String(refused)).to.be.instanceOf(WingValueError);
        expect((refused as Error).message).to.equal(
          `enabled: false with other changes (${others}): refused, as these may be settings copied before sync was turned on. ` +
            'Send { "enabled": false } alone to turn sync off, and the settings without enabled to change them.',
        );
        expect((await ctx.sync.status()).enabled, "sync on").to.equal(true);
        expectSaved({});
      });
    });

    // With confirm: true, what an older Sync tab's OFF button sent (the whole settings it last read,
    // turned off): the OFF, which saves nothing else; the answer names the changes it did not save.
    it(`E8 the whole settings turning sync off with other changes (${what}), confirm: true: the OFF, the settings in force turned off, nothing else saved, the answer naming the changes not saved`, async () => {
      await withPlugin(given, async ({ ctx, expectSaved }) => {
        const off = { ...(given.sync as WingSyncConfig), enabled: false };
        expect(await putSyncConfig(ctx, { ...body, confirm: true })).to.deep.equal({
          config: off,
          ignored: others.split(", "),
          note: `Not saved (enabled: false only turns sync off): ${others}. Send them without enabled to change them.`,
        });
        expect((await ctx.sync.status()).enabled, "sync off").to.equal(false);
        expectSaved({ sync: off });
      });
    });
  }

  it("E8 a setting saved first (syncAll), then the whole settings made before it, turning sync off with another console B, confirm: true, in the same tick: the OFF over that save, the answer naming console B only", async () => {
    await withPlugin({ showMode: false, sync: SYNC_ON }, async ({ ctx, expectSaved }) => {
      const first = configureSync(ctx, { syncAll: true });
      const off = putSyncConfig(ctx, { ...SYNC_ON, peerHost: "10.0.0.3", enabled: false, confirm: true });
      expect(await first).to.deep.equal({ ...SYNC_ON, syncAll: true });
      expect(await off).to.deep.equal({
        config: { ...SYNC_ON, syncAll: true, enabled: false },
        ignored: ["peerHost"],
        note: "Not saved (enabled: false only turns sync off): peerHost. Send them without enabled to change them.",
      });
      expectSaved({ sync: { ...SYNC_ON, syncAll: true, enabled: false } });
    });
  });

  it("E8 the whole settings turning sync off, confirm: true, with invalid values (a malformed console B, port 0): the OFF all the same, never refused, the answer naming them", async () => {
    await withPlugin({ showMode: true, sync: SYNC_ON }, async ({ ctx, expectSaved }) => {
      const off = { ...SYNC_ON, enabled: false };
      expect(await putSyncConfig(ctx, { ...off, peerHost: "a..b", peerOscPort: 0, confirm: true })).to.deep.equal({
        config: off,
        ignored: ["peerHost", "peerOscPort"],
        note: "Not saved (enabled: false only turns sync off): peerHost, peerOscPort. Send them without enabled to change them.",
      });
      expectSaved({ sync: off });
    });
  });

  for (const syncOn of [true, false]) {
    it(`E8 enabled: false with some of the settings, sync ${syncOn ? "on" : "off"}: without confirm refused, the settings missing named; with confirm: true the OFF, nothing else saved, the answer naming what it did not save`, async () => {
      const off = { ...SYNC_ON, enabled: false };
      await withPlugin({ showMode: true, sync: syncOn ? SYNC_ON : off }, async ({ ctx, expectSaved }) => {
        const partial = { enabled: false, peerHost: "10.0.0.3", syncAll: true };
        const refused = await thrownBy(putSyncConfig(ctx, partial));
        expect(refused, String(refused)).to.be.instanceOf(WingValueError);
        expect((refused as Error).message).to.match(/^peerOscPort, master, direction, scopes, strips: required /);
        expectSaved({});
        expect(await putSyncConfig(ctx, { ...partial, confirm: true })).to.deep.equal({
          config: off,
          ignored: ["peerHost", "syncAll"],
          note: "Not saved (enabled: false only turns sync off): peerHost, syncAll. Send them without enabled to change them.",
        });
        expect((await ctx.sync.status()).enabled, "sync off").to.equal(false);
        expectSaved({ sync: off });
      });
    });
  }

  it("E8 a page's Save made while sync was off (enabled: false as it was, a strip removed) arriving after a confirmed ON landed: refused, the ON kept; without enabled, the strip saved, sync on", async () => {
    await withPlugin({ showMode: true, sync: { ...SYNC_PLUS, enabled: false } }, async ({ ctx, expectSaved }) => {
      const page = { ...SYNC_ON, enabled: false };
      expect(await configureSync(ctx, { enabled: true, confirm: true })).to.deep.equal(SYNC_PLUS);
      expect(await thrownBy(saveSyncConfig(ctx, page)), "refused").to.be.instanceOf(WingValueError);
      expectSaved({ sync: SYNC_PLUS });
      const withoutEnabled = Object.fromEntries(Object.entries(page).filter(([key]) => key !== "enabled"));
      expect(await saveSyncConfig(ctx, withoutEnabled), "the Sync tab's Save").to.deep.equal(SYNC_ON);
      expect((await ctx.sync.status()).enabled, "sync on").to.equal(true);
      expectSaved({ sync: SYNC_ON });
    });
  });

  it("E8 turning sync off (confirm: true, the whole settings changing nothing else), behind the bridge turned on (confirmed): never refused (not M8), the settings in force turned off, the bridge on", async () => {
    await withPlugin({ ...SHOW_ROUTED_TO_B, bridgeEnabled: false, sync: SYNC_ON }, async ({ ctx, expectSaved }) => {
      const bridgeOn = configureBridge(ctx, { enabled: true, confirm: true });
      // Checked with the bridge off, applied with it on: the gates read another routing by then.
      const off = saveSyncConfig(ctx, { ...SYNC_ON, enabled: false }, { confirm: true });
      await bridgeOn;
      expect(await off, "resolves with the settings saved").to.deep.equal({ ...SYNC_ON, enabled: false });
      expectSaved({ bridgeEnabled: true, sync: { ...SYNC_ON, enabled: false } });
    });
  });

  it("E8 wing_sync_configure turning sync off with other fields: never refused, the settings in force turned off, the other fields not saved", async () => {
    await withPlugin({ ...SHOW_ROUTED_TO_B, sync: SYNC_ON }, async ({ ctx, expectSaved }) => {
      const off = { ...SYNC_ON, enabled: false };
      expect(await configureSync(ctx, { enabled: false, peerHost: "10.0.0.3", syncAll: true, confirm: true })).to.deep.equal(off);
      expectSaved({ sync: off });
    });
  });

  it("E8 with sync already off, enabled: false is an edit of the settings, checked as one: console B moved under the devices routed to it needs confirm: true (M1), which does not come with enabled: false (an older tab's OFF of a copy made before: M1b says how to confirm it); sent without enabled, it does", async () => {
    await withPlugin(SHOW_ROUTED_TO_B, async ({ ctx, expectSaved }) => {
      const moved = { ...SYNC_OFF, peerHost: "10.0.0.3", syncAll: true };
      const reasons = ["console B moved (10.0.0.2 -> 10.0.0.3) while devices are routed to it"];
      expectRefused(await thrownBy(saveSyncConfig(ctx, moved)), WingSyncConfirmRequiredError, M1(reasons[0]!) + NOBODY_CUT_OFF, reasons);
      expectSaved({});
      // What an older Sync tab's OFF button sends (the whole settings it last read, turned off,
      // confirm: true), its confirmed Save made while sync is off too: the same question asked, saying
      // how to confirm it (the same body again would be refused again).
      expectRefused(await thrownBy(putSyncConfig(ctx, { ...moved, confirm: true })), WingSyncOffSettingsConfirmRequiredError, M1b(reasons[0]!) + NOBODY_CUT_OFF, reasons);
      expectSaved({});
      // Changing nothing a gate finds anything in: the edit, nothing said not saved.
      expect(await putSyncConfig(ctx, { ...SYNC_OFF, syncAll: true, confirm: true })).to.deep.equal({ config: { ...SYNC_OFF, syncAll: true } });
      expectSaved({ sync: { ...SYNC_OFF, syncAll: true } });
      const withoutEnabled = Object.fromEntries(Object.entries(moved).filter(([key]) => key !== "enabled"));
      expect(await putSyncConfig(ctx, { ...withoutEnabled, confirm: true }), "confirmed as the Sync tab's Save sends it").to.deep.equal({ config: moved });
      expectSaved({ sync: moved });
    });
  });
});

describe("saves in the plugin's queue: each changes what it changed, over the settings in force (a real plugin)", function () {
  this.timeout(10000);

  type SyncSave = (ctx: WingPluginContext) => Promise<WingSyncConfig>;
  const routeOff: SyncSave = (ctx) => saveSyncConfig(ctx, syncConfigFromBody({ enabled: false }).config);
  const toolOff: SyncSave = (ctx) => configureSync(ctx, { enabled: false });
  // Each made from the settings before the OFF, as a client that has not seen it yet sends it.
  const STALE: { what: string; off: SyncSave; stale: SyncSave; saved: WingSyncConfig }[] = [
    { what: "wing_sync_strip_set adding a strip", off: routeOff, stale: (ctx) => setSyncStrip(ctx, { kind: "ch", a: 2 }), saved: { ...SYNC_PLUS, enabled: false } },
    { what: "wing_sync_configure (syncAll)", off: toolOff, stale: (ctx) => configureSync(ctx, { syncAll: true }), saved: { ...SYNC_ON, enabled: false, syncAll: true } },
    {
      what: "wing_sync_configure passing enabled: true as it was",
      off: toolOff,
      stale: (ctx) => configureSync(ctx, { enabled: true, syncAll: true }),
      saved: { ...SYNC_ON, enabled: false, syncAll: true },
    },
    {
      what: "PUT /sync/config with the whole settings (another scope)",
      off: routeOff,
      stale: (ctx) => saveSyncConfig(ctx, { ...SYNC_ON, scopes: ["eq", "dyn"] }),
      saved: { ...SYNC_ON, enabled: false, scopes: ["eq", "dyn"] },
    },
  ];
  for (const { what, off, stale, saved } of STALE) {
    it(`P1 show mode off: a panic OFF, then ${what} made in the same tick: sync stays off, that change saved over it`, async () => {
      await withPlugin({ showMode: false, sync: SYNC_ON }, async ({ ctx, expectSaved }) => {
        const turningOff = off(ctx);
        const later = stale(ctx);
        await turningOff;
        expect(await later, "resolves with the settings saved").to.deep.equal(saved);
        expectSaved({ sync: saved });
      });
    });

    it(`P1 show mode off: a panic OFF, then ${what} made while the OFF is being saved: sync stays off, that change saved over it`, async () => {
      await withPlugin({ showMode: false, sync: SYNC_ON }, async ({ ctx, expectSaved, holdNextWrite }) => {
        const write = holdNextWrite();
        const turningOff = off(ctx);
        await write.started;
        expect(ctx.getConfig().sync, "the OFF is not in force yet").to.deep.equal(SYNC_ON);
        const later = stale(ctx);
        write.release();
        await turningOff;
        expect(await later, "resolves with the settings saved").to.deep.equal(saved);
        expectSaved({ sync: saved });
      });
    });
  }

  it("P1 show mode off: a panic OFF, then the wing_sync_configure tool passing enabled: true (and syncAll) while the OFF is being saved: sync stays off, syncAll saved, and the answer says enabled: true was not applied", async () => {
    await withPlugin({ showMode: false, sync: SYNC_ON }, async ({ ctx, expectSaved, holdNextWrite }) => {
      const write = holdNextWrite();
      const turningOff = routeOff(ctx);
      await write.started;
      const answer = syncTools(ctx).get("wing_sync_configure")!({ enabled: true, syncAll: true }, {});
      write.release();
      await turningOff;
      const { isError, content } = await answer;
      expect(isError).to.equal(undefined);
      const text = content[0]?.text ?? "";
      expect(text).to.match(/^Sync off: /);
      expect(text).to.include(
        "\nNot applied: enabled: true. Sync was turned off after this call was made, before it was saved (an OFF wins over a change sent before it landed). " +
          "Call again with enabled: true to turn it on.",
      );
      expectSaved({ sync: { ...SYNC_ON, enabled: false, syncAll: true } });
      const again = (await syncTools(ctx).get("wing_sync_configure")!({ enabled: true }, {})).content[0]?.text ?? "";
      expect(again, "called again: on").to.match(/^Sync ON: /);
      expect(again, "no note").to.not.include("Not applied");
    });
  });

  // The plugin config route (PUT /api/plugins/wing/config) sends a whole config: what it sends as it
  // was when it arrived is taken from the config in force when it applies.
  for (const busy of [false, true]) {
    it(`P4b show mode off: a panic OFF, then the plugin config as it was with another bridge name, sent ${busy ? "while the OFF is being saved" : "in the same tick"}: sync stays off, the name saved`, async () => {
      await withPlugin({ showMode: false, sync: SYNC_ON }, async ({ plugin, ctx, before, expectSaved, holdNextWrite }) => {
        const write = busy ? holdNextWrite() : null;
        const turningOff = routeOff(ctx);
        await write?.started;
        const put = plugin.setConfig({ ...before, bridgeName: "x" });
        write?.release();
        await Promise.all([turningOff, put]);
        expectSaved({ sync: { ...SYNC_ON, enabled: false }, bridgeName: "x" });
      });
    });
  }

  it("show mode turned on, then the plugin config as it was with another bridge name, sent in the same tick: show mode stays on, the name saved", async () => {
    await withPlugin({ showMode: false, sync: SYNC_OFF }, async ({ plugin, before, expectSaved }) => {
      await Promise.all([plugin.setConfig({ ...before, showMode: true }), plugin.setConfig({ ...before, bridgeName: "x" })]);
      expectSaved({ showMode: true, bridgeName: "x" });
    });
  });

  it("P2 show mode on: a confirmed sync ON, then a strip excluded (made while sync was off) in the same tick: both saved, sync stays on", async () => {
    await withPlugin({ showMode: true, sync: { ...SYNC_ON, enabled: false } }, async ({ ctx, expectSaved }) => {
      const on = saveSyncConfig(ctx, SYNC_ON, { confirm: true });
      const excluded = setSyncStrip(ctx, { kind: "ch", a: 2, enabled: false });
      const saved = { ...SYNC_ON, strips: [...SYNC_ON.strips, { kind: "ch" as const, a: 2, enabled: false, direction: "inherit" as const, scopes: "inherit" as const }] };
      expect(await on).to.deep.equal(SYNC_ON);
      expect(await excluded, "resolves with the settings saved").to.deep.equal(saved);
      expectSaved({ sync: saved });
    });
  });

  it("P2 show mode on: a confirmed sync ON, then the whole settings with a strip removed (made while sync was off, enabled: false as it was) in the same tick: both saved, sync stays on", async () => {
    await withPlugin({ showMode: true, sync: { ...SYNC_PLUS, enabled: false } }, async ({ ctx, expectSaved }) => {
      const on = saveSyncConfig(ctx, SYNC_PLUS, { confirm: true });
      // The Sync tab's Save, from a page that read the settings while sync was off: no OFF, an edit.
      const narrowed = saveSyncConfig(ctx, { ...SYNC_ON, enabled: false });
      expect(await on).to.deep.equal(SYNC_PLUS);
      expect(await narrowed, "resolves with the settings saved").to.deep.equal(SYNC_ON);
      expectSaved({ sync: SYNC_ON });
    });
  });

  // With confirm: true, enabled: false is the OFF when sync is on as its turn comes: an older Sync
  // tab's Save (enabled: false as it was) confirmed, or its OFF button sent from a copy made before
  // the ON. The page's other changes are not saved, and the answer names them.
  it("P2 show mode on: a confirmed sync ON, then the whole settings with a strip removed, enabled: false as it was and confirm: true, in the same tick: the OFF lands over the ON, the strip list not saved (named)", async () => {
    await withPlugin({ showMode: true, sync: { ...SYNC_PLUS, enabled: false } }, async ({ ctx, expectSaved }) => {
      const on = saveSyncConfig(ctx, SYNC_PLUS, { confirm: true });
      const off = putSyncConfig(ctx, { ...SYNC_ON, enabled: false, confirm: true });
      expect(await on).to.deep.equal(SYNC_PLUS);
      expect(await off).to.deep.equal({
        config: { ...SYNC_PLUS, enabled: false },
        ignored: ["strips"],
        note: "Not saved (enabled: false only turns sync off): strips. Send them without enabled to change them.",
      });
      expect((await ctx.sync.status()).enabled, "sync off").to.equal(false);
      expectSaved({ sync: { ...SYNC_PLUS, enabled: false } });
    });
  });

  it("P2 show mode on, devices routed to B: a confirmed sync ON, then the whole settings moving console B under them, enabled: false as it was and confirm: true, in the same tick: the OFF, never refused (not M8), console B not moved", async () => {
    await withPlugin(SHOW_ROUTED_TO_B, async ({ ctx, expectSaved }) => {
      const on = configureSync(ctx, { enabled: true, confirm: true });
      const off = putSyncConfig(ctx, { ...SYNC_OFF, peerHost: "10.0.0.3", confirm: true });
      expect(await on).to.deep.equal({ ...SYNC_OFF, enabled: true });
      expect(await off).to.deep.equal({
        config: SYNC_OFF,
        ignored: ["peerHost"],
        note: "Not saved (enabled: false only turns sync off): peerHost. Send them without enabled to change them.",
      });
      expectSaved({ sync: SYNC_OFF });
    });
  });

  it("P2 show mode on: a confirmed sync ON being saved, then the whole settings with a strip removed, enabled: false as it was and confirm: true: sync never starts, the OFF lands over the ON", async () => {
    await withPlugin({ showMode: true, sync: { ...SYNC_PLUS, enabled: false } }, async ({ ctx, expectSaved, holdNextWrite }) => {
      const onWrite = holdNextWrite();
      const on = saveSyncConfig(ctx, SYNC_PLUS, { confirm: true });
      await onWrite.started;
      const off = putSyncConfig(ctx, { ...SYNC_ON, enabled: false, confirm: true });
      const offWrite = holdNextWrite();
      onWrite.release();
      expect(await on).to.deep.equal(SYNC_PLUS);
      await offWrite.started;
      expect(ctx.getConfig().sync, "the ON in force, the OFF being saved").to.deep.equal(SYNC_PLUS);
      expect((await ctx.sync.status()).enabled, "sync not started").to.equal(false);
      offWrite.release();
      expect((await off).config).to.deep.equal({ ...SYNC_PLUS, enabled: false });
      expect((await ctx.sync.status()).enabled).to.equal(false);
      expectSaved({ sync: { ...SYNC_PLUS, enabled: false } });
    });
  });

  it("two wing_sync_strip_set calls in the same tick (ch 2, then ch 3): both strips kept", async () => {
    await withPlugin({ showMode: false, sync: SYNC_ON }, async ({ ctx, expectSaved }) => {
      await Promise.all([setSyncStrip(ctx, { kind: "ch", a: 2 }), setSyncStrip(ctx, { kind: "ch", a: 3 })]);
      expectSaved({ sync: WingSyncConfigSchema.parse({ ...SYNC_ON, strips: [{ kind: "ch", a: 1 }, { kind: "ch", a: 2 }, { kind: "ch", a: 3 }] }) });
    });
  });

  it("a profile removed twice in the same tick: the second finds it gone, and is no save", async () => {
    const [mon, foh] = [MON_A, { ...MON_A, id: "foh2", name: "FOH 2", match: { ip: "10.0.0.61" } }];
    await withPlugin({ showMode: false, bridgeProfiles: [mon, foh] }, async ({ ctx, expectSaved }) => {
      const remove = (...ids: string[]) => setBridgeProfiles(ctx, "remove", undefined, ids, {}).then(() => "removed", (err: Error) => `${err.name}: ${err.message}`);
      const gone = `WingNotFoundError: No device profile with the id "${mon.id}" exists.`;
      expect(await Promise.all([remove(mon.id), remove(mon.id), remove(mon.id, foh.id)])).to.deep.equal(["removed", gone, gone]);
      expectSaved({ bridgeProfiles: [foh] });
      expect(await remove(mon.id, mon.id), "named once").to.equal(gone);
      expect(await remove(foh.id, foh.id)).to.equal("removed");
      expectSaved({ bridgeProfiles: [] });
    });
  });

  it("a strip removed while another is set in the same tick: the removed one stays removed", async () => {
    await withPlugin({ showMode: false, sync: SYNC_PLUS }, async ({ ctx, expectSaved }) => {
      await Promise.all([setSyncStrip(ctx, { kind: "ch", a: 1, remove: true }), setSyncStrip(ctx, { kind: "ch", a: 2, scopes: ["eq", "dyn"] })]);
      expectSaved({ sync: WingSyncConfigSchema.parse({ ...SYNC_ON, strips: [{ kind: "ch", a: 2, scopes: ["eq", "dyn"] }] }) });
    });
  });

  it("a strip set, then PUT /sync/config with the whole settings and another strip list (made before it), in the same tick: the strips are one field, the list replaces them", async () => {
    await withPlugin({ showMode: false, sync: SYNC_ON }, async ({ ctx, expectSaved }) => {
      const strip = setSyncStrip(ctx, { kind: "ch", a: 2 });
      const list = saveSyncConfig(ctx, { ...SYNC_ON, strips: [] });
      expect(await strip).to.deep.equal(SYNC_PLUS);
      expect(await list).to.deep.equal({ ...SYNC_ON, strips: [] });
      expectSaved({ sync: { ...SYNC_ON, strips: [] } });
    });
  });

  it("two wing_sync_configure calls in the same tick (master, then direction): both kept", async () => {
    await withPlugin({ showMode: false, sync: SYNC_ON }, async ({ ctx, expectSaved }) => {
      await Promise.all([configureSync(ctx, { master: "B" }), configureSync(ctx, { direction: "both" })]);
      expectSaved({ sync: { ...SYNC_ON, master: "B", direction: "both" } });
    });
  });

  it("two wing_sync_strip_set calls in the same tick that feed one strip of B twice (ch 2 -> B 3, then ch 3): the second refused as it is made alone over the first, the first saved", async () => {
    await withPlugin({ showMode: false, sync: SYNC_ON }, async ({ ctx, expectSaved }) => {
      const first = setSyncStrip(ctx, { kind: "ch", a: 2, b: 3 });
      const second = setSyncStrip(ctx, { kind: "ch", a: 3 });
      const saved = WingSyncConfigSchema.parse({ ...SYNC_ON, strips: [{ kind: "ch", a: 1 }, { kind: "ch", a: 2, b: 3 }] });
      expect(await first).to.deep.equal(saved);
      const message = "strips.2.b: ch 3 on console B is listed twice.";
      const refused = await thrownBy(second);
      expect(refused, String(refused)).to.be.instanceOf(WingValueError);
      expect((refused as Error).message).to.equal(message);
      expectSaved({ sync: saved });
      const alone = await thrownBy(setSyncStrip(ctx, { kind: "ch", a: 3 }));
      expect(alone, String(alone)).to.be.instanceOf(WingValueError);
      expect((alone as Error).message).to.equal(message);
    });
  });

  // The panic OFF, carried into the queue: PUT /sync/config with { "enabled": false } alone (the Sync
  // tab's OFF button sends it with confirm: true) and wing_sync_configure with enabled: false turn off
  // the settings in force when their turn comes, whatever they arrived over: an ON landing first
  // included, from any path. Never refused, nothing else saved, never answered with sync on.
  const routeOffConfirmed: SyncSave = (ctx) => {
    const { config, confirm } = syncConfigFromBody({ enabled: false, confirm: true });
    return saveSyncConfig(ctx, config, { confirm });
  };
  const SYNC_ON_OFF = { ...SYNC_ON, enabled: false };
  // An older Sync tab's OFF button: the whole settings as it last read them (sync off: it has not
  // seen the ON yet), enabled: false, confirm: true.
  const olderTabOff: SyncSave = async (ctx) => (await putSyncConfig(ctx, { ...SYNC_ON_OFF, confirm: true })).config;
  const PANIC_OFFS: { what: string; off: SyncSave }[] = [
    { what: "PUT /sync/config { enabled: false }", off: routeOff },
    { what: "the Sync tab's OFF (PUT /sync/config { enabled: false, confirm: true })", off: routeOffConfirmed },
    { what: "wing_sync_configure { enabled: false }", off: toolOff },
    { what: "an older Sync tab's OFF (PUT /sync/config with the whole settings it read, enabled: false, confirm: true)", off: olderTabOff },
  ];
  for (const { what, off } of PANIC_OFFS) {
    for (const showMode of [false, true]) {
      for (const busy of [false, true]) {
        it(`P5 show mode ${showMode ? "on" : "off"}: a confirmed sync ON, then ${what} ${busy ? "while the ON is being saved" : "in the same tick"}: the OFF lands over the ON, sync off`, async () => {
          await withPlugin({ showMode, sync: SYNC_ON_OFF }, async ({ ctx, expectSaved, holdNextWrite }) => {
            const write = busy ? holdNextWrite() : null;
            const on = configureSync(ctx, { enabled: true, confirm: true });
            await write?.started;
            expect(ctx.getConfig().sync, "the ON is not in force yet").to.deep.equal(SYNC_ON_OFF);
            const turningOff = off(ctx);
            write?.release();
            expect(await on).to.deep.equal(SYNC_ON);
            expect(await turningOff, "resolves with the settings saved, off").to.deep.equal(SYNC_ON_OFF);
            expectSaved({ sync: SYNC_ON_OFF });
          });
        });
      }
    }

    for (const busy of [false, true]) {
      it(`P5 show mode off: the plugin config turning sync on, then ${what} ${busy ? "while it is being saved" : "in the same tick"}: the OFF lands over it, sync off`, async () => {
        await withPlugin({ showMode: false, sync: SYNC_ON_OFF }, async ({ plugin, ctx, before, expectSaved, holdNextWrite }) => {
          const write = busy ? holdNextWrite() : null;
          const put = plugin.setConfig({ ...before, sync: SYNC_ON });
          await write?.started;
          const turningOff = off(ctx);
          write?.release();
          await put;
          expect(await turningOff, "resolves with the settings saved, off").to.deep.equal(SYNC_ON_OFF);
          expectSaved({ sync: SYNC_ON_OFF });
        });
      });
    }
  }

  for (const busy of [false, true]) {
    it(`P5 show mode on: a panic OFF, then another ${busy ? "while the first is being saved" : "in the same tick"}: both answer sync off, nothing else saved`, async () => {
      await withPlugin({ showMode: true, sync: SYNC_ON }, async ({ ctx, expectSaved, holdNextWrite }) => {
        const write = busy ? holdNextWrite() : null;
        const first = routeOffConfirmed(ctx);
        await write?.started;
        const second = toolOff(ctx);
        write?.release();
        expect(await first).to.deep.equal(SYNC_ON_OFF);
        expect(await second).to.deep.equal(SYNC_ON_OFF);
        expectSaved({ sync: SYNC_ON_OFF });
      });
    });
  }

  // The plugin config route compares what a body sends, parsed (defaults filled in), with the config
  // it arrived over, and goes one level into `sync`: a sync setting sent as it was is taken from the
  // settings in force too (the strips are one setting).
  it("P4c show mode off: a panic OFF, then the plugin config with syncAll turned on in its sync section, sent in the same tick: sync stays off, syncAll saved", async () => {
    await withPlugin({ showMode: false, sync: SYNC_ON }, async ({ plugin, ctx, before, expectSaved }) => {
      const turningOff = routeOff(ctx);
      const put = plugin.setConfig({ ...before, sync: { ...SYNC_ON, syncAll: true } });
      await Promise.all([turningOff, put]);
      expectSaved({ sync: { ...SYNC_ON_OFF, syncAll: true } });
    });
  });

  it("P4c show mode off: a panic OFF, then the plugin config as it was, its sync strips without their defaults, with another bridge name, sent while the OFF is being saved: sync stays off, the name saved", async () => {
    await withPlugin({ showMode: false, sync: SYNC_ON }, async ({ plugin, ctx, before, expectSaved, holdNextWrite }) => {
      const write = holdNextWrite();
      const turningOff = routeOff(ctx);
      await write.started;
      const put = plugin.setConfig({ ...before, bridgeName: "x", sync: { ...SYNC_ON, strips: [{ kind: "ch", a: 1 }] } });
      write.release();
      await Promise.all([turningOff, put]);
      expectSaved({ sync: SYNC_ON_OFF, bridgeName: "x" });
    });
  });

  it("P4c show mode off: a strip set, then the plugin config with syncAll turned on, its strips as they were but without their defaults, in the same tick: the strip kept, syncAll saved", async () => {
    await withPlugin({ showMode: false, sync: SYNC_ON }, async ({ plugin, ctx, before, expectSaved }) => {
      const strip = setSyncStrip(ctx, { kind: "ch", a: 2 });
      const put = plugin.setConfig({ ...before, sync: { ...SYNC_ON, syncAll: true, strips: [{ kind: "ch", a: 1 }] } });
      await Promise.all([strip, put]);
      expectSaved({ sync: { ...SYNC_PLUS, syncAll: true } });
    });
  });

  it("P4c the safes set, then the plugin config as it was, its safes without their defaults ({}), with another bridge name, in the same tick: the safes kept, the name saved", async () => {
    await withPlugin({ showMode: false, sync: SYNC_OFF }, async ({ plugin, ctx, before, expectSaved }) => {
      const safes = { ch: [3], aux: [], bus: [], main: [], mtx: [], dca: [] };
      const set = ctx.updateConfig({ bridgeSafes: safes });
      const put = plugin.setConfig({ ...before, bridgeSafes: {}, bridgeName: "x" });
      await Promise.all([set, put]);
      expectSaved({ bridgeSafes: safes, bridgeName: "x" });
    });
  });

  // A panic OFF stops sync at once, not when its turn in the queue comes: the saves before it (a slow
  // reconnect) and its own write failing do not leave sync running meanwhile (P6).
  it("P6 a panic OFF stops sync at once, before its turn: a save landing first with sync on does not start it again", async () => {
    await withPlugin({ showMode: false, sync: SYNC_ON }, async ({ ctx, expectSaved, holdNextWrite }) => {
      expect((await ctx.sync.status()).enabled, "sync on").to.equal(true);
      const stripWrite = holdNextWrite();
      const strip = setSyncStrip(ctx, { kind: "ch", a: 2 });
      await stripWrite.started;
      const turningOff = routeOff(ctx);
      expect((await ctx.sync.status()).enabled, "stopped at once").to.equal(false);
      const offWrite = holdNextWrite();
      stripWrite.release();
      expect(await strip, "the strip saved, sync on in it").to.deep.equal(SYNC_PLUS);
      await offWrite.started;
      expect(ctx.getConfig().sync, "the strip in force, the OFF being saved").to.deep.equal(SYNC_PLUS);
      expect((await ctx.sync.status()).enabled, "still stopped").to.equal(false);
      offWrite.release();
      expect(await turningOff).to.deep.equal({ ...SYNC_PLUS, enabled: false });
      expect((await ctx.sync.status()).enabled).to.equal(false);
      expectSaved({ sync: { ...SYNC_PLUS, enabled: false } });
    });
  });

  it("P6 show mode on: a confirmed sync ON being saved, then a panic OFF: sync never starts", async () => {
    await withPlugin({ showMode: true, sync: SYNC_ON_OFF }, async ({ ctx, expectSaved, holdNextWrite }) => {
      const onWrite = holdNextWrite();
      const on = configureSync(ctx, { enabled: true, confirm: true });
      await onWrite.started;
      const turningOff = toolOff(ctx);
      const offWrite = holdNextWrite();
      onWrite.release();
      expect(await on).to.deep.equal(SYNC_ON);
      await offWrite.started;
      expect(ctx.getConfig().sync, "the ON in force, the OFF being saved").to.deep.equal(SYNC_ON);
      expect((await ctx.sync.status()).enabled, "sync not started").to.equal(false);
      offWrite.release();
      expect(await turningOff).to.deep.equal(SYNC_ON_OFF);
      expect((await ctx.sync.status()).enabled).to.equal(false);
      expectSaved({ sync: SYNC_ON_OFF });
    });
  });

  it("P6 a panic OFF arriving while an ON connects console B: when the connect ends, console B is not attached to sync", async () => {
    await withPlugin({ showMode: false, sync: SYNC_ON_OFF }, async ({ ctx, expectSaved, holdNextWrite }) => {
      await withNextConnectHeld(async (connect) => {
        const on = configureSync(ctx, { enabled: true });
        await connect.started;
        const offWrite = holdNextWrite();
        const turningOff = routeOff(ctx);
        connect.release();
        expect(await on).to.deep.equal(SYNC_ON);
        await offWrite.started;
        const status = await ctx.sync.status();
        expect([status.enabled, status.peerAttached, status.peer.state], "the ON applied, the OFF being saved").to.deep.equal([false, false, "disabled"]);
        offWrite.release();
        expect(await turningOff).to.deep.equal(SYNC_ON_OFF);
      });
      expectSaved({ sync: SYNC_ON_OFF });
    });
  });

  it("P6 a panic OFF whose write fails once: written again, saved, sync off", async () => {
    await withPlugin({ showMode: false, sync: SYNC_ON }, async ({ ctx, expectSaved, failNextWrite }) => {
      failNextWrite(new Error("file busy"));
      expect(await routeOff(ctx)).to.deep.equal(SYNC_ON_OFF);
      const status = await ctx.sync.status();
      expect([status.enabled, status.peerAttached, status.offNotSaved]).to.deep.equal([false, false, null]);
      expectSaved({ sync: SYNC_ON_OFF });
    });
  });

  const OFF_NOT_SAVED =
    "Sync is off, but the OFF could not be saved (disk full): the saved settings still say on, so a restart would turn sync back on. " +
    "The server keeps trying to save it; send the OFF again to try now (saving any other setting saves it too).";
  for (const showMode of [false, true]) {
    it(`P6 show mode ${showMode ? "on" : "off"}: a panic OFF whose write fails twice: refused, saying so; sync stays off in force (console B let go), the status says why; the next save of any setting saves it`, async () => {
      await withPlugin({ showMode, sync: SYNC_ON }, async ({ plugin, ctx, before, expectSaved, failNextWrite, stored }) => {
        const peerClient = (): unknown => (plugin as unknown as { peer: { client: unknown } }).peer.client;
        expect(peerClient(), "console B's client open while sync is on").to.not.equal(null);
        const disk = stored();
        failNextWrite(new Error("disk full"), 2);
        const refused = await thrownBy(showMode ? routeOffConfirmed(ctx) : routeOff(ctx));
        expect(refused, String(refused)).to.be.instanceOf(WingSyncOffNotSavedError);
        expect((refused as Error).message).to.equal(OFF_NOT_SAVED);
        const off = await ctx.sync.status();
        expect([off.enabled, off.peerAttached, off.peer.state, off.offNotSaved], "off, console B let go").to.deep.equal([false, false, "disabled", "disk full"]);
        // As after an OFF that was saved: nothing else uses console B (no device routed to it), so its
        // client is closed, not left open until the next save.
        expect(peerClient(), "console B's client closed").to.equal(null);
        expect(plugin.getConfig(), "in force: off").to.deep.equal({ ...before, sync: SYNC_ON_OFF });
        expect(stored(), "nothing written").to.equal(disk);
        await ctx.updateConfig({ bridgeName: "x" });
        const saved = await ctx.sync.status();
        expect([saved.enabled, saved.peerAttached, saved.offNotSaved], "still off, saved").to.deep.equal([false, false, null]);
        expectSaved({ sync: SYNC_ON_OFF, bridgeName: "x" });
      });
    });
  }

  it("P6 show mode on: after a panic OFF that could not be saved, turning sync on again needs confirm: true; confirmed, it is saved on", async () => {
    await withPlugin({ showMode: true, sync: SYNC_ON }, async ({ ctx, expectSaved, failNextWrite }) => {
      failNextWrite(new Error("disk full"), 2);
      expect(await thrownBy(toolOff(ctx))).to.be.instanceOf(WingSyncOffNotSavedError);
      const reasons = ["turns sync on", "ch 1 starts syncing to ch 1"];
      expectRefused(await thrownBy(configureSync(ctx, { enabled: true })), WingSyncConfirmRequiredError, M1(reasons.join("; ")), reasons);
      expect((await ctx.sync.status()).offNotSaved, "not saved yet").to.equal("disk full");
      expect(await configureSync(ctx, { enabled: true, confirm: true })).to.deep.equal(SYNC_ON);
      const on = await ctx.sync.status();
      expect([on.enabled, on.peerAttached, on.offNotSaved]).to.deep.equal([true, true, null]);
      expectSaved({});
    });
  });

  it("P6 a panic OFF that could not be saved, sent again: saved, the status clear; failing twice again, it says so again", async () => {
    await withPlugin({ showMode: false, sync: SYNC_ON }, async ({ ctx, expectSaved, failNextWrite }) => {
      failNextWrite(new Error("disk full"), 2);
      expect(await thrownBy(routeOff(ctx))).to.be.instanceOf(WingSyncOffNotSavedError);
      failNextWrite(new Error("disk still full"), 2);
      const again = await thrownBy(toolOff(ctx));
      expect(again, String(again)).to.be.instanceOf(WingSyncOffNotSavedError);
      expect((again as Error).message).to.include("(disk still full)");
      expect((await ctx.sync.status()).offNotSaved).to.equal("disk still full");
      expect(await routeOff(ctx)).to.deep.equal(SYNC_ON_OFF);
      expect((await ctx.sync.status()).offNotSaved).to.equal(null);
      expectSaved({ sync: SYNC_ON_OFF });
    });
  });

  it("P6 an OFF not saved, then the whole settings with enabled: false, confirm: true and a change (an edit: sync is off): its write failing once is its own error, the edit not in force, the OFF still not saved", async () => {
    await withPlugin({ showMode: false, sync: SYNC_ON }, async ({ ctx, failNextWrite, stored }) => {
      failNextWrite(new Error("disk full"), 2);
      expect(await thrownBy(routeOff(ctx))).to.be.instanceOf(WingSyncOffNotSavedError);
      const disk = stored();
      failNextWrite(new Error("file busy"));
      const refused = await thrownBy(putSyncConfig(ctx, { ...SYNC_ON_OFF, syncAll: true, confirm: true }));
      expect(String(refused)).to.equal("Error: file busy");
      expect(ctx.getConfig().sync, "in force: the OFF, not the edit").to.deep.equal(SYNC_ON_OFF);
      expect((await ctx.sync.status()).offNotSaved).to.equal("disk full");
      expect(stored(), "nothing written").to.equal(disk);
    });
  });

  // Saved in the background too: tried again after each failure, after a pause on a schedule (1 s,
  // 2 s, 5 s, then every 30 s; shorter here), until a save lands or the plugin stops.
  const RETRY: WingPluginOptions = { offSaveRetryDelaysMs: [40, 200] };
  const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
  /** The pauses between `times`, for the assertions' messages too. */
  const gapsOf = (times: number[]): number[] => times.slice(1).map((time, i) => time - (times[i] ?? 0));

  it("P6 an OFF not saved is saved in the background: tried again on its schedule (the last pause repeating), the status saying why each time, until a write succeeds", async () => {
    await withPlugin(
      { showMode: true, sync: SYNC_ON },
      async ({ ctx, expectSaved, failNextWrite, writeTimes }) => {
        failNextWrite(new Error("disk full"), 2);
        expect(await thrownBy(routeOffConfirmed(ctx))).to.be.instanceOf(WingSyncOffNotSavedError);
        const failedAt = writeTimes().length;
        failNextWrite(new Error("disk still full"), 2);
        await waitUntil(() => writeTimes().length >= failedAt + 2);
        expect((await ctx.sync.status()).offNotSaved, "each failure says why").to.equal("disk still full");
        await waitUntil(async () => (await ctx.sync.status()).offNotSaved === null);
        const times = writeTimes().slice(failedAt - 1);
        expect(times).to.have.length(4); // the OFF's second write, then three in the background
        const gaps = gapsOf(times);
        expect(gaps[0], String(gaps)).to.be.within(35, 150);
        expect(gaps[1], String(gaps)).to.be.within(195, 400);
        expect(gaps[2], String(gaps)).to.be.within(195, 400);
        await sleep(250);
        expect(writeTimes(), "nothing more once saved").to.have.length(failedAt + 3);
        expectSaved({ sync: SYNC_ON_OFF });
      },
      RETRY,
    );
  });

  it("P6 an OFF not saved, saved, then sync on again and another OFF not saved: its schedule starts over", async () => {
    await withPlugin(
      { showMode: false, sync: SYNC_ON },
      async ({ ctx, expectSaved, failNextWrite, writeTimes }) => {
        failNextWrite(new Error("disk full"), 2);
        expect(await thrownBy(routeOff(ctx))).to.be.instanceOf(WingSyncOffNotSavedError);
        await waitUntil(async () => (await ctx.sync.status()).offNotSaved === null);
        await ctx.updateConfig({ sync: SYNC_ON });
        failNextWrite(new Error("disk full"), 2);
        expect(await thrownBy(routeOff(ctx))).to.be.instanceOf(WingSyncOffNotSavedError);
        await waitUntil(async () => (await ctx.sync.status()).offNotSaved === null);
        const times = writeTimes();
        expect(times).to.have.length(7); // the OFF's two writes, its save, the ON, and again
        expect(gapsOf(times)[5], String(gapsOf(times))).to.be.within(35, 150);
        expectSaved({ sync: SYNC_ON_OFF });
      },
      RETRY,
    );
  });

  it("P6 an OFF not saved, sent again and failing again while a background try is due: that try kept at its time, the schedule not advanced (only the tries in the background count)", async () => {
    await withPlugin(
      { showMode: false, sync: SYNC_ON },
      async ({ ctx, expectSaved, failNextWrite, writeTimes }) => {
        failNextWrite(new Error("disk full"), 5);
        expect(await thrownBy(routeOff(ctx))).to.be.instanceOf(WingSyncOffNotSavedError);
        await sleep(100);
        expect(await thrownBy(routeOff(ctx))).to.be.instanceOf(WingSyncOffNotSavedError);
        await waitUntil(async () => (await ctx.sync.status()).offNotSaved === null);
        // Two OFFs, two writes each; the try due 300 ms after the first OFF failed, failing; the
        // next one after the second pause (500 ms), not the third.
        const times = writeTimes();
        expect(times).to.have.length(6);
        const [, offFailed = 0, , , tried = 0, saved = 0] = times;
        expect(tried - offFailed, String(gapsOf(times))).to.be.within(290, 420);
        expect(saved - tried, String(gapsOf(times))).to.be.within(490, 800);
        expectSaved({ sync: SYNC_ON_OFF });
      },
      { offSaveRetryDelaysMs: [300, 500, 1500] },
    );
  });

  it("P6 an OFF not saved, then a save of another setting lands: the OFF saved with it, nothing tried in the background any more", async () => {
    await withPlugin(
      { showMode: false, sync: SYNC_ON },
      async ({ ctx, expectSaved, failNextWrite, writeTimes }) => {
        failNextWrite(new Error("disk full"), 2);
        expect(await thrownBy(routeOff(ctx))).to.be.instanceOf(WingSyncOffNotSavedError);
        await ctx.updateConfig({ bridgeName: "x" });
        const written = writeTimes().length;
        await sleep(250);
        expect(writeTimes(), "no background write").to.have.length(written);
        expectSaved({ sync: SYNC_ON_OFF, bridgeName: "x" });
      },
      RETRY,
    );
  });

  it("P6 an OFF not saved, a save of another setting in the queue when a background try is due: it lands first and saves the OFF, the try writes nothing", async () => {
    await withPlugin(
      { showMode: false, sync: SYNC_ON },
      async ({ ctx, expectSaved, failNextWrite, holdNextWrite, writeTimes }) => {
        failNextWrite(new Error("disk full"), 2);
        expect(await thrownBy(routeOff(ctx))).to.be.instanceOf(WingSyncOffNotSavedError);
        const held = holdNextWrite();
        const saving = ctx.updateConfig({ bridgeName: "x" });
        await held.started;
        await sleep(150); // the try due after 40 ms waits behind it in the queue
        held.release();
        await saving;
        await sleep(100);
        expect(writeTimes(), "the OFF's two writes, the save, no try").to.have.length(3);
        expect((await ctx.sync.status()).offNotSaved).to.equal(null);
        expectSaved({ sync: SYNC_ON_OFF, bridgeName: "x" });
      },
      RETRY,
    );
  });

  it("P6 an OFF not saved, then the plugin stops: stop() tries once more and saves it (the disk recovered); nothing tried after", async () => {
    await withPlugin(
      { showMode: false, sync: SYNC_ON },
      async ({ plugin, ctx, before, failNextWrite, stored, writeTimes }) => {
        failNextWrite(new Error("disk full"), 2);
        expect(await thrownBy(routeOff(ctx))).to.be.instanceOf(WingSyncOffNotSavedError);
        await plugin.stop();
        expect(stored(), "saved: a restart reads sync off").to.deep.equal({ ...before, sync: SYNC_ON_OFF });
        expect((await ctx.sync.status()).offNotSaved).to.equal(null);
        expect(writeTimes(), "the OFF's two writes, stop()'s try").to.have.length(3);
        await sleep(250);
        expect(writeTimes(), "no write after stop()").to.have.length(3);
      },
      RETRY,
    );
  });

  // No flow reaches this state today: an OFF left pending needs sync on before it, saved on purpose,
  // which ends the repaired section's issue (start() also clears what is pending). Set by hand, it
  // pins that stop()'s last try writes what every save writes (storedForm), not the config in force.
  it("P6 stop()'s last try writes what any save writes: a sync section repaired at load and left as it is goes back as it was stored, turned off", async () => {
    const rawSync = { enabled: true, peerHost: "10.0.0.2", scopes: [], strips: [{ kind: "ch", a: 41 }, { kind: "ch", a: 2 }] };
    await withPlugin({ showMode: false, sync: rawSync }, async ({ plugin, ctx, before, stored, writeTimes }) => {
      expect(before.sync?.enabled, "repaired at load: off").to.equal(false);
      expect((await ctx.sync.status()).configIssue).to.match(/no longer valid/);
      (plugin as unknown as { setOffNotSaved(reason: string | null): void }).setOffNotSaved("disk full");
      await plugin.stop();
      expect(writeTimes(), "stop()'s try").to.have.length(1);
      expect(stored(), "the section as stored (turned off), the rest as in force").to.deep.equal({ ...before, sync: { ...rawSync, enabled: false } });
      expect((await ctx.sync.status()).offNotSaved).to.equal(null);
    });
  });

  it("P6 an OFF not saved, a background try due while stop() waits in the queue (behind a save, failing): never made; stop()'s own try fails too: nothing written or bound after stop()", async () => {
    await withPlugin(
      { showMode: false, bridgeEnabled: true, sync: SYNC_ON },
      async ({ plugin, ctx, before, failNextWrite, holdNextWrite, writeTimes }) => {
        expect(await udpPortFree(before.bridgeOscPort), "the bridge listens").to.equal(false);
        failNextWrite(new Error("disk full"), 2);
        expect(await thrownBy(routeOff(ctx))).to.be.instanceOf(WingSyncOffNotSavedError);
        const held = holdNextWrite();
        const saving = thrownBy(ctx.updateConfig({ bridgeName: "x" }));
        await held.started;
        const stopping = plugin.stop();
        await sleep(200); // the try due 80 ms after the OFF failed: its time comes while stop() waits
        failNextWrite(new Error("disk still full"), 2); // the save's write, then stop()'s try
        held.release();
        expect(String(await saving)).to.equal("Error: disk still full");
        await stopping;
        expect(writeTimes(), "the OFF's two writes, the save, stop()'s try").to.have.length(4);
        await sleep(400);
        expect(writeTimes(), "nothing written after stop()").to.have.length(4);
        expect(await udpPortFree(before.bridgeOscPort), "the bridge's port let go, not bound again").to.equal(true);
      },
      { offSaveRetryDelaysMs: [80, 200] },
    );
  });

  it("P6 a panic OFF in the queue when the plugin stops, its writes failing: not saved, stop()'s own try fails too: nothing tried after stop()", async () => {
    await withPlugin(
      { showMode: false, sync: SYNC_ON },
      async ({ plugin, ctx, failNextWrite, holdNextWrite, writeTimes }) => {
        const held = holdNextWrite();
        const off = thrownBy(routeOff(ctx));
        await held.started;
        const stopping = plugin.stop();
        failNextWrite(new Error("disk full"), 3); // the OFF's two writes, then stop()'s try
        held.release();
        expect(await off).to.be.instanceOf(WingSyncOffNotSavedError);
        await stopping;
        expect(writeTimes(), "the OFF's two writes, stop()'s try").to.have.length(3);
        await sleep(300);
        expect(writeTimes(), "no try after stop()").to.have.length(3);
      },
      RETRY,
    );
  });

  it("P6 an OFF not saved, the plugin stopping while the disk hangs: stop()'s try is bounded, stop() ends without it; the write ending later saves it, nothing else", async () => {
    await withPlugin(
      { showMode: false, bridgeEnabled: true, sync: SYNC_ON },
      async ({ plugin, ctx, before, failNextWrite, holdNextWrite, stored, writeTimes }) => {
        failNextWrite(new Error("disk full"), 2);
        expect(await thrownBy(routeOff(ctx))).to.be.instanceOf(WingSyncOffNotSavedError);
        const held = holdNextWrite();
        const stopping = plugin.stop();
        expect(await Promise.race([held.started.then(() => true), sleep(1000).then(() => false)]), "stop() tries once more").to.equal(true);
        const startedAt = Date.now();
        await stopping;
        expect(Date.now() - startedAt, "bounded").to.be.within(90, 700);
        held.release();
        await waitUntil(() => isDeepStrictEqual(stored(), asSaved({ ...before, sync: SYNC_ON_OFF }, before)));
        await sleep(100);
        expect(writeTimes(), "nothing else written").to.have.length(3);
        expect(await udpPortFree(before.bridgeOscPort), "nothing bound again").to.equal(true);
      },
      { ...RETRY, offSaveAtStopMs: 100 },
    );
  });

  it("P6 a save made once stop() is called: refused, nothing written or bound after stop(); one queued before it is saved", async () => {
    await withPlugin(
      { showMode: false, bridgeEnabled: true, sync: SYNC_ON },
      async ({ plugin, ctx, before, holdNextWrite, stored, writeTimes }) => {
        const held = holdNextWrite();
        const saving = ctx.updateConfig({ bridgeName: "x" });
        await held.started;
        const stopping = plugin.stop();
        const refusing = [thrownBy(ctx.updateConfig({ bridgeName: "y" })), thrownBy(routeOff(ctx))];
        held.release();
        await saving;
        await stopping;
        const [refused, off] = await Promise.all(refusing);
        expect(refused, String(refused)).to.be.instanceOf(WingUnavailableError);
        expect((refused as Error).message).to.equal("The Wing plugin is stopping: this change was not saved.");
        expect(off, `a panic OFF too: ${String(off)}`).to.be.instanceOf(WingUnavailableError);
        expect(stored(), "the save queued before stop()").to.deep.equal(asSaved({ ...before, bridgeName: "x" }, before));
        expect(writeTimes()).to.have.length(1);
        expect(await udpPortFree(before.bridgeOscPort), "nothing bound again").to.equal(true);
      },
    );
  });

  it("P6 an OFF not saved when the plugin stops, its last try failing too: started again, it runs the saved settings (sync on), nothing pending; an OFF not saved then is tried from the first pause", async () => {
    await withPlugin(
      { showMode: false, sync: SYNC_ON },
      async ({ plugin, ctx, expectSaved, failNextWrite, writeTimes }) => {
        failNextWrite(new Error("disk full"), 4);
        expect(await thrownBy(routeOff(ctx))).to.be.instanceOf(WingSyncOffNotSavedError);
        await waitUntil(() => writeTimes().length >= 3); // a try in the background, failing
        await plugin.stop(); // its last try failing
        expect(writeTimes()).to.have.length(4);
        await plugin.start();
        const restarted = await ctx.sync.status();
        expect([restarted.enabled, restarted.offNotSaved], "the saved settings: on; nothing pending").to.deep.equal([true, null]);
        failNextWrite(new Error("disk full"), 2);
        expect(await thrownBy(routeOff(ctx))).to.be.instanceOf(WingSyncOffNotSavedError);
        await waitUntil(async () => (await ctx.sync.status()).offNotSaved === null);
        const times = writeTimes();
        expect(times).to.have.length(7);
        expect(gapsOf(times)[5], String(gapsOf(times))).to.be.within(35, 150);
        expectSaved({ sync: SYNC_ON_OFF });
      },
      RETRY,
    );
  });

  it("P6 a panic OFF with sync already off whose write fails twice: refused with the write's own error, nothing pending", async () => {
    await withPlugin({ showMode: false, sync: SYNC_ON_OFF }, async ({ ctx, expectSaved, failNextWrite }) => {
      failNextWrite(new Error("disk full"), 2);
      const refused = await thrownBy(routeOff(ctx));
      expect(refused, String(refused)).to.not.be.instanceOf(WingSyncOffNotSavedError);
      expect(String(refused)).to.equal("Error: disk full");
      expect((await ctx.sync.status()).offNotSaved).to.equal(null);
      expectSaved({});
    });
  });
});
