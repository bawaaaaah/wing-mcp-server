import { expect } from "chai";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { McpGatewayServer } from "../../src/core/mcp-gateway-server.js";
import { ConfigStore } from "../../src/core/config-store.js";
import { EventBus } from "../../src/core/event-bus.js";

describe("dashboard fallback", () => {
  let dir: string;
  let server: McpGatewayServer;
  let base: string;

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "wing-mcp-dash-"));
    fs.mkdirSync(path.join(dir, "dist"));
    fs.writeFileSync(path.join(dir, "dist", "index.html"), "<!doctype html><title>dash</title>");
    fs.writeFileSync(path.join(dir, "dist", "real.txt"), "real");
    const configStore = new ConfigStore({ filePath: path.join(dir, "config.json") });
    await configStore.load();
    server = new McpGatewayServer([], {
      port: 0,
      authToken: "t".repeat(24),
      configStore,
      eventBus: new EventBus(),
      dashboardDistPath: path.join(dir, "dist"),
    });
    await server.init();
    base = "http://127.0.0.1:" + (server.port as number);
  });

  after(async () => {
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("serves index.html for SPA routes", async () => {
    for (const p of ["/", "/wing", "/wing/sync"]) {
      const res = await fetch(base + p);
      expect(res.status, p).to.equal(200);
      expect(res.headers.get("content-type")).to.match(/text\/html/);
    }
  });

  it("answers 404, not index.html, for a missing file", async () => {
    for (const p of ["/favicon.ico", "/apple-touch-icon.png", "/robots.txt"]) {
      const res = await fetch(base + p);
      expect(res.status, p).to.equal(404);
      expect(res.headers.get("content-type")).to.not.match(/text\/html/);
    }
  });

  it("still serves a file that exists", async () => {
    const res = await fetch(base + "/real.txt");
    expect(res.status).to.equal(200);
    expect(await res.text()).to.equal("real");
  });
});
