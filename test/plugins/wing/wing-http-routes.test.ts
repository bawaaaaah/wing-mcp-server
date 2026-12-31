// The dashboard's REST routes (http-routes/), end to end: a real express router over a real
// WingOscClient talking to the loopback mock console. Until these existed the whole file — every
// route the dashboard drives the desk through — had no test at all.

import { expect } from "chai";
import express from "express";
import fs from "node:fs";
import type { Server } from "node:http";
import { connect } from "node:net";
import os from "node:os";
import path from "node:path";
import { EventBus } from "../../../src/core/event-bus.js";
import { registerWingHttpRoutes } from "../../../src/plugins/wing/http-routes/index.js";
import { BridgeProfileSchema, bridgeConfigDefaults, syncTurnedOff, WingSyncConfigSchema, type WingConfig } from "../../../src/plugins/wing/wing-config.js";
import type { WingMeterClient } from "../../../src/plugins/wing/wing-meter-client.js";
import { WingMicCalibrationStore } from "../../../src/plugins/wing/wing-mic-calibration-store.js";
import { AUX_COUNT, BUS_COUNT, CHANNEL_COUNT, DCA_COUNT, MAIN_COUNT, MATRIX_COUNT, MUTEGROUP_COUNT } from "../../../src/plugins/wing/wing-node-paths.js";
import { WingOscClient } from "../../../src/plugins/wing/wing-osc-client.js";
import { WingOscMirror } from "../../../src/plugins/wing/wing-osc-mirror.js";
import { WingBridge } from "../../../src/plugins/wing/wing-bridge.js";
import type { WingPluginContext } from "../../../src/plugins/wing/wing-plugin.js";
import { WingPresetStore } from "../../../src/plugins/wing/wing-preset-store.js";
import { ROUTE_READ_CONCURRENCY } from "../../../src/plugins/wing/wing-read-budget.js";
import { WingStateCache } from "../../../src/plugins/wing/wing-state-cache.js";
import { WingWriteJournal } from "../../../src/plugins/wing/wing-write-journal.js";
import { WingSyncEngine } from "../../../src/plugins/wing/wing-sync.js";
import { WingMockServer } from "./wing-mock-server.js";

function baseConfig(): WingConfig {
  return {
    host: "127.0.0.1",
    oscPort: 2223,
    discoveryPort: 2222,
    meterTcpPort: 2222,
    meterUdpPort: 14135,
    warmCacheOnConnect: false,
    oscMirrorEnabled: false,
    oscMirrorHost: "",
    oscMirrorPort: 0,
    showMode: false,
    boxMap: {},
    ...bridgeConfigDefaults(),
  };
}

