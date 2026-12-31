// The two-console sync's MCP tools and dashboard routes, over a real WingSyncEngine whose two
// consoles are in-memory fakes.

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { expect } from "chai";
import express from "express";
import type { Server } from "node:http";
import { registerWingHttpRoutes } from "../../../src/plugins/wing/http-routes/index.js";
import { INTERNAL_ERROR_MESSAGE } from "../../../src/plugins/wing/http-routes/shared.js";
import { registerBridgeTools } from "../../../src/plugins/wing/tools/bridge.js";
import { registerSyncTools } from "../../../src/plugins/wing/tools/sync.js";
import { bridgeConfigDefaults, syncTurnedOff, type WingConfig } from "../../../src/plugins/wing/wing-config.js";
import { WingSyncOffNotSavedError, WingUnavailableError } from "../../../src/plugins/wing/wing-errors.js";
import type { WingConfigPatch, WingPluginContext } from "../../../src/plugins/wing/wing-plugin.js";
import { WingSyncEngine, type WingSyncEndpoint } from "../../../src/plugins/wing/wing-sync.js";
import { SYNC_CONFIGURE_SHAPE, SYNC_STRIP_SET_SHAPE, setSyncStrip } from "../../../src/plugins/wing/wing-sync-ops.js";
import { z } from "zod";

type Value = number | string;

