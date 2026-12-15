// WingPlugin.patchConfig (PATCH /api/plugins/wing/config, the dashboard's Config tab): only the
// settings named, laid over the config in force when its turn in the plugin's queue comes; every other
// field (sync, the box map, the bridge's profiles and safes) is the config's, never the client's copy.
// Same checks and show-mode gates as the whole-config PUT (no confirm on either); `expect` refuses an
// edit whose setting changed since the client read it (checked in the queue, where it cannot change).
//
// Before, the Config tab sent its whole copy over PUT: sync re-enabled by a stale draft, a box map
// saved meanwhile put back, edits lost.

import { expect } from "chai";
import dgram from "node:dgram";
import type { AddressInfo } from "node:net";
import { EventBus } from "../../../src/core/event-bus.js";
import { ConfigConflictError, ConfigPatchError } from "../../../src/core/plugin.js";
import { configureBridge } from "../../../src/plugins/wing/wing-bridge.js";
import { BridgeProfileSchema, WingSyncConfigSchema, type WingConfig } from "../../../src/plugins/wing/wing-config.js";
import { WingPlugin, type WingPluginContext } from "../../../src/plugins/wing/wing-plugin.js";

const SYNC_ON = WingSyncConfigSchema.parse({ enabled: true, peerHost: "10.0.0.2", scopes: ["eq"], strips: [{ kind: "ch", a: 1 }] });
const MON_B = BridgeProfileSchema.parse({ id: "mon", name: "Monitors", match: { ip: "10.0.0.7" }, mode: "safes", console: "B" });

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
  disk: () => WingConfig;
  writes: () => number;
  holdNextWrite: () => { started: Promise<void>; release: () => void };
}

async function withPlugin(stored: Record<string, unknown>, body: (rig: Rig) => Promise<void>): Promise<void> {
  let disk: unknown = { host: "", bridgeOscPort: await freeUdpPort(), bridgeBindAddress: "127.0.0.1", ...stored };
  let writes = 0;
  let hold: { started: () => void; released: Promise<void> } | null = null;
  const set = async (config: unknown): Promise<void> => {
    const held = hold;
    hold = null;
    if (held) {
      held.started();
      await held.released;
    }
    writes += 1;
    disk = config;
  };
  // Console B (10.0.0.2) answers nothing here.
  const [warn, error] = [console.warn, console.error];
  console.warn = console.error = () => undefined;
  const plugin = new WingPlugin({ get: () => disk, set }, new EventBus());
  await plugin.start();
  try {
    const ctx = (plugin as unknown as { buildContext(): WingPluginContext }).buildContext();
    const holdNextWrite = () => {
      let started = (): void => undefined;
      let release = (): void => undefined;
      const begun = new Promise<void>((resolve) => (started = resolve));
      const released = new Promise<void>((resolve) => (release = resolve));
      hold = { started, released };
      return { started: begun, release };
    };
    await body({ plugin, ctx, disk: () => disk as WingConfig, writes: () => writes, holdNextWrite });
  } finally {
    await plugin.stop();
    console.warn = warn;
    console.error = error;
  }
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => "resolved",
    (err: unknown) => err,
  );
}

