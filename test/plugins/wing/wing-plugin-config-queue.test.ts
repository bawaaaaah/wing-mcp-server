// Config saves queued in the plugin (WingPlugin.applyConfig): each is laid over the config in force
// when its turn comes, so a save that lands first is kept. Every test starts two saves in the same
// tick: the second is made, and its path's own checks run, before the first is applied. Each test
// checks the whole config saved (on disk and in force): both changes, nothing else.
//
// Before, ctx.updateConfig() built the whole config when it was called, so the second save put back
// every field the first had just changed (show mode turned back off, the safes wiped, the bridge
// back on, sync back off), and the bridge's profile and safe lists were computed from the list of
// that moment (a profile or a safe saved meanwhile was dropped, a removed one came back).
//
// The queue itself: an invalid config is refused at once, not behind the save being applied, and a
// save refused in the queue does not hold up the ones after it.

import { expect } from "chai";
import dgram from "node:dgram";
import type { AddressInfo } from "node:net";
import { z } from "zod";
import { EventBus } from "../../../src/core/event-bus.js";
import { bridgeRecord } from "./gate-reasons.js";
import { configureBridge, setBridgeProfiles, setBridgeSafes } from "../../../src/plugins/wing/wing-bridge.js";
import { BridgeProfileSchema, WingSyncConfigSchema, type WingConfig } from "../../../src/plugins/wing/wing-config.js";
import { WingPlugin, type WingPluginContext } from "../../../src/plugins/wing/wing-plugin.js";
import { WingSyncShowModeGateError } from "../../../src/plugins/wing/wing-show-mode.js";
import { configureSync, putSyncConfig, saveSyncConfig, setSyncStrip } from "../../../src/plugins/wing/wing-sync-ops.js";

const SYNC_ON = WingSyncConfigSchema.parse({ enabled: true, peerHost: "10.0.0.2", scopes: ["eq"], strips: [{ kind: "ch", a: 1 }] });
const SYNC_OFF = { ...SYNC_ON, enabled: false, strips: [] };
const MON_B = BridgeProfileSchema.parse({ id: "mon", name: "Monitors", match: { ip: "10.0.0.7" }, mode: "safes", console: "B" });
const KEYS_A = BridgeProfileSchema.parse({ id: "keys", name: "Keys", match: { ip: "10.0.0.8" }, mode: "safes", console: "A" });
const DRUMS_A = BridgeProfileSchema.parse({ id: "drums", name: "Drums", match: { ip: "10.0.0.9" }, mode: "safes", console: "A" });
/** Show mode on, the bridge on, a device routed to console B. */
const SHOW_ROUTED_TO_B = { showMode: true, bridgeEnabled: true, sync: SYNC_OFF, bridgeProfiles: [MON_B] };

/**
 * `config` as a save leaves it: with the routing the bridge last ran with (bridgeRecord),
 * its own while the bridge is on, else `previous`'s when that had it on.
 */
function asSaved(config: WingConfig, previous: WingConfig): WingConfig {
  const ran = config.bridgeEnabled ? config : previous.bridgeEnabled ? previous : null;
  return ran ? { ...config, bridgeLastActiveRouting: bridgeRecord(ran) } : config;
}

async function freeUdpPort(): Promise<number> {
  const socket = dgram.createSocket("udp4");
  await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", () => resolve()));
  const { port } = socket.address() as AddressInfo;
  await new Promise<void>((resolve) => socket.close(() => resolve()));
  return port;
}

interface Rig {
  plugin: WingPlugin;
  ctx: WingPluginContext;
  /** The config in force before the test's saves. */
  before: WingConfig;
  /** Both saves are in, nothing else: `before` with `changes`, on disk and in force. */
  expectSaved: (changes: Partial<WingConfig>) => void;
  /** Holds the next save's write until `release()`: that save holds the queue until then. */
  holdNextWrite: () => { started: Promise<void>; release: () => void };
}

