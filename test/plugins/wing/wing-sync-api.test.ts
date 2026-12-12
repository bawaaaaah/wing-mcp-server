// The two-console sync's MCP tools and dashboard routes, over a real WingSyncEngine whose two
// consoles are in-memory fakes.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { expect } from "chai";
import express from "express";
import type { Server } from "node:http";
import { registerWingHttpRoutes } from "../../../src/plugins/wing/http-routes/index.js";
import { registerSyncTools } from "../../../src/plugins/wing/tools/sync.js";
import { bridgeConfigDefaults, type WingConfig } from "../../../src/plugins/wing/wing-config.js";
import type { WingPluginContext } from "../../../src/plugins/wing/wing-plugin.js";
import { WingSyncEngine, type WingSyncEndpoint } from "../../../src/plugins/wing/wing-sync.js";

type Value = number | string;

class FakeConsole implements WingSyncEndpoint {
  readonly state = new Map<string, Value>();
  constructor(initial: Record<string, Value> = {}) {
    for (const [p, v] of Object.entries(initial)) this.state.set(p, v);
  }
  async dump(base: string): Promise<Record<string, Value>> {
    const out: Record<string, Value> = {};
    for (const [p, v] of this.state) if (p.startsWith(`${base}/`)) out[p.slice(base.length + 1).replace(/\//g, ".")] = v;
    return out;
  }
  async bulkSet(base: string, assignments: Record<string, Value>): Promise<{ ok: boolean; status: string }> {
    for (const [k, v] of Object.entries(assignments)) this.state.set(`${base}/${k.replace(/\./g, "/")}`, v);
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
    updateConfig: async (patch: Partial<WingConfig>) => {
      config = { ...config, ...patch };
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

  it("refuses a real sync in show mode without confirm, but lets a dry run and a confirmed run through", async () => {
    const rig = makeRig(true);
    await rig.ctx.updateConfig({
      sync: { enabled: true, peerHost: "x", peerOscPort: 2223, master: "A", direction: "toSlave", scopes: ["eq"], syncAll: false, strips: [{ kind: "ch", a: 1, direction: "inherit", scopes: "inherit" }] },
    });
    const tools = captureTools(rig.ctx);
    const refused = await tools.get("wing_sync_now")!({}, {});
    expect(refused.isError).to.equal(true);
    expect(refused.content[0]?.text).to.match(/Show mode is on/);
    expect(rig.B.state.get("/ch/1/eq/1g")).to.equal(0);
    expect((await tools.get("wing_sync_now")!({ dryRun: true }, {})).isError).to.equal(undefined);
    expect((await tools.get("wing_sync_now")!({ confirm: true }, {})).isError).to.equal(undefined);
    expect(rig.B.state.get("/ch/1/eq/1g")).to.equal(3);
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

  it("PUT /sync/config validates with the schema and answers 400 with the message", async () => {
    await start(false);
    const bad = await send("PUT", "/sync/config", syncBody({ peerHost: "  " }));
    expect(bad.status).to.equal(400);
    expect(bad.body.error).to.match(/peerHost/);
    expect((await send("PUT", "/sync/config", syncBody({ peerOscPort: 99999 }))).status).to.equal(400);
    const ok = await send("PUT", "/sync/config", syncBody());
    expect(ok.status).to.equal(200);
    expect(ok.body.config.enabled).to.equal(true);
    expect(rig.config().sync?.peerHost).to.equal("10.0.0.2");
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
    await send("PUT", "/sync/config", syncBody());
    expect((await send("POST", "/sync/now", {})).status).to.equal(403);
    expect((await send("POST", "/sync/now", { dryRun: true })).status).to.equal(200);
    expect((await send("POST", "/sync/now", { confirm: true })).status).to.equal(200);
    expect(rig.B.state.get("/ch/1/eq/1g")).to.equal(3);
  });
});
