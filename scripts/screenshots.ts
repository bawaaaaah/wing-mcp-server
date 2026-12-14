// Retakes every screenshot of the README and docs/ui/, from scratch and without a console:
// it starts the simulated WING (scripts/fake-wing.ts) and the built server on spare ports with a
// throw-away data directory, drives the dashboard with Playwright in light and dark mode, and builds
// the demo patch-sheet PDFs. See docs/screenshots.md for the why and the options.
//
//   npm run build && npm run docs:screenshots            # everything
//   npm run docs:screenshots -- mixer patch-pdf          # only these shots
//   npm run docs:screenshots -- --list                   # what exists
//
// Nothing here touches your own data/ directory or a real console.

import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import net from "node:net";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Page } from "playwright";
import { type Conversations, conversationHtml, runConversation } from "./demo-conversation.js";

const ROOT = resolve(fileURLToPath(import.meta.url), "../..");
const OUT = join(ROOT, "docs/screenshots");
const EXAMPLES = join(ROOT, "docs/examples");

// Spare ports, so a real console (2222/2223) or a dev server (8787) running on the same machine is left alone.
const SERVER_PORT = Number(process.env.SCREENSHOT_PORT ?? 8799);
const OSC_PORT = 22230;
const DISCOVERY_PORT = 22220;
const METER_PORT = 22221;
const BRIDGE_OSC_PORT = 22231;
const TOKEN = "screenshot-demo-token-0123456789abcdef";
const BASE = `http://127.0.0.1:${SERVER_PORT}`;

/** The size of every capture, in CSS pixels; the file is twice that (deviceScaleFactor 2) for sharp text. */
const WIDTH = 1280;

/** Strips the bridge protects in the Bridge screenshot: the monitor mixes and the main LR, out of a tablet's reach. */
const SAFE_STRIPS = { ch: [], aux: [], bus: [1, 2, 3, 4, 5], main: [1], mtx: [], dca: [] };

const BOX_MAP = {
  LCL: [{ range: [1, 8], device: "Local", model: "Behringer WING Full" }],
  A: [{ range: [1, 32], device: "DL32 Stage", model: "Midas DL32" }],
};

interface Shot {
  /** File stem: docs/screenshots/<name>-light.png and <name>-dark.png. */
  name: string;
  /** Height of the capture in CSS pixels: cut where the page stops being flattering. */
  height: number;
  /** Gets the page to the state worth showing. */
  prepare: (page: Page) => Promise<void>;
}

const wing = async (page: Page, tab: string, sub?: string): Promise<void> => {
  await page.goto(`${BASE}/wing`);
  await page.getByRole("tab", { name: tab, exact: true }).first().click();
  if (sub) await page.getByRole("tab", { name: sub, exact: true }).first().click();
};

