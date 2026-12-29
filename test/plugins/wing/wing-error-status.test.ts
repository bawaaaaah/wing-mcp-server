// One error -> status scale for the routes and a config save's refusal (statusOf), a socket error
// recognised when it comes wrapped (a dual-stack connect's AggregateError), the OSC client's send
// failures as the console out of reach, and GET /scenes answering a server bug as one.

import { expect } from "chai";
import { failureInBody, type ConsoleFailure } from "../../../shared/console-failure.js";
import express from "express";
import type { Server } from "node:http";
import { EventBus } from "../../../src/core/event-bus.js";
import { INTERNAL_ERROR_MESSAGE } from "../../../src/core/http-errors.js";
import { ConfigPatchError } from "../../../src/core/plugin.js";
import { listenFailure } from "../../../src/plugins/wing/wing-bridge.js";
import { consoleFailureOf, errnoCode, isNetworkError, statusOf } from "../../../src/plugins/wing/wing-error-status.js";
import { WingOscTimeoutError, WingTimeoutError, WingUnavailableError } from "../../../src/plugins/wing/wing-errors.js";
import { WingOscClient } from "../../../src/plugins/wing/wing-osc-client.js";
import { WingPlugin, type WingPluginContext } from "../../../src/plugins/wing/wing-plugin.js";
import { registerScenesPresetsRoutes } from "../../../src/plugins/wing/http-routes/scenes-presets.js";

/** What a dual-stack connect rejects with: the code on the aggregate, each address's syscall inside. */
function dualStackFailure(): Error {
  const v6 = Object.assign(new Error("connect EAFNOSUPPORT ::1:2223"), { code: "EAFNOSUPPORT", syscall: "connect" });
  const v4 = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:2223"), { code: "ECONNREFUSED", syscall: "connect" });
  return Object.assign(new AggregateError([v6, v4], "connect failed"), { code: "EAFNOSUPPORT" });
}

describe("statusOf: one scale for routes and config saves", () => {
  it("reads a dual-stack connect's AggregateError (a code, the syscalls inside) as a socket error: 502", () => {
    const err = dualStackFailure();
    expect(isNetworkError(err)).to.equal(true);
    expect(statusOf(err).status).to.equal(502);
    expect(errnoCode(err)).to.equal("EAFNOSUPPORT");
    expect(errnoCode(new AggregateError([Object.assign(new Error("x"), { code: "EADDRINUSE" })]))).to.equal("EADDRINUSE");
    expect(errnoCode(new Error("plain"))).to.equal(null);
    // A file's error (no syscall anywhere) stays the server's own.
    expect(isNetworkError(Object.assign(new Error("ENOENT"), { code: "ENOENT" }))).to.equal(false);
  });

  it("consoleFailureOf: a code for each way a console cannot be asked, none for the rest; statusOf answers with it", () => {
    const dns = Object.assign(new Error("getaddrinfo ENOTFOUND wing-b.local"), { code: "ENOTFOUND", syscall: "getaddrinfo", hostname: "wing-b.local" });
    const refused = Object.assign(new Error("connect ECONNREFUSED 10.0.0.2:2222"), { code: "ECONNREFUSED", syscall: "connect" });
    const coded: [Error, ConsoleFailure][] = [
      [dns, { code: "ENOTFOUND", host: "wing-b.local" }],
      [refused, { code: "ECONNREFUSED" }],
      [dualStackFailure(), { code: "EAFNOSUPPORT" }],
      [new AggregateError([refused], "all failed"), { code: "ECONNREFUSED" }],
      [new WingUnavailableError("WING OSC send failed: getaddrinfo ENOTFOUND wing-b.local", { cause: dns }), { code: "ENOTFOUND", host: "wing-b.local" }],
      [new WingOscTimeoutError("WING OSC request timed out after 1000ms"), { code: "osc_timeout" }],
      [new WingOscTimeoutError("The console could not be reached: getaddrinfo ENOTFOUND wing-b.local", { cause: dns }), { code: "ENOTFOUND", host: "wing-b.local" }],
      [Object.assign(new Error("send EACCES 10.0.0.255:2223"), { code: "EACCES", syscall: "send" }), { code: "EACCES" }],
    ];
    for (const [err, failure] of coded) {
      expect(consoleFailureOf(err), err.message).to.deep.equal(failure);
      const { status, message, internal, ...said } = statusOf(err);
      expect({ status, message, internal }, err.message).to.deep.equal({ status: 502, message: err.message, internal: false });
      expect(said, err.message).to.deep.equal(failure);
      // What a client reads back from the body is the failure itself.
      expect(failureInBody({ error: message, ...said }), err.message).to.deep.equal(failure);
    }
    const others = [
      new WingTimeoutError("console B did not answer the bulk-set"),
      new Error("connect ECONNREFUSED, in words only"),
      Object.assign(new Error("bind EADDRNOTAVAIL"), { code: "EADDRNOTAVAIL", syscall: "bind" }),
      // A file's, not the network's.
      Object.assign(new Error("EACCES: permission denied, open '/x'"), { code: "EACCES", syscall: "open" }),
      "ECONNREFUSED",
      null,
    ];
    for (const err of others) {
      expect(consoleFailureOf(err), String(err)).to.equal(null);
    }
    for (const body of [{ error: "x" }, { error: "x", code: "sync_off_not_saved" }, null, "osc_timeout"]) {
      expect(failureInBody(body), JSON.stringify(body)).to.equal(null);
    }
  });

  // Review of 4345fe8: EADDRNOTAVAIL / EAFNOSUPPORT on a bind (an interface that is not this
  // machine's) answered 502, "the console did not answer", for a setting of this server's own.
  it("this server's own socket failing on its side (a bind) is a 500 in its own words, not the console's 502", () => {
    const bind = Object.assign(new Error("bind EADDRNOTAVAIL 203.0.113.9"), { code: "EADDRNOTAVAIL", syscall: "bind" });
    expect(isNetworkError(bind)).to.equal(false);
    expect(statusOf(bind)).to.deep.include({ status: 500, internal: false });
    expect(statusOf(bind).message).to.include("bind EADDRNOTAVAIL 203.0.113.9");
    const family = new AggregateError([Object.assign(new Error("bind EAFNOSUPPORT ::1"), { code: "EAFNOSUPPORT", syscall: "bind" })], "x");
    expect(statusOf(family).status).to.equal(500);
    expect(statusOf(family).internal).to.equal(false);
    // The same codes on a connect or a send stay the console out of reach.
    const connect = Object.assign(new Error("connect EADDRNOTAVAIL 10.0.0.2:2223"), { code: "EADDRNOTAVAIL", syscall: "connect" });
    expect(statusOf(connect).status).to.equal(502);
    expect(statusOf(dualStackFailure()).status).to.equal(502);
  });

  it("a listen failure wrapped in an AggregateError is said in words", () => {
    const wrapped = new AggregateError([Object.assign(new Error("listen EADDRINUSE"), { code: "EADDRINUSE", syscall: "listen" })]);
    expect(listenFailure("OSC bridge", 2223, wrapped)).to.match(/port 2223 is already in use/);
  });

  it("a config save refused with a raw socket error answers 502, as a route does (it was a 500)", () => {
    const plugin = new WingPlugin({ get: () => undefined, set: async () => {} }, new EventBus());
    const socket = Object.assign(new Error("connect EHOSTUNREACH 10.0.0.2:2223"), { code: "EHOSTUNREACH", syscall: "connect" });
    const refusal = plugin.configRefusal(socket);
    expect(refusal).to.be.instanceOf(ConfigPatchError);
    expect(refusal?.status).to.equal(502);
    expect(plugin.configRefusal(dualStackFailure())?.status).to.equal(502);
    const original = console.error;
    console.error = () => {};
    try {
      expect(plugin.configRefusal(new TypeError("a bug"))?.status).to.equal(500);
      expect(plugin.configRefusal(new TypeError("a bug"))?.message).to.equal(INTERNAL_ERROR_MESSAGE);
    } finally {
      console.error = original;
    }
  });
});

