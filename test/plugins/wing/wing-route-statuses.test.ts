// The statuses every dashboard route answers an error with (http-routes/shared.ts, sendRouteError):
// 400 a request that cannot be read, 422 a value refused, 403 show mode (with `reasons` when a
// confirm can follow), 502 the console, 500 the server's own failure with a generic message.

import { expect } from "chai";
import express, { type Response } from "express";
import type { Server } from "node:http";
import { z } from "zod";
import { INTERNAL_ERROR_MESSAGE as CORE_INTERNAL_ERROR_MESSAGE } from "../../../src/core/http-errors.js";
import { registerParamPanelsRoutes } from "../../../src/plugins/wing/http-routes/param-panels.js";
import { registerScenesPresetsRoutes } from "../../../src/plugins/wing/http-routes/scenes-presets.js";
import { INTERNAL_ERROR_MESSAGE, sendRouteError } from "../../../src/plugins/wing/http-routes/shared.js";
import type { WingPluginContext } from "../../../src/plugins/wing/wing-plugin.js";
import {
  WingConfirmRequiredError,
  WingPluginStoppingError,
  WingRequestError,
  WingSyncOffNotSavedError,
  WingTimeoutError,
  WingUnavailableError,
  WingValueError,
} from "../../../src/plugins/wing/wing-errors.js";
import { WingSyncShowModeGateError } from "../../../src/plugins/wing/wing-show-mode.js";
import { syncConfigFromBody } from "../../../src/plugins/wing/wing-sync-ops.js";

function answered(err: unknown, otherStatus?: 500 | 502): { status: number; body: unknown } {
  const out = { status: 0, body: undefined as unknown };
  const res = {
    status(code: number) {
      out.status = code;
      return this;
    },
    json(body: unknown) {
      out.body = body;
      return this;
    },
  } as unknown as Response;
  sendRouteError(res, err, otherStatus);
  return out;
}

describe("Dashboard routes: one status per kind of error", () => {
  it("400 for a request that cannot be read", () => {
    expect(answered(new WingRequestError("sync: the body must be a JSON object"))).to.deep.equal({ status: 400, body: { error: "sync: the body must be a JSON object" } });
  });

  it("422 for a value refused, a config's issues included", () => {
    expect(answered(new WingValueError("fader out of range")).status).to.equal(422);
    const issues = z.object({ port: z.number().max(10) }).safeParse({ port: 99 });
    expect(issues.success).to.equal(false);
    const zod = answered(issues.error);
    expect(zod.status).to.equal(422);
    expect((zod.body as { error: string }).error).to.match(/port/);
  });

  it("403 for show mode: with its reasons when confirm: true can follow, without them on a path that has none", () => {
    expect(answered(new WingConfirmRequiredError("Show mode is on", ["turns sync on"]))).to.deep.equal({
      status: 403,
      body: { error: "Show mode is on", reasons: ["turns sync on"] },
    });
    const gate = answered(new WingSyncShowModeGateError([{ kind: "other", text: "turns sync on" }]));
    expect(gate.status).to.equal(403);
    expect(gate.body).to.not.have.property("reasons");
  });

  it("502 for the console (unreachable, no answer in time), or the route's own status for its other failures, with the error's code", () => {
    expect(answered(new WingUnavailableError("console not connected")).status).to.equal(502);
    expect(answered(new WingTimeoutError("no reply")).status).to.equal(502);
    expect(answered(new WingSyncOffNotSavedError("disk full"), 500)).to.deep.include({ status: 500 });
    expect((answered(new WingSyncOffNotSavedError("disk full"), 500).body as { code: string }).code).to.equal("sync_off_not_saved");
  });

  it("500 with a generic message for anything else: the error's own words stay in the log", () => {
    const original = console.error;
    console.error = () => {};
    try {
      expect(answered(new Error("EACCES: /srv/private/data/config.json"))).to.deep.equal({ status: 500, body: { error: INTERNAL_ERROR_MESSAGE } });
      expect(answered(new TypeError("Cannot read properties of undefined"), 502)).to.deep.equal({ status: 500, body: { error: INTERNAL_ERROR_MESSAGE } });
    } finally {
      console.error = original;
    }
  });

  it("503 for the plugin stopping, whatever status the route gives its other failures", () => {
    const stopping = new WingPluginStoppingError("The Wing plugin is stopping: this change was not saved.");
    expect(answered(stopping)).to.deep.equal({ status: 503, body: { error: stopping.message } });
    expect(answered(stopping, 500).status).to.equal(503);
  });

  it("502 for a socket error towards the console; a file's system error stays the server's 500", () => {
    const refused = Object.assign(new Error("connect ECONNREFUSED 10.0.0.2:2223"), { code: "ECONNREFUSED", syscall: "connect" });
    expect(answered(refused)).to.deep.equal({ status: 502, body: { error: "connect ECONNREFUSED 10.0.0.2:2223", code: "ECONNREFUSED" } });
    const original = console.error;
    console.error = () => {};
    try {
      const file = Object.assign(new Error("EACCES: permission denied, open '/srv/private/x'"), { code: "EACCES", syscall: "open" });
      expect(answered(file)).to.deep.equal({ status: 500, body: { error: INTERNAL_ERROR_MESSAGE } });
      // A code alone (no syscall) is not a socket error either.
      expect(answered(Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT" })).status).to.equal(500);
    } finally {
      console.error = original;
    }
  });

  it("one wording for a 500, the gateway's and the dashboard routes'", () => {
    expect(INTERNAL_ERROR_MESSAGE).to.equal(CORE_INTERNAL_ERROR_MESSAGE);
  });

  it("PUT /sync/config: a body that is not the whole settings is malformed (400), not a value refused", () => {
    expect(() => syncConfigFromBody("nope")).to.throw(WingRequestError);
    expect(() => syncConfigFromBody({ peerHost: "10.0.0.2" })).to.throw(WingRequestError);
  });
});

describe("Dashboard routes: every catch goes through sendRouteError", () => {
  let server: Server;
  let base: string;
  let failWith: unknown;

  before(async () => {
    const fail = async (): Promise<never> => {
      throw failWith;
    };
    const ctx = { client: { describe: fail, dump: fail }, presetStore: { list: fail } } as unknown as WingPluginContext;
    const app = express();
    const router = express.Router();
    registerParamPanelsRoutes(router, ctx);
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

  async function get(path: string): Promise<{ status: number; body: unknown }> {
    const res = await fetch(`${base}${path}`);
    return { status: res.status, body: await res.json() };
  }

  for (const path of ["/channels/1/eq", "/presets"]) {
    it(`GET ${path}: the console unreachable 502, a bug 500 with the generic message (was 502 with the error's words)`, async () => {
      failWith = new WingUnavailableError("console not connected");
      expect(await get(path)).to.deep.equal({ status: 502, body: { error: "console not connected" } });
      failWith = new WingPluginStoppingError("stopping");
      expect((await get(path)).status).to.equal(503);
      const original = console.error;
      console.error = () => {};
      try {
        failWith = new TypeError("Cannot read properties of undefined (reading '/srv/x')");
        expect(await get(path)).to.deep.equal({ status: 500, body: { error: INTERNAL_ERROR_MESSAGE } });
      } finally {
        console.error = original;
      }
    });
  }
});