describe("WING REST routes", () => {
  let mock: WingMockServer;
  let oscClient: WingOscClient;
  let httpServer: Server;
  let base: string;
  let tmp: string;
  let currentConfig: () => WingConfig;
  let patchConfig: (change: Partial<WingConfig>) => void;

  beforeEach(async () => {
    mock = new WingMockServer();
    const { oscPort } = await mock.start();
    for (let n = 1; n <= CHANNEL_COUNT; n++) {
      mock.setParam(`/ch/${n}/name`, `Ch ${n}`);
      mock.setParam(`/ch/${n}/fdr`, -10);
      mock.setParam(`/ch/${n}/mute`, 0);
    }
    oscClient = new WingOscClient({ host: "127.0.0.1", port: oscPort, requestTimeoutMs: 500 });
    await oscClient.connect();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wing-http-routes-"));
    let config = baseConfig();
    currentConfig = () => config;
    patchConfig = (change) => {
      config = { ...config, ...change };
    };
    const ctx: WingPluginContext = {
      client: oscClient,
      meterClient: {} as WingMeterClient,
      cache: new WingStateCache(),
      eventBus: new EventBus(),
      getConfig: () => config,
      updateConfig: async (patch) => (config = { ...config, ...(typeof patch === "function" ? patch(config) : patch) }),
      turnSyncOff: async () => (config = { ...config, sync: syncTurnedOff(config) }),
      journal: new WingWriteJournal(),
      buildOverviewSnapshot: async () => ({}),
      getLastRta: () => null,
      presetStore: new WingPresetStore({ dir: path.join(tmp, "presets") }),
      micCalibrationStore: new WingMicCalibrationStore({ dir: path.join(tmp, "mics") }),
      oscMirror: new WingOscMirror(),
      bridge: new WingBridge(new WingStateCache()),
      httpListen: null,
      parseConfigChange: (next: unknown) => next as WingConfig,
      sync: new WingSyncEngine(),
    };
    const app = express();
    const router = express.Router();
    registerWingHttpRoutes(router, ctx);
    app.use(router);
    httpServer = await new Promise<Server>((resolve) => {
      const server = app.listen(0, "127.0.0.1", () => resolve(server));
    });
    const address = httpServer.address();
    base = "http://127.0.0.1:" + (typeof address === "object" && address ? address.port : 0);
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await oscClient.close();
    await mock.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  describe("GET /mixer-state", () => {
    it("loads every strip without ever holding more than a few reads in the OSC queue", async () => {
      let inFlight = 0;
      let maxInFlight = 0;
      const dump = oscClient.dump.bind(oscClient);
      oscClient.dump = async (p: string) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          return await dump(p);
        } finally {
          inFlight -= 1;
        }
      };

      const res = await fetch(base + "/mixer-state");
      expect(res.status).to.equal(200);
      const body = (await res.json()) as Record<string, { index: number; name?: string }[]>;
      expect(body.channels).to.have.lengthOf(CHANNEL_COUNT);
      expect(body.channels[2]).to.include({ index: 3, name: "Ch 3" });
      expect(body.auxes).to.have.lengthOf(AUX_COUNT);
      expect(body.buses).to.have.lengthOf(BUS_COUNT);
      expect(body.mains).to.have.lengthOf(MAIN_COUNT);
      expect(body.matrices).to.have.lengthOf(MATRIX_COUNT);
      expect(body.dcas).to.have.lengthOf(DCA_COUNT);
      expect(body.mutegroups).to.have.lengthOf(MUTEGROUP_COUNT);
      expect(maxInFlight).to.be.at.most(ROUTE_READ_CONCURRENCY);
    });

    it("shows a linked strip's source name, colour and icon, and where every strip is patched from", async () => {
      // Channel 12 follows AES50 A 12: the console shows the source's identity on the `$` shadows,
      // while the strip's own leaves (all a dump returns) keep a name nobody sees.
      mock.setParam("/ch/12/name", "old own name");
      mock.setParam("/ch/12/col", 1);
      mock.setParam("/ch/12/clink", 1);
      mock.setParam("/ch/12/in/conn/grp", "A");
      mock.setParam("/ch/12/in/conn/in", 12);
      mock.setParam("/ch/12/$name", "Bass Amp");
      mock.setParam("/ch/12/$col", 3);
      mock.setParam("/ch/12/$icon", 501);
      mock.setParam("/ch/13/clink", 0);
      mock.setParam("/ch/13/in/conn/grp", "OFF");
      mock.setParam("/ch/13/in/conn/in", 1);

      const res = await fetch(base + "/mixer-state");
      const body = (await res.json()) as { channels: Record<string, unknown>[] };
      expect(body.channels[11]).to.deep.include({ index: 12, name: "Bass Amp", col: 3, icon: 501, srcAuto: true, source: { group: "A", index: 12 } });
      expect(body.channels[12]).to.deep.include({ index: 13, name: "Ch 13", srcAuto: false, source: null });
    });

    it("leaves room in the queue for a request made during the load (a tool call, a heartbeat)", async () => {
      const load = fetch(base + "/mixer-state");
      // Let the route enqueue its first reads, then ask for something else.
      await new Promise((resolve) => setTimeout(resolve, 5));
      const concurrent = await oscClient.get("/ch/1/fdr");
      expect(concurrent.kind).to.equal("leaf");
      expect((await load).status).to.equal(200);
    });
  });

  async function post(route: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
    const res = await fetch(base + route, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }

  describe("GET /group-members", () => {
    it("inverts every strip's #D/#M tags into each group's member list", async () => {
      // Every strip has a tags field on the console; the mock only answers those it was given.
      const counts: [string, number][] = [["ch", CHANNEL_COUNT], ["aux", AUX_COUNT], ["bus", BUS_COUNT], ["main", MAIN_COUNT], ["mtx", MATRIX_COUNT]];
      for (const [prefix, count] of counts) {
        for (let n = 1; n <= count; n++) {
          mock.setParam(`/${prefix}/${n}/tags`, "");
        }
      }
      mock.setParam("/ch/1/tags", "#D1,#M2");
      mock.setParam("/ch/3/tags", "vocal,#D1");
      mock.setParam("/aux/2/tags", "#M2");
      mock.setParam("/bus/4/tags", "#D7");

      const res = await fetch(base + "/group-members");
      expect(res.status).to.equal(200);
      const body = (await res.json()) as { dca: Record<string, unknown[]>; mutegroups: Record<string, unknown[]> };
      expect(body.dca["1"]).to.deep.equal([
        { type: "channel", index: 1 },
        { type: "channel", index: 3 },
      ]);
      expect(body.dca["7"]).to.deep.equal([{ type: "bus", index: 4 }]);
      expect(body.mutegroups["2"]).to.deep.equal([
        { type: "channel", index: 1 },
        { type: "aux", index: 2 },
      ]);
      expect(body.dca).to.not.have.property("2");
    });
  });

  describe("GET /solo-states", () => {
    it("lists the soloed strips of each type", async () => {
      const counts: [string, number][] = [["ch", CHANNEL_COUNT], ["aux", AUX_COUNT], ["bus", BUS_COUNT], ["main", MAIN_COUNT], ["mtx", MATRIX_COUNT], ["dca", DCA_COUNT]];
      for (const [prefix, count] of counts) {
        for (let n = 1; n <= count; n++) {
          mock.setParam(`/${prefix}/${n}/$solo`, 0);
        }
      }
      mock.setParam("/ch/5/$solo", 1);
      mock.setParam("/ch/12/$solo", 1);
      mock.setParam("/bus/3/$solo", 1);

      const res = await fetch(base + "/solo-states");
      expect(res.status).to.equal(200);
      expect(await res.json()).to.deep.equal({ channel: [5, 12], aux: [], bus: [3], main: [], matrix: [], dca: [] });
    });
  });

  describe("POST /set and /bulk-set", () => {
    it("writes a validated value and reports the console's ack", async () => {
      const res = await post("/set", { path: "/ch/1/fdr", value: -6 });
      expect(res.status).to.equal(200);
      expect(res.body).to.include({ ok: true, status: "OK" });
      expect(mock.getParam("/ch/1/fdr")).to.equal(-6);
    });

    it("refuses a malformed request before touching the console", async () => {
      expect((await post("/set", { path: "ch/1/fdr", value: 1 })).status).to.equal(400);
      expect((await post("/set", { path: "/ch/1/fdr", value: { nested: true } })).status).to.equal(400);
      expect((await post("/bulk-set", { baseNode: "/ch/1", assignments: [1, 2] })).status).to.equal(400);
    });

    it("refuses a value far outside the parameter's range", async () => {
      const res = await post("/set", { path: "/ch/1/fdr", value: 500 });
      expect(res.status).to.equal(422);
      expect(mock.getParam("/ch/1/fdr")).to.equal(-10);
    });

    it("refuses a key that would smuggle a second assignment into the bulk-set string", async () => {
      const res = await post("/bulk-set", { baseNode: "/ch/1", assignments: { "mute=1,x.name": "a" } });
      expect(res.status).to.equal(422);
      expect(mock.getParam("/ch/1/mute")).to.equal(0);
    });
  });

  describe("POST /fade", () => {
    it("refuses what the wing_fade tool's schema refuses: a missing field, a non-fader path, a target above +10 dB", async () => {
      expect((await post("/fade", { path: "/ch/1/fdr" })).status).to.equal(400);
      expect((await post("/fade", { path: "/ch/1/pan", durationMs: 200, direction: "out" })).status).to.equal(400);
      expect((await post("/fade", { path: "/ch/1/fdr", durationMs: 200, direction: "in", to: 20 })).status).to.equal(400);
      expect((await post("/fade", { path: "/ch/1/fdr", durationMs: 200, direction: "in", easing: "wobble" })).status).to.equal(400);
    });

    it("still answers 422 for what only the live value can tell: a relative target that lands above +10 dB", async () => {
      const res = await post("/fade", { path: "/ch/1/fdr", durationMs: 200, direction: "in", deltaDb: 25 });
      expect(res.status).to.equal(422);
      expect(mock.getParam("/ch/1/fdr")).to.equal(-10);
    });

    it("starts a fade and lands on the target", async () => {
      const res = await post("/fade", { path: "/ch/1/fdr", durationMs: 200, direction: "in", to: 0 });
      expect(res.status).to.equal(200);
      expect(res.body).to.include({ status: "started", from: -10, to: 0 });
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(mock.getParam("/ch/1/fdr")).to.equal(0);
    });
  });

  describe("automation bodies (validated with the MCP tools' own schemas)", () => {
    it("refuses values the tools refuse, naming the field, instead of silently dropping them", async () => {
      const cases: [string, Record<string, unknown>, string][] = [
        ["/channels/1/dyn/auto-compress", { targetReductionDb: 5 }, "targetReductionDb"],
        ["/channels/1/dyn/auto-compress", { maxIterations: 40 }, "maxIterations"],
        ["/channels/1/dyn/auto-compress", { targetMode: "rms" }, "targetMode"],
        ["/strips/bus/1/dyn/auto-compress", { sampleMs: "3000" }, "sampleMs"],
        ["/channels/1/gate/auto-gate", { marginDb: 60 }, "marginDb"],
        ["/aux/1/dyn/auto-gate", { sampleMs: 100 }, "sampleMs"],
        ["/channels/1/autogain", { mode: "preamp" }, "mode"],
        ["/io/in/LCL/1/autogain", { meterType: "channel" }, "meterIndex"],
        ["/io/in/LCL/1/autogain", { meterType: "bus", meterIndex: 1 }, "meterType"],
        ["/io/in/LCL/1/autogain", { meterType: "aux", meterIndex: AUX_COUNT + 1 }, "meterIndex"],
        ["/auto-eq-balance", { zones: [] }, "micChannel"],
        ["/auto-eq-balance", { micChannel: 1, zones: [{ type: "matrix", index: 1, fromHz: 20, toHz: 20000, lowCut: { hz: 100, slope: "LR96" } }] }, "zones.0.lowCut.slope"],
      ];
      for (const [route, body, field] of cases) {
        const res = await post(route, body);
        expect(res.status, `${route} ${JSON.stringify(body)}`).to.equal(400);
        expect(String(res.body.error), route).to.include(field);
      }
    });

    it("lets a valid body (or none at all) through to the engine", async () => {
      // The fake meter client makes the run itself fail — but past validation, not with a 400.
      const res = await fetch(base + "/channels/1/autogain", { method: "POST" });
      expect(res.status).to.not.equal(400);
      expect((await post("/channels/1/autogain", { mode: "trim", targetDb: -20 })).status).to.not.equal(400);
    });
  });

  describe("write bodies (validated with the MCP tools' own shapes)", () => {
    it("refuses a string where the source tool takes a boolean — \"false\" must not switch 48V on", async () => {
      mock.setParam("/io/in/LCL/1/vph", 0);
      mock.setParam("/io/in/LCL/1/g", 10);
      const res = await post("/io/in/LCL/1/props", { phantom48v: "false" });
      expect(res.status).to.equal(400);
      expect(String(res.body.error)).to.include("phantom48v");
      expect((await post("/io/in/LCL/1/props", { gain: "60" })).status).to.equal(400);
      expect((await post("/io/in/LCL/1/props", { col: 19 })).status).to.equal(400);
      expect(mock.getParam("/io/in/LCL/1/vph")).to.equal(0);
      expect(mock.getParam("/io/in/LCL/1/g")).to.equal(10);
    });

    it("still writes a well-typed source change", async () => {
      mock.setParam("/io/in/LCL/1/vph", 0);
      const res = await post("/io/in/LCL/1/props", { phantom48v: true });
      expect(res.status).to.equal(200);
      expect(mock.getParam("/io/in/LCL/1/vph")).to.equal(1);
    });

    it("refuses mistyped fields on the scribble, insert, delay, solo, USB and OSC-mirror routes", async () => {
      const cases: [string, Record<string, unknown>, string][] = [
        ["/channels/1/scribble", { led: "1" }, "led"],
        ["/channels/1/scribble", { icon: 1000 }, "icon"],
        ["/channels/1/insert/pre", { on: "true" }, "on"],
        ["/channels/1/insert/post", { w: 20 }, "w"],
        ["/channels/1/insert/pre", { fx: "FX99" }, "fx"],
        ["/channels/1/delay", { mode: "XX" }, "mode"],
        ["/channels/1/delay", { value: "5" }, "value"],
        ["/channels/1/solo", { solo: "false" }, "solo"],
        ["/media/play", { action: "EJECT" }, "action"],
        ["/media/play", { action: "PLAYFILE", index: 0 }, "index"],
        ["/media/rec", {}, "action"],
        ["/osc-mirror", { port: 70000 }, "port"],
      ];
      for (const [route, body, field] of cases) {
        const res = await post(route, body);
        expect(res.status, `${route} ${JSON.stringify(body)}`).to.equal(400);
        expect(String(res.body.error), route).to.include(field);
      }
    });

    it("answers a POST with no JSON body with a 4xx, not a 500", async () => {
      for (const route of ["/set", "/bulk-set", "/fade/cancel", "/channels/1/proc", "/io/altsw", "/channels/1/scribble", "/media/repeat"]) {
        const res = await fetch(base + route, { method: "POST" });
        expect(res.status, route).to.be.within(400, 499);
      }
    });

    it("refuses a bulk-set key that is not a node name before validating its value", async () => {
      const res = await post("/bulk-set", { baseNode: "/ch/1", assignments: { "../2/mute": 1 } });
      expect(res.status).to.equal(422);
      expect(String(res.body.error)).to.include("not a node key");
    });
  });

  describe("index validation", () => {
    it("answers 400 for an out-of-range strip index instead of querying the console", async () => {
      for (const route of ["/channels/0/sends", "/channels/41/sends", "/aux/9/sends", "/bus/17/sends", "/main/5/sends"]) {
        const res = await fetch(base + route);
        expect(res.status, route).to.equal(400);
      }
    });
  });

  describe("OSC mirror", () => {
    it("reports its status, and refuses to enable without a target", async () => {
      const status = await fetch(base + "/osc-mirror");
      expect(status.status).to.equal(200);
      const res = await post("/osc-mirror", { enabled: true });
      expect(res.status).to.equal(422);
    });

    it("saves an accepted change into the plugin config", async () => {
      const res = await post("/osc-mirror", { enabled: true, host: "10.0.0.9", port: 9100 });
      expect(res.status).to.equal(200);
      expect(currentConfig()).to.deep.include({ oscMirrorEnabled: true, oscMirrorHost: "10.0.0.9", oscMirrorPort: 9100 });
      await post("/osc-mirror", { enabled: false });
    });
  });

  describe("bridge", () => {
    async function send(method: "PUT" | "POST", route: string, body: unknown) {
      const res = await fetch(base + route, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    }

    it("reports its status", async () => {
      const res = await fetch(base + "/bridge");
      expect(res.status).to.equal(200);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body).to.include.keys("enabled", "osc", "safes", "clients", "recentBlocks");
    });

    it("saves configuration and safes through the plugin config", async () => {
      expect((await post("/bridge", { enabled: true, oscPort: 3223, protectGlobal: false })).status).to.equal(200);
      expect(currentConfig()).to.include({ bridgeEnabled: true, bridgeOscPort: 3223, bridgeProtectGlobal: false });

      expect((await send("PUT", "/bridge/safes", { ch: [3, 1, 3], bus: [16] })).status).to.equal(200);
      expect(currentConfig().bridgeSafes).to.deep.include({ ch: [1, 3], bus: [16], dca: [] });
      // POST adds by default; PUT replaces, clearing kinds left out.
      expect((await post("/bridge/safes", { dca: [2] })).status).to.equal(200);
      expect(currentConfig().bridgeSafes).to.deep.include({ ch: [1, 3], bus: [16], dca: [2] });
      expect((await post("/bridge/safes", { mode: "remove", ch: [1] })).status).to.equal(200);
      expect(currentConfig().bridgeSafes.ch).to.deep.equal([3]);
      expect((await send("PUT", "/bridge/safes", { mtx: [1] })).status).to.equal(200);
      expect(currentConfig().bridgeSafes).to.deep.include({ ch: [], bus: [], dca: [], mtx: [1] });
    });

    it("refuses out-of-range indexes and an empty configure", async () => {
      expect((await send("PUT", "/bridge/safes", { ch: [41] })).status).to.equal(400);
      expect((await send("PUT", "/bridge/safes", { mode: "toggle" })).status).to.equal(400);
      expect((await post("/bridge", { oscPort: 70000 })).status).to.equal(400);
      expect((await post("/bridge", {})).status).to.equal(422);
    });

    it("routes a profile to console B: needs the sync peer host while on, and confirm in show mode", async () => {
      const mon = { id: "mon", name: "Monitors", match: { ip: "10.0.0.7" }, mode: "safes", console: "B" };
      patchConfig({ bridgeEnabled: true });
      const refused = await send("PUT", "/bridge/profiles", { profiles: [mon] });
      expect(refused.status).to.equal(422);
      expect(String(refused.body.error)).to.match(/peerHost/);
      expect(currentConfig().bridgeProfiles).to.deep.equal([]);

      // While the bridge is off it may be saved (as sync saves an empty peer while off).
      patchConfig({ bridgeEnabled: false });
      expect((await send("PUT", "/bridge/profiles", { profiles: [mon] })).status).to.equal(200);
      expect(currentConfig().bridgeProfiles[0]).to.deep.include({ id: "mon", console: "B" });
      // ...but turning the bridge on with it is refused until B has a host.
      expect((await post("/bridge", { enabled: true })).status).to.equal(422);

      patchConfig({ bridgeEnabled: true, showMode: true, sync: { ...WingSyncConfigSchema.parse({}), peerHost: "10.0.0.2" } });
      const gated = await post("/bridge/profiles", { ...mon, console: "A" });
      expect(gated.status).to.equal(403);
      expect(gated.body.reasons).to.deep.equal(['profile "Monitors" console B -> A']);
      expect((await post("/bridge/profiles", { ...mon, console: "A", confirm: true })).status).to.equal(200);
      expect(currentConfig().bridgeProfiles[0]).to.deep.include({ console: "A" });
      expect((await post("/bridge", { defaultConsole: "B" })).status).to.equal(403);
      expect((await post("/bridge", { defaultConsole: "B", confirm: true })).status).to.equal(200);
      expect(currentConfig().bridgeDefaultConsole).to.equal("B");
      // Removing a profile whose devices then change console is gated too.
      expect((await fetch(base + "/bridge/profiles/mon", { method: "DELETE" })).status).to.equal(403);
      expect((await fetch(base + "/bridge/profiles/mon?confirm=1", { method: "DELETE" })).status).to.equal(200);
      // Gone already: said, and nothing saved (it answered 200, the bridge's listeners started again).
      const before = currentConfig();
      const gone = await fetch(base + "/bridge/profiles/mon?confirm=1", { method: "DELETE" });
      expect(gone.status).to.equal(404);
      expect(await gone.json()).to.deep.equal({ error: 'No device profile with the id "mon" exists.' });
      const listed = await fetch(base + "/bridge/profiles", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mode: "remove", ids: ["mon"], confirm: true }) });
      expect(listed.status, "PUT with mode remove: the same").to.equal(404);
      expect(await listed.json()).to.deep.equal({ error: 'No device profile with the id "mon" exists.' });
      expect(currentConfig(), "the same config, not saved again").to.equal(before);

      const status = (await (await fetch(base + "/bridge")).json()) as Record<string, unknown>;
      expect(status).to.include.keys("defaultConsole", "consoles");
    });
  });

  describe("dryRun: what a change does, asked of the server before anything is saved", () => {
    const SYNC = { ...WingSyncConfigSchema.parse({ scopes: ["fader"], strips: [{ kind: "ch", a: 1 }] }), enabled: true, peerHost: "10.0.0.2" };
    const mon = { id: "mon", name: "Monitors", match: { ip: "10.0.0.7" }, mode: "safes", console: "A" };
    async function put(body: unknown) {
      const res = await fetch(base + "/sync/config", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    }

    /** An answer's `asks`, each `told` without the digest that ends it. */
    const asksOf = ({ asks }: Record<string, unknown>): object => {
      const { told, ...rest } = asks as { told: { ask: string }[] };
      return { ...rest, told: told.map(({ ask, ...more }) => (expect(more).to.deep.equal({}), ask.replace(/ [0-9a-f]{16}$/, ""))) };
    };

    for (const showMode of [true, false]) {
      it(`show mode ${showMode ? "on" : "off"}: its reasons all the same, nothing saved`, async () => {
        patchConfig({ showMode, bridgeEnabled: true, bridgeDefaultConsole: "B", sync: SYNC, bridgeProfiles: [BridgeProfileSchema.parse(mon)] });
        const before = currentConfig();
        const profile = await post("/bridge/profiles", { ...mon, console: "B", confirm: true, dryRun: true });
        expect(profile.status).to.equal(200);
        expect(asksOf(profile.body)).to.deep.equal({ showMode, devices: 0, reasons: ['profile "Monitors" console A -> B'], told: ['profile "Monitors" console A -> B'] });
        const bridge = await post("/bridge", { defaultConsole: "A", dryRun: true });
        expect(asksOf(bridge.body)).to.deep.equal({ showMode, devices: 0, reasons: ["default console B -> A"], told: ["default console B -> A"] });
        const moved = await put({ ...SYNC, peerHost: "10.0.0.3", confirm: true, dryRun: true });
        expect(moved.status).to.equal(200);
        const reasons = ["peer changed (10.0.0.2:2223 -> 10.0.0.3:2223)", "console B moved (10.0.0.2 -> 10.0.0.3) while devices are routed to it"];
        expect({ ...moved.body, asks: asksOf(moved.body) }).to.deep.equal({ config: SYNC, asks: { showMode, devices: 0, reasons, told: reasons } });
        expect((await put({ ...SYNC, peerHost: "10.0.0.2", dryRun: true })).body.asks).to.deep.equal({ showMode, reasons: [], told: [] });
        // The OFF too is only looked at.
        for (const off of [{ enabled: false }, { ...SYNC, enabled: false }]) {
          expect((await put({ ...off, dryRun: true })).body).to.deep.equal({ config: SYNC, asks: { showMode, reasons: [], told: [] } });
        }
        expect(currentConfig(), "never saved").to.equal(before);
      });
    }

    // Review: read as "not a dry run", the change the client asked to look at was saved.
    it("a dryRun that is no boolean is refused (400), nothing saved, on every route that takes one", async () => {
      patchConfig({ showMode: false, bridgeEnabled: true, sync: SYNC, bridgeProfiles: [BridgeProfileSchema.parse(mon)] });
      const before = currentConfig();
      const send = async (method: string, route: string, body?: unknown) =>
        (await fetch(base + route, { method, headers: { "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })).status;
      for (const dryRun of ["true", 1, null, "", {}]) {
        for (const [method, route, change] of [
          ["POST", "/bridge/profiles", { ...mon, console: "B" }],
          ["PUT", "/bridge/profiles", { profiles: [] }],
          ["PUT", "/bridge/safes", { ch: [1] }],
          ["POST", "/bridge/safes", { ch: [1] }],
          ["POST", "/bridge", { name: "FOH" }],
          ["PUT", "/sync/config", { ...SYNC, peerHost: "10.0.0.3" }],
          ["PUT", "/sync/config", { enabled: false }],
        ] as const) {
          expect(await send(method, route, { ...change, dryRun }), `${method} ${route} ${JSON.stringify(dryRun)}`).to.equal(400);
        }
      }
      expect(await send("DELETE", "/bridge/profiles/mon?dryRun=true"), "not taken there").to.equal(400);
      expect(await send("DELETE", "/bridge/profiles/mon", { dryRun: true }), "nor in a body").to.equal(400);
      // A boolean is: the list and the safe strips looked at as one profile is.
      for (const [method, route, change] of [["PUT", "/bridge/profiles", { profiles: [] }], ["PUT", "/bridge/profiles", { mode: "remove", ids: ["mon"] }], ["PUT", "/bridge/safes", { ch: [1] }]] as const) {
        const res = await fetch(base + route, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...change, dryRun: true }) });
        expect(res.status).to.equal(200);
        expect((await res.json()) as object).to.have.property("asks");
      }
      expect(currentConfig(), "never saved").to.equal(before);
    });

    // Review: in the query, or misspelled, it was not read at all, and the change was saved.
    it("a dryRun in the query, or misspelled, is refused (400), nothing saved, on every route", async () => {
      patchConfig({ showMode: false, bridgeEnabled: true, sync: SYNC, bridgeProfiles: [BridgeProfileSchema.parse(mon)] });
      const before = currentConfig();
      const routes = [
        ["POST", "/bridge/profiles", { ...mon, console: "B" }],
        ["PUT", "/bridge/profiles", { profiles: [] }],
        ["DELETE", "/bridge/profiles/mon", {}],
        ["PUT", "/bridge/safes", { ch: [1] }],
        ["POST", "/bridge/safes", { ch: [1] }],
        ["POST", "/bridge", { name: "FOH" }],
        ["PUT", "/sync/config", { ...SYNC, peerHost: "10.0.0.3" }],
        ["PUT", "/sync/config", { ...SYNC, enabled: false, confirm: true }],
        ["POST", "/sync/now", {}],
        ["POST", "/set", { path: "/ch/1/fdr", value: 0 }],
      ] as const;
      const send = async (method: string, route: string, body: unknown) => {
        const res = await fetch(base + route, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
        return { status: res.status, error: ((await res.json()) as { error?: string }).error };
      };
      for (const [method, route, body] of routes) {
        for (const query of ["?dryRun=true", "?dryRun=1", "?dryRun", "?dryrun=true", "?dry_run=1", "?dry-run", "?dryRun[]=1", "?dryRun[0]=1", "?dryRun%20=1", "?a[dryRun]=1", "?[dryRun]=1", "?[0]dryRun=1"]) {
          expect(await send(method, route + query, body), `${method} ${route}${query}`).to.deep.include({ status: 400 });
        }
        const misspelled = await send(method, route, { ...body, dryrun: true });
        expect(misspelled.status, `${method} ${route} dryrun`).to.equal(400);
        expect(misspelled.error).to.match(/dryrun|DELETE takes confirm alone/);
      }
      expect(currentConfig(), "never saved").to.equal(before);
      // Never in an OFF's way: a setting this server does not know, from another version's page.
      expect((await put({ ...SYNC, enabled: false, later: 1, confirm: true })).body.config).to.deep.include({ enabled: false });
      expect((await put({ enabled: false, later: 1 })).status, "the plain OFF").to.equal(200);
      for (const key of ["dry_run", "_dryRun", "isDryRun", "x-dry-run", "opts[dryRun]", "[dryRun]", "[0]dryRun", "\uff44\uff52\uff59\uff32\uff55\uff4e"]) {
        expect((await put({ enabled: false, [key]: true })).status, key).to.equal(400);
        expect((await put({ ...SYNC, enabled: false, confirm: true, [key]: true })).status, key).to.equal(400);
      }
      for (const key of ["drywall", "laundryRunner"]) {
        expect((await put({ enabled: false, [key]: 1 })).status, `${key}: not a dry run`).to.equal(200);
      }
      // The whole settings without confirm are an edit: what it does not know is said, as of any other.
      expect(await send("PUT", "/sync/config", { ...SYNC, enabled: false, dirction: "both" })).to.deep.include({ status: 400 });
      expect((await fetch(`${base}/bridge?dryRun=true`)).status, "a read changes nothing").to.equal(200);
    });

    // Review: a route that takes no dry run dropped the key and made the change.
    const writeRoutes = (): (readonly [method: string, route: string, takesDryRun: boolean])[] => {
      const takesOne = new Set(["/bridge", "/bridge/safes", "/bridge/profiles", "/sync/config", "/sync/now"]);
      const listed = express.Router();
      registerWingHttpRoutes(listed, {} as WingPluginContext);
      type Route = { path: string; methods: Record<string, boolean> };
      const writes = (listed.stack as unknown as { route?: Route }[]).flatMap(({ route }) =>
        route ? Object.keys(route.methods).filter((method) => method !== "get").map((method) => [method.toUpperCase(), route.path.replace(/:\w+/g, "1"), takesOne.has(route.path)] as const) : [],
      );
      expect(writes.length).to.be.greaterThan(50);
      return writes;
    };

    it("a dryRun in the body of any other write route is refused (400), however it is spelled, nothing sent to the console", async () => {
      for (const [method, route] of writeRoutes().filter(([, , takesDryRun]) => !takesDryRun)) {
        for (const key of ["dryRun", "dry_run", "Dry-Run", "x-dry-run", "a[dryRun]", "\uff44\uff52\uff59\uff32\uff55\uff4e"]) {
          const res = await fetch(base + route, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ [key]: true }) });
          expect(res.status, `${method} ${route} ${key}`).to.equal(400);
          expect(((await res.json()) as { error: string }).error, `${method} ${route}`).to.match(/this route takes no dry run|DELETE takes confirm alone/);
        }
      }
    });

    // Review: a body that is not JSON was not read, nor the dryRun in it: the profile was removed, the flash written.
    it("a body that is not a JSON object is refused (400) by every write route, nothing saved nor sent to the console", async () => {
      patchConfig({ showMode: false, bridgeEnabled: true, sync: SYNC, bridgeProfiles: [BridgeProfileSchema.parse(mon)] });
      const before = currentConfig();
      const bodies = [
        ["text/plain", '{"dryRun":true}'], ["application/x-www-form-urlencoded", "dryRun=true"], ["multipart/form-data; boundary=x", "--x--"], ["application/json", '[{"dryRun":true}]'], ["application/json", "[]"],
      ] as const;
      for (const [method, route] of [...writeRoutes(), ["DELETE", "/bridge/profiles/mon"] as const]) {
        for (const [type, body] of bodies) {
          const res = await fetch(base + route, { method, headers: { "Content-Type": type }, body });
          expect({ status: res.status, ...((await res.json()) as { error: string }) }, `${method} ${route} ${type}`).to.deep.include({ status: 400 }).and.to.have.property("error").that.matches(/^The body must be/);
        }
      }
      expect(currentConfig(), "never saved").to.equal(before);
      expect((await fetch(`${base}/bridge/profiles/mon`, { method: "DELETE" })).status, "no body at all").to.equal(200);
    });

    // Review: an empty body (Content-Length: 0, no Content-Type) was read as the text "", and refused as no JSON.
    it("a POST with no body, or an empty one, is one that asks for nothing: POST /sync/now runs, the bridge's say what is missing", async () => {
      patchConfig({ showMode: true, sync: SYNC });
      /** The answer to a request written by hand: what each client sends for no body. */
      const raw = (method: string, route: string, headers: readonly string[], body = ""): Promise<{ status: number; body: string }> =>
        new Promise((resolve, reject) => {
          const { hostname, port } = new URL(base);
          let text = "";
          const socket = connect(Number(port), hostname, () => socket.write([`${method} ${new URL(base + route).pathname} HTTP/1.1`, "Host: x", "Connection: close", ...headers, "", body].join("\r\n")));
          socket.on("data", (chunk) => (text += chunk.toString()));
          socket.on("end", () => resolve({ status: Number(text.split(" ")[1]), body: text.slice(text.indexOf("\r\n\r\n") + 4) }));
          socket.on("error", reject);
        });
      const clients = {
        "fetch, python requests": ["Content-Length: 0"],
        "curl -X POST": [],
        "with a type all the same": ["Content-Length: 0", "Content-Type: application/json"],
        "curl -d ''": ["Content-Length: 0", "Content-Type: application/x-www-form-urlencoded"],
      };
      for (const [client, headers] of Object.entries(clients)) {
        // In show mode it asks what a run without a body is asked: a yes.
        const asked = await raw("POST", "/sync/now", headers);
        expect(asked.status, client).to.equal(403);
        expect(asked.body, client).to.include("every synced strip will be rewritten");
        expect((await raw("POST", "/bridge", headers)).status, client).to.equal(422);
      }
      expect((await raw("POST", "/sync/now", ["Transfer-Encoding: chunked"], "0\r\n\r\n")).status, "an empty stream").to.equal(403);
      expect((await fetch(`${base}/sync/now`, { method: "POST" })).status).to.equal(403);
      patchConfig({ showMode: false });
      const ran = await fetch(`${base}/sync/now`, { method: "POST" });
      expect({ status: ran.status, error: ((await ran.json()) as { error?: string }).error }).to.deep.equal(await fetch(`${base}/sync/now`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }).then(async (res) => ({ status: res.status, error: ((await res.json()) as { error?: string }).error })));
      expect(ran.status).to.not.equal(400);
    });

    // Review: the dashboard deleted a profile with DELETE ?confirm=1, which says nothing of what it was given for.
    it("a removal by PUT takes confirmedAsks; DELETE ?confirm=1 still works", async () => {
      const onB = BridgeProfileSchema.parse({ ...mon, console: "B" });
      patchConfig({ showMode: true, bridgeEnabled: true, bridgeDefaultConsole: "A", sync: { ...SYNC, enabled: false }, bridgeProfiles: [onB] });
      const remove = async (method: string, route: string, body?: object) => {
        const res = await fetch(base + route, { method, headers: { "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
        return { status: res.status, body: (await res.json()) as { told?: unknown[]; asks?: { told: unknown[] } } };
      };
      const change = { mode: "remove", ids: ["mon"] };
      const told = (await remove("PUT", "/bridge/profiles", { ...change, dryRun: true })).body.asks?.told;
      expect(told).to.have.length.above(0);
      patchConfig({ bridgeProfiles: [{ ...onB, match: { ip: "10.0.0.8" } }] });
      const refused = await remove("PUT", "/bridge/profiles", { ...change, confirm: true, confirmedAsks: told });
      expect(refused.status, "other devices than those told of").to.equal(403);
      expect(currentConfig().bridgeProfiles).to.have.length(1);
      expect((await remove("PUT", "/bridge/profiles", { ...change, confirm: true, confirmedAsks: refused.body.told })).status).to.equal(200);
      expect(currentConfig().bridgeProfiles).to.deep.equal([]);
      patchConfig({ bridgeProfiles: [onB] });
      expect((await remove("DELETE", "/bridge/profiles/mon")).status).to.equal(403);
      expect((await remove("DELETE", "/bridge/profiles/mon?confirm=1")).status).to.equal(200);
    });

    // Review: the yes to a dry run's question confirmed whatever the change did by the time it was sent.
    it("the yes to what a dry run said (asks.told, as confirmedAsks) covers no more than that", async () => {
      patchConfig({ showMode: true, bridgeEnabled: true, bridgeDefaultConsole: "A", sync: { ...SYNC, enabled: false }, bridgeProfiles: [BridgeProfileSchema.parse(mon)] });
      type Asks = { told: unknown[] };
      const change = { ...mon, console: "B" };
      const { told } = (await post("/bridge/profiles", { ...change, dryRun: true })).body.asks as Asks;
      // Another client edits it meanwhile: the save would now also undo that.
      patchConfig({ bridgeProfiles: [BridgeProfileSchema.parse({ ...mon, match: { ip: "10.0.0.8" } })] });
      const before = currentConfig();
      const refused = await post("/bridge/profiles", { ...change, confirm: true, confirmedAsks: told });
      expect(refused.status).to.equal(403);
      expect(refused.body.reasons).to.deep.equal(['profile "Monitors" console A -> B', 'profile "Monitors" now matches other devices (console B)']);
      expect(refused.body.error).to.include("does more than what was confirmed").and.not.include("changed after");
      expect(currentConfig()).to.equal(before);
      expect((await post("/bridge/profiles", { ...change, confirm: true, confirmedAsks: refused.body.told })).status, "told of it").to.equal(200);
      expect((await post("/bridge/profiles", { ...change, confirmedAsks: "all" })).status).to.equal(400);
      expect((await post("/bridge/profiles", { ...change, confirmedDevices: -1 })).status).to.equal(400);

      // The sync settings alike: devices routed to console B since.
      patchConfig({ bridgeDefaultConsole: "A", bridgeProfiles: [], sync: SYNC });
      const move = { ...SYNC, peerHost: "10.0.0.3" };
      const probe = (await put({ ...move, dryRun: true })).body.asks as Asks;
      patchConfig({ bridgeDefaultConsole: "B" });
      const again = await put({ ...move, confirm: true, confirmedAsks: probe.told });
      expect(again.status).to.equal(403);
      expect(again.body.reasons).to.include("console B moved (10.0.0.2 -> 10.0.0.3) while devices are routed to it");
      expect((currentConfig() as { sync: { peerHost: string } }).sync.peerHost).to.equal("10.0.0.2");
      const saved = await put({ ...move, confirm: true, confirmedAsks: again.body.told });
      expect(saved.status).to.equal(200);
      expect(saved.body.config, "what the yes was for is no setting").to.deep.equal(move);
    });

    it("refuses what a save would, before any question", async () => {
      patchConfig({ bridgeEnabled: true, showMode: true, sync: { ...SYNC, peerHost: "" } });
      expect((await post("/bridge/profiles", { ...mon, console: "B", dryRun: true })).status).to.equal(422);
      expect((await put({ ...SYNC, peerHost: "bad host!", dryRun: true })).status).to.equal(422);
      expect((await put({ peerHost: "10.0.0.3", dryRun: true })).status, "settings missing").to.equal(400);
      expect((await put({ ...SYNC, enabled: false, peerHost: "10.0.0.3", confirm: true, dryRun: true })).status, "an OFF with other changes, as without confirm").to.equal(422);
    });
  });

  describe("presets", () => {
    it("lists none on a fresh store, and refuses a save without a name or indices", async () => {
      const list = await fetch(base + "/presets");
      expect(await list.json()).to.deep.equal({ presets: [] });
      expect((await post("/presets", { indices: [1] })).status).to.equal(400);
      expect((await post("/presets", { name: "x", indices: [] })).status).to.equal(400);
      expect((await fetch(base + "/presets/nothing-here")).status).to.equal(404);
    });
  });

  describe("patch sheet routes", () => {
    it("lists the known boxes for the Patch tab's editor", async () => {
      const res = await fetch(base + "/io/boxmap/models");
      expect(res.status).to.equal(200);
      const body = (await res.json()) as { models: { id: string; size: number }[]; groupLimits: Record<string, number>; groups: string[] };
      expect(body.models.find((m) => m.id === "midas-dl8")).to.include({ size: 8 });
      expect(body.groupLimits).to.include({ A: 48, SC: 32 });
      expect(body.groups).to.include("LCL");
    });

    // A value refused (the box map saved), not a malformed request: 422 since the status harmonisation.
    it("answers 422 with where to fix it when the saved box map cannot be drawn", async () => {
      patchConfig({ boxMap: { A: [{ range: [1, 8], device: "DL8", model: "Midas DL8" }], B: [{ range: [1, 8], device: "DL8", model: "Midas DL8" }] } });
      const res = await fetch(base + "/io/patch.pdf?render=table&lang=en");
      expect(res.status).to.equal(422);
      const { error } = (await res.json()) as { error: string };
      expect(error).to.contain("cannot be drawn").and.to.contain('The name "DL8" is used by 2 boxes');
    });

    it("does not take paths or headers from the query", async () => {
      patchConfig({ boxMap: { A: [{ range: [1, 8], device: "X", model: "Midas DL8" }], B: [{ range: [1, 8], device: "X", model: "Midas DL8" }] } });
      const res = await fetch(base + "/io/patch.pdf?naming=../../etc/passwd&render=%0d%0aX-Evil:1&lang=zz");
      expect(res.headers.get("x-evil")).to.equal(null);
      // The box map's refusal (422), the query's junk ignored.
      expect(res.status).to.equal(422);
    });
  });
});