describe("WingOscClient: a send the socket refuses at once", () => {
  const refusing = (code: string) => ({
    send: () => {
      throw Object.assign(new Error(`send ${code}`), { code });
    },
  });

  for (const code of ["ERR_SOCKET_DGRAM_NOT_RUNNING", "EINVAL", "EPERM"]) {
    it(`${code}: a WingUnavailableError (502), for a write and for a read`, async () => {
      const client = new WingOscClient({ host: "127.0.0.1", port: 1, requestTimeoutMs: 200 });
      (client as unknown as { udpPort: unknown }).udpPort = refusing(code);
      const write = await client.set("/ch/1/fdr", 0).then(
        () => null,
        (err: unknown) => err,
      );
      expect(write).to.be.instanceOf(WingUnavailableError);
      expect((write as Error).message).to.include(code);
      expect(statusOf(write).status).to.equal(502);
      const read = await client.get("/ch/1/fdr").then(
        () => null,
        (err: unknown) => err,
      );
      expect(read).to.be.instanceOf(WingUnavailableError);
      (client as unknown as { udpPort: unknown }).udpPort = null;
      await client.close();
    });
  }
});

describe("GET /scenes: a failure answered for what it is", () => {
  let server: Server;
  let base = "";
  let fail: () => never = () => {
    throw new Error("unset");
  };
  const logged: unknown[][] = [];
  const original = console.error;

  before(async () => {
    const ctx = {
      client: {
        describe: async () => fail(),
        get: async () => fail(),
      },
    } as unknown as WingPluginContext;
    const app = express();
    const router = express.Router();
    registerScenesPresetsRoutes(router, ctx);
    app.use(router);
    server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const address = server.address();
    base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  });
  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  beforeEach(() => {
    logged.length = 0;
    console.error = (...args: unknown[]) => void logged.push(args);
  });
  afterEach(() => {
    console.error = original;
  });

  it("a server bug: 500 with the generic message, logged (never 'console not answering')", async () => {
    fail = () => {
      throw new TypeError("Cannot read properties of undefined");
    };
    const res = await fetch(`${base}/scenes`);
    expect(res.status).to.equal(500);
    expect(((await res.json()) as { error: string }).error).to.equal(INTERNAL_ERROR_MESSAGE);
    expect(logged.length).to.be.greaterThan(0);
  });

  it("the console out of reach: 502 with its own words", async () => {
    fail = () => {
      throw new WingOscTimeoutError("WING OSC request timed out after 1000ms");
    };
    const res = await fetch(`${base}/scenes`);
    expect(res.status).to.equal(502);
    expect(await res.json()).to.deep.equal({ error: "WING OSC request timed out after 1000ms", code: "osc_timeout" });
  });
});
