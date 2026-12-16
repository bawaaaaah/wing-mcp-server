// docs/configuration.md's "HTTP status codes" table and the code that applies it agree: every status
// sendRouteError answers is a row of the table, and the 500 row quotes the one message every route
// gives (INTERNAL_ERROR_MESSAGE).

import { expect } from "chai";
import type { Response } from "express";
import fs from "node:fs";
import path from "node:path";
import { INTERNAL_ERROR_MESSAGE } from "../../src/core/http-errors.js";
import { sendRouteError } from "../../src/plugins/wing/http-routes/shared.js";
import {
  WingConfirmRequiredError,
  WingPluginStoppingError,
  WingRequestError,
  WingTimeoutError,
  WingUnavailableError,
  WingValueError,
} from "../../src/plugins/wing/wing-errors.js";

function statusTable(): Map<number, string> {
  const doc = fs.readFileSync(path.join(process.cwd(), "docs", "configuration.md"), "utf8");
  const section = doc.split("## HTTP status codes")[1]?.split("\n## ")[0] ?? "";
  const rows = new Map<number, string>();
  for (const line of section.split("\n")) {
    const match = /^\| (\d{3}) \| (.*) \|$/.exec(line);
    if (match) rows.set(Number(match[1]), match[2] as string);
  }
  return rows;
}

function statusOf(err: unknown): number {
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
    sendRouteError(res, err);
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
    ];
    expect(errors.map(statusOf)).to.deep.equal([400, 422, 403, 502, 502, 502, 503, 500]);
    for (const err of errors) expect(table.has(statusOf(err)), String(statusOf(err))).to.equal(true);
  });

  it("quotes the one 500 message, and says a socket error and the plugin stopping where they land", () => {
    expect(table.get(500)).to.include(INTERNAL_ERROR_MESSAGE);
    expect(table.get(502)).to.match(/socket error/);
    expect(table.get(503)).to.match(/stopping/);
  });
});
