import { expect } from "chai";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDashboardRoute, McpGatewayServer } from "../../src/core/mcp-gateway-server.js";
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
      manageSignals: false,
      log: () => undefined,
    });
    await server.init();
    expect(server.port).to.be.a("number");
    base = `http://127.0.0.1:${String(server.port)}`;
  });

  after(async () => {
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("serves index.html for SPA routes", async () => {
    for (const p of ["/", "/wing", "/wing/sync", "/wing/sync/", "/v1.2/route"]) {
      const res = await fetch(base + p);
      expect(res.status, p).to.equal(200);
      expect(res.headers.get("content-type")).to.match(/text\/html/);
    }
  });

  // The app then shows its own 404 page for the first two; /wing/%2F%2Fevil.com is an unknown tab to
  // its router (see wing-tabs.test.ts), sent to /wing within the app.
  it("serves the app (no server redirect) for an address with an empty segment", async () => {
    for (const p of ["//evil.com", "/wing//evil.com", "/wing/%2F%2Fevil.com"]) {
      const res = await fetch(base + p, { redirect: "manual" });
      expect(res.status, p).to.equal(200);
      expect(res.headers.get("location"), p).to.equal(null);
      expect(await res.text(), p).to.include("<title>dash</title>");
    }
  });

  it("answers 404, not index.html, for a missing file", async () => {
    for (const p of ["/favicon.ico", "/apple-touch-icon.png", "/robots.txt", "/assets/x.js.map"]) {
      const res = await fetch(base + p);
      expect(res.status, p).to.equal(404);
      expect(res.headers.get("content-type")).to.not.match(/text\/html/);
    }
  });

  it("answers HEAD like GET for SPA routes and 404 for the rest", async () => {
    expect((await fetch(base + "/wing", { method: "HEAD" })).status).to.equal(200);
    expect((await fetch(base + "/favicon.ico", { method: "HEAD" })).status).to.equal(404);
  });

  it("answers 404 for dotfiles and dot directories", async () => {
    for (const p of ["/.env", "/.git/config", "/.well-known/security", "/wing/.hidden", "/%2eenv", "/favicon%2eico", "/%"]) {
      expect((await fetch(base + p)).status, p).to.equal(404);
    }
  });

  it("leaves /api and /mcp to their own handlers, in any case", async () => {
    for (const p of ["/api/nothing-here", "/API/nope", "/mcp/nothing-here", "/api"]) {
      const res = await fetch(base + p);
      const body = await res.text();
      expect(body, p).to.not.include("<title>dash</title>");
      expect(body, p).to.not.equal("Not found");
    }
  });

  it("judges /api and /mcp on the whole first segment: /apix, /apiary/x and /mcpx are dashboard routes", async () => {
    for (const p of ["/apix", "/apiary/x", "/mcpx", "/MCPX/y"]) {
      const res = await fetch(base + p);
      expect(res.status, p).to.equal(200);
      expect(await res.text(), p).to.include("<title>dash</title>");
    }
    for (const p of ["/api/", "/mcp", "/Api/x"]) {
      expect(await (await fetch(base + p)).text(), p).to.not.include("<title>dash</title>");
    }
  });

  it("still serves a file that exists", async () => {
    const res = await fetch(base + "/real.txt");
    expect(res.status).to.equal(200);
    expect(await res.text()).to.equal("real");
  });
});

describe("isDashboardRoute", () => {
  it("takes a path with no extension and no dot segment as a route", () => {
    for (const p of ["/", "/wing", "/wing/", "/wing/sync", "/v1.2/route", "/a..b/c", "/wing/%20x"]) {
      expect(isDashboardRoute(p), p).to.equal(true);
    }
    // An empty segment names no file: the app answers it (its 404 page, or /wing for an unknown tab), whatever its last segment.
    for (const p of ["//evil.com", "/wing//evil.com", "/wing/%2F%2Fevil.com", "/wing/%2f%2fevil.com"]) {
      expect(isDashboardRoute(p), p).to.equal(true);
    }
    for (const p of ["//.env", "/wing//.git/config"]) {
      expect(isDashboardRoute(p), p).to.equal(false);
    }
  });

  it("takes a file name, a dot segment or a bad escape as no route", () => {
    for (const p of ["/favicon.ico", "/assets/x.js.map", "/.env", "/.git/config", "/wing/.hidden", "/%2eenv", "/favicon%2eico", "/x/%2E%2E/y", "/%", "/%zz"]) {
      expect(isDashboardRoute(p), p).to.equal(false);
    }
  });
});