describe("WingPlugin.patchConfig: only the settings named, over the config in force", function () {
  this.timeout(10000);

  it("sets the settings named and nothing else", async () => {
    await withPlugin({ showMode: false, sync: SYNC_ON, boxMap: { A: [{ range: [1, 8], device: "DL16" }] } }, async ({ plugin, disk }) => {
      const before = structuredClone(plugin.getConfig() as WingConfig);
      await plugin.patchConfig([{ path: ["oscMirrorPort"], value: 9000 }, { path: ["bridgeName"], value: "FOH" }]);
      expect(disk()).to.deep.equal({ ...before, oscMirrorPort: 9000, bridgeName: "FOH" });
      expect(plugin.getConfig()).to.deep.equal(disk());
    });
  });

  it("sync turned off elsewhere while a Config setting was being edited: sync stays off", async () => {
    await withPlugin({ sync: SYNC_ON }, async ({ plugin, ctx, disk, holdNextWrite }) => {
      // The OFF holds the queue; the Config tab's save arrives meanwhile, from a page that read sync on.
      const held = holdNextWrite();
      const off = ctx.turnSyncOff();
      await held.started;
      const save = plugin.patchConfig([{ path: ["warmCacheOnConnect"], value: false, expect: true }]);
      held.release();
      await Promise.all([off, save]);
      expect(disk().sync?.enabled).to.equal(false);
      expect(disk().warmCacheOnConnect).to.equal(false);
      // And after it, from that same stale page: still off.
      await plugin.patchConfig([{ path: ["showMode"], value: true, expect: false }]);
      expect(disk().sync).to.deep.equal({ ...SYNC_ON, enabled: false });
    });
  });

  it("concurrent saves land in the order they came, each over the one before", async () => {
    await withPlugin({}, async ({ plugin, ctx, disk, holdNextWrite }) => {
      const held = holdNextWrite();
      const first = plugin.patchConfig([{ path: ["bridgeName"], value: "one" }]);
      await held.started;
      const later = Promise.all([
        plugin.patchConfig([{ path: ["bridgeName"], value: "two" }, { path: ["oscMirrorPort"], value: 7000 }]),
        ctx.updateConfig({ boxMap: { B: [{ range: [1, 8], device: "SD8" }] } }),
        plugin.patchConfig([{ path: ["oscMirrorHost"], value: "10.0.0.9" }]),
      ]);
      held.release();
      await Promise.all([first, later]);
      expect(disk()).to.include({ bridgeName: "two", oscMirrorPort: 7000, oscMirrorHost: "10.0.0.9" });
      expect(disk().boxMap).to.deep.equal({ B: [{ range: [1, 8], device: "SD8" }] });
    });
  });

  it("refuses an edit whose setting changed since the client read it (expect), in the queue, nothing written", async () => {
    await withPlugin({ bridgeName: "start" }, async ({ plugin, disk, writes, holdNextWrite }) => {
      const held = holdNextWrite();
      const first = plugin.patchConfig([{ path: ["bridgeName"], value: "theirs" }]);
      await held.started;
      // Read before the first landed: it expects "start".
      const second = rejection(plugin.patchConfig([{ path: ["bridgeName"], value: "mine", expect: "start" }, { path: ["oscMirrorPort"], value: 7 }]));
      held.release();
      await first;
      const err = await second;
      expect(err).to.be.instanceOf(ConfigConflictError);
      expect((err as ConfigConflictError).conflicts).to.deep.equal([{ path: ["bridgeName"], expected: "start", actual: "theirs" }]);
      expect(disk()).to.include({ bridgeName: "theirs", oscMirrorPort: 0 });
      expect(writes()).to.equal(1);
      // An absent optional setting reads as null.
      await plugin.patchConfig([{ path: ["oscStrictSourcePort"], value: true, expect: null }]);
      expect(disk().oscStrictSourcePort).to.equal(true);
    });
  });

  // A save whose answer was lost, sent again: the setting already holds what it asks for. Before,
  // that was a conflict (actual "mine", expected the old value) the client could not explain.
  it("an edit whose setting already holds the value asked for is no conflict (a save replayed)", async () => {
    await withPlugin({ bridgeName: "mine" }, async ({ plugin, disk }) => {
      await plugin.patchConfig([{ path: ["bridgeName"], value: "mine", expect: "start" }, { path: ["oscMirrorPort"], value: 7 }]);
      expect(disk()).to.include({ bridgeName: "mine", oscMirrorPort: 7 });
      // Back to its default, the default already in force.
      await plugin.patchConfig([{ path: ["oscStrictSourcePort"], value: null, expect: true }]);
    });
  });

  // JSON sends -0 as 0: compared with isDeepStrictEqual, a stored -0 was never what any client expected.
  it("compares numbers as JSON carries them: a stored -0 is the 0 a client read", async () => {
    await withPlugin({ oscMirrorPort: -0 }, async ({ plugin, disk }) => {
      expect(Object.is((plugin.getConfig() as WingConfig).oscMirrorPort, -0), "the stored -0 kept").to.equal(true);
      await plugin.patchConfig([{ path: ["oscMirrorPort"], value: 9000, expect: 0 }]);
      expect(disk().oscMirrorPort).to.equal(9000);
    });
  });

  // The Patch tab read the config and PUT it back whole with its boxes over it: a setting changed
  // between that read and the save (show mode turned on, sync off) was put back as read.
  describe("the Patch tab's box map and presets", () => {
    const MAP = { A: [{ range: [1, 8], device: "DL16" }] };
    const OTHER = { B: [{ range: [1, 8], device: "SD8" }] };

    it("saves the box map alone, over the config in force: show mode turned on meanwhile stays on", async () => {
      await withPlugin({ showMode: false, boxMap: MAP }, async ({ plugin, disk }) => {
        await plugin.patchConfig([{ path: ["showMode"], value: true, expect: false }]);
        // From a page that read show mode off.
        await plugin.patchConfig([{ path: ["boxMap"], value: OTHER, expect: MAP }]);
        expect(disk().showMode).to.equal(true);
        expect(disk().boxMap).to.deep.equal(OTHER);
      });
    });

    it("refuses a box map changed elsewhere since the rows were loaded (409), nothing saved", async () => {
      await withPlugin({ boxMap: MAP }, async ({ plugin, disk }) => {
        await plugin.patchConfig([{ path: ["boxMap"], value: OTHER }]);
        const err = await rejection(plugin.patchConfig([{ path: ["boxMap"], value: { C: [{ range: [1, 8], device: "SD8" }] }, expect: MAP }]));
        expect(err).to.be.instanceOf(ConfigConflictError);
        expect((err as ConfigConflictError).conflicts).to.deep.equal([{ path: ["boxMap"], expected: MAP, actual: OTHER }]);
        expect(disk().boxMap).to.deep.equal(OTHER);
      });
    });

    it("saves and deletes one preset by name, the others and the rest of the config as they are", async () => {
      await withPlugin({ showMode: true, boxPresets: { Club: MAP } }, async ({ plugin, disk }) => {
        await plugin.patchConfig([{ path: ["boxPresets", "Hall"], value: OTHER, expect: null }]);
        expect(disk().boxPresets).to.deep.equal({ Club: MAP, Hall: OTHER });
        // Saved elsewhere since this page read it absent: a conflict, not an overwrite.
        const err = await rejection(plugin.patchConfig([{ path: ["boxPresets", "Hall"], value: MAP, expect: null }]));
        expect(err).to.be.instanceOf(ConfigConflictError);
        await plugin.patchConfig([{ path: ["boxPresets", "Club"], value: null, expect: MAP }]);
        expect(disk().boxPresets).to.deep.equal({ Hall: OTHER });
        expect(disk().showMode).to.equal(true);
      });
    });

    it("checks a box map as the PUT does: an unsound one is a 400, not a 500", async () => {
      await withPlugin({}, async ({ plugin, writes }) => {
        const bad = await rejection(plugin.patchConfig([{ path: ["boxMap"], value: { A: [{ range: [40, 60], device: "DL16" }] } }]));
        expect((bad as ConfigPatchError).status).to.equal(400);
        for (const [path, value] of [
          [["boxMap"], "x"],
          [["boxMap"], [1]],
          [["boxPresets", "x", "y"], {}],
          [["boxPresets"], {}],
          [["boxMap", "A"], []],
        ] as [string[], unknown][]) {
          expect((await rejection(plugin.patchConfig([{ path, value }])) as ConfigPatchError).status, path.join(".")).to.equal(400);
        }
        expect(writes()).to.equal(0);
      });
    });
  });

  it("null puts a setting back to its default", async () => {
    await withPlugin({ oscMirrorPort: 9000, oscStrictSourcePort: true }, async ({ plugin, disk }) => {
      await plugin.patchConfig([{ path: ["oscMirrorPort"], value: null }, { path: ["oscStrictSourcePort"], value: null }]);
      expect(disk().oscMirrorPort).to.equal(0);
      expect(disk()).to.not.have.property("oscStrictSourcePort");
    });
  });

  it("edits only the Config tab's own settings: not sync, lists, maps or the server's records", async () => {
    await withPlugin({ sync: SYNC_ON }, async ({ plugin, writes }) => {
      const refused: [string[], unknown, RegExp][] = [
        [["sync"], { ...SYNC_ON, enabled: false }, /Sync tab/],
        [["sync", "enabled"], true, /Sync tab/],
        [["bridgeProfiles"], [], /not a setting this route edits/],
        [["boxMap", "A"], [], /not a setting this route edits/],
        [["bridgeSafes", "ch"], [1], /not a setting this route edits/],
        [["bridgeLastActiveRouting"], {}, /not a setting this route edits/],
        [["noSuchSetting"], 1, /not a setting this route edits/],
        [["showMode"], { on: true }, /a string, a number, a boolean or null/],
      ];
      for (const [path, value, message] of refused) {
        const err = await rejection(plugin.patchConfig([{ path, value }]));
        expect(String(err), path.join(".")).to.match(message);
      }
      expect(writes()).to.equal(0);
    });
  });

  it("runs the PUT's checks: an invalid value is refused, nothing written", async () => {
    await withPlugin({}, async ({ plugin, writes }) => {
      expect(String(await rejection(plugin.patchConfig([{ path: ["oscPort"], value: 70000 }])))).to.match(/oscPort must be an integer between 1 and 65535/);
      expect(String(await rejection(plugin.patchConfig([{ path: ["host"], value: "http://x/" }])))).to.match(/host/);
      expect(writes()).to.equal(0);
    });
  });

  // Before, show mode's refusal here was a 400 with no way through (the PUT's): the Config tab could
  // only say "use another tab". It is now the Sync and Bridge routes' 403: reasons, then confirm: true.
  it("in show mode, refuses what a gate finds with 403 and its reasons; confirm: true saves it", async () => {
    await withPlugin({ showMode: true, host: "10.0.0.1", sync: SYNC_ON }, async ({ plugin, disk, writes }) => {
      const err = await rejection(plugin.patchConfig([{ path: ["host"], value: "10.0.0.5" }]));
      expect(err).to.be.instanceOf(ConfigPatchError);
      expect((err as ConfigPatchError).status).to.equal(403);
      expect((err as ConfigPatchError).details.reasons).to.be.an("array").that.is.not.empty;
      expect(String((err as Error).message)).to.match(/confirm: true/);
      expect(disk().host).to.equal("10.0.0.1");
      expect(writes()).to.equal(0);
      // What no gate covers goes through.
      await plugin.patchConfig([{ path: ["bridgeName"], value: "FOH" }]);
      expect(disk().bridgeName).to.equal("FOH");
      await plugin.patchConfig([{ path: ["host"], value: "10.0.0.5" }], { confirm: true });
      expect(disk().host).to.equal("10.0.0.5");
    });
    await withPlugin({ showMode: true, bridgeEnabled: true, sync: { ...SYNC_ON, enabled: false }, bridgeProfiles: [MON_B] }, async ({ plugin, ctx, disk, writes }) => {
      const err = await rejection(plugin.patchConfig([{ path: ["bridgeDefaultConsole"], value: "B" }]));
      expect((err as ConfigPatchError).status).to.equal(403);
      expect((plugin.getConfig() as WingConfig).bridgeDefaultConsole).to.equal("A");
      expect(writes()).to.equal(0);
      // The Bridge tab's own path, confirmed, is not affected by the route's.
      await configureBridge(ctx, { name: "X" });
      expect(disk().bridgeName).to.equal("X");
    });
  });

  it("says why it refused, as a status the client can act on: 400, 503, 500", async () => {
    await withPlugin({}, async ({ plugin }) => {
      const status = async (edits: Parameters<WingPlugin["patchConfig"]>[0]) => {
        const err = await rejection(plugin.patchConfig(edits));
        expect(err, JSON.stringify(edits)).to.be.instanceOf(ConfigPatchError);
        return [(err as ConfigPatchError).status, (err as Error).message] as const;
      };
      // A validation failure: 400, its issues spelled out (not a ZodError's JSON).
      const [invalid, said] = await status([{ path: ["oscMirrorPort"], value: 1.5 }]);
      expect(invalid).to.equal(400);
      expect(said).to.match(/^oscMirrorPort: /).and.not.match(/[[{]\s*"/);
      // host has no default: null is refused, by name.
      const [noDefault, hostSaid] = await status([{ path: ["host"], value: null }]);
      expect(noDefault).to.equal(400);
      expect(hostSaid).to.match(/host has no default/);
      expect((await status([{ path: ["nope"], value: 1 }]))[0]).to.equal(400);
    });
    // The config could not be written: 500.
    await withPlugin({}, async ({ plugin }) => {
      (plugin as unknown as { configStore: { set: () => Promise<void> } }).configStore.set = () => Promise.reject(new Error("EACCES: permission denied"));
      const err = await rejection(plugin.patchConfig([{ path: ["bridgeName"], value: "FOH" }]));
      expect((err as ConfigPatchError).status).to.equal(500);
      expect((err as Error).message).to.match(/EACCES/);
    });
  });

  it("answers 503 once the plugin is stopping", async () => {
    let stopped: WingPlugin | null = null;
    await withPlugin({}, async ({ plugin }) => {
      stopped = plugin;
    });
    const err = await rejection((stopped as unknown as WingPlugin).patchConfig([{ path: ["bridgeName"], value: "FOH" }]));
    expect((err as ConfigPatchError).status).to.equal(503);
  });
});
