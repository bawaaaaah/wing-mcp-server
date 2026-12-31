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
import { INTERNAL_ERROR_MESSAGE } from "../../../src/core/http-errors.js";
import { ConfigConflictError, ConfigPatchError } from "../../../src/core/plugin.js";
import { configureBridge } from "../../../src/plugins/wing/wing-bridge.js";
import { BridgeProfileSchema, WingSyncConfigSchema, type WingConfig } from "../../../src/plugins/wing/wing-config.js";
import { WingRequestError } from "../../../src/plugins/wing/wing-errors.js";
import { MAX_CONFIG_JSON_BYTES, WingPlugin, type WingPluginContext } from "../../../src/plugins/wing/wing-plugin.js";
import { saveSyncConfig } from "../../../src/plugins/wing/wing-sync-ops.js";
import { freeNativePort } from "./free-native-port.js";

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

    // Review of e919178..5d5afe7: the guard counted UTF-16 units, not the bytes the PUT's body
    // limit counts: names in CJK (3 bytes a character in UTF-8) grew the config past what can be
    // saved whole while the guard saw a third of it.
    it("bounds the config's size in UTF-8 bytes: presets of CJK-named boxes are refused (413) before the PUT's limit", async () => {
      await withPlugin({}, async ({ plugin, disk }) => {
        // 64 boxes of 60 characters each: about 5.8 K characters a preset, 12.9 KB in UTF-8.
        const name = (i: number, j: number) => `${"音響卓".repeat(19)}${String(i).padStart(2, "0")}${String(j).padStart(2, "0")}`.slice(-60);
        const preset = (i: number) => ({ CRD: Array.from({ length: 64 }, (_, j) => ({ range: [j + 1, j + 1], device: name(i, j) })) });
        let refused: unknown = null;
        // Eight presets: 103 KB, 46 K characters.
        for (let i = 0; i < 8 && refused === null; i++) {
          const err = await rejection(plugin.patchConfig([{ path: ["boxPresets", `P${i}`], value: preset(i), expect: null }]));
          if (err !== "resolved") {
            refused = err;
          }
        }
        expect(refused, "a preset past the limit").to.be.instanceOf(ConfigPatchError);
        expect((refused as ConfigPatchError).status).to.equal(413);
        expect(Buffer.byteLength(JSON.stringify(disk()), "utf8")).to.be.at.most(MAX_CONFIG_JSON_BYTES);
      });
    });

    it("checks a box map as the PUT does: an unsound one is a 422, not a 500", async () => {
      await withPlugin({}, async ({ plugin, writes }) => {
        const bad = await rejection(plugin.patchConfig([{ path: ["boxMap"], value: { A: [{ range: [40, 60], device: "DL16" }] } }]));
        expect((bad as ConfigPatchError).status).to.equal(422);
        for (const [path, value, status] of [
          [["boxMap"], "x", 422],
          [["boxMap"], [1], 422],
          // Paths the route does not edit: a request it cannot read (400), not a value refused.
          [["boxPresets", "x", "y"], {}, 400],
          [["boxPresets"], {}, 400],
          [["boxMap", "A"], [], 400],
        ] as [string[], unknown, number][]) {
          expect((await rejection(plugin.patchConfig([{ path, value }])) as ConfigPatchError).status, path.join(".")).to.equal(status);
        }
        expect(writes()).to.equal(0);
      });
    });
  });

  // Review of 151fefc..e919178: `expect` and `value` went through normalizeBoxMap before any
  // check, so a malformed one was a 500 with the TypeError's own words.
  describe("the box map and presets: malformed input is a 422 or a conflict, never a 500", () => {
    const MAP = { A: [{ range: [1, 8], device: "DL16" }] };

    const status = async (plugin: WingPlugin, edits: Parameters<WingPlugin["patchConfig"]>[0]): Promise<number | string> => {
      const err = await rejection(plugin.patchConfig(edits));
      if (err === "resolved") {
        return "resolved";
      }
      if (err instanceof ConfigConflictError) {
        return 409;
      }
      return (err as ConfigPatchError).status;
    };

    it("a value the input schema refuses (not boxes, a device over 60 characters, over 64 boxes in a group) is a 422", async () => {
      await withPlugin({ boxMap: MAP }, async ({ plugin, writes }) => {
        const many = Array.from({ length: 65 }, (_, i) => ({ range: [1, 1], device: `D${i}` }));
        for (const value of [{ A: 7 }, { A: [null] }, { A: [{ range: [1, 8], device: "x".repeat(61) }] }, { A: many }]) {
          expect(await status(plugin, [{ path: ["boxMap"], value, expect: {} }]), JSON.stringify(value).slice(0, 60)).to.equal(422);
          expect(await status(plugin, [{ path: ["boxPresets", "P"], value, expect: null }]), JSON.stringify(value).slice(0, 60)).to.equal(422);
        }
        expect(writes()).to.equal(0);
      });
    });

    it("an `expect` that is no box map cannot be what is saved: a conflict (409), nothing written", async () => {
      await withPlugin({ boxMap: MAP }, async ({ plugin, writes }) => {
        for (const expected of [{ A: "zz" }, [null], 7, "x", { A: [{ range: "no" }] }]) {
          expect(await status(plugin, [{ path: ["boxMap"], value: {}, expect: expected }]), JSON.stringify(expected)).to.equal(409);
          expect(await status(plugin, [{ path: ["boxPresets", "P"], value: MAP, expect: expected }]), JSON.stringify(expected)).to.equal(409);
        }
        expect(writes()).to.equal(0);
      });
    });

    it("a group named __proto__ is refused by name (422), not dropped", async () => {
      await withPlugin({}, async ({ plugin, writes }) => {
        const value = JSON.parse('{"__proto__":[{"range":[1,8],"device":"DL16"}],"A":[{"range":[1,8],"device":"DL16"}]}') as unknown;
        const err = await rejection(plugin.patchConfig([{ path: ["boxMap"], value }]));
        expect((err as ConfigPatchError).status).to.equal(422);
        expect((err as Error).message).to.match(/__proto__/);
        expect(writes()).to.equal(0);
      });
    });

    it("the config cannot grow without bound: at most 64 presets, and a size the whole-config PUT still takes", async () => {
      // A box's other strings (model, hub, via) are not bounded one by one: the whole is.
      const big = (n: number) => ({ A: [{ range: [1, 8], device: `DL16 ${n}`, model: "m".repeat(40_000) }] });
      await withPlugin({}, async ({ plugin, disk }) => {
        let refused: unknown = null;
        for (let n = 0; n < 6 && refused === null; n++) {
          const err = await rejection(plugin.patchConfig([{ path: ["boxPresets", `Big ${n}`], value: big(n), expect: null }]));
          if (err !== "resolved") {
            refused = err;
          }
        }
        expect((refused as ConfigPatchError).status, String(refused)).to.equal(413);
        expect(JSON.stringify(disk()).length).to.be.below(100 * 1024);
        // Deleting still works once over (or at) the bound.
        await plugin.patchConfig([{ path: ["boxPresets", "Big 0"], value: null }]);
      });
      const presets = Object.fromEntries(Array.from({ length: 64 }, (_, i) => [`P${i}`, {}]));
      await withPlugin({ boxPresets: presets }, async ({ plugin }) => {
        const err = await rejection(plugin.patchConfig([{ path: ["boxPresets", "One more"], value: MAP }]));
        expect((err as ConfigPatchError).status).to.equal(422);
        expect((err as Error).message).to.match(/64/);
        // Replacing one of them is no new preset.
        await plugin.patchConfig([{ path: ["boxPresets", "P3"], value: MAP }]);
      });
    });

    it("a 500 tells the client no internals: the detail goes to the log", async () => {
      await withPlugin({}, async ({ plugin }) => {
        const logged: unknown[][] = [];
        (plugin as unknown as { configStore: { set: () => Promise<void> } }).configStore.set = () => Promise.reject(new Error("EACCES: permission denied, open '/srv/secret/config.json'"));
        const error = console.error;
        console.error = (...args: unknown[]) => void logged.push(args);
        try {
          const err = await rejection(plugin.patchConfig([{ path: ["bridgeName"], value: "FOH" }]));
          expect((err as ConfigPatchError).status).to.equal(500);
          expect((err as Error).message).to.not.match(/EACCES|\/srv/);
        } finally {
          console.error = error;
        }
        expect(logged.flat().map(String).join(" ")).to.match(/EACCES/);
      });
    });

    it("a save replayed with its boxes' keys in another order is the same map (200, not 409)", async () => {
      await withPlugin({ boxMap: MAP }, async ({ plugin, disk }) => {
        // The client's toWire order (range, device, pdf, model); the server keeps range, device, model, pdf.
        const sent = { B: [{ range: [1, 8], device: "SD8", pdf: false, model: "Midas" }] };
        await plugin.patchConfig([{ path: ["boxMap"], value: sent, expect: MAP }]);
        await plugin.patchConfig([{ path: ["boxMap"], value: sent, expect: MAP }]);
        await plugin.patchConfig([{ path: ["boxPresets", "Hall"], value: sent, expect: null }]);
        await plugin.patchConfig([{ path: ["boxPresets", "Hall"], value: sent, expect: null }]);
        // And an `expect` sent in the client's order is the stored map.
        await plugin.patchConfig([{ path: ["boxMap"], value: MAP, expect: sent }]);
        expect(disk().boxMap).to.deep.equal(MAP);
      });
    });

    it("presets named constructor or prototype are presets like any other; __proto__ and blank names are refused by name", async () => {
      await withPlugin({}, async ({ plugin, disk }) => {
        await plugin.patchConfig([{ path: ["boxPresets", "constructor"], value: MAP, expect: null }]);
        await plugin.patchConfig([{ path: ["boxPresets", "prototype"], value: MAP, expect: null }]);
        expect(Object.keys(disk().boxPresets ?? {})).to.deep.equal(["constructor", "prototype"]);
        await plugin.patchConfig([{ path: ["boxPresets", "constructor"], value: null, expect: MAP }]);
        expect(Object.keys(disk().boxPresets ?? {})).to.deep.equal(["prototype"]);
        for (const name of ["__proto__", " ", "\t "]) {
          const err = await rejection(plugin.patchConfig([{ path: ["boxPresets", name], value: MAP }]));
          expect((err as ConfigPatchError).status, JSON.stringify(name)).to.equal(422);
          expect((err as Error).message, JSON.stringify(name)).to.match(name === "__proto__" ? /__proto__/ : /name/);
        }
        // The last one deleted: no empty boxPresets left behind.
        await plugin.patchConfig([{ path: ["boxPresets", "prototype"], value: null, expect: MAP }]);
        expect(disk()).to.not.have.property("boxPresets");
      });
    });
    // Review of e919178..5d5afe7: "A" and " A " were two presets, and a name of 61 to 64
    // characters got the stored schema's "Invalid key in record".
    it("a preset's name is at most 60 characters with no whitespace around it, said plainly (422); a stored one can still be deleted", async () => {
      await withPlugin({ boxPresets: { " Old ": MAP } }, async ({ plugin, disk, writes }) => {
        for (const name of [" A", "A ", "x".repeat(61), "x".repeat(64)]) {
          const err = await rejection(plugin.patchConfig([{ path: ["boxPresets", name], value: MAP, expect: null }]));
          expect((err as ConfigPatchError).status, JSON.stringify(name)).to.equal(422);
          expect((err as Error).message, JSON.stringify(name)).to.match(name.length > 60 ? /at most 60 characters/ : /whitespace/);
          expect((err as Error).message).to.not.match(/Invalid key/);
        }
        expect(writes()).to.equal(0);
        await plugin.patchConfig([{ path: ["boxPresets", "x".repeat(60)], value: MAP, expect: null }]);
        await plugin.patchConfig([{ path: ["boxPresets", " Old "], value: null, expect: MAP }]);
        expect(Object.keys(disk().boxPresets ?? {})).to.deep.equal(["x".repeat(60)]);
      });
    });
  });

  // Review of 5d5afe7..6e471ee: a stored preset named " " (the stored schema allows it) could
  // not be deleted (the blank test came before the exemption for deletions); "space" was said for a
  // tab or a no-break space; the whole-config PUT took a new name the PATCH refused.
  describe("a preset's name, by whichever route", () => {
    const MAP = { A: [{ range: [1, 8], device: "DL16" }] };
    it("a stored blank name can be deleted by PATCH; tabs and no-break spaces around a name are whitespace", async () => {
      await withPlugin({ boxPresets: { " ": MAP, Keep: MAP } }, async ({ plugin, disk }) => {
        await plugin.patchConfig([{ path: ["boxPresets", " "], value: null, expect: MAP }]);
        expect(Object.keys(disk().boxPresets ?? {})).to.deep.equal(["Keep"]);
        for (const name of ["\tA", "A\u00a0"]) {
          const err = await rejection(plugin.patchConfig([{ path: ["boxPresets", name], value: MAP, expect: null }]));
          expect((err as Error).message, JSON.stringify(name)).to.match(/may not start or end with whitespace/);
        }
      });
    });

    it("the whole-config PUT refuses a new name the PATCH refuses, and keeps one stored before the rule", async () => {
      await withPlugin({ boxPresets: { " Old ": MAP } }, async ({ plugin, disk }) => {
        for (const name of [" A", "\t", " "]) {
          const err = await rejection(plugin.setConfig({ ...disk(), boxPresets: { " Old ": MAP, [name]: MAP } }));
          expect((err as Error).message, JSON.stringify(name)).to.match(/boxPresets: a preset's name may not (be blank|start or end with whitespace)/);
        }
        await plugin.setConfig({ ...disk(), boxPresets: { " Old ": MAP, New: MAP } });
        expect(Object.keys(disk().boxPresets ?? {})).to.have.members([" Old ", "New"]);
      });
    });

    // Review of 6e471ee..c543a94: the PUT dropped a "__proto__" preset without a word (the
    // schema's parse) and said "Invalid key in record" for a long name; a stored " Old " was replaced
    // by the PUT, refused by the PATCH; "A" could be saved next to a stored " A ".
    const OTHER = { B: [{ range: [1, 16], device: "DL16" }] };
    it("the PUT refuses a __proto__ preset by name, and a long name as the PATCH says it", async () => {
      await withPlugin({}, async ({ plugin, disk, writes }) => {
        const body = JSON.parse(`{"boxPresets":{"__proto__":${JSON.stringify(MAP)},"Keep":${JSON.stringify(MAP)}}}`) as Record<string, unknown>;
        let err = await rejection(plugin.setConfig({ ...disk(), ...body }));
        expect((err as Error).message).to.match(/boxPresets: a preset may not be named __proto__/);
        err = await rejection(plugin.setConfig({ ...disk(), boxPresets: { ["x".repeat(61)]: MAP } }));
        expect((err as Error).message).to.match(/boxPresets: a preset's name is at most 60 characters \(this one has 61\)/);
        expect((err as Error).message).to.not.match(/Invalid key/);
        expect(writes()).to.equal(0);
      });
    });

    // Review of d110e4e..e389a7d: laid over the config in force (bodyOverConfigInForce), a body's
    // presets sent as they were when it arrived are taken from the config in force: with a save landing
    // in between, a "__proto__" preset (dropped by the parse, so the rest read as unchanged) would be
    // dropped there too, without a word. Reproduced: still refused (the check made over the config of
    // the moment, before queueing); the refusal now made on the body as sent too, whatever lands meanwhile.
    it("PUT: a __proto__ preset is refused also while a save in the queue changes the config, nothing of it saved", async () => {
      await withPlugin({ boxPresets: { Keep: MAP } }, async ({ plugin, disk, holdNextWrite, writes }) => {
        const held = holdNextWrite();
        const changed = plugin.patchConfig([{ path: ["oscPort"], value: 2226 }]);
        await held.started;
        const body = JSON.parse(`{"boxPresets":{"__proto__":${JSON.stringify(OTHER)},"Keep":${JSON.stringify(MAP)}}}`) as Record<string, unknown>;
        const put = rejection(plugin.setConfig({ ...disk(), ...body, bridgeOscPort: disk().bridgeOscPort }));
        held.release();
        await changed;
        const err = await put;
        expect((err as Error).message).to.match(/boxPresets: a preset may not be named __proto__/);
        expect(writes(), "the PATCH alone").to.equal(1);
        expect(disk().oscPort).to.equal(2226);
        expect(Object.keys(disk().boxPresets ?? {})).to.deep.equal(["Keep"]);
      });
    });

    it("a preset stored under a name the rule refuses: kept or deleted by either route, replaced by neither", async () => {
      await withPlugin({ boxPresets: { " Old ": MAP } }, async ({ plugin, disk, writes }) => {
        const patched = await rejection(plugin.patchConfig([{ path: ["boxPresets", " Old "], value: OTHER, expect: MAP }]));
        expect((patched as Error).message).to.match(/may not start or end with whitespace/);
        const put = await rejection(plugin.setConfig({ ...disk(), boxPresets: { " Old ": OTHER } }));
        expect((put as Error).message).to.match(/may not start or end with whitespace/);
        expect(writes()).to.equal(0);
        // Kept as it is, by either route: the rest of the save goes through.
        await plugin.setConfig({ ...disk(), oscPort: 2224, boxPresets: { " Old ": MAP } });
        await plugin.patchConfig([{ path: ["boxPresets", " Old "], value: MAP, expect: MAP }]);
        expect(disk().oscPort).to.equal(2224);
        await plugin.patchConfig([{ path: ["boxPresets", " Old "], value: null, expect: MAP }]);
        expect(disk()).to.not.have.property("boxPresets");
      });
    });

    // Review of c543a94..d110e4e: the PUT checked the names as sent against the config in force
    // before laying the body over it: a legacy " Old " sent unchanged (the body read before) while a
    // save in the queue deleted it was refused as a new name (400), though the PUT would keep the
    // deletion.
    it("PUT: a legacy name sent unchanged while a save in the queue deletes it is not refused; the deletion stays", async () => {
      await withPlugin({ boxPresets: { " Old ": MAP } }, async ({ plugin, disk, holdNextWrite }) => {
        const held = holdNextWrite();
        const deleted = plugin.patchConfig([{ path: ["boxPresets", " Old "], value: null, expect: MAP }]);
        await held.started;
        const put = rejection(plugin.setConfig({ ...disk(), oscPort: 2224 }));
        held.release();
        await deleted;
        expect(await put).to.equal("resolved");
        expect(disk().oscPort).to.equal(2224);
        expect(disk(), "the deletion kept").to.not.have.property("boxPresets");
      });
    });

    it("PUT: a legacy name sent unchanged while a save in the queue sets the presets without it: kept as the queue left them", async () => {
      await withPlugin({ boxPresets: { " Old ": MAP, Other: MAP } }, async ({ plugin, ctx, disk, holdNextWrite }) => {
        const held = holdNextWrite();
        const changed = ctx.updateConfig({ boxPresets: { Other: { A: [{ range: [1, 8], device: "DL16" }] } } });
        await held.started;
        const put = rejection(plugin.setConfig({ ...disk(), oscPort: 2225 }));
        held.release();
        await changed;
        expect(await put).to.equal("resolved");
        expect(disk().oscPort).to.equal(2225);
        expect(Object.keys(disk().boxPresets ?? {})).to.deep.equal(["Other"]);
      });
    });

    it("a new name that reads as a stored one's (\"A\" next to \" A \") is refused by either route; renamed, it is saved", async () => {
      await withPlugin({ boxPresets: { " A ": MAP } }, async ({ plugin, disk }) => {
        const patched = await rejection(plugin.patchConfig([{ path: ["boxPresets", "A"], value: OTHER, expect: null }]));
        expect((patched as ConfigPatchError).status).to.equal(422);
        expect((patched as Error).message).to.match(/may not read as another's: "A" and " A "/);
        const put = await rejection(plugin.setConfig({ ...disk(), boxPresets: { " A ": MAP, A: OTHER } }));
        expect((put as Error).message).to.match(/may not read as another's: "A" and " A "/);
        // " A " given up for "A": nothing reads the same any more.
        await plugin.setConfig({ ...disk(), boxPresets: { A: MAP } });
        expect(Object.keys(disk().boxPresets ?? {})).to.deep.equal(["A"]);
      });
    });
  });

  // A reset (null) whose answer was lost, sent again: the setting holds its default, what was asked.
  it("a reset to the default replayed is no conflict", async () => {
    await withPlugin({ oscPort: 15000, meterUdpPort: 15000 }, async ({ plugin, disk }) => {
      for (let i = 0; i < 2; i++) {
        await plugin.patchConfig([
          { path: ["oscPort"], value: null, expect: 15000 },
          { path: ["meterUdpPort"], value: null, expect: 15000 },
        ]);
      }
      expect(disk()).to.include({ oscPort: 2223, meterUdpPort: 14135 });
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

  it("in show mode, the discovery port asks as the OSC and native ports do, while the bridge answers discovery", async () => {
    await withPlugin({ showMode: true, warmCacheOnConnect: false, host: "127.0.0.1", discoveryPort: 2222, bridgeEnabled: true, bridgeNative: true, bridgeDiscovery: true, bridgeNativePort: await freeNativePort() }, async ({ plugin, disk, writes }) => {
      const err = await rejection(plugin.patchConfig([{ path: ["discoveryPort"], value: 2300 }]));
      expect(err).to.be.instanceOf(ConfigPatchError);
      expect((err as ConfigPatchError).status).to.equal(403);
      expect((err as ConfigPatchError).details.reasons).to.deep.equal(["console A's discovery port changed (2222 -> 2300): tablets no longer find the bridge in their list unless the console answers there, but connected ones stay connected"]);
      expect(writes()).to.equal(0);
      await plugin.patchConfig([{ path: ["discoveryPort"], value: 2300 }], { confirm: true });
      expect(disk().discoveryPort).to.equal(2300);
    });
  });

  it("in show mode, what makes more read-only for bridged apps asks; what opens more does not", async () => {
    await withPlugin({ showMode: true, bridgeEnabled: true, bridgeProtectGlobal: false }, async ({ plugin, disk, writes }) => {
      const before = writes();
      for (const [path, value, reason] of [
        ["bridgeProtectGlobal", true, "scene recall and console config will be locked for bridged apps while any strip is safe"],
        ["bridgeSafesMode", "whitelist", "only marked strips will be writable, and none is marked: everything will become read-only for bridged apps"],
      ] as const) {
        const err = (await rejection(plugin.patchConfig([{ path: [path], value }]))) as ConfigPatchError;
        expect(err).to.be.instanceOf(ConfigPatchError).and.include({ status: 403 });
        expect(err.details.reasons).to.deep.equal([reason]);
        expect(writes(), "nothing written").to.equal(before);
      }
      await plugin.patchConfig([{ path: ["bridgeProtectGlobal"], value: true }, { path: ["bridgeSafesMode"], value: "whitelist" }], { confirm: true });
      expect(disk()).to.include({ bridgeProtectGlobal: true, bridgeSafesMode: "whitelist" });
      await plugin.patchConfig([{ path: ["bridgeProtectGlobal"], value: false }, { path: ["bridgeSafesMode"], value: "blacklist" }]);
      expect(disk()).to.include({ bridgeProtectGlobal: false, bridgeSafesMode: "blacklist" });
    });
  });

  it("in show mode, the bridge turned off under a device asks", async () => {
    await withPlugin({ showMode: true, bridgeEnabled: true }, async ({ ctx, plugin, disk, writes }) => {
      let osc = 1;
      const gate = ctx.bridge.routingGate.bind(ctx.bridge);
      ctx.bridge.routingGate = () => ({ ...gate(), connected: () => ({ osc, native: 0 }) });
      const err = (await rejection(plugin.patchConfig([{ path: ["bridgeEnabled"], value: false }]))) as ConfigPatchError;
      expect(err).to.be.instanceOf(ConfigPatchError).and.include({ status: 403 });
      expect(err.details.reasons).to.deep.equal(["the bridge will be turned off: 1 connected OSC app will be disconnected"]);
      expect(writes()).to.equal(0);
      osc = 0;
      await plugin.patchConfig([{ path: ["bridgeEnabled"], value: false }]);
      expect(disk().bridgeEnabled).to.equal(false);
    });
  });

  // A value of the wrong type, or a preset's name, was refused before the rest was looked at: one save per error.
  const PRESET = { A: [{ range: [1, 8] as [number, number], device: "DL32" }] };
  it("every value refused in one 422, the ones refused before the schema with the schema's and the checks' beyond it", async () => {
    await withPlugin({ bridgeEnabled: true, boxPresets: { Keep: PRESET } }, async ({ plugin, disk, writes }) => {
      const refused = async (edits: Parameters<WingPlugin["patchConfig"]>[0]) => {
        const err = (await rejection(plugin.patchConfig(edits))) as ConfigPatchError;
        expect(err, JSON.stringify(edits)).to.be.instanceOf(ConfigPatchError).and.include({ status: 422 });
        return { fields: ((err.details as { errors: { field: string }[] }).errors ?? []).map(({ field }) => field), message: err.message };
      };
      const all = await refused([
        { path: ["host"], value: null },
        { path: ["bridgeName"], value: { on: true } },
        { path: ["boxMap"], value: { A: [{ range: [1, 8], device: "x".repeat(61) }] } },
        { path: ["boxPresets", " New "], value: PRESET },
        { path: ["boxPresets", "y".repeat(61)], value: PRESET },
        { path: ["boxPresets", "Bad"], value: 3 },
        { path: ["oscPort"], value: 70000 },
        { path: ["bridgeBindAddress"], value: "::1" },
      ]);
      expect(all.fields).to.deep.equal(["host", "bridgeName", "boxMap.A.0.device", "boxPresets.Bad", "boxPresets", "boxPresets", "oscPort", "bridgeBindAddress"]);
      expect(all.message).to.match(/host has no default.*bridgeName: a string.*may not start or end with whitespace.*at most 60 characters.*oscPort must be/s);
      expect(writes()).to.equal(0);
      expect((await refused([{ path: ["bridgeBindAddress"], value: "127.0.0. 1" }])).fields).to.deep.equal(["bridgeBindAddress"]);
      // Too many presets, with the rest.
      const many = Array.from({ length: 64 }, (_, i) => ({ path: ["boxPresets", `P${i}`], value: PRESET }));
      expect((await refused([...many, { path: ["oscPort"], value: 70000 }])).fields).to.deep.equal(["boxPresets", "oscPort"]);
      // Two boxes of one name, which the save itself used to refuse, after show mode's question.
      const twice = { A: [{ range: [1, 8] as [number, number], device: "DL16" }, { range: [9, 16] as [number, number], device: "DL16" }] };
      const boxes = await refused([{ path: ["boxMap"], value: twice }, { path: ["boxPresets", "New"], value: twice }, { path: ["oscPort"], value: 70000 }]);
      expect(boxes.fields).to.deep.equal(["boxMap", "boxPresets", "oscPort"]);
      expect(boxes.message).to.include('Preset "New": ').and.not.include("[object");
      // A path it does not edit is still a request it cannot read, whatever else is refused.
      expect(((await rejection(plugin.patchConfig([{ path: ["host"], value: null }, { path: ["nope"], value: 1 }]))) as ConfigPatchError).status).to.equal(400);
      // A conflict beside a value refused: the value first; alone, the conflict.
      const stale = { path: ["bridgeName"], value: "FOH", expect: "other" };
      expect((await refused([stale, { path: ["host"], value: null }])).fields).to.deep.equal(["host"]);
      expect(await rejection(plugin.patchConfig([stale]))).to.be.instanceOf(ConfigConflictError);
      expect(disk().boxPresets).to.deep.equal({ Keep: PRESET });
    });
  });

  // Review: a conflict was answered while a value the schema refuses, or an unsound box map, was sent with it.
  it("a conflict beside a value refused for itself: the value first, whichever check refuses it", async () => {
    await withPlugin({ bridgeName: "theirs", host: "10.0.0.1" }, async ({ plugin, writes }) => {
      const stale = { path: ["bridgeName"], value: "FOH", expect: "mine" };
      const twice = { A: [{ range: [1, 8] as [number, number], device: "DL16" }, { range: [9, 16] as [number, number], device: "DL16" }] };
      for (const [edit, field] of [
        [{ path: ["oscPort"], value: 70000 }, "oscPort"],
        [{ path: ["host"], value: "bad host!" }, "host"],
        [{ path: ["bridgeBindAddress"], value: "10.0. 0.5" }, "bridgeBindAddress"],
        [{ path: ["bridgeBindAddress"], value: "10.0. 0.5", expect: "10.0.0.7" }, "bridgeBindAddress"],
        [{ path: ["bridgeBindAddress"], value: "10.0.\u200b0.5" }, "bridgeBindAddress"],
        [{ path: ["bridgeBindAddress"], value: "10.0.0.5\u2060" }, "bridgeBindAddress"],
        [{ path: ["boxMap"], value: twice }, "boxMap"],
        [{ path: ["boxPresets", "constructor"], value: twice }, "boxPresets"],
      ] satisfies [object, string][]) {
        const err = (await rejection(plugin.patchConfig([stale, edit]))) as ConfigPatchError;
        expect(err, field).to.be.instanceOf(ConfigPatchError).and.include({ status: 422 });
        expect((err.details as { errors: { field: string }[] }).errors.map((e) => e.field)).to.deep.equal([field]);
      }
      // Refused beside the other settings only (a port the bridge would share): which are kept is asked first.
      expect(await rejection(plugin.patchConfig([stale, { path: ["host"], value: "10.0.0.3" }]))).to.be.instanceOf(ConfigConflictError);
      expect(await rejection(plugin.patchConfig([stale, { path: ["bridgeBindAddress"], value: " 10.0.0.5 " }]))).to.be.instanceOf(ConfigConflictError);
      // Nor is a host the schema makes a good one of: judged as typed, it lost the conflict, and the save overwrote "theirs".
      for (const host of [" 10.0.0.9 ", "10.0.0.9.", "[10.0.0.9]", "foh.local ", "\t10.0.0.9\n", "10.0.0.9\r\n", " ", "", " 10.0.0.1 "]) {
        const err = await rejection(plugin.patchConfig([stale, { path: ["host"], value: host }]));
        expect(err, JSON.stringify(host)).to.be.instanceOf(ConfigConflictError);
        expect((plugin.getConfig() as WingConfig).bridgeName).to.equal("theirs");
      }
      expect(await rejection(plugin.patchConfig([stale, { path: ["bridgeEnabled"], value: true }, { path: ["meterUdpPort"], value: (plugin.getConfig() as WingConfig).bridgeOscPort }]))).to.be.instanceOf(ConfigConflictError);
      expect(writes()).to.equal(0);
    });
  });

  it("what was expected is compared as it is stored, the spaces typed around it no part of it", async () => {
    await withPlugin({ bridgeBindAddress: "127.0.0.1", host: "10.0.0.1" }, async ({ plugin }) => {
      await plugin.patchConfig([
        { path: ["bridgeBindAddress"], value: "127.0.0.2", expect: " 127.0.0.1 " },
        { path: ["host"], value: "10.0.0.2", expect: "[10.0.0.1]" },
      ]);
      expect(plugin.getConfig()).to.include({ bridgeBindAddress: "127.0.0.2", host: "10.0.0.2" });
      const err = (await rejection(plugin.patchConfig([{ path: ["bridgeBindAddress"], value: "127.0.0.3", expect: " 127.0.0.1 " }]))) as ConfigConflictError;
      expect(err, "another one").to.be.instanceOf(ConfigConflictError);
      expect(err.conflicts).to.deep.equal([{ path: ["bridgeBindAddress"], expected: " 127.0.0.1 ", actual: "127.0.0.2" }]);
    });
  });

  // Review: asked to confirm in show mode, then refused once confirmed.
  it("the default console moved to a console B with no host: refused with the rest, before any question, confirmed or not", async () => {
    await withPlugin({ showMode: true, bridgeEnabled: true }, async ({ plugin, writes }) => {
      for (const opts of [{}, { confirm: true }]) {
        const alone = (await rejection(plugin.patchConfig([{ path: ["bridgeDefaultConsole"], value: "B" }], opts))) as ConfigPatchError;
        expect(alone.status).to.equal(422);
        const { errors } = alone.details as { errors: { field: string; message: string }[] };
        expect(errors.map(({ field }) => field)).to.deep.equal(["bridgeDefaultConsole"]);
        expect(errors[0]?.message).to.include("it has no host (sync.peerHost) yet");
        const two = (await rejection(plugin.patchConfig([{ path: ["bridgeDefaultConsole"], value: "B" }, { path: ["oscPort"], value: 70000 }], opts))) as ConfigPatchError;
        expect((two.details as { errors: { field: string }[] }).errors.map(({ field }) => field)).to.have.members(["bridgeDefaultConsole", "oscPort"]);
      }
      expect(writes()).to.equal(0);
    });
    await withPlugin({ showMode: true, bridgeEnabled: false, bridgeDefaultConsole: "B" }, async ({ plugin }) => {
      const err = (await rejection(plugin.patchConfig([{ path: ["bridgeEnabled"], value: true }]))) as ConfigPatchError;
      expect(err.status).to.equal(422);
      expect((err.details as { errors: { field: string }[] }).errors.map(({ field }) => field)).to.deep.equal(["bridgeEnabled"]);
    });
  });

  it("several refusals in one message: a full stop on the last one only", async () => {
    await withPlugin({}, async ({ plugin }) => {
      const err = (await rejection(plugin.patchConfig([{ path: ["host"], value: null }, { path: ["bridgeName"], value: { on: true } }]))) as ConfigPatchError;
      expect(err.message).to.equal("host: host has no default: give it a value; bridgeName: a string, a number, a boolean or null (back to the default) is expected.");
    });
  });

  // The Config tab's save had no number to send back: tablets connecting while its question was open were cut off unasked.
  it("in show mode, says how many devices it cuts off, and asks again when more are by the time it is confirmed", async () => {
    await withPlugin({ showMode: true, bridgeEnabled: true }, async ({ ctx, plugin, disk, writes }) => {
      let osc = 0;
      const gate = ctx.bridge.routingGate.bind(ctx.bridge);
      ctx.bridge.routingGate = () => ({ ...gate(), connected: () => ({ osc, native: 0 }) });
      const port = await freeUdpPort();
      const edits = [{ path: ["bridgeOscPort"], value: port }];
      const devices = async (opts?: Parameters<WingPlugin["patchConfig"]>[1]) => ((await rejection(plugin.patchConfig(edits, opts))) as ConfigPatchError).details.devices;
      expect(await devices()).to.equal(0);
      osc = 2;
      expect(await devices({ confirm: true, confirmedDevices: 0 })).to.equal(2);
      expect(writes()).to.equal(0);
      await plugin.patchConfig(edits, { confirm: true, confirmedDevices: 2 });
      expect(disk().bridgeOscPort).to.equal(port);
    });
  });

  // Review: show mode off, the Config tab moved the bridge's port under a tablet without a word: it had nothing to ask from.
  it("a dry run says what the edits cut off, show mode on or not, all of them together, or what the save refuses; nothing saved", async () => {
    for (const showMode of [false, true]) {
      await withPlugin({ showMode, bridgeEnabled: true }, async ({ ctx, plugin, writes }) => {
        const gate = ctx.bridge.routingGate.bind(ctx.bridge);
        ctx.bridge.routingGate = () => ({ ...gate(), connected: () => ({ osc: 2, native: 0 }) });
        const port = await freeUdpPort();
        const asks = await plugin.dryRunPatch([{ path: ["bridgeOscPort"], value: port }, { path: ["bridgeName"], value: "FOH" }]);
        expect([asks.showMode, asks.devices]).to.deep.equal([showMode, 2]);
        expect(asks.reasons[0]).to.match(/^the OSC bridge's port changed /);
        expect(asks.told).to.not.have.length(0);
        expect((await plugin.dryRunPatch([{ path: ["warmCacheOnConnect"], value: true }])).devices).to.equal(undefined);

        const refusal = async (edits: Parameters<WingPlugin["dryRunPatch"]>[0]) => {
          const err = (await rejection(plugin.dryRunPatch(edits))) as ConfigPatchError;
          expect(err).to.be.instanceOf(ConfigPatchError);
          return [err.status, (err.details as { errors?: { field: string }[] }).errors?.map(({ field }) => field)];
        };
        expect(await refusal([{ path: ["bridgeOscPort"], value: 70000 }])).to.deep.equal([422, ["bridgeOscPort"]]);
        expect((await rejection(plugin.dryRunPatch([{ path: ["bridgeOscPort"], value: port, expect: 1 }])))).to.be.instanceOf(ConfigConflictError);
        // Another program's: the save would leave the apps with nothing to come back to.
        const other = dgram.createSocket("udp4");
        await new Promise<void>((resolve) => other.bind(0, "0.0.0.0", resolve));
        try {
          expect(await refusal([{ path: ["bridgeOscPort"], value: other.address().port }])).to.deep.equal([422, ["bridgeOscPort"]]);
        } finally {
          await new Promise<void>((resolve) => other.close(() => resolve()));
        }
        expect(writes()).to.equal(0);
      });
    }
  });

  // Review: the yes went as a bare `confirm: true`, for whatever the change did by the time it applied.
  it("in show mode, a yes to what was told covers no more: sync turned on meanwhile is asked about", async () => {
    await withPlugin({ showMode: true, host: "127.0.0.1", bridgeEnabled: true, sync: { ...SYNC_ON, enabled: false } }, async ({ ctx, plugin, disk }) => {
      const edits = [{ path: ["host"], value: "127.0.0.3" }];
      const first = (await rejection(plugin.patchConfig(edits))) as ConfigPatchError;
      expect(first.details.reasons).to.deep.equal(["console A moved (127.0.0.1 -> 127.0.0.3) while devices are routed to it"]);
      await saveSyncConfig(ctx, SYNC_ON, { confirm: true });
      const told = first.details.told as { ask: string }[];
      const second = (await rejection(plugin.patchConfig(edits, { confirm: true, confirmedDevices: 0, confirmedAsks: told }))) as ConfigPatchError;
      expect(second).to.be.instanceOf(ConfigPatchError);
      expect(second.status).to.equal(403);
      expect(second.details.reasons).to.deep.equal(["console A host changed", ...(first.details.reasons as string[])]);
      // Why it asks again, then what this path says of any change it asks about, then what to send.
      expect(second.message)
        .to.match(/^This change does more than what was confirmed \(something confirmedAsks does not list, or to more connected devices\): it needs a new confirmation\. Show mode is on and this config change acts on a running show \(/)
        .and.match(/Confirm with the operator, then send it again with confirm: true\. No connected device is cut off: send confirmedDevices: 0 .* Send this answer's told as confirmedAsks with it\.$/);
      expect(second.details.code).to.equal("more_than_confirmed");
      expect(disk().host, "not saved").to.equal("127.0.0.1");
      await plugin.patchConfig(edits, { confirm: true, confirmedAsks: second.details.told as { ask: string }[] });
      expect(disk().host).to.equal("127.0.0.3");
    });
  });

  // Reported as console A moving under its devices, which all use its native port.
  it("in show mode, console A's OSC port asks nothing while the bridge serves native apps only", async () => {
    await withPlugin({ showMode: true, warmCacheOnConnect: false, host: "127.0.0.1", bridgeEnabled: true, bridgeOsc: false, bridgeNative: true, bridgeDiscovery: false, bridgeNativePort: await freeNativePort() }, async ({ plugin, disk }) => {
      await plugin.patchConfig([{ path: ["oscPort"], value: 2224 }]);
      expect(disk().oscPort).to.equal(2224);
      // The OSC bridge never ran: nothing of it to compare with. Its host moves every tablet.
      const err = (await rejection(plugin.patchConfig([{ path: ["host"], value: "127.0.0.3" }]))) as ConfigPatchError;
      expect(err.details.reasons).to.deep.equal(["console A moved (127.0.0.1 -> 127.0.0.3) while devices are routed to it"]);
    });
  });

  it("the whole-config PUT: a body that is no object (an array, a string, null) is malformed, 400 not 422", async () => {
    await withPlugin({}, async ({ plugin, writes }) => {
      for (const body of [[], ["host"], "host=10.0.0.2", null, 3]) {
        const err = await rejection(plugin.setConfig(body));
        expect(err, JSON.stringify(body)).to.be.instanceOf(WingRequestError);
        expect(plugin.configRefusal(err)?.status, JSON.stringify(body)).to.equal(400);
      }
      expect(writes()).to.equal(0);
    });
  });

  it("says why it refused, as a status the client can act on: 400, 422, 503, 500", async () => {
    await withPlugin({}, async ({ plugin }) => {
      const status = async (edits: Parameters<WingPlugin["patchConfig"]>[0]) => {
        const err = await rejection(plugin.patchConfig(edits));
        expect(err, JSON.stringify(edits)).to.be.instanceOf(ConfigPatchError);
        return [(err as ConfigPatchError).status, (err as Error).message] as const;
      };
      // A validation failure: 422, its issues spelled out (not a ZodError's JSON).
      const [invalid, said] = await status([{ path: ["oscMirrorPort"], value: 1.5 }]);
      expect(invalid).to.equal(422);
      expect(said).to.match(/^oscMirrorPort: /).and.not.match(/[[{]\s*"/);
      // host has no default: null is refused, by name.
      const [noDefault, hostSaid] = await status([{ path: ["host"], value: null }]);
      expect(noDefault).to.equal(422);
      expect(hostSaid).to.match(/host has no default/);
      // A path the route does not edit is a request it cannot read (400), not a value refused.
      expect((await status([{ path: ["nope"], value: 1 }]))[0]).to.equal(400);
      expect((await status([{ path: ["sync", "enabled"], value: true }]))[0]).to.equal(400);
    });
    // The config could not be written: 500.
    await withPlugin({}, async ({ plugin }) => {
      (plugin as unknown as { configStore: { set: () => Promise<void> } }).configStore.set = () => Promise.reject(new Error("EACCES: permission denied"));
      const err = await rejection(plugin.patchConfig([{ path: ["bridgeName"], value: "FOH" }]));
      expect((err as ConfigPatchError).status).to.equal(500);
      // The one wording every route gives a 500, the error itself in the log.
      expect((err as Error).message).to.equal(INTERNAL_ERROR_MESSAGE);
    });
  });

  it("answers 503 once the plugin is stopping", async () => {
    let stopped: WingPlugin | null = null;
    await withPlugin({}, async ({ plugin }) => {
      stopped = plugin;
    });
    const err = await rejection((stopped as unknown as WingPlugin).patchConfig([{ path: ["bridgeName"], value: "FOH" }]));
    expect((err as ConfigPatchError).status).to.equal(503);
    expect(((await rejection((stopped as unknown as WingPlugin).dryRunPatch([{ path: ["bridgeName"], value: "FOH" }]))) as ConfigPatchError).status).to.equal(503);
  });
});