/** A real plugin with no console A (host unset, nothing to connect to), its bridge on loopback. */
async function withPlugin(stored: Record<string, unknown>, body: (rig: Rig) => Promise<void>): Promise<void> {
  let disk: unknown = { host: "", bridgeOscPort: await freeUdpPort(), bridgeBindAddress: "127.0.0.1", ...stored };
  let hold: { started: () => void; released: Promise<void> } | null = null;
  const set = async (config: unknown): Promise<void> => {
    const held = hold;
    hold = null;
    if (held) {
      held.started();
      await held.released;
    }
    disk = config;
  };
  const plugin = new WingPlugin({ get: () => disk, set }, new EventBus());
  await plugin.start();
  try {
    const ctx = (plugin as unknown as { buildContext(): WingPluginContext }).buildContext();
    const before = structuredClone(plugin.getConfig() as WingConfig);
    const expectSaved = (changes: Partial<WingConfig>): void => {
      // Nothing saved: the config the test gave; saved: with the routing the bridge last ran with.
      const expected = Object.keys(changes).length === 0 ? before : asSaved({ ...before, ...changes }, before);
      expect(disk, "saved").to.deep.equal(expected);
      expect(plugin.getConfig(), "in force").to.deep.equal(expected);
    };
    const holdNextWrite = (): { started: Promise<void>; release: () => void } => {
      let started = (): void => undefined;
      let release = (): void => undefined;
      const begun = new Promise<void>((resolve) => (started = resolve));
      const released = new Promise<void>((resolve) => (release = resolve));
      hold = { started, released };
      return { started: begun, release };
    };
    await body({ plugin, ctx, before, expectSaved, holdNextWrite });
  } finally {
    await plugin.stop();
  }
}

/** What `promise` settled with (its error when it rejected), or "still pending" after `ms`. */
async function settledWithin(promise: Promise<unknown>, ms: number): Promise<unknown> {
  let timer: NodeJS.Timeout | undefined;
  const pending = new Promise((resolve) => (timer = setTimeout(() => resolve("still pending"), ms)));
  try {
    return await Promise.race([promise.then((value) => value, (err: unknown) => err), pending]);
  } finally {
    clearTimeout(timer);
  }
}

