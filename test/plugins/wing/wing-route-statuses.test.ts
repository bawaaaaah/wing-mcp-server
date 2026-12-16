// The statuses every dashboard route answers an error with (http-routes/shared.ts, sendRouteError):
// 400 a request that cannot be read, 422 a value refused, 403 show mode (with `reasons` when a
// confirm can follow), 502 the console, 500 the server's own failure with a generic message.

import { expect } from "chai";
import type { Response } from "express";
import { z } from "zod";
import { INTERNAL_ERROR_MESSAGE, sendRouteError } from "../../../src/plugins/wing/http-routes/shared.js";
import {
  WingConfirmRequiredError,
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
    const gate = answered(new WingSyncShowModeGateError(["turns sync on"]));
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

  it("PUT /sync/config: a body that is not the whole settings is malformed (400), not a value refused", () => {
    expect(() => syncConfigFromBody("nope")).to.throw(WingRequestError);
    expect(() => syncConfigFromBody({ peerHost: "10.0.0.2" })).to.throw(WingRequestError);
  });
});
