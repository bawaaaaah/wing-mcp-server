// PATCH /api/plugins/:id/config: only the settings named, each a path from the config's root and a
// value, laid by the plugin over the config in force when its turn comes (see McpPlugin.patchConfig).
// The route checks the shape; the plugin which settings it lets this route edit, and `expect`.
//
// Before, the dashboard's Config tab could only PUT a whole config, built from its own copy: whatever
// changed elsewhere since (sync turned off, the box map, show mode) was put back as the copy had it.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { expect } from "chai";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Confirmation } from "../../shared/change-asks.js";
import { ConfigStore } from "../../src/core/config-store.js";
import { EventBus } from "../../src/core/event-bus.js";
import { INTERNAL_ERROR_MESSAGE } from "../../src/core/http-errors.js";
import { McpGatewayServer } from "../../src/core/mcp-gateway-server.js";
import { ConfigConflictError, ConfigPatchError, type ConfigLeafEdit, type McpPlugin, type PluginHealth } from "../../src/core/plugin.js";

class OwnRefusal extends Error {}

class LeafPlugin implements McpPlugin {
  readonly name = "Leaf plugin";
  config: Record<string, unknown> = { greeting: "hello", volume: 3 };
  received: ConfigLeafEdit[][] = [];
  confirms: (boolean | undefined)[] = [];
  devices: (number | undefined)[] = [];
  asks: unknown[] = [];
  constructor(readonly id: string) {}
  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  async getHealth(): Promise<PluginHealth> {
    return { status: "HEALTHY" };
  }
  registerTools(_server: McpServer): void {}
  getConfigSchema(): object {
    return { type: "object", properties: { greeting: { type: "string" }, volume: { type: "number" } } };
  }
  getConfig(): unknown {
    return this.config;
  }
  async setConfig(config: unknown): Promise<void> {
    const kind = (config as Record<string, unknown> | null)?.kind;
    if (kind === "crash") {
      throw new Error("ENOENT: /srv/secret/path/config.json");
    }
    if (kind === "own") {
      throw new OwnRefusal("not a greeting");
    }
    if (kind === "gated") {
      throw new ConfigPatchError("Show mode is on.", 403);
    }
    this.config = config as Record<string, unknown>;
  }
  /** The plugin's own errors as the config routes answer them (McpPlugin.configRefusal). */
  configRefusal(err: unknown): ConfigPatchError | undefined {
    return err instanceof OwnRefusal ? new ConfigPatchError(err.message, 422) : undefined;
  }
  async patchConfig(edits: readonly ConfigLeafEdit[], opts: Confirmation = {}): Promise<void> {
    this.received.push([...edits]);
    this.confirms.push(opts.confirm);
    this.devices.push(opts.confirmedDevices);
    this.asks.push(opts.confirmedAsks);
    const first = edits[0]?.path[0];
    if (first === "gated" && opts.confirm !== true) {
      throw new ConfigPatchError("Show mode is on: send it again with confirm: true.", 403, { reasons: ["it moves things"], devices: 0 });
    }
    if (first === "stopping") {
      throw new ConfigPatchError("The plugin is stopping.", 503);
    }
    if (first === "huge") {
      throw new ConfigPatchError("The config would grow too large.", 413);
    }
    const conflicts = edits.filter((e) => e.expect !== undefined && this.config[e.path[0] as string] !== e.expect);
    if (conflicts.length > 0) {
      throw new ConfigConflictError(conflicts.map((e) => ({ path: e.path, expected: e.expect, actual: this.config[e.path[0] as string] })));
    }
    for (const edit of edits) {
      if (edit.path[0] === "refused") {
        throw new ConfigPatchError("refused: not a setting", 422);
      }
      if (edit.path[0] === "crashes") {
        throw new Error("ENOENT: /srv/secret/path/config.json");
      }
      this.config = { ...this.config, [edit.path[0] as string]: edit.value };
    }
  }
}

/** A plugin with no configRefusal at all: whatever its setConfig throws is the server's failure (500). */
class BarePlugin extends LeafPlugin {
  declare configRefusal: never;
  constructor() {
    super("bare");
    Object.defineProperty(this, "configRefusal", { value: undefined });
  }
  override async setConfig(config: unknown): Promise<void> {
    if ((config as Record<string, unknown> | null)?.kind === "plain") {
      throw new Error("bad greeting: /srv/secret/path");
    }
    await super.setConfig(config);
  }
}