describe("wing plugin config saves: each is laid over the config in force when its turn comes", function () {
  this.timeout(10000);

  it("show mode turned on, then a bridge rename made before it landed: both saved (show mode stays on)", async () => {
    await withPlugin({ showMode: false, sync: SYNC_OFF }, async ({ plugin, ctx, before, expectSaved }) => {
      await Promise.all([plugin.setConfig({ ...before, showMode: true }), configureBridge(ctx, { name: "FOH" })]);
      expectSaved({ showMode: true, bridgeName: "FOH" });
    });
  });

  it("show mode turned on, then an update without a clearance (the OSC mirror and box map tools): both saved", async () => {
    await withPlugin({ showMode: false, sync: SYNC_OFF }, async ({ plugin, ctx, before, expectSaved }) => {
      await Promise.all([plugin.setConfig({ ...before, showMode: true }), ctx.updateConfig({ oscMirrorPort: 9999 })]);
      expectSaved({ showMode: true, oscMirrorPort: 9999 });
    });
  });

  it("in show mode, an unrelated update queued ahead of a bridge rename: both saved", async () => {
    await withPlugin(SHOW_ROUTED_TO_B, async ({ ctx, expectSaved }) => {
      await Promise.all([ctx.updateConfig({ oscMirrorPort: 9998 }), configureBridge(ctx, { name: "X" })]);
      expectSaved({ oscMirrorPort: 9998, bridgeName: "X" });
    });
  });

  it("safes saved, then a bridge rename made before they landed: both saved (the safes are not wiped)", async () => {
    await withPlugin(SHOW_ROUTED_TO_B, async ({ ctx, before, expectSaved }) => {
      await Promise.all([setBridgeSafes(ctx, "replace", { ch: [1, 2] }), configureBridge(ctx, { name: "FOH" })]);
      expectSaved({ bridgeSafes: { ...before.bridgeSafes, ch: [1, 2] }, bridgeName: "FOH" });
    });
  });

  it("the bridge turned off, then a rename made before that landed: both saved (the bridge stays off)", async () => {
    await withPlugin(SHOW_ROUTED_TO_B, async ({ ctx, expectSaved }) => {
      await Promise.all([configureBridge(ctx, { enabled: false }), configureBridge(ctx, { name: "FOH" })]);
      expectSaved({ bridgeEnabled: false, bridgeName: "FOH" });
    });
  });

  it("sync turned on (confirmed), then a bridge rename made before that landed: both saved (sync stays on)", async () => {
    const [warn, error] = [console.warn, console.error];
    // Console B (10.0.0.2) answers nothing here.
    console.warn = console.error = () => undefined;
    try {
      await withPlugin({ showMode: true, sync: SYNC_OFF }, async ({ ctx, expectSaved }) => {
        await Promise.all([saveSyncConfig(ctx, SYNC_ON, { confirm: true }), configureBridge(ctx, { name: "FOH" })]);
        expectSaved({ sync: SYNC_ON, bridgeName: "FOH" });
      });
    } finally {
      console.warn = warn;
      console.error = error;
    }
  });

  it("the wing_sync_* tools: two strips set, the globals changed and a Sync tab Save made in the same tick: every one kept", async () => {
    const withoutEnabled: Partial<typeof SYNC_OFF> = { ...SYNC_OFF };
    delete withoutEnabled.enabled;
    await withPlugin({ sync: SYNC_OFF }, async ({ ctx, plugin, holdNextWrite }) => {
      const held = holdNextWrite();
      const first = setSyncStrip(ctx, { kind: "ch", a: 3, direction: "both" });
      await held.started;
      // Made while the first save holds the queue: each built over the settings of that moment.
      const others = Promise.all([
        setSyncStrip(ctx, { kind: "aux", a: 2 }),
        configureSync(ctx, { syncAll: true }),
        // The Sync tab's Save: the whole settings without `enabled`.
        putSyncConfig(ctx, { ...withoutEnabled, master: "B" }),
      ]);
      held.release();
      await Promise.all([first, others]);
      const sync = (plugin.getConfig() as WingConfig).sync;
      expect(sync?.strips.map((s) => `${s.kind}${s.a}`)).to.have.members(["ch3", "aux2"]);
      expect(sync).to.include({ syncAll: true, master: "B", enabled: false });
    });
  });

  it("the box map saved, then a bridge rename made before it landed: both saved", async () => {
    await withPlugin(SHOW_ROUTED_TO_B, async ({ ctx, expectSaved }) => {
      const boxMap = { A: [{ range: [1, 8] as [number, number], device: "DL16" }] };
      await Promise.all([ctx.updateConfig({ boxMap }), configureBridge(ctx, { name: "FOH" })]);
      expectSaved({ boxMap, bridgeName: "FOH" });
    });
  });

  it("two profiles upserted in the same tick: both kept", async () => {
    await withPlugin({ bridgeEnabled: true, sync: SYNC_OFF }, async ({ ctx, expectSaved }) => {
      await Promise.all([setBridgeProfiles(ctx, "upsert", [KEYS_A]), setBridgeProfiles(ctx, "upsert", [DRUMS_A])]);
      expectSaved({ bridgeProfiles: [KEYS_A, DRUMS_A] });
    });
  });

  it("a profile removed while another is upserted: the removed one stays removed", async () => {
    await withPlugin({ bridgeEnabled: true, sync: SYNC_OFF, bridgeProfiles: [KEYS_A] }, async ({ ctx, expectSaved }) => {
      await Promise.all([setBridgeProfiles(ctx, "remove", undefined, ["keys"]), setBridgeProfiles(ctx, "upsert", [DRUMS_A])]);
      expectSaved({ bridgeProfiles: [DRUMS_A] });
    });
  });

  it("two safes added in the same tick: both kept", async () => {
    await withPlugin(SHOW_ROUTED_TO_B, async ({ ctx, before, expectSaved }) => {
      await Promise.all([setBridgeSafes(ctx, "add", { ch: [1] }), setBridgeSafes(ctx, "add", { ch: [2] })]);
      expectSaved({ bridgeSafes: { ...before.bridgeSafes, ch: [1, 2] } });
    });
  });
});

describe("wing plugin config saves: the queue", function () {
  this.timeout(10000);

  it("an invalid config is refused at once, not after the save ahead of it in the queue", async () => {
    await withPlugin({ showMode: false, sync: SYNC_OFF }, async ({ plugin, ctx, before, expectSaved, holdNextWrite }) => {
      const hold = holdNextWrite();
      const rename = configureBridge(ctx, { name: "FOH" });
      await hold.started;
      // The rename is being written, and holds the queue until it is.
      const invalid = await settledWithin(plugin.setConfig({ ...before, oscPort: "2223" }), 200);
      hold.release();
      await rename;
      expect(invalid, String(invalid)).to.be.instanceOf(z.ZodError);
      expectSaved({ bridgeName: "FOH" });
    });
  });

  it("a save refused in the queue does not hold it up: a save made after it applies", async () => {
    await withPlugin({ showMode: true, sync: SYNC_OFF }, async ({ plugin, ctx, before, expectSaved }) => {
      // A valid config (it passes the parse made before queueing), refused in the queue by show mode.
      const refused = await settledWithin(plugin.setConfig({ ...before, sync: SYNC_ON }), 2000);
      expect(refused, String(refused)).to.be.instanceOf(WingSyncShowModeGateError);
      expect(await settledWithin(configureBridge(ctx, { name: "FOH" }), 2000), "the next save").to.not.be.instanceOf(Error);
      expectSaved({ bridgeName: "FOH" });
    });
  });
});
