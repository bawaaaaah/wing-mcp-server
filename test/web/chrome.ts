// A real Chrome for the tests that need one (Playwright): what the stand-in DOM of mount-dashboard.ts
// can only imitate (focus fixup, modal <dialog>, inert).
//
// Started from, in order: Playwright's own build (chromium.launch()); the build named by
// PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH; one found under /opt/pw-browsers (where some images put the
// builds of another Playwright version). None: the suite is skipped, saying why, unless
// REQUIRE_CHROME=1, which fails it instead (a CI that must run these proofs).

import { globSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const load = <T>(name: string): Promise<T> => import(name) as Promise<T>;

export interface PageLike {
  setContent(html: string): Promise<void>;
  goto(url: string): Promise<unknown>;
  route(url: string, handler: (route: { fulfill(response: { body: string; contentType: string }): Promise<void> }) => Promise<void>): Promise<void>;
  setViewportSize(size: { width: number; height: number }): Promise<void>;
  focus(selector: string): Promise<void>;
  click(selector: string): Promise<void>;
  keyboard: { press(key: string): Promise<void> };
  waitForFunction(fn: string, arg?: unknown, options?: { timeout?: number }): Promise<unknown>;
  evaluate<T>(fn: string): Promise<T>;
  close(): Promise<void>;
}
export interface BrowserLike {
  newPage(): Promise<PageLike>;
  close(): Promise<void>;
}
export interface Launcher {
  launch(options?: { executablePath?: string }): Promise<BrowserLike>;
}

/** Builds found under /opt/pw-browsers: the headless shells first (lighter), then full Chromes. */
export function discovered(): string[] {
  const found = globSync("/opt/pw-browsers/chromium*/**/{chrome-headless-shell,chrome}").filter((file) => !file.includes(`${path.sep}real${path.sep}`));
  return found.sort((a, b) => Number(!a.includes("headless")) - Number(!b.includes("headless")) || a.localeCompare(b));
}

/** How a Chrome is found (tests of this file: another launcher, other builds). */
export interface ChromeSources {
  launcher?: () => Promise<Launcher>;
  builds?: () => string[];
}

/** A Chrome started, or why none could be. */
export async function launchChrome({ launcher, builds = discovered }: ChromeSources = {}): Promise<{ browser: BrowserLike } | { reason: string }> {
  let chromium: Launcher;
  try {
    chromium = launcher ? await launcher() : (await load<{ chromium: Launcher }>("playwright")).chromium;
  } catch (err) {
    return { reason: `playwright cannot be loaded: ${String(err)}` };
  }
  const failures: string[] = [];
  const attempts: (string | undefined)[] = [undefined];
  const named = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  if (named) {
    attempts.push(named);
  }
  attempts.push(...builds().filter((file) => file !== named));
  for (const executablePath of attempts) {
    try {
      return { browser: await chromium.launch(executablePath ? { executablePath } : {}) };
    } catch (err) {
      failures.push(`${executablePath ?? "Playwright's own build"}: ${(err instanceof Error ? err.message : String(err)).split("\n")[0] ?? ""}`);
    }
  }
  return { reason: `no Chromium could be started (${failures.join("; ")})` };
}

/**
 * For a suite's before(): the browser, or the suite skipped with the reason printed (failed with it
 * under REQUIRE_CHROME=1).
 */
export async function chromeOrSkip(context: Pick<Mocha.Context, "skip">, sources?: ChromeSources): Promise<BrowserLike> {
  const started = await launchChrome(sources);
  if ("browser" in started) {
    return started.browser;
  }
  if (process.env.REQUIRE_CHROME === "1") {
    throw new Error(`REQUIRE_CHROME=1: ${started.reason}`);
  }
  console.warn(`      (skipped: ${started.reason}; set PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, or REQUIRE_CHROME=1 to fail instead)`);
  context.skip();
  throw new Error("unreachable: skipped");
}

/**
 * A module of the dashboard (or an entry written for a test, resolved from web/src) bundled for a
 * page, as a <script>'s text. esbuild is a devDependency (also the one vite and tsx run on).
 */
export async function bundle(options: { entry?: string; contents?: string; globalName?: string }): Promise<string> {
  const esbuild = await load<{ build(options: object): Promise<{ outputFiles: { text: string }[] }> }>("esbuild");
  const web = path.join(here, "..", "..", "web");
  const built = await esbuild.build({
    ...(options.entry ? { entryPoints: [path.join(web, "src", options.entry)] } : {}),
    ...(options.contents ? { stdin: { contents: options.contents, resolveDir: path.join(web, "src"), loader: "tsx" } } : {}),
    bundle: true,
    format: "iife",
    ...(options.globalName ? { globalName: options.globalName } : {}),
    write: false,
    target: "es2022",
    jsx: "automatic",
    define: { "process.env.NODE_ENV": '"development"', "import.meta.env.DEV": "true" },
    nodePaths: [path.join(web, "node_modules"), path.join(here, "..", "..", "node_modules")],
  });
  return (built.outputFiles[0]?.text ?? "").replaceAll("</script", "<\\/script");
}

/**
 * `count` animation frames gone by in the page: what the focus fixup (an element that can no longer
 * hold the focus loses it) and a step placed at the next frame wait for. A condition to wait for, not
 * a fixed delay.
 */
export function frames(page: PageLike, count = 2): Promise<void> {
  return page.evaluate<void>(`new Promise((resolve) => { let left = ${count}; const next = () => (--left <= 0 ? resolve() : requestAnimationFrame(next)); requestAnimationFrame(next); })`);
}

/** A page served at a real origin (localStorage works there, not on about:blank). */
export async function servePage(browser: BrowserLike, html: string): Promise<PageLike> {
  const page = await browser.newPage();
  await page.route("http://wing.test/**", (route) => route.fulfill({ body: html, contentType: "text/html" }));
  await page.goto("http://wing.test/");
  return page;
}