const SHOTS: Shot[] = [
  {
    // The Christmas show's strips, with their colours, icons, meters and faders (unnamed strips stay visible: strip 8 shows empty between the HF and the guitars).
    name: "mixer",
    height: 772,
    prepare: async (page) => {
      await wing(page, "Mixer", "Channels");
      await page.getByText("Karina").first().waitFor();
      await page.getByLabel("Hide unnamed").uncheck();
      await page.waitForTimeout(1500); // let the meters move
    },
  },
  {
    // The strip menu (right-click, "..." or Shift+F10) with the whole set of per-strip actions.
    name: "mixer-menu",
    height: 772,
    prepare: async (page) => {
      await wing(page, "Mixer", "Channels");
      await page.getByText("Morgane").first().waitFor();
      await page.getByLabel("Hide unnamed").uncheck();
      await page.getByText("Morgane").first().click({ button: "right" });
      await page.getByRole("menu").waitFor();
    },
  },
  {
    // The RTA and the live level bars, fed by the metering stream.
    name: "meters",
    height: 1180,
    prepare: async (page) => {
      await wing(page, "Meters");
      await page.getByText("Live stream connected").waitFor();
      await page.getByText("Current source: channel 1").waitFor(); // the simulated console listens to strip 1
      await page.waitForTimeout(2500);
    },
  },
  {
    name: "identity",
    height: 860,
    prepare: async (page) => {
      await wing(page, "Identity");
      await page.getByText("Link to source").waitFor();
    },
  },
  {
    // The stage-box editor that drives the patch-sheet PDF.
    name: "patch",
    height: 1250,
    prepare: async (page) => {
      await wing(page, "Patch");
      await page.getByText("Stage boxes").waitFor();
      await page.getByRole("button", { name: "Save boxes" }).waitFor();
      await page.getByLabel("Language").selectOption("en"); // the demo PDF is in English
    },
  },
  {
    name: "scenes",
    height: 680,
    prepare: async (page) => {
      await wing(page, "Scenes");
      await page.getByText("Worship Set 1").waitFor();
    },
  },
  {
    // Strips marked safe (coloured) so a tablet cannot touch them.
    name: "bridge",
    height: 1000,
    prepare: async (page) => {
      await wing(page, "Bridge");
      await page.getByText("Safe strips").waitFor();
      await page.getByText("6 safe").waitFor();
    },
  },
  {
    name: "connect",
    height: 720,
    prepare: async (page) => {
      await page.goto(`${BASE}/connect`);
      await page.getByText("Your connection details").waitFor();
    },
  },
  {
    name: "tools",
    height: 880,
    prepare: async (page) => {
      await page.goto(`${BASE}/tools`);
      await page.getByText("Current catalogue").waitFor();
    },
  },
];

const CONVERSATION = "conversation";

/** Pages of the demo patch sheet worth a picture: 1 overview, 3 the local ports (the WING back panel), 5 the DL32 on AES50-B. */
const PDF_PAGES: { page: number; name: string }[] = [
  { page: 1, name: "patch-pdf-overview" },
  { page: 3, name: "patch-pdf-console" },
  { page: 5, name: "patch-pdf-stagebox" },
];
const PDF_SHOT = "patch-pdf";

// ---------------------------------------------------------------------------------------------

const children: ChildProcess[] = [];
/** Children that ended by themselves while we still needed them (a port taken, a crash). */
const died: string[] = [];