/** A plugin that only takes whole configs. */
class WholePlugin extends LeafPlugin {
  declare patchConfig: never;
  constructor() {
    super("whole");
    Object.defineProperty(this, "patchConfig", { value: undefined });
  }
}

describe("PATCH /api/plugins/:id/config", () => {
  let dir: string;
  let server: McpGatewayServer;
  let port: number;
  const leaf = new LeafPlugin("leaf");
  const authToken = "patch-route-token";

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "wing-mcp-patch-route-"));
    const configStore = new ConfigStore({ filePath: path.join(dir, "config.json") });
    await configStore.load();
    server = new McpGatewayServer([leaf, new WholePlugin()], { port: 0, authToken, configStore, eventBus: new EventBus() });
    await server.init();
    port = server.port as number;
  });

  after(async () => {
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    leaf.config = { greeting: "hello", volume: 3 };
    leaf.received = [];
    leaf.confirms = [];
    leaf.devices = [];
    leaf.asks = [];
  });

  const patch = (id: string, body: unknown, token = authToken) =>
    fetch(`http://127.0.0.1:${port}/api/plugins/${id}/config`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  it("hands the plugin the edits, and answers the config in force", async () => {
    const res = await patch("leaf", { edits: [{ path: ["greeting"], value: "bonjour", expect: "hello" }] });
    expect(res.status).to.equal(200);
    expect(await res.json()).to.deep.equal({ config: { greeting: "bonjour", volume: 3 } });
    expect(leaf.received).to.deep.equal([[{ path: ["greeting"], value: "bonjour", expect: "hello" }]]);
  });

  it("answers 409 with the conflicts when a setting is no longer what the client saw", async () => {
    const res = await patch("leaf", { edits: [{ path: ["volume"], value: 5, expect: 2 }] });
    expect(res.status).to.equal(409);
    expect(await res.json()).to.deep.include({ code: "config_conflict", conflicts: [{ path: ["volume"], expected: 2, actual: 3 }] });
    expect(leaf.config.volume).to.equal(3);
  });

  // The statuses harmonised across the gateway: a value refused is 422 (400 is a body the route cannot read).
  it("answers 422 with the plugin's refusal of a value", async () => {
    const res = await patch("leaf", { edits: [{ path: ["refused"], value: 1 }] });
    expect(res.status).to.equal(422);
    expect(((await res.json()) as { error: string }).error).to.match(/not a setting/);
  });

  it("answers anything else the plugin throws with 500 and a generic message, never the error's own words", async () => {
    const res = await patch("leaf", { edits: [{ path: ["crashes"], value: 1 }] });
    expect(res.status).to.equal(500);
    const { error } = (await res.json()) as { error: string };
    expect(error).to.not.match(/ENOENT|secret/);
  });

  // As the Sync and Bridge routes answer show mode: 403 with `reasons`, then the same with confirm: true.
  it("answers the plugin's own status: show mode's 403 with its reasons, passed confirm: true when sent", async () => {
    const refused = await patch("leaf", { edits: [{ path: ["gated"], value: 1 }] });
    expect(refused.status).to.equal(403);
    expect(await refused.json()).to.deep.equal({ error: "Show mode is on: send it again with confirm: true.", reasons: ["it moves things"], devices: 0 });
    const confirmed = await patch("leaf", { edits: [{ path: ["gated"], value: 1 }], confirm: true, confirmedDevices: 0, confirmedAsks: [{ ask: "it moves things" }] });
    expect(confirmed.status).to.equal(200);
    expect(leaf.confirms).to.deep.equal([undefined, true]);
    expect(leaf.asks).to.deep.equal([undefined, [{ ask: "it moves things" }]]);
    expect((await patch("leaf", { edits: [{ path: ["gated"], value: 1 }], confirm: true, confirmedAsks: "all" })).status).to.equal(400);
    expect(leaf.devices, "0 is a number like any other").to.deep.equal([undefined, 0]);
    expect((await patch("leaf", { edits: [{ path: ["gated"], value: 1 }], confirm: true, confirmedDevices: -1 })).status).to.equal(400);
    expect((await patch("leaf", { edits: [{ path: ["stopping"], value: 1 }] })).status).to.equal(503);
    expect((await patch("leaf", { edits: [{ path: ["greeting"], value: 1 }], confirm: "yes" })).status).to.equal(400);
  });

  it("spells out a malformed body's issues (no raw JSON of them)", async () => {
    const res = await patch("leaf", { edits: [{ path: ["greeting"] }] });
    const { error } = (await res.json()) as { error: string };
    expect(error).to.match(/edits\.0: each edit needs a value/).and.not.match(/"code"/);
  });

  it("refuses a body that is not a list of edits, without asking the plugin", async () => {
    for (const body of [
      {},
      { edits: [] },
      { greeting: "x" },
      { edits: [{ path: [], value: 1 }] },
      { edits: [{ path: "greeting", value: 1 }] },
      { edits: [{ path: ["greeting"] }] },
      { edits: [{ path: ["__proto__"], value: 1 }] },
      { edits: [{ path: ["constructor"], value: 1 }] },
      { edits: [{ path: ["prototype", "x"], value: 1 }] },
      { edits: [{ path: ["greeting"], value: 1, extra: true }] },
      { edits: [{ path: ["greeting"], value: "a" }, { path: ["greeting"], value: "b" }] },
    ]) {
      const res = await patch("leaf", body);
      expect(res.status, JSON.stringify(body)).to.equal(400);
    }
    expect(leaf.received).to.deep.equal([]);
  });

  // Only the setting's own name is filtered: a preset may be called "constructor" (the plugin keeps
  // its presets without a prototype and refuses __proto__ itself).
  it("hands the plugin a deeper segment named like a prototype key", async () => {
    const res = await patch("leaf", { edits: [{ path: ["boxPresets", "constructor"], value: 1 }] });
    expect(res.status).to.equal(200);
    expect(leaf.received).to.deep.equal([[{ path: ["boxPresets", "constructor"], value: 1 }]]);
  });

  // A dry run goes in the body, where a route takes one: one asked for in the query was ignored, and the change saved.
  it("refuses a dryRun in the query (400), PATCH or PUT, without asking the plugin", async () => {
    const before = leaf.config;
    for (const [method, body] of [["PATCH", { edits: [{ path: ["greeting"], value: "x" }] }], ["PUT", { greeting: "x" }]] as const) {
      const res = await fetch(`http://127.0.0.1:${port}/api/plugins/leaf/config?dryRun=1`, {
        method,
        headers: { Authorization: `Bearer ${authToken}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(res.status, method).to.equal(400);
      expect(((await res.json()) as { error: string }).error).to.match(/^dryRun: /);
    }
    expect(leaf.received).to.deep.equal([]);
    expect(leaf.config).to.equal(before);
  });

  it("refuses a dryRun in the body too, for a plugin that takes none, and in the query of any write route of the API", async () => {
    const before = leaf.config;
    const send = async (method: string, route: string, body: object) => {
      const res = await fetch(`http://127.0.0.1:${port}/api${route}`, { method, headers: { Authorization: `Bearer ${authToken}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
      return { status: res.status, error: ((await res.json()) as { error?: string }).error };
    };
    for (const key of ["dryRun", "dry_run"]) {
      expect(await send("PATCH", "/plugins/leaf/config", { edits: [{ path: ["greeting"], value: "x" }], [key]: true })).to.deep.include({ status: 400 });
      expect(await send("PUT", "/plugins/leaf/config", { greeting: "x", [key]: true })).to.deep.equal({ status: 400, error: `${key}: this route takes no dry run, and nothing was changed.` });
      expect(await send("PUT", "/tools", { [key]: true })).to.deep.include({ status: 400 });
      expect((await send("PUT", `/tools?${key}=1`, {})).error).to.match(/^dryRun: not taken in the query/);
      expect((await send("POST", `/auth/ws-ticket?${key}=1`, {})).error).to.match(/^dryRun: not taken in the query/);
    }
    expect(leaf.received).to.deep.equal([]);
    expect(leaf.config).to.equal(before);
  });

  it("a dry run is handed to the plugin that takes one, nothing patched: its answer beside the config; refused as a patch is; a misspelled one a 400", async () => {
    const looked: unknown[] = [];
    const asks = { showMode: false, reasons: ["x will be turned off"], devices: 2, told: [{ ask: "x" }] };
    (leaf as McpPlugin).dryRunPatch = async (edits) => {
      looked.push(edits);
      if (edits[0]?.value === "bad") {
        throw new ConfigPatchError("greeting: refused", 422);
      }
      return asks;
    };
    try {
      const edits = [{ path: ["greeting"], value: "x", expect: "hello" }];
      const res = await patch("leaf", { edits, dryRun: true });
      expect([res.status, await res.json()]).to.deep.equal([200, { config: leaf.config, asks }]);
      expect((await patch("leaf", { edits: [{ path: ["greeting"], value: "bad" }], dryRun: true })).status).to.equal(422);
      for (const body of [{ edits, dry_run: true }, { edits, dryRun: "true" }]) {
        expect((await patch("leaf", body)).status, JSON.stringify(body)).to.equal(400);
      }
      expect(looked).to.deep.equal([edits, [{ path: ["greeting"], value: "bad" }]]);
      expect(leaf.received).to.deep.equal([]);
      expect((await patch("leaf", { edits, dryRun: false })).status).to.equal(200);
      expect(leaf.received).to.have.length(1);
    } finally {
      delete (leaf as McpPlugin).dryRunPatch;
    }
  });

  it("answers the plugin's 413 as it is", async () => {
    const res = await patch("leaf", { edits: [{ path: ["huge"], value: 1 }] });
    expect(res.status).to.equal(413);
  });

  it("answers 405 for a plugin that only takes whole configs, 404 for an unknown one, 401 without the token", async () => {
    expect((await patch("whole", { edits: [{ path: ["greeting"], value: "x" }] })).status).to.equal(405);
    expect((await patch("nope", { edits: [{ path: ["greeting"], value: "x" }] })).status).to.equal(404);
    expect((await patch("leaf", { edits: [{ path: ["greeting"], value: "x" }] }, "wrong")).status).to.equal(401);
  });
});

describe("PUT /api/plugins/:id/config: the same statuses as PATCH", () => {
  let dir: string;
  let server: McpGatewayServer;
  let port: number;
  const leaf = new LeafPlugin("leaf");
  const authToken = "put-route-token";

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "wing-mcp-put-route-"));
    const configStore = new ConfigStore({ filePath: path.join(dir, "config.json") });
    await configStore.load();
    server = new McpGatewayServer([leaf, new BarePlugin()], { port: 0, authToken, configStore, eventBus: new EventBus() });
    await server.init();
    port = server.port as number;
  });

  after(async () => {
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const put = async (body: unknown, id = "leaf"): Promise<{ status: number; body: Record<string, unknown> }> => {
    const res = await fetch(`http://127.0.0.1:${port}/api/plugins/${id}/config`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${authToken}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  it("answers the plugin's own error as its configRefusal reads it (422 a value refused)", async () => {
    expect(await put({ kind: "own" })).to.deep.equal({ status: 422, body: { error: "not a greeting" } });
  });

  it("answers a ConfigPatchError with its status (show mode's 403)", async () => {
    expect(await put({ kind: "gated" })).to.deep.equal({ status: 403, body: { error: "Show mode is on." } });
  });

  it("answers anything else with 500 and a generic message (was a 400 with the error's own words)", async () => {
    const out = await put({ kind: "crash" });
    expect(out.status).to.equal(500);
    expect(String(out.body.error)).to.not.match(/ENOENT|secret/);
  });

  it("answers a plain Error from a plugin without configRefusal with 500 and the generic message (McpPlugin.setConfig)", async () => {
    const original = console.error;
    console.error = () => {};
    try {
      expect(await put({ kind: "plain" }, "bare")).to.deep.equal({ status: 500, body: { error: INTERNAL_ERROR_MESSAGE } });
    } finally {
      console.error = original;
    }
  });

  it("answers a body that is not JSON with 400", async () => {
    const res = await fetch(`http://127.0.0.1:${port}/api/plugins/leaf/config`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${authToken}`, "Content-Type": "application/json" },
      body: "{not json",
    });
    expect(res.status).to.equal(400);
  });
});