class FakeConsole implements WingSyncEndpoint {
  readonly state = new Map<string, Value>();
  constructor(initial: Record<string, Value> = {}) {
    for (const [p, v] of Object.entries(initial)) {
      this.state.set(p, v);
    }
  }
  async dump(base: string): Promise<Record<string, Value>> {
    const out: Record<string, Value> = {};
    for (const [p, v] of this.state) {
      if (p.startsWith(`${base}/`)) {
        out[p.slice(base.length + 1).replace(/\//g, ".")] = v;
      }
    }
    return out;
  }
  async bulkSet(base: string, assignments: Record<string, Value>): Promise<{ ok: boolean; status: string }> {
    for (const [k, v] of Object.entries(assignments)) {
      this.state.set(`${base}/${k.replace(/\./g, "/")}`, v);
    }
    return { ok: true, status: "OK" };
  }
}

function baseConfig(showMode: boolean): WingConfig {
  return {
    host: "127.0.0.1", oscPort: 2223, discoveryPort: 2222, meterTcpPort: 2222, meterUdpPort: 14135,
    warmCacheOnConnect: false, oscMirrorEnabled: false, oscMirrorHost: "", oscMirrorPort: 0,
    showMode, boxMap: {}, ...bridgeConfigDefaults(),
  };
}

interface Rig {
  ctx: WingPluginContext;
  A: FakeConsole;
  B: FakeConsole;
  config: () => WingConfig;
}

function makeRig(showMode = false): Rig {
  let config = baseConfig(showMode);
  const engine = new WingSyncEngine({ debounceMs: 1 });
  const A = new FakeConsole({ "/ch/1/eq/1g": 3, "/ch/1/eq/2g": 1 });
  const B = new FakeConsole({ "/ch/1/eq/1g": 0, "/ch/1/eq/2g": 1 });
  engine.attach("A", A);
  engine.attach("B", B);
  const ctx = {
    getConfig: () => config,
    updateConfig: async (patch: WingConfigPatch) => {
      config = { ...config, ...(typeof patch === "function" ? patch(config) : patch) };
      engine.configure(config.sync);
      return config;
    },
    turnSyncOff: async (opts?: { ifAlreadyOff?: WingConfigPatch }) => {
      const instead = config.sync?.enabled ? undefined : opts?.ifAlreadyOff;
      config = { ...config, ...(instead === undefined ? { sync: syncTurnedOff(config) } : typeof instead === "function" ? instead(config) : instead) };
      engine.configure(config.sync);
      return config;
    },
    sync: engine,
    journal: undefined,
  } as unknown as WingPluginContext;
  return { ctx, A, B, config: () => config };
}

type Handler = (args: Record<string, unknown>, extra: unknown) => Promise<{ isError?: boolean; content: { text?: string }[]; structuredContent?: Record<string, unknown> }>;

function captureTools(ctx: WingPluginContext): Map<string, Handler> {
  const tools = new Map<string, Handler>();
  const server = { registerTool: (name: string, _c: unknown, h: Handler) => void tools.set(name, h) } as unknown as McpServer;
  registerSyncTools(server, ctx);
  return tools;
}

describe("wing sync tools", () => {
  it("registers the four tools", () => {
    expect([...captureTools(makeRig().ctx).keys()]).to.deep.equal([
      "wing_sync_status", "wing_sync_configure", "wing_sync_strip_set", "wing_sync_now",
    ]);
  });

  it("configures, overrides a strip, reports status with a compare and syncs", async () => {
    const rig = makeRig();
    const tools = captureTools(rig.ctx);
    const call = (name: string, args: Record<string, unknown>) => tools.get(name)!(args, {});

    const bad = await call("wing_sync_configure", { enabled: true });
    expect(bad.isError, "enabling without a peer host").to.equal(true);
    expect(bad.content[0]?.text).to.match(/peerHost/);

    const ok = await call("wing_sync_configure", { enabled: true, peerHost: "10.0.0.2", scopes: ["eq"] });
    expect(ok.isError).to.equal(undefined);
    expect(rig.config().sync).to.include({ enabled: true, peerHost: "10.0.0.2", direction: "toSlave" });

    await call("wing_sync_strip_set", { kind: "ch", a: 1, direction: "toSlave" });
    await call("wing_sync_strip_set", { kind: "ch", a: 1, b: 1, enabled: true });
    expect(rig.config().sync?.strips).to.have.length(1);
    expect(rig.config().sync?.strips[0]).to.include({ kind: "ch", a: 1, direction: "toSlave", enabled: true });

    const status = await call("wing_sync_status", { compare: true });
    const strips = (status.structuredContent?.status as { strips: { outOfSync: number }[] }).strips;
    expect(strips[0]?.outOfSync).to.equal(1);

    const dry = await call("wing_sync_now", { dryRun: true });
    expect(dry.content[0]?.text).to.match(/Dry run: 1 key/);
    expect(rig.B.state.get("/ch/1/eq/1g")).to.equal(0);

    const real = await call("wing_sync_now", {});
    expect(real.isError).to.equal(undefined);
    expect(rig.B.state.get("/ch/1/eq/1g")).to.equal(3);

    await call("wing_sync_strip_set", { kind: "ch", a: 1, remove: true });
    expect(rig.config().sync?.strips).to.deep.equal([]);
  });

  // Review: the SDK drops a key the tool does not name, so a dry run misspelled, or asked of a tool without one, was the change made.
  it("an argument a bridge or sync tool does not take is refused through a real client, nothing changed; an OFF only for a dry run", async () => {
    const rig = makeRig();
    const server = new McpServer({ name: "strict-test", version: "0.0.0" });
    registerSyncTools(server, rig.ctx);
    registerBridgeTools(server, rig.ctx);
    const client = new Client({ name: "strict-test-client", version: "0.0.0" });
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const call = async (name: string, args: Record<string, unknown>) => {
      const answer = await client.callTool({ name, arguments: args });
      return { isError: answer.isError === true, text: (answer.content as { text?: string }[])[0]?.text ?? "" };
    };
    expect((await call("wing_sync_configure", { enabled: true, peerHost: "10.0.0.2" })).isError).to.equal(false);
    await call("wing_sync_strip_set", { kind: "ch", a: 1 });
    const before = rig.config();
    for (const [name, args] of [
      ["wing_sync_configure", { syncAll: true, dryRun: true }],
      ["wing_sync_configure", { enabled: false, dry_run: true }],
      ["wing_sync_strip_set", { kind: "ch", a: 2, dryRun: true }],
      ["wing_sync_now", { dryrun: true }],
      ["wing_bridge_configure", { name: "FOH", dryrun: true }],
      ["wing_bridge_set_safes", { ch: [1], dryRun: true }],
      ["wing_bridge_set_profiles", { profiles: [], dryRun: true }],
    ] as const) {
      const answer = await call(name, args);
      expect(answer.isError, name).to.equal(true);
      expect(answer.text, name).to.match(/dry_?run/i);
    }
    expect(rig.config()).to.equal(before);
    expect(rig.B.state.get("/ch/1/eq/1g"), "no real run").to.equal(0);
    const { tools } = await client.listTools();
    expect(Object.keys(tools.find(({ name }) => name === "wing_sync_configure")?.inputSchema.properties ?? {}), "its fields are still listed").to.include.members(["enabled", "peerHost", "confirm"]);
    // Review: wing_sync_configure published that it takes any key, and refused them.
    for (const name of ["wing_sync_configure", "wing_sync_strip_set", "wing_sync_now", "wing_bridge_configure", "wing_bridge_set_safes", "wing_bridge_set_profiles"]) {
      expect((tools.find((tool) => tool.name === name)?.inputSchema as { additionalProperties?: unknown }).additionalProperties, `${name} publishes that it takes no other key`).to.equal(false);
    }
    expect((await call("wing_sync_configure", { enabled: false, later: 1 })).isError, "never in an OFF's way").to.equal(false);
    expect(rig.config().sync?.enabled).to.equal(false);
    await client.close();
  });

  it("wing_sync_status says when the OFF in force could not be saved, and how to save it", async () => {
    const rig = makeRig();
    const tools = captureTools(rig.ctx);
    const status = async () => (await tools.get("wing_sync_status")!({}, {})).content[0]?.text ?? "";
    expect(await status()).to.not.include("OFF not saved");
    (rig.ctx.sync as WingSyncEngine).setOffNotSaved("disk full");
    expect(await status()).to.include(
      "\nOFF not saved (disk full): sync is off, but the saved settings still say on (a restart would turn it back on). The server keeps trying to save it; call wing_sync_configure with enabled: false again to try now.",
    );
  });

  it("wing_sync_configure with enabled: false turns sync off and saves nothing else, sync on or off, and says which fields it did not save", async () => {
    const rig = makeRig();
    const tools = captureTools(rig.ctx);
    const call = (args: Record<string, unknown>) => tools.get("wing_sync_configure")!(args, {});
    expect((await call({ enabled: true, peerHost: "10.0.0.2", scopes: ["eq"] })).isError).to.equal(undefined);
    const on = rig.config().sync;
    for (const state of ["on", "off"]) {
      const out = await call({ enabled: false, peerHost: "10.0.0.3", syncAll: true, confirm: true });
      expect(out.isError, state).to.equal(undefined);
      expect(rig.config().sync, state).to.deep.equal({ ...on, enabled: false });
      expect(out.content[0]?.text, state).to.match(/^Sync off: .*\nNot saved \(enabled: false only turns sync off\): peerHost, syncAll\. Send them without enabled to change them\.$/s);
    }
    const alone = await call({ enabled: false });
    expect(alone.content[0]?.text).to.not.include("Not saved");
  });

  it("with sync off, an invalid change is refused and nothing is saved: a strip of B fed twice, no scope at all", async () => {
    const rig = makeRig();
    const tools = captureTools(rig.ctx);
    const configure = (args: Record<string, unknown>) => tools.get("wing_sync_configure")!(args, {});
    const strip = (args: Record<string, unknown>) => tools.get("wing_sync_strip_set")!(args, {});
    expect((await configure({ peerHost: "10.0.0.2", scopes: ["eq"] })).isError).to.equal(undefined);
    expect((await strip({ kind: "ch", a: 2, b: 3 })).isError).to.equal(undefined);
    const saved = rig.config().sync;
    expect(saved?.enabled, "sync off").to.equal(false);
    const twice = await strip({ kind: "ch", a: 3 });
    expect([twice.isError, twice.content[0]?.text]).to.deep.equal([true, "strips.1.b: ch 3 on console B is listed twice."]);
    const noScope = await configure({ scopes: [] });
    expect(noScope.isError).to.equal(true);
    expect(noScope.content[0]?.text).to.match(/^scopes: /);
    expect(rig.config().sync, "nothing saved").to.deep.equal(saved);
  });

  it("wing_sync_configure with no field answers Nothing to change and saves nothing", async () => {
    const rig = makeRig();
    const tools = captureTools(rig.ctx);
    for (const args of [{}, { confirm: true }]) {
      const res = await tools.get("wing_sync_configure")!(args, {});
      expect(res.isError).to.equal(true);
      expect(res.content[0]?.text).to.match(/Nothing to change: pass at least one of enabled, peerHost/);
    }
    expect(rig.config().sync).to.equal(undefined);
  });

  it("wing_sync_strip_set: a field left out of the call keeps its value, null clears b and enabled, a is bounded", async () => {
    const rig = makeRig();
    const shape = z.object(SYNC_STRIP_SET_SHAPE);
    const set = (args: Record<string, unknown>) => setSyncStrip(rig.ctx, shape.parse(args));
    await set({ kind: "ch", a: 2, b: 3, enabled: false, direction: "toMaster", scopes: ["eq", "dyn"] });
    await set({ kind: "ch", a: 2 });
    expect(rig.config().sync?.strips[0]).to.deep.equal({ kind: "ch", a: 2, b: 3, enabled: false, direction: "toMaster", scopes: ["eq", "dyn"] });
    await set({ kind: "ch", a: 2, b: null, enabled: null });
    expect(rig.config().sync?.strips[0]).to.deep.equal({ kind: "ch", a: 2, direction: "toMaster", scopes: ["eq", "dyn"] });
    expect(shape.safeParse({ kind: "ch", a: 41 }).success).to.equal(false);
    const configure = z.object(SYNC_CONFIGURE_SHAPE);
    expect(configure.parse({})).to.deep.equal({});
    expect(configure.safeParse({ peerOscPort: 0 }).success).to.equal(false);
    expect(configure.parse({ peerHost: " 10.0.0.9 " }).peerHost).to.equal("10.0.0.9");
  });

  it("refuses a real sync in show mode without confirm, but lets a dry run and a confirmed run through", async () => {
    const rig = makeRig(true);
    await rig.ctx.updateConfig({
      sync: { enabled: true, peerHost: "x", peerOscPort: 2223, master: "A", direction: "toSlave", scopes: ["eq"], syncAll: false, strips: [{ kind: "ch", a: 1, direction: "inherit", scopes: "inherit" }] },
    });
    const tools = captureTools(rig.ctx);
    const refused = await tools.get("wing_sync_now")!({}, {});
    expect(refused.content[0]?.text).to.match(/Show mode is on/);
    expect(refused.isError).to.equal(true);
    expect(refused.content[0]?.text).to.match(/Show mode is on/);
    expect(rig.B.state.get("/ch/1/eq/1g")).to.equal(0);
    expect((await tools.get("wing_sync_now")!({ dryRun: true }, {})).isError).to.equal(undefined);
    expect((await tools.get("wing_sync_now")!({ confirm: true }, {})).isError).to.equal(undefined);
    expect(rig.B.state.get("/ch/1/eq/1g")).to.equal(3);
  });
});

describe("wing sync tools: show mode", () => {
  it("wing_sync_configure and wing_sync_strip_set need confirm when the change makes more follow live", async () => {
    const rig = makeRig(true);
    const tools = captureTools(rig.ctx);
    const call = (name: string, args: Record<string, unknown>) => tools.get(name)!(args, {});
    const refuse = async (name: string, args: Record<string, unknown>) => {
      const before = rig.config().sync;
      const out = await call(name, args);
      expect(out.isError, `${name} ${JSON.stringify(args)}`).to.equal(true);
      expect(out.content[0]?.text).to.match(/Show mode is on/);
      expect(rig.config().sync, "nothing saved").to.deep.equal(before);
      expect((await call(name, { ...args, confirm: true })).isError, "confirmed").to.equal(undefined);
    };

    // Settings while off: nothing follows, no confirm.
    expect((await call("wing_sync_configure", { peerHost: "10.0.0.2", scopes: ["eq"] })).isError).to.equal(undefined);
    expect((await call("wing_sync_strip_set", { kind: "ch", a: 1 })).isError).to.equal(undefined);
    await refuse("wing_sync_configure", { enabled: true });
    await refuse("wing_sync_configure", { direction: "both" });
    await refuse("wing_sync_configure", { master: "B" });
    await refuse("wing_sync_strip_set", { kind: "ch", a: 2 });
    await refuse("wing_sync_strip_set", { kind: "ch", a: 1, scopes: ["eq", "fader"] });
    await refuse("wing_sync_configure", { scopes: ["eq", "mute"] });
    // Any scope gained by a syncing strip, processing or cosmetic, needs it too.
    await refuse("wing_sync_configure", { scopes: ["eq", "mute", "dyn"] });
    await refuse("wing_sync_strip_set", { kind: "ch", a: 1, scopes: ["eq", "fader", "name"] });
    // So does pointing sync at another console while it is on.
    await refuse("wing_sync_configure", { peerHost: "10.0.0.3" });
    await refuse("wing_sync_configure", { peerOscPort: 2224 });
    // Narrowing needs none.
    expect((await call("wing_sync_strip_set", { kind: "ch", a: 1, scopes: ["eq"] })).isError).to.equal(undefined);
    expect((await call("wing_sync_configure", { scopes: ["eq"] })).isError).to.equal(undefined);
    expect((await call("wing_sync_strip_set", { kind: "ch", a: 2, remove: true })).isError).to.equal(undefined);
    expect((await call("wing_sync_configure", { enabled: false })).isError).to.equal(undefined);
  });

  it("names the reasons: peer changed, any scope gained", async () => {
    const { syncChangesNeedingConfirm } = await import("./gate-reasons.js");
    const { WingSyncConfigSchema } = await import("../../../src/plugins/wing/wing-config.js");
    const prev = WingSyncConfigSchema.parse({ enabled: true, peerHost: "10.0.0.2", strips: [{ kind: "ch", a: 1 }], scopes: ["fader"] });
    expect(syncChangesNeedingConfirm(prev, WingSyncConfigSchema.parse({ ...prev, peerHost: " 10.0.0.2 " })), "same peer, spelled differently").to.deep.equal([]);
    expect(syncChangesNeedingConfirm(prev, { ...prev, peerHost: "10.0.0.9" })).to.deep.equal(["peer changed (10.0.0.2:2223 -> 10.0.0.9:2223)"]);
    expect(syncChangesNeedingConfirm(prev, { ...prev, scopes: ["fader", "eq", "color"] })).to.deep.equal(["ch 1 gains eq, color"]);
    expect(syncChangesNeedingConfirm({ ...prev, enabled: false }, { ...prev, peerHost: "10.0.0.9" })[0]).to.equal("turns sync on");
  });

  it("refuses console A's own address as the peer", async () => {
    const rig = makeRig();
    const tools = captureTools(rig.ctx);
    const out = await tools.get("wing_sync_configure")!({ enabled: true, peerHost: " 127.0.0.1 " }, {});
    expect(out.isError).to.equal(true);
    expect(out.content[0]?.text).to.match(/must differ/);
  });

  it("bounds the strips of wing_sync_now by the count of their kind", async () => {
    const { SyncStripRefSchema } = await import("../../../src/plugins/wing/wing-sync-ops.js");
    expect(SyncStripRefSchema.safeParse({ kind: "aux", a: 9 }).success).to.equal(false);
    expect(SyncStripRefSchema.safeParse({ kind: "ch", a: 40 }).success).to.equal(true);
    expect(SyncStripRefSchema.safeParse({ kind: "ch", a: 41 }).success).to.equal(false);
  });
});

interface Body {
  error?: string;
  config: { peerHost: string; enabled: boolean; strips: unknown[] };
  status: { strips: { outOfSync?: number }[] } & Record<string, unknown>;
  [k: string]: unknown;
}

describe("wing sync routes", () => {
  let server: Server;
  let base: string;
  let rig: Rig;

  async function start(showMode: boolean): Promise<void> {
    rig = makeRig(showMode);
    const app = express();
    const router = express.Router();
    registerWingHttpRoutes(router, rig.ctx);
    app.use(router);
    server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const addr = server.address();
    base = "http://127.0.0.1:" + (typeof addr === "object" && addr ? addr.port : 0);
  }
  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const send = async (method: string, route: string, body?: unknown) => {
    const res = await fetch(base + route, { method, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as Body };
  };
  const syncBody = (patch: Record<string, unknown> = {}) => ({
    enabled: true, peerHost: "10.0.0.2", peerOscPort: 2223, master: "A", direction: "toSlave", scopes: ["eq"], syncAll: false,
    strips: [{ kind: "ch", a: 1, direction: "inherit", scopes: "inherit" }], ...patch,
  });

  it("GET /sync answers null config and a disabled status, then the saved config", async () => {
    await start(false);
    const first = await send("GET", "/sync");
    expect(first.status).to.equal(200);
    expect(first.body.config).to.equal(null);
    expect(first.body.status).to.include({ enabled: false });
    await send("PUT", "/sync/config", syncBody());
    const withCompare = await send("GET", "/sync?compare=1");
    expect(withCompare.body.config.peerHost).to.equal("10.0.0.2");
    expect(withCompare.body.status.strips[0]?.outOfSync).to.equal(1);
    const without = await send("GET", "/sync");
    expect(without.body.status.strips[0]?.outOfSync).to.equal(undefined);
  });

  // The status harmonisation: a value refused is 422 (400 is a body that is not the whole settings).
  it("PUT /sync/config validates with the schema and answers 422 with the message", async () => {
    await start(false);
    const bad = await send("PUT", "/sync/config", syncBody({ peerHost: "  " }));
    expect(bad.status).to.equal(422);
    expect(bad.body.error).to.match(/peerHost/);
    for (const peerOscPort of [99999, 0, -1]) {
      const badPort = await send("PUT", "/sync/config", syncBody({ peerOscPort }));
      expect(badPort.status).to.equal(422);
      expect(badPort.body.error).to.include("peerOscPort must be an integer between 1 and 65535");
    }
    const ok = await send("PUT", "/sync/config", syncBody());
    expect(ok.status).to.equal(200);
    expect(ok.body.config.enabled).to.equal(true);
    expect(rig.config().sync?.peerHost).to.equal("10.0.0.2");
  });

  it("PUT /sync/config in show mode answers 403 without confirm for a change that makes more follow, and never stores confirm", async () => {
    await start(true);
    const refused = await send("PUT", "/sync/config", syncBody());
    expect(refused.status).to.equal(403);
    expect(refused.body.error).to.match(/Show mode is on/);
    expect(refused.body.reasons).to.include("turns sync on");
    expect(rig.config().sync).to.equal(undefined);
    const ok = await send("PUT", "/sync/config", syncBody({ confirm: true }));
    expect(ok.status).to.equal(200);
    expect(rig.config().sync).to.not.have.property("confirm");
    // Same settings again, or narrower ones: no confirm needed.
    expect((await send("PUT", "/sync/config", syncBody())).status).to.equal(200);
    expect((await send("PUT", "/sync/config", syncBody({ strips: [] }))).status).to.equal(200);
    expect((await send("PUT", "/sync/config", syncBody({ scopes: ["eq", "fader"] }))).status).to.equal(403);
    // Validation comes first.
    expect((await send("PUT", "/sync/config", syncBody({ peerHost: "127.0.0.1" }))).status).to.equal(422);
    expect((await send("PUT", "/sync/config", syncBody({ scopes: [] }))).status).to.equal(422);
  });

  it("PUT /sync/config with sync off: invalid settings (two strips fed into one strip of B, with syncAll) are refused with 422, nothing saved", async () => {
    await start(false);
    expect((await send("PUT", "/sync/config", syncBody({ enabled: false }))).status).to.equal(200);
    const saved = rig.config().sync;
    const strips = [1, 2].map((a) => ({ kind: "ch", a, b: 3, direction: "inherit", scopes: "inherit" }));
    const bad = await send("PUT", "/sync/config", syncBody({ enabled: false, syncAll: true, strips }));
    expect([bad.status, bad.body.error]).to.deep.equal([422, "strips.1.b: ch 3 on console B is listed twice."]);
    expect(rig.config().sync, "nothing saved").to.deep.equal(saved);
  });

  it("PUT /sync/config { enabled: false } turns sync off and keeps the peer and the strips", async () => {
    await start(false);
    expect((await send("PUT", "/sync/config", syncBody())).status).to.equal(200);
    const off = await send("PUT", "/sync/config", { enabled: false });
    expect(off.status).to.equal(200);
    expect(rig.config().sync).to.include({ enabled: false, peerHost: "10.0.0.2" });
    expect(rig.config().sync?.strips).to.have.length(1);
    expect(rig.config().sync?.scopes).to.deep.equal(["eq"]);
  });

  it("PUT /sync/config refuses with 400, keeping the saved settings, a body missing peerHost or strips, or no JSON object", async () => {
    await start(false);
    expect((await send("PUT", "/sync/config", syncBody())).status).to.equal(200);
    const saved = rig.config().sync;
    const empty = await send("PUT", "/sync/config", {});
    expect(empty.status).to.equal(400);
    expect(empty.body.error).to.match(/^peerHost, peerOscPort, master, direction, scopes, syncAll, strips: required/);
    const partial = await send("PUT", "/sync/config", { enabled: true, peerHost: "10.0.0.2" });
    expect(partial.status).to.equal(400);
    expect(partial.body.error).to.match(/^peerOscPort, master, direction, scopes, syncAll, strips: required/);
    const noPeer: Record<string, unknown> = syncBody();
    delete noPeer.peerHost;
    expect((await send("PUT", "/sync/config", noPeer)).status).to.equal(400);
    expect((await send("PUT", "/sync/config", [])).status).to.equal(400);
    // No Content-Type: express.json() leaves the body undefined.
    const raw = await fetch(base + "/sync/config", { method: "PUT", body: JSON.stringify({ enabled: false }) });
    expect(raw.status).to.equal(400);
    const noBody = await fetch(base + "/sync/config", { method: "PUT" });
    expect(noBody.status).to.equal(400);
    expect(rig.config().sync).to.deep.equal(saved);
  });

  it("PUT /sync/config refuses with 400 a body missing any one global field, keeping a saved master B / both / custom scopes", async () => {
    await start(false);
    const full = syncBody({ master: "B", direction: "both", scopes: ["eq", "fader"], syncAll: true, strips: [] });
    expect((await send("PUT", "/sync/config", full)).status).to.equal(200);
    const saved = rig.config().sync;
    expect(saved).to.include({ master: "B", direction: "both", syncAll: true });
    for (const field of Object.keys(full).filter((key) => key !== "enabled")) {
      const partial: Record<string, unknown> = { ...full };
      delete partial[field];
      const res = await send("PUT", "/sync/config", partial);
      expect(res.status, field).to.equal(400);
      expect(res.body.error, field).to.match(new RegExp(`^${field}: required`));
      expect(rig.config().sync, field).to.deep.equal(saved);
    }
    // Several missing at once are all named.
    const bare = await send("PUT", "/sync/config", { enabled: true, peerHost: "10.0.0.2", strips: [] });
    expect(bare.status).to.equal(400);
    expect(bare.body.error).to.match(/peerOscPort, master, direction, scopes, syncAll: required/);
    expect(rig.config().sync).to.deep.equal(saved);
  });

  it("PUT /sync/config without enabled saves the settings and leaves sync as it is, on or off", async () => {
    await start(false);
    for (const enabled of [false, true]) {
      expect((await send("PUT", "/sync/config", syncBody({ enabled }))).status).to.equal(200);
      const settings = Object.fromEntries(Object.entries(syncBody({ syncAll: true })).filter(([key]) => key !== "enabled"));
      const res = await send("PUT", "/sync/config", settings);
      expect(res.status, String(enabled)).to.equal(200);
      expect(res.body.config, String(enabled)).to.deep.equal(syncBody({ enabled, syncAll: true }));
      expect(rig.config().sync, String(enabled)).to.deep.equal(syncBody({ enabled, syncAll: true }));
    }
  });

  it("PUT /sync/config: the whole settings turning sync off are the OFF when that is all they change, refused with 422 when they change anything else", async () => {
    await start(false);
    expect((await send("PUT", "/sync/config", syncBody())).status).to.equal(200);
    const mixed = await send("PUT", "/sync/config", syncBody({ enabled: false, syncAll: true }));
    expect(mixed.status).to.equal(422);
    expect(mixed.body.error).to.equal(
      "enabled: false with other changes (syncAll): refused, as these may be settings copied before sync was turned on. " +
        'Send { "enabled": false } alone to turn sync off, and the settings without enabled to change them.',
    );
    expect(rig.config().sync).to.deep.equal(syncBody());
    const off = await send("PUT", "/sync/config", syncBody({ enabled: false }));
    expect([off.status, off.body]).to.deep.equal([200, { config: syncBody({ enabled: false }) }]);
    expect(rig.config().sync).to.deep.equal(syncBody({ enabled: false }));
    // With sync off, enabled: false is as it was: an edit, saved, confirmed or not.
    const edit = await send("PUT", "/sync/config", syncBody({ enabled: false, syncAll: true }));
    expect([edit.status, edit.body]).to.deep.equal([200, { config: syncBody({ enabled: false, syncAll: true }) }]);
    const confirmed = await send("PUT", "/sync/config", { ...syncBody({ enabled: false, syncAll: false }), confirm: true });
    expect([confirmed.status, confirmed.body]).to.deep.equal([200, { config: syncBody({ enabled: false }) }]);
  });

  it("PUT /sync/config: enabled: false with confirm: true while sync is on is the OFF, whole settings or not: nothing else saved, the answer names what it did not save", async () => {
    await start(false);
    // The first spelled otherwise where it is as it was (a host with spaces, a strip without its defaults).
    const spelled = syncBody({ enabled: false, syncAll: true, master: "B", peerHost: " 10.0.0.2 ", strips: [{ kind: "ch", a: 1 }] });
    for (const body of [spelled, { enabled: false, syncAll: true, master: "B" }]) {
      expect((await send("PUT", "/sync/config", syncBody())).status).to.equal(200);
      const res = await send("PUT", "/sync/config", { ...body, confirm: true });
      expect([res.status, res.body]).to.deep.equal([
        200,
        {
          config: syncBody({ enabled: false }),
          ignored: ["master", "syncAll"],
          note: "Not saved (enabled: false only turns sync off): master, syncAll. Send them without enabled to change them.",
        },
      ]);
      expect(rig.config().sync).to.deep.equal(syncBody({ enabled: false }));
    }
    const partial = await send("PUT", "/sync/config", { enabled: false, syncAll: true });
    expect([partial.status, partial.body.error]).to.deep.equal([
      400,
      'peerHost, peerOscPort, master, direction, scopes, strips: required (the body replaces the whole sync settings; leave out enabled to keep sync as it is, or send { "enabled": false } alone to turn sync off and keep the settings).',
    ]);
  });

  it("PUT /sync/config: an OFF in force but not saved answers 500 with code sync_off_not_saved; another failure with no code, and a generic message", async () => {
    await start(false);
    expect((await send("PUT", "/sync/config", syncBody())).status).to.equal(200);
    (rig.ctx as { turnSyncOff: unknown }).turnSyncOff = async () => {
      throw new WingSyncOffNotSavedError("disk full");
    };
    const notSaved = await send("PUT", "/sync/config", { enabled: false, confirm: true });
    expect([notSaved.status, notSaved.body]).to.deep.equal([500, { error: new WingSyncOffNotSavedError("disk full").message, code: "sync_off_not_saved" }]);
    (rig.ctx as { turnSyncOff: unknown }).turnSyncOff = async () => {
      throw new Error("disk full");
    };
    const other = await send("PUT", "/sync/config", { enabled: false });
    // Not a WingError: the server's own failure, its words kept for the log (the status harmonisation).
    expect([other.status, other.body]).to.deep.equal([500, { error: INTERNAL_ERROR_MESSAGE }]);
  });

  it("a WingError's code is a plain property: one its thrower sets is answered too; none by default", async () => {
    await start(false);
    (rig.ctx as { turnSyncOff: unknown }).turnSyncOff = async () => {
      throw Object.assign(new WingUnavailableError("console gone"), { code: "console_gone" });
    };
    const tagged = await send("PUT", "/sync/config", { enabled: false });
    expect([tagged.status, tagged.body]).to.deep.equal([500, { error: "console gone", code: "console_gone" }]);
    // None by default, not even as a property (a logged error shows no `code: undefined`); one that is
    // set is an own property, like a Node error's code: a spread or a log carries it.
    expect(Object.hasOwn(new WingUnavailableError("console gone"), "code")).to.equal(false);
    expect({ ...new WingSyncOffNotSavedError("disk full") }).to.include({ code: "sync_off_not_saved" });
  });

  it("PUT /sync/config answers 422 with the issues when the plugin config refuses the change", async () => {
    await start(false);
    (rig.ctx as { updateConfig: unknown }).updateConfig = async () => {
      throw new z.ZodError([{ code: "custom", path: ["sync", "peerHost"], message: "refused by the whole config", input: undefined }]);
    };
    const res = await send("PUT", "/sync/config", syncBody());
    expect(res.status).to.equal(422);
    expect(res.body.error).to.equal("sync.peerHost: refused by the whole config");
  });

  it("POST /sync/now refuses a strip index past its kind's count", async () => {
    await start(false);
    expect((await send("POST", "/sync/now", { dryRun: true, strips: [{ kind: "aux", a: 9 }] })).status).to.equal(400);
  });

  it("GET /sync reports peer.needsResync and needsResync", async () => {
    await start(false);
    const { body } = await send("GET", "/sync");
    expect(body.status.peer).to.include({ needsResync: false });
    expect(body.status).to.include({ needsResync: false });
  });

  it("POST /sync/now returns the report; dryRun writes nothing; a bad body is 400", async () => {
    await start(false);
    await send("PUT", "/sync/config", syncBody());
    const dry = await send("POST", "/sync/now", { dryRun: true });
    expect(dry.body).to.include({ dryRun: true, ok: true, totalChanged: 1 });
    expect(rig.B.state.get("/ch/1/eq/1g")).to.equal(0);
    expect((await send("POST", "/sync/now", { edge: "C->D" })).status).to.equal(400);
    const real = await send("POST", "/sync/now", {});
    expect(real.body).to.include({ dryRun: false, ok: true });
    expect(rig.B.state.get("/ch/1/eq/1g")).to.equal(3);
  });

  it("POST /sync/now needs confirm for a real run in show mode only", async () => {
    await start(true);
    expect((await send("PUT", "/sync/config", syncBody({ confirm: true }))).status).to.equal(200);
    expect((await send("POST", "/sync/now", {})).status).to.equal(403);
    // Strips asked for that do not sync, or not that way, are skipped: the count is the most it can be.
    for (const [body, reason] of [
      [{ strips: [{ kind: "ch", a: 1 }] }, "1 strip will be rewritten on the console its direction targets"],
      [{ strips: [{ kind: "ch", a: 1 }, { kind: "ch", a: 2 }], edge: "A->B" }, "up to 2 strips will be rewritten on console B"],
      [{ strips: [{ kind: "ch", a: 1 }], edge: "B->A" }, "up to 1 strip will be rewritten on console A"],
    ] as const) {
      expect((await send("POST", "/sync/now", body)).body).to.deep.include({ reasons: [reason] });
    }
    expect((await send("POST", "/sync/now", { dryRun: true })).status).to.equal(200);
    expect((await send("POST", "/sync/now", { confirm: true })).status).to.equal(200);
    expect(rig.B.state.get("/ch/1/eq/1g")).to.equal(3);
  });
});
