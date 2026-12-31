// A regex lookbehind is a syntax error to Safari before 16.4 (an iPad on iPadOS 15): one in the dashboard's
// bundle, and the whole page stays white.

import { expect } from "chai";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

describe("The dashboard's sources", () => {
  it("have no regex lookbehind, which an older Safari cannot read", () => {
    // What it is built from: its own sources, and those it shares with the server.
    const sources = ["web/src", "shared"].flatMap((folder) => fs.readdirSync(path.join(root, folder), { recursive: true, encoding: "utf8" }).map((file) => path.join(folder, file)));
    const read = sources.filter((file) => /\.(?:ts|tsx|js|css|html)$/.test(file));
    expect(read).to.include(path.join("web", "src", "pages", "WingBridgeTab.tsx"));
    expect(read.filter((file) => /\(\?<[=!]/.test(fs.readFileSync(path.join(root, file), "utf8")))).to.deep.equal([]);
  });
});
