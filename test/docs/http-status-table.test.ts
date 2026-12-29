// docs/configuration.md's "HTTP status codes" table and the code that applies it agree: every status
// sendRouteError answers is a row of the table, and the 500 row quotes the one message every route
// gives (INTERNAL_ERROR_MESSAGE).

import { expect } from "chai";
import type { Response } from "express";
import fs from "node:fs";
import { INTERNAL_ERROR_MESSAGE } from "../../src/core/http-errors.js";
import { z } from "zod";
import { sendRouteError } from "../../src/plugins/wing/http-routes/shared.js";
import { WingSyncShowModeGateError } from "../../src/plugins/wing/wing-show-mode.js";
import {
  WingConfirmRequiredError,
  WingPluginStoppingError,
  WingRequestError,
  WingTimeoutError,
  WingUnavailableError,
  WingValueError,
} from "../../src/plugins/wing/wing-errors.js";

function zodError(): z.ZodError {
  const parsed = z.object({ port: z.number() }).safeParse({ port: "x" });
  if (parsed.success) {
    throw new Error("expected a refusal");
  }
  return parsed.error;
}

function statusTable(): Map<number, string> {
  const doc = fs.readFileSync(new URL("../../docs/configuration.md", import.meta.url), "utf8");
  const section = doc.split("## HTTP status codes")[1]?.split("\n## ")[0] ?? "";
  const rows = new Map<number, string>();
  for (const line of section.split("\n")) {
    const match = /^\| (\d{3}) \| (.*) \|$/.exec(line);
    if (match) {
      rows.set(Number(match[1]), match[2] as string);
    }
  }
  return rows;
}

function statusOf(err: unknown, otherStatus?: 500 | 502): number {
  let status = 0;
  const res = {
    status(code: number) {
      status = code;
      return this;
    },
    json() {
      return this;
    },
  } as unknown as Response;
  const original = console.error;
  console.error = () => {};
  try {
    sendRouteError(res, err, otherStatus);
  } finally {
    console.error = original;
  }
  return status;
}

describe("docs/configuration.md: the HTTP status table matches the routes", () => {
  const table = statusTable();

  it("lists every status the dashboard routes answer an error with", () => {
    const socket = Object.assign(new Error("connect EHOSTUNREACH"), { code: "EHOSTUNREACH", syscall: "connect" });
    const errors = [
      new WingRequestError("malformed"),
      new WingValueError("out of range"),
      new WingConfirmRequiredError("Show mode is on", ["x"]),
      new WingUnavailableError("not connected"),
      new WingTimeoutError("no reply"),
      socket,
      new WingPluginStoppingError("stopping"),
      new Error("a bug"),
      new WingSyncShowModeGateError([{ kind: "other", text: "x" }]),
      zodError(),
    ];
    expect(errors.map((err) => statusOf(err))).to.deep.equal([400, 422, 403, 502, 502, 502, 503, 500, 403, 422]);
    for (const err of errors) {
      expect(table.has(statusOf(err)), String(statusOf(err))).to.equal(true);
    }
  });

  it("otherStatus 500 (PUT .../sync/config) turns only a WingError of no other kind into a 500", () => {
    expect(statusOf(new WingUnavailableError("not connected"), 500)).to.equal(500);
    expect(statusOf(new WingValueError("out of range"), 500)).to.equal(422);
    expect(statusOf(new WingPluginStoppingError("stopping"), 500)).to.equal(503);
    expect(statusOf(Object.assign(new Error("connect EHOSTUNREACH"), { code: "EHOSTUNREACH", syscall: "connect" }), 500)).to.equal(502);
  });

  it("every dashboard route answers its errors through sendRouteError: none sets a 5xx status of its own", () => {
    const dir = new URL("../../src/plugins/wing/http-routes/", import.meta.url);
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".ts") && f !== "shared.ts")) {
      const source = fs.readFileSync(new URL(file, dir), "utf8");
      expect(source, file).to.not.match(/res\.status\(5\d\d\)/);
    }
  });

  it("quotes the one 500 message, and says a socket error and the plugin stopping where they land", () => {
    expect(table.get(500)).to.include(INTERNAL_ERROR_MESSAGE);
    expect(table.get(502)).to.match(/socket error/);
    expect(table.get(503)).to.match(/stopping/);
  });
});
