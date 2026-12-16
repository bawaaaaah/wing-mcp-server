// How the real-Chrome tests find a Chrome (chrome.ts), and that REQUIRE_CHROME=1 turns "none" into a
// failure. Review of c543a94..d110e4e: a launch error was swallowed (catch {}), the proof skipped
// without a word wherever Playwright's own build was missing.

import { expect } from "chai";
import { chromeOrSkip, discovered, launchChrome, type Launcher } from "./chrome.js";

const browser = { newPage: () => Promise.reject(new Error("unused")), close: () => Promise.resolve() };

describe("a Chrome for the tests (chrome.ts)", () => {
  const saved = { require: process.env.REQUIRE_CHROME, path: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH };
  afterEach(() => {
    for (const [key, value] of [
      ["REQUIRE_CHROME", saved.require],
      ["PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH", saved.path],
    ] as const) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  it("tries Playwright's own build, then the one named, then those found under /opt/pw-browsers", async () => {
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH = "/named/chrome";
    const tried: (string | undefined)[] = [];
    const launcher: Launcher = {
      launch: (options) => {
        tried.push(options?.executablePath);
        return options?.executablePath === "/opt/pw-browsers/chromium-1/chrome" ? Promise.resolve(browser) : Promise.reject(new Error("Executable doesn't exist\nmore"));
      },
    };
    const started = await launchChrome({ launcher: () => Promise.resolve(launcher), builds: () => ["/opt/pw-browsers/chromium-1/chrome"] });
    expect(tried).to.deep.equal([undefined, "/named/chrome", "/opt/pw-browsers/chromium-1/chrome"]);
    expect(started).to.deep.equal({ browser });
  });

  it("none started: the reason names each attempt; skipped, or failed under REQUIRE_CHROME=1", async () => {
    delete process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
    const sources = { launcher: () => Promise.resolve<Launcher>({ launch: () => Promise.reject(new Error("Executable doesn't exist at /x")) }), builds: () => [] };
    const started = await launchChrome(sources);
    expect(started).to.have.property("reason").that.includes("Executable doesn't exist at /x");
    let skipped = false;
    const context = {
      skip: (): never => {
        skipped = true;
        throw new Error("skipped");
      },
    };
    delete process.env.REQUIRE_CHROME;
    const warn = console.warn;
    const said: string[] = [];
    console.warn = (text: string) => void said.push(text);
    try {
      await chromeOrSkip(context, sources).catch(() => undefined);
    } finally {
      console.warn = warn;
    }
    expect(skipped).to.equal(true);
    expect(said.join(" "), "the reason printed").to.include("Executable doesn't exist at /x");
    process.env.REQUIRE_CHROME = "1";
    skipped = false;
    let failure: unknown = null;
    await chromeOrSkip(context, sources).catch((err: unknown) => (failure = err));
    expect(skipped, "not skipped").to.equal(false);
    expect(String(failure)).to.include("REQUIRE_CHROME=1");
  });

  it("the builds found under /opt/pw-browsers: headless shells first, never the wrapped real binaries", () => {
    const found = discovered();
    for (const file of found) {
      expect(file.startsWith("/opt/pw-browsers/chromium")).to.equal(true);
    }
    const firstFull = found.findIndex((file) => !file.includes("headless"));
    if (firstFull >= 0) {
      expect(found.slice(firstFull).some((file) => file.includes("headless"))).to.equal(false);
    }
    expect(found.some((file) => file.includes("/real/"))).to.equal(false);
  });
});