function start(label: string, command: string, args: string[], env: NodeJS.ProcessEnv): ChildProcess {
  // A developer's own MCP_* / WING_* settings (a bind address, a host allow-list...) must not reach the demo server.
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(MCP_|WING_)/.test(key)));
  const child = spawn(command, args, { cwd: ROOT, env: { ...clean, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  const keep = (chunk: Buffer): void => {
    log = (log + chunk.toString()).slice(-4000);
  };
  child.stdout?.on("data", keep);
  child.stderr?.on("data", keep);
  child.on("exit", (code, signal) => {
    if (!stopping) {
      died.push(label);
      console.error(`[${label}] exited early (${signal ?? code}):\n${log}`);
    }
  });
  children.push(child);
  return child;
}

let stopping = false;
/** The throw-away data directory, removed by Ctrl-C too. */
let tempDir = "";

/** Stops the children and waits for them to be gone, so the data directory is not written to while it is removed. */
async function stopAll(): Promise<void> {
  stopping = true;
  await Promise.all(
    children.map(
      (child) =>
        new Promise<void>((done) => {
          if (child.exitCode !== null || child.signalCode !== null) return done();
          child.once("exit", () => done());
          child.kill("SIGTERM");
          setTimeout(() => child.kill("SIGKILL"), 3000).unref();
        }),
    ),
  );
}

async function waitFor(what: string, check: () => Promise<boolean>, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (died.length > 0) throw new Error(`${died.join(", ")} stopped while waiting for ${what}`);
    if (await check().catch(() => false)) return;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

/** Refuses to start on a TCP port something already listens on: the wait for the server would answer for that something. */
async function assertFree(port: number, what: string): Promise<void> {
  await new Promise<void>((ok, fail) => {
    const probe = net.createServer();
    probe.once("error", () => fail(new Error(`Port ${port} (${what}) is already in use. Stop what uses it${what === "dashboard" ? " or set SCREENSHOT_PORT" : ""}.`)));
    probe.listen(port, "127.0.0.1", () => probe.close(() => ok()));
  });
}

async function api(path: string): Promise<Response> {
  return fetch(`${BASE}${path}`, { headers: { Authorization: `Bearer ${TOKEN}` } });
}

async function boot(dataDir: string): Promise<void> {
  await assertFree(SERVER_PORT, "dashboard");
  await assertFree(METER_PORT, "simulated console");
  if (!existsSync(join(ROOT, "dist/index.js")) || !existsSync(join(ROOT, "web/dist/index.html"))) {
    throw new Error("Nothing built yet: run `npm run build` first.");
  }
  // A full config rather than environment variables: those only seed a config file that does not exist yet.
  const configPath = join(dataDir, "config.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      version: 1,
      server: { transports: { http: true, stdio: false }, authToken: TOKEN, tools: { profile: "all" } },
      plugins: {
        wing: {
          host: "127.0.0.1",
          oscPort: OSC_PORT,
          discoveryPort: DISCOVERY_PORT,
          meterTcpPort: METER_PORT,
          boxMap: BOX_MAP,
          // The bridge on spare ports too, with a few strips protected.
          bridgeEnabled: true,
          bridgeOscPort: BRIDGE_OSC_PORT,
          bridgeSafes: SAFE_STRIPS,
        },
      },
    }),
  );
  start("fake-wing", process.execPath, ["--import", "tsx", "scripts/fake-wing.ts"], {
    WING_OSC_PORT: String(OSC_PORT),
    WING_DISCOVERY_PORT: String(DISCOVERY_PORT),
    WING_METER_TCP_PORT: String(METER_PORT),
  });
  await new Promise((r) => setTimeout(r, 3000));
  start("server", process.execPath, ["dist/index.js"], {
    PORT: String(SERVER_PORT),
    MCP_CONFIG_PATH: configPath,
    WING_PRESETS_DIR: join(dataDir, "presets"),
    WING_MIC_CALIBRATIONS_DIR: join(dataDir, "mic-calibrations"),
  });
  await waitFor("the server", async () => (await fetch(`${BASE}/`)).ok);
  await waitFor("the simulated console", async () => {
    const r = await api("/api/plugins/wing/io");
    return r.ok && ((await r.json()) as { inputGroups: unknown[] }).inputGroups.length > 0;
  });
}

async function shootDashboard(only: Set<string>): Promise<void> {
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_PATH || undefined;
  const browser = await chromium.launch({ executablePath });
  try {
    for (const scheme of ["light", "dark"] as const) {
      const context = await browser.newContext({
        viewport: { width: WIDTH, height: 900 },
        deviceScaleFactor: 2,
        colorScheme: scheme, // the dashboard follows prefers-color-scheme
        locale: "en-US",
        timezoneId: "Europe/Paris",
      });
      const page = await context.newPage();
      await page.goto(`${BASE}/#token=${TOKEN}`);
      await page.getByText("WING connected").waitFor();
      for (const shot of SHOTS) {
        if (only.size > 0 && !only.has(shot.name)) continue;
        await page.setViewportSize({ width: WIDTH, height: shot.height });
        await shot.prepare(page);
        await page.mouse.move(0, 0); // no stray hover
        const file = join(OUT, `${shot.name}-${scheme}.png`);
        await page.screenshot({ path: file });
        console.log(`  ${file.replace(`${ROOT}/`, "")}`);
      }
      await context.close();
    }
  } finally {
    await browser.close();
  }
}

/** Plays the README's conversations against the console and pictures them. */
async function shootConversation({ setup, followups, check, finish }: Conversations): Promise<void> {
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_PATH || undefined;
  const browser = await chromium.launch({ executablePath });
  try {
    for (const scheme of ["light", "dark"] as const) {
      const context = await browser.newContext({ viewport: { width: 1000, height: 800 }, deviceScaleFactor: 2, colorScheme: scheme });
      const page = await context.newPage();
      for (const [name, turns, note] of [["conversation", setup, true], ["conversation-more", followups, false], ["conversation-check", check, false], ["conversation-finish", finish, false]] as const) {
        await page.setContent(conversationHtml(turns, note));
        const file = join(OUT, `${name}-${scheme}.png`);
        await page.locator("#chat").screenshot({ path: file });
        console.log(`  ${file.replace(`${ROOT}/`, "")}`);
      }
      await context.close();
    }
  } finally {
    await browser.close();
  }
}

async function buildPdfs(): Promise<void> {
  mkdirSync(EXAMPLES, { recursive: true });
  for (const lang of ["en", "fr"] as const) {
    // 3 minutes: the sheet is several hundred sequential reads of the console.
    const res = await fetch(`${BASE}/api/plugins/wing/io/patch.pdf?render=visual&naming=channel&lang=${lang}&console=1`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
      signal: AbortSignal.timeout(180_000),
    });
    if (!res.ok) throw new Error(`patch.pdf (${lang}) answered ${res.status}: ${await res.text()}`);
    const file = join(EXAMPLES, lang === "en" ? "patch-demo.pdf" : "patch-demo-fr.pdf");
    writeFileSync(file, Buffer.from(await res.arrayBuffer()));
    console.log(`  ${file.replace(`${ROOT}/`, "")}`);
  }
  // PDF -> PNG needs poppler's pdftoppm (apt install poppler-utils / brew install poppler).
  // The pages are numbered by position: check that the one pictured is the box it is meant to show.
  const pageText = (page: number): string => execFileSync("pdftotext", ["-f", String(page), "-l", String(page), join(EXAMPLES, "patch-demo.pdf"), "-"]).toString();
  for (const [page, title] of [[3, /Local/], [5, /DL32 Stage/]] as const) {
    if (!title.test(pageText(page))) throw new Error(`Page ${page} of the patch sheet is not the ${title.source} page any more:\n${pageText(page).slice(0, 300)}`);
  }
  for (const { page, name } of PDF_PAGES) {
    execFileSync("pdftoppm", ["-r", "110", "-f", String(page), "-l", String(page), "-png", "-singlefile", join(EXAMPLES, "patch-demo.pdf"), join(OUT, name)]);
    console.log(`  docs/screenshots/${name}.png`);
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--list")) {
    console.log([...SHOTS.map((s) => s.name), PDF_SHOT, CONVERSATION].join("\n"));
    return;
  }
  const unknown = args.filter((a) => !SHOTS.some((s) => s.name === a) && a !== PDF_SHOT && a !== CONVERSATION);
  if (unknown.length > 0) throw new Error(`Unknown shot: ${unknown.join(", ")} (see --list)`);
  const only = new Set(args);
  if (only.size === 0 || only.has(PDF_SHOT)) {
    try {
      execFileSync("pdftoppm", ["-v"], { stdio: "ignore" });
      execFileSync("pdftotext", ["-v"], { stdio: "ignore" });
    } catch {
      throw new Error("pdftoppm or pdftotext not found: poppler turns the PDF pages into pictures and checks them (apt install poppler-utils, or brew install poppler).");
    }
  }
  mkdirSync(OUT, { recursive: true });
  const dataDir = mkdtempSync(join(tmpdir(), "wing-screenshots-"));
  tempDir = dataDir;
  try {
    await boot(dataDir);
    // Every picture shows the Christmas show: the conversation is played first, and the dashboard pictures, the
    // patch sheet and the conversation's own pictures are taken from the console as it leaves it.
    const conversations = await runConversation(BASE, TOKEN);
    await new Promise((done) => setTimeout(done, 1500)); // the dashboard follows the console's pushes
    if (only.size === 0 || [...only].some((n) => SHOTS.some((shot) => shot.name === n))) await shootDashboard(only);
    if (only.size === 0 || only.has(PDF_SHOT)) await buildPdfs();
    if (only.size === 0 || only.has(CONVERSATION)) await shootConversation(conversations);
  } finally {
    await stopAll();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

// Ctrl-C ends the children too, rather than leaving a server and a console running.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => void stopAll().then(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    process.exit(130);
  }));
}

main().then(
  () => process.exit(0),
  (err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    void stopAll().then(() => process.exit(1));
  },
);
