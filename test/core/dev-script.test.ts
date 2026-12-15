// `npm run dev` starts the server with NODE_ENV=development on every platform: no POSIX-only
// `NAME=value command` prefix in package.json, a small node wrapper instead.

import { expect } from "chai";
import fs from "node:fs";
import path from "node:path";

interface DevServer {
  devEnv: (env?: Record<string, string | undefined>) => Record<string, string | undefined>;
  devCommand: (args?: string[]) => [string, string[]];
}

const root = path.resolve(import.meta.dirname, "..", "..");

describe("npm run dev", () => {
  it("sets NODE_ENV through a node wrapper, not a shell prefix", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as { scripts: Record<string, string> };
    expect(pkg.scripts.dev).to.include("node scripts/dev-server.mjs");
    expect(pkg.scripts.dev).to.not.match(/\b[A-Z_]+=\S/);
  });

  it("runs tsx watch on the server with NODE_ENV=development, the rest of the environment kept", async () => {
    const { devEnv, devCommand } = (await import(path.join(root, "scripts", "dev-server.mjs"))) as DevServer;
    expect(devEnv({ PATH: "/bin", NODE_ENV: "production" })).to.deep.equal({ PATH: "/bin", NODE_ENV: "development" });
    const [command, args] = devCommand(["--clear-screen=false"]);
    expect(command).to.equal(process.execPath);
    expect(args.slice(1)).to.deep.equal(["watch", "src/index.ts", "--clear-screen=false"]);
    expect(fs.existsSync(args[0] ?? "")).to.equal(true);
  });
});
