// Show mode's question, one per change, with everything the change does in it (mounted): a page's own
// question sent `confirm: true` at once, so what the server had to say beyond it (a profile's rights edited
// with its console, bridged devices on the console B a sync edit moves) was never shown; and the number of
// devices a question was answered for was lost when it was 0, or on the Config tab.

import { expect } from "chai";
import { configureBridge, setBridgeProfiles, setBridgeSafes, WingBridge, type BridgeChangeHow, type BridgeConfigureInput, type BridgeStatus } from "../../src/plugins/wing/wing-bridge.js";
import type { BridgeRoutingView } from "../../src/plugins/wing/wing-show-mode.js";
import { BridgeProfileSchema, WingConfigSchema, WingSyncConfigSchema, type BridgeProfile, type WingConfig } from "../../src/plugins/wing/wing-config.js";
import { WingConfirmRequiredError } from "../../src/plugins/wing/wing-errors.js";
import { parseConfigChange, type WingPluginContext } from "../../src/plugins/wing/wing-plugin.js";
import { WingStateCache } from "../../src/plugins/wing/wing-state-cache.js";
import { putSyncConfig } from "../../src/plugins/wing/wing-sync-ops.js";
import { WingSyncEngine } from "../../src/plugins/wing/wing-sync.js";
import { fakeEvent, mountPage, type FakeElement, type Mounted } from "./mount-dashboard.js";
import { loadDashboard } from "./render-dashboard.js";

type Body = Record<string, unknown>;

/** A 403 as the routes answer show mode's refusal; any other error fails the test. */
async function answered(run: Promise<unknown>): Promise<unknown> {
  try {
    return await run;
  } catch (err) {
    expect(err).to.be.instanceOf(WingConfirmRequiredError);
    const { message, reasons, devices, moving, told, code, showMode } = err as WingConfirmRequiredError;
    return { status: 403, body: { error: message, reasons, ...(devices === undefined ? {} : { devices }), ...(moving === undefined ? {} : { moving }), ...(told === undefined ? {} : { told }), ...(code === undefined ? {} : { code }), ...(showMode === false ? { showMode } : {}) } };
  }
}

describe("show mode's question: one per change, all it does in it (mounted)", function () {
  this.timeout(10000);
  let WingBridgeTab: unknown;
  let WingSyncTab: unknown;
  let mounted: Mounted | null = null;
  before(async () => {
    ({ WingBridgeTab } = await loadDashboard<{ WingBridgeTab: unknown }>("pages/WingBridgeTab.js"));
    ({ WingSyncTab } = await loadDashboard<{ WingSyncTab: unknown }>("pages/WingSyncTab.js"));
  });
  afterEach(async () => {
    await mounted?.unmount();
    mounted = null;
  });

  const button = (m: Mounted, text: string): FakeElement => {
    const found = m.doc.body.querySelectorAll("button").find((e) => e.textContent === text);
    if (!found) {
      throw new Error(`no button ${text}`);
    }
    return found;
  };
  const dialog = (m: Mounted): string | null => {
    const found = m.doc.body.querySelector("dialog");
    // An arrow's non-breaking spaces read as plain ones.
    return found?.open ? (found.textContent ?? "").replaceAll("\u00a0", " ") : null;
  };
  const select = (m: Mounted, label: string): FakeElement => m.container.querySelectorAll("select").filter((e) => e.parentNode?.textContent.startsWith(label)).at(-1) as FakeElement;

  const DRUMS = BridgeProfileSchema.parse({ id: "drums", name: "Drums", match: { ip: "10.0.0.20" }, mode: "allow", scope: "full", allow: { bus: [3] }, console: "A" });

  /** The Bridge tab on a server in show mode with a console B, `tablets.n` tablets (10.0.0.20 on) connected. */
  async function bridgeTab(tablets: { n: number }, over: Partial<WingConfig> = {}, page: { showMode?: boolean } = {}) {
    let config = WingConfigSchema.parse({
      host: "10.0.0.1", showMode: true, bridgeEnabled: true, bridgeNative: true, bridgeProfiles: [DRUMS],
      sync: { enabled: false, peerHost: "10.0.0.2", master: "A", direction: "both", scopes: ["fader"], syncAll: false, strips: [] }, ...over,
    });
    const server = new WingBridge(new WingStateCache()).getStatus();
    /** A profile here recognises an IP or a model (every tablet is an iPad). */
    const consoleOf = ({ profiles, defaultConsole }: Pick<BridgeRoutingView, "profiles" | "defaultConsole">, ip: string) =>
      profiles.find((p) => p.match.ip === ip || p.match.model === "iPad")?.console ?? defaultConsole;
    const identities = () => Array.from({ length: tablets.n }, (_, i) => ({ ip: `10.0.0.${i + 20}`, mac: null, model: "iPad" }));
    const status = (): BridgeStatus => ({
      ...server,
      enabled: config.bridgeEnabled, profiles: config.bridgeProfiles, safes: config.bridgeSafes, safesMode: config.bridgeSafesMode,
      safeCount: config.bridgeSafes.ch.length, native: { ...server.native, enabled: true, port: config.bridgeNativePort },
      consoles: { A: { ...server.consoles.A, configured: true, host: "10.0.0.1" }, B: { ...server.consoles.B, configured: true, host: "10.0.0.2" } },
      clients: identities().map(({ ip, mac, model }) => ({
        transport: "native", address: ip, connectedAt: 0, lastActivity: 0, connections: 1, blocked: 0,
        identity: { mac, model, profile: config.bridgeProfiles.find((p) => p.match.ip === ip || p.match.model === "iPad")?.id ?? null, console: "A" },
      })) as unknown as BridgeStatus["clients"],
    });
    const ctx = {
      getConfig: () => config,
      updateConfig: async (patch: Partial<WingConfig> | ((now: WingConfig) => Partial<WingConfig>)) => (config = { ...config, ...(typeof patch === "function" ? patch(config) : patch) }),
      parseConfigChange: (next: unknown) => parseConfigChange(config, next, null),
      bridge: {
        getStatus: status,
        probeListeners: async () => null,
        routingGate: () => ({
          connected: () => ({ osc: 0, native: tablets.n }), identities,
          movedClients: (before: BridgeRoutingView, after: BridgeRoutingView) =>
            identities().flatMap(({ ip }) => (consoleOf(before, ip) === consoleOf(after, ip) ? [] : [`${ip}: ${consoleOf(before, ip)} -> ${consoleOf(after, ip)}`])),
        }),
      },
    } as unknown as WingPluginContext;
    const posts: Body[] = [];
    const probes: Body[] = [];
    /** What the page read again of the server. */
    const reads: string[] = [];
    const m = await mountPage(WingBridgeTab, {}, {
      // `page.showMode`: what the page read of it, out of date.
      seed: [[["wing-bridge"], status()], [["plugin-config", "wing"], { config: { ...config, ...page } }]],
      answer: (path, init) => {
        const body = (init.body ?? {}) as Body;
        const how: BridgeChangeHow = { confirm: body.confirm === true, dryRun: body.dryRun === true, confirmedDevices: body.confirmedDevices as number | undefined, confirmedAsks: body.confirmedAsks as BridgeChangeHow["confirmedAsks"] };
        if (init.method === "PUT" && path.endsWith("/bridge/profiles")) {
          (how.dryRun ? probes : posts).push(body);
          return answered(setBridgeProfiles(ctx, "remove", [], body.ids as string[], how));
        }
        if (init.method !== "POST") {
          reads.push(path);
          return path.endsWith("/bridge") ? status() : undefined;
        }
        (how.dryRun ? probes : posts).push(body);
        if (path.endsWith("/bridge/profiles")) {
          return answered(setBridgeProfiles(ctx, "upsert", [BridgeProfileSchema.parse(body)], undefined, how));
        }
        if (path.endsWith("/bridge/safes")) {
          return answered(setBridgeSafes(ctx, "replace", {}, how));
        }
        return answered(configureBridge(ctx, body as BridgeConfigureInput, how));
      },
    });
    mounted = m;
    return { m, posts, probes, reads, config: () => config, elsewhere: (patch: Partial<WingConfig>) => void (config = { ...config, ...patch }) };
  }

  // Review: the count 0 was dropped on its way, and the yes went without it.
  it("asked with nobody connected, tablets connecting while it is open: asked again, with them", async () => {
    const tablets = { n: 0 };
    const { m, posts, config } = await bridgeTab(tablets);
    const port = m.container.querySelectorAll("input").filter((e) => e.type === "number")[1] as FakeElement;
    await m.type(port, "3222");
    await m.click(m.container.querySelectorAll("button").filter((e) => e.textContent === "Apply port").at(-1) as FakeElement, 50);
    expect(dialog(m)).to.include("native bridge's port will change");
    tablets.n = 3;
    await m.click(button(m, "Confirm and save"), 50);
    const told = { confirmedAsks: posts[1]?.confirmedAsks as { ask: string }[] };
    expect(told.confirmedAsks.map(({ ask }) => ask.replace(/ [0-9a-f]{16}$/, ""))).to.deep.equal(["the native bridge's port changed (2222 -> 3222): its tablets are cut off"]);
    expect(posts).to.deep.equal([{ nativePort: 3222 }, { nativePort: 3222, confirm: true, confirmedDevices: 0, ...told }]);
    expect(config().bridgeNativePort, "nobody cut off yet").to.equal(2222);
    expect(dialog(m)).to.include("3 connected devices more than when this was confirmed").and.include("3 connected devices will be cut off.").and.include("does more than when you confirmed it");
    await m.click(button(m, "Confirm and save"), 50);
    expect(posts.at(-1)).to.deep.equal({ nativePort: 3222, confirm: true, confirmedDevices: 3, confirmedAsks: [...told.confirmedAsks, { ask: "cut off", devices: 3 }] });
    expect(config().bridgeNativePort).to.equal(3222);
  });

  async function editDrums(m: Mounted, edit: () => Promise<void>): Promise<void> {
    await m.click(m.container.querySelectorAll("button").find((e) => e.getAttribute("data-profile-edit") === "drums") as FakeElement, 50);
    await edit();
    await m.click(button(m, "Save profile"), 50);
  }

  it("a profile moved to console B alone: the page's question, its yes sent as the confirmation", async () => {
    const { m, posts, probes, reads, config } = await bridgeTab({ n: 1 });
    const configReads = (): number => reads.filter((path) => path.endsWith("/plugins/wing/config")).length;
    const before = configReads();
    await editDrums(m, () => m.type(select(m, "Console"), "B"));
    expect(configReads(), "a dry run saves nothing: nothing to read again").to.equal(before);
    expect([posts.length, probes.length], "asked of the server first, nothing sent to save").to.deep.equal([0, 1]);
    expect(dialog(m)).to.include("Move “Drums” to Console B?");
    await m.click(button(m, "Move and save"), 50);
    expect(posts.map((p) => p.confirm)).to.deep.equal([true]);
    const [move, moving, ...rest] = posts[0]?.confirmedAsks as { ask: string }[];
    expect(move?.ask, "with what the server said it does").to.match(/^profile "Drums" console A -> B [0-9a-f]{16}$/);
    expect([moving, ...rest]).to.deep.equal([{ ask: "moving: 10.0.0.20: A -> B", devices: 1 }, { ask: "cut off", devices: 1 }]);
    expect(posts[0]?.confirmedDevices).to.equal(1);
    expect(config().bridgeProfiles[0]?.console).to.equal("B");
    expect(configReads(), "saved: read again").to.be.greaterThan(before);
    expect(dialog(m)).to.equal(null);
  });

  const IPADS = { ...DRUMS, match: { model: "iPad" } };

  // Decided: asked again outside show mode too, for any app cut off uncounted.
  it("outside show mode, a tablet connecting while it is open: a second question, before it is moved", async () => {
    const tablets = { n: 1 };
    const { m, posts, config } = await bridgeTab(tablets, { showMode: false, bridgeProfiles: [IPADS] });
    await editDrums(m, () => m.type(select(m, "Console"), "B"));
    tablets.n = 2;
    await m.click(button(m, "Move and save"), 50);
    expect(config().bridgeProfiles[0]?.console, "nobody moved yet").to.equal("A");
    expect(dialog(m)).to.include("Confirm again?").and.include("2 connected apps affected; they reconnect").and.not.include("will be cut off");
    await m.click(button(m, "Confirm and save"), 50);
    expect(posts.at(-1)?.confirmedDevices).to.equal(2);
    expect(config().bridgeProfiles[0]?.console).to.equal("B");
  });

  // Review: the yes went as a bare `confirm: true`, for whatever the change did by the time it was sent.
  it("tablets connecting while it is open: a second question, with them, and only then saved", async () => {
    const tablets = { n: 1 };
    const { m, posts, config } = await bridgeTab(tablets, { bridgeProfiles: [IPADS] });
    await editDrums(m, () => m.type(select(m, "Console"), "B"));
    expect(dialog(m)).to.include("1 connected app will reconnect to");
    tablets.n = 3;
    await m.click(button(m, "Move and save"), 50);
    expect(config().bridgeProfiles[0]?.console, "nobody moved yet").to.equal("A");
    expect(dialog(m)).to.include("Show mode asks for a new confirmation").and.include("10.0.0.20: A → B, 10.0.0.21: A → B, 10.0.0.22: A → B");
    // Review: "1 connected app affected", as counted at the click, and settings said changed that nobody had.
    expect(dialog(m)).to.include("this change does more than when you confirmed it. What it does now:").and.include("3 connected apps affected; they reconnect").and.not.match(/1 connected app|settings/);
    await m.click(button(m, "Confirm and save"), 50);
    expect(posts).to.have.length(2);
    expect(config().bridgeProfiles[0]?.console).to.equal("B");
    expect(dialog(m)).to.equal(null);
  });

  it("one leaving while it is open: nothing new, no second question", async () => {
    const tablets = { n: 2 };
    const { m, config } = await bridgeTab(tablets, { bridgeProfiles: [IPADS] });
    await editDrums(m, () => m.type(select(m, "Console"), "B"));
    tablets.n = 1;
    await m.click(button(m, "Move and save"), 50);
    expect(config().bridgeProfiles[0]?.console).to.equal("B");
    expect(dialog(m)).to.equal(null);
  });

  it("the profile edited by another client while it is open: a second question, saying what the save does now", async () => {
    const { m, config, elsewhere } = await bridgeTab({ n: 1 });
    await editDrums(m, () => m.type(select(m, "Console"), "B"));
    expect(dialog(m)).to.not.include("change less");
    // More strips given to it: this save, made from the page's copy, takes them back.
    elsewhere({ bridgeProfiles: [{ ...DRUMS, allow: { ...DRUMS.allow, ch: [1, 2] } }] });
    await m.click(button(m, "Move and save"), 50);
    expect(config().bridgeProfiles[0]?.allow.ch, "not overwritten yet").to.deep.equal([1, 2]);
    expect(dialog(m)).to.include("Show mode asks for a new confirmation").and.include("will let its devices change less");
    await m.click(button(m, "Confirm and save"), 50);
    expect(config().bridgeProfiles[0]).to.include({ console: "B" });
    expect(dialog(m)).to.equal(null);
  });

  it("more apps on it than the page last read: the server's count, and which they are", async () => {
    const tablets = { n: 1 };
    const { m } = await bridgeTab(tablets, { bridgeProfiles: [IPADS] });
    tablets.n = 2;
    await editDrums(m, () => m.type(select(m, "Console"), "B"));
    expect(dialog(m)).to.include("2 connected apps will reconnect to").and.include("Connected now and moving: 10.0.0.20: A → B, 10.0.0.21: A → B");
    // UI review: the apps just counted, under "What this change also does:".
    expect(dialog(m)).to.not.include("also does");
  });

  it("moved and pointed at another device: the app it no longer matches is not said to move", async () => {
    const { m } = await bridgeTab({ n: 1 });
    await editDrums(m, async () => {
      await m.type(select(m, "Console"), "B");
      await m.type(m.container.querySelectorAll("input").find((e) => e.getAttribute("placeholder") === "192.168.20.20") as FakeElement, "10.0.0.99");
    });
    expect(dialog(m)).to.include("No connected app goes to Console B now.").and.not.include("will reconnect");
    expect(dialog(m)).to.include('Profile "Drums" will match other devices').and.not.include("now matches");
  });

  it("moved and restricted at once: one question, the move and what the server says of its rights in it", async () => {
    const { m, posts, probes, config } = await bridgeTab({ n: 1 });
    const move = async (): Promise<void> => {
      await m.type(select(m, "Console"), "B");
      await m.type(select(m, "On them"), "mix");
    };
    await editDrums(m, move);
    expect([posts.length, probes.length], "asked of the server first, nothing sent to save").to.deep.equal([0, 1]);
    const asked = dialog(m);
    expect(asked, "the move is said once").to.not.match(/Profile "Drums" Console A|Connected now and moving/i);
    expect(asked).to.include("Move “Drums” to Console B?").and.include("1 connected app will reconnect to");
    expect(asked).to.include("Profile \"Drums\" will let its devices change less: more of the console will become read-only for them");
    expect(asked, "no API text").to.not.include("confirm: true");
    await m.click(m.doc.body.querySelector("dialog")?.querySelectorAll("button").find((e) => e.textContent === "Cancel") as FakeElement, 50);
    expect(posts).to.have.length(0);
    expect(config().bridgeProfiles).to.deep.equal([DRUMS]);
    await m.click(button(m, "Save profile"), 50);
    await m.click(button(m, "Move and save"), 50);
    expect(posts.map((p) => p.confirm)).to.deep.equal([true]);
    expect(config().bridgeProfiles[0]).to.include({ console: "B", scope: "mix" } satisfies Partial<BridgeProfile>);
    expect(dialog(m), "asked once").to.equal(null);
  });

  // Review: sent without `confirm` first, a save the server did not refuse (what the page read of show mode, 30 s
  // old) moved the devices with no question at all.
  for (const [page, server] of [[true, false], [false, true], [false, false]] as const) {
    it(`moved and restricted, show mode ${page ? "on" : "off"} for the page and ${server ? "on" : "off"} on the server: asked once, with all of it, before anything is saved`, async () => {
      const { m, posts, config } = await bridgeTab({ n: 1 }, { showMode: server }, { showMode: page });
      await editDrums(m, async () => {
        await m.type(select(m, "Console"), "B");
        await m.type(select(m, "On them"), "mix");
      });
      expect(posts).to.deep.equal([]);
      expect(config().bridgeProfiles).to.deep.equal([DRUMS]);
      expect(dialog(m)).to.include("Move “Drums” to Console B?").and.include("will let its devices change less");
      expect(dialog(m)?.includes("Show mode is on.")).to.equal(page || server);
      await m.click(button(m, "Move and save"), 50);
      expect(posts.map((p) => p.confirm)).to.deep.equal([true]);
      expect(config().bridgeProfiles[0]).to.include({ console: "B", scope: "mix" });
      expect(dialog(m)).to.equal(null);
    });
  }

  it("moved, and widened: nothing for the server to add, the page's question all the same", async () => {
    const { m, posts } = await bridgeTab({ n: 1 }, { bridgeProfiles: [{ ...DRUMS, scope: "mix" }] });
    await editDrums(m, async () => {
      await m.type(select(m, "Console"), "B");
      await m.type(select(m, "On them"), "full");
    });
    expect(posts).to.deep.equal([]);
    expect(dialog(m)).to.include("Move “Drums” to Console B?").and.not.include("also does");
  });

  // UI review: the question of "Clear all" said neither that show mode is on nor who it touches.
  for (const [showMode, n, said] of [[true, 2, "Show mode is on. 2 connected apps are affected, at once."], [true, 0, "Show mode is on. No connected app is affected now."], [false, 2, null]] as const) {
    it(`"Clear all", show mode ${showMode ? "on" : "off"}, ${n} connected: ${said ?? "nothing said of it"}`, async () => {
      const { m } = await bridgeTab({ n }, { showMode, bridgeSafes: { ch: [1, 2], aux: [], bus: [], main: [], mtx: [], dca: [] } });
      await m.click(button(m, "Clear all"), 50);
      expect(dialog(m)).to.include("Clear all 2 safe strips?");
      if (said === null) {
        expect(dialog(m)).to.not.include("Show mode");
      } else {
        expect(dialog(m)).to.include(said);
      }
    });
  }

  it("\"Clear all\" counts the apps the global strips apply to: not one whose profile has a list of its own alone", async () => {
    const { m } = await bridgeTab({ n: 2 }, { bridgeProfiles: [{ ...DRUMS, applyGlobal: false }], bridgeSafes: { ch: [1, 2], aux: [], bus: [], main: [], mtx: [], dca: [] } });
    await m.click(button(m, "Clear all"), 50);
    expect(dialog(m)).to.include("1 connected app is affected, at once.");
  });

  // Review: its yes was a bare `confirm: true`, for whatever clearing did by then.
  it("\"Clear all\", the strips made the only ones writable by another client since: said as it is now; by the yes: asked again", async () => {
    const CH1 = { ch: [1], aux: [], bus: [], main: [], mtx: [], dca: [] };
    const { m, posts, probes, config, elsewhere } = await bridgeTab({ n: 1 }, { bridgeProfiles: [], bridgeSafes: { ...CH1, ch: [1, 2] } });
    const yes = (): Promise<void> => m.click(m.doc.body.querySelector("dialog")?.querySelectorAll("button").at(-1) as FakeElement, 50);
    await m.click(button(m, "Clear all"), 50);
    expect([posts.length, probes]).to.deep.equal([0, [{ mode: "replace", dryRun: true }]]);
    expect(dialog(m)).to.include("Bridged apps can then change every strip");
    elsewhere({ bridgeSafesMode: "whitelist", bridgeSafes: CH1 });
    await yes();
    expect(config().bridgeSafes.ch, "not cleared yet").to.deep.equal([1]);
    expect(posts).to.deep.equal([{ mode: "replace", confirm: true, confirmedAsks: [] }]);
    expect(dialog(m)).to.include("does more than when you confirmed it").and.include("everything will become read-only");
    await m.click(button(m, "Cancel"), 50);
    await m.click(button(m, "Clear all"), 50);
    expect(dialog(m)).to.include("Clear the only allowed strip?").and.include("With no strip allowed");
    await yes();
    expect(config().bridgeSafes.ch).to.deep.equal([]);
    expect(dialog(m), "asked once").to.equal(null);
  });

  async function defaultToB(m: Mounted): Promise<void> {
    await m.type(m.container.querySelectorAll("select").find((e) => e.parentNode?.textContent.startsWith("Devices no profile matches")) as FakeElement, "B");
    await m.click(m.container.querySelectorAll("button").find((e) => e.textContent.startsWith("Apply") && e.className === "button--primary") as FakeElement, 50);
  }

  // Review: sent as a bare `confirm: true`, for the count the page read seconds before.
  it("the default console: the server's count asked first, more by the yes asked again", async () => {
    const tablets = { n: 1 };
    const { m, posts, probes, config } = await bridgeTab(tablets, { bridgeProfiles: [] });
    tablets.n = 2;
    await defaultToB(m);
    expect([posts.length, probes]).to.deep.equal([0, [{ defaultConsole: "B", dryRun: true }]]);
    expect(dialog(m)).to.include("2 connected apps will reconnect to").and.include("Connected now and moving: 10.0.0.20: A → B, 10.0.0.21: A → B").and.not.match(/Default Console A/);
    tablets.n = 3;
    await m.click(button(m, "Apply"), 50);
    expect(config().bridgeDefaultConsole, "nobody moved yet").to.equal("A");
    expect(dialog(m)).to.include("does more than when you confirmed it").and.include("3 connected apps affected");
    await m.click(button(m, "Confirm and save"), 50);
    expect(config().bridgeDefaultConsole).to.equal("B");
    expect(posts).to.have.length(2);
    expect(dialog(m)).to.equal(null);
  });

  it("the default console, nothing new meanwhile: one question", async () => {
    const { m, posts, config } = await bridgeTab({ n: 1 }, { bridgeProfiles: [] });
    await defaultToB(m);
    expect(dialog(m)).to.include("1 connected app will reconnect to").and.not.include("also does");
    await m.click(button(m, "Apply"), 50);
    expect(posts.map((p) => p.confirm)).to.deep.equal([true]);
    expect(config().bridgeDefaultConsole).to.equal("B");
    expect(dialog(m)).to.equal(null);
  });

  const yesDelete = (m: Mounted): Promise<void> => m.click(m.doc.body.querySelector("dialog")?.querySelectorAll("button").at(-1) as FakeElement, 50);
  const deleteDrums = (m: Mounted): Promise<void> => m.click(m.byLabel("Delete profile Drums") as FakeElement, 50);

  // Review: DELETE ?confirm=1, for whatever the deletion did by then.
  it("a profile deleted: one question, with the server's count; a tablet connecting meanwhile asks again", async () => {
    const tablets = { n: 1 };
    const { m, posts, probes, config } = await bridgeTab(tablets, { bridgeProfiles: [{ ...IPADS, console: "B" }] });
    await deleteDrums(m);
    expect([posts.length, probes]).to.deep.equal([0, [{ mode: "remove", ids: ["drums"], dryRun: true }]]);
    expect(dialog(m)).to.include("Delete the profile “Drums”?").and.include("1 connected app will move to").and.not.include("removed: its devices go").and.not.include("moving:");
    tablets.n = 2;
    await yesDelete(m);
    expect(config().bridgeProfiles, "not deleted yet").to.have.length(1);
    expect(dialog(m)).to.include("does more than when you confirmed it").and.include("2 connected apps affected");
    await m.click(button(m, "Confirm and save"), 50);
    expect(config().bridgeProfiles).to.deep.equal([]);
    expect(dialog(m)).to.equal(null);
  });

  it("a profile deleted, edited by another client since the page read it: said as it is now, one question", async () => {
    const { m, posts, config, elsewhere } = await bridgeTab({ n: 1 });
    elsewhere({ bridgeProfiles: [{ ...DRUMS, console: "B" }] });
    await deleteDrums(m);
    expect(dialog(m)).to.include("1 connected app will move to");
    await yesDelete(m);
    expect(posts.map((p) => p.confirm)).to.deep.equal([true]);
    expect(config().bridgeProfiles).to.deep.equal([]);
    expect(dialog(m)).to.equal(null);
  });

  describe("the Sync tab: console B moved under a running sync", () => {
    async function syncTab(over: Partial<WingConfig>, page: { showMode?: boolean } = {}, stored: object = {}, connected: { osc: number; native: number } = { osc: 0, native: 2 }) {
      let config = WingConfigSchema.parse({
        host: "10.0.0.1", showMode: true, bridgeEnabled: true, bridgeNative: true, ...over,
        sync: WingSyncConfigSchema.parse({ enabled: true, peerHost: "10.0.0.2", scopes: ["fader"], strips: [{ kind: "ch", a: 1 }], ...stored }),
      });
      const ctx = {
        getConfig: () => config,
        updateConfig: async (patch: (now: WingConfig) => Partial<WingConfig>) => (config = { ...config, ...patch(config) }),
        parseConfigChange: (next: unknown) => parseConfigChange(config, next, null),
        bridge: {
          routingGate: () => ({
            connected: () => connected,
            identities: () => (["osc", "native"] as const).flatMap((listener) => Array.from({ length: connected[listener] }, (_, i) => ({ ip: `10.0.0.${i + 20}`, mac: null, model: null, listener }))),
          }),
        },
      } as unknown as WingPluginContext;
      const engine = new WingSyncEngine();
      const overview = async () => ({ config: config.sync, status: await engine.status() });
      const puts: Body[] = [];
      const m = await mountPage(WingSyncTab, {}, {
        seed: [[["wing-sync"], await overview()], [["plugin-config", "wing"], { config: { ...config, showMode: page.showMode ?? config.showMode } }]],
        answer: (path, init) => {
          if (path.endsWith("/sync/config") && init.method === "PUT") {
            if ((init.body as Body).dryRun !== true) {
              puts.push(init.body as Body);
            }
            return answered(putSyncConfig(ctx, init.body));
          }
          return path.includes("/sync") ? overview() : undefined;
        },
      });
      mounted = m;
      const field = (name: string): FakeElement => m.container.querySelectorAll("input").find((e) => e.getAttribute("data-sync-field") === name) as FakeElement;
      return { m, puts, field, config: () => config, elsewhere: (patch: Partial<WingConfig>) => void (config = { ...config, ...patch }), save: () => m.click(button(m, "Save changes"), 60) };
    }

    it("with devices routed to it: one question, that they are cut off in it, then confirmed", async () => {
      const { m, puts, field, config, save } = await syncTab({ bridgeDefaultConsole: "B" });
      await m.type(field("host"), "10.0.0.3");
      await save();
      expect(puts, "asked of the server first, nothing sent to save").to.deep.equal([]);
      const asked = dialog(m);
      expect(asked).to.include("Change a running sync?").and.include("Console B changes from 10.0.0.2 to 10.0.0.3");
      expect(asked).to.include("2 connected devices will be cut off.").and.not.match(/Console B will move|routed to Console B/);
      expect(asked, "sync's own said once, in the tab's words").to.not.match(/peer/i);
      const yes = m.doc.body.querySelector("dialog")?.querySelectorAll("button").find((e) => e.textContent === "Save changes") as FakeElement;
      await m.click(yes, 60);
      expect(puts.map((p) => p.confirm)).to.deep.equal([true]);
      expect(config().sync?.peerHost).to.equal("10.0.0.3");
      expect(dialog(m), "asked once").to.equal(null);
    });

    // Review: "Connected devices … will be cut off", with nobody connected.
    it("with nobody connected: said so; one connecting while the question is open: asked again, counted", async () => {
      const connected = { osc: 0, native: 0 };
      const { m, puts, field, config, save } = await syncTab({ bridgeDefaultConsole: "B" }, {}, {}, connected);
      await m.type(field("host"), "10.0.0.3");
      await save();
      expect(dialog(m)).to.include("No device is connected there right now, so none is cut off.").and.not.include("will be cut off");
      connected.osc = 1;
      await m.click(m.doc.body.querySelector("dialog")?.querySelectorAll("button").find((e) => e.textContent === "Save changes") as FakeElement, 60);
      expect(puts[0]).to.include({ confirm: true, confirmedDevices: 0 });
      expect(config().sync?.peerHost, "not saved yet").to.equal("10.0.0.2");
      expect(dialog(m)).to.include("does more than when you confirmed it").and.include("1 connected device will be cut off.");
      await m.click(button(m, "Confirm and save"), 60);
      expect(puts[1]).to.include({ confirm: true, confirmedDevices: 1 });
      expect(config().sync?.peerHost).to.equal("10.0.0.3");
    });

    it("its OSC port alone: the OSC apps are who is cut off, and counted", async () => {
      const { m, field, save } = await syncTab({ bridgeDefaultConsole: "B" }, {}, {}, { osc: 1, native: 2 });
      await m.type(field("port"), "2224");
      await save();
      expect(dialog(m)).to.include("Console B's OSC port changes from 2223 to 2224.").and.include("1 connected device will be cut off.").and.not.include("will move");
    });

    it("a device routed to it by another client while the question is open: a second one, with it", async () => {
      const { m, puts, field, config, elsewhere, save } = await syncTab({});
      await m.type(field("host"), "10.0.0.3");
      await save();
      expect(dialog(m)).to.include("Change a running sync?").and.not.include("cut off");
      elsewhere({ bridgeDefaultConsole: "B" });
      const yes = m.doc.body.querySelector("dialog")?.querySelectorAll("button").find((e) => e.textContent === "Save changes") as FakeElement;
      await m.click(yes, 60);
      expect(config().sync?.peerHost, "not saved yet").to.equal("10.0.0.2");
      expect(dialog(m)).to.include("Show mode asks for a new confirmation").and.include("connected devices are cut off");
      await m.click(button(m, "Confirm and save"), 60);
      expect(puts).to.have.length(2);
      expect(config().sync?.peerHost).to.equal("10.0.0.3");
      expect(dialog(m)).to.equal(null);
    });

    for (const showMode of [true, false]) {
      it(`the page out of date on show mode (${showMode ? "on" : "off"} for it): asked before anything is saved`, async () => {
        const { m, puts, field, config, save } = await syncTab({ bridgeDefaultConsole: "B", showMode: !showMode }, { showMode });
        await m.type(field("host"), "10.0.0.3");
        await save();
        expect(puts).to.deep.equal([]);
        expect(config().sync?.peerHost).to.equal("10.0.0.2");
        expect(dialog(m)).to.include("Console B changes from").and.include("will be cut off.").and.include("Show mode is on.");
        await m.click(m.doc.body.querySelector("dialog")?.querySelectorAll("button").find((e) => e.textContent === "Cancel") as FakeElement, 60);
        expect(puts).to.deep.equal([]);
      });
    }

    // Review: only a Save moving console B asked the server first: over the page's copy, this one read as adding one strip.
    it("a strip taken out by another client before the Save: it puts that one back, said in the one question", async () => {
      const { m, puts, config, elsewhere, save } = await syncTab({}, {}, { strips: [{ kind: "ch", a: 1 }, { kind: "ch", a: 2 }] });
      await m.type(select(m, "Direction"), "toMaster");
      elsewhere({ sync: { ...(config().sync as NonNullable<WingConfig["sync"]>), strips: [{ kind: "ch", a: 1, b: 1, direction: "default", scopes: "default" }] as never } });
      await save();
      expect(puts).to.deep.equal([]);
      expect(dialog(m)).to.include("Change a running sync?").and.match(/ch(?:annel)? ?2/i);
      await m.click(m.doc.body.querySelector("dialog")?.querySelectorAll("button").find((e) => e.textContent === "Save changes") as FakeElement, 60);
      expect(puts.map((p) => p.confirm)).to.deep.equal([true]);
      expect(dialog(m), "asked once").to.equal(null);
    });

    // Review: the same console retyped in another case moved it for the page alone; what else the Save did, that the
    // server does not ask about (Sync all off), was then saved unasked.
    it("its host retyped in another case, with a change only the page asks about: asked all the same", async () => {
      const { m, puts, field, config, save } = await syncTab({}, {}, { peerHost: "wing-b.local", syncAll: true });
      await m.type(field("host"), "WING-B.local");
      await m.click(m.container.querySelectorAll("button").find((e) => /^Sync all channels/.test(e.textContent)) as FakeElement, 30);
      await save();
      expect(puts).to.deep.equal([]);
      expect(config().sync?.peerHost).to.equal("wing-b.local");
      expect(dialog(m)).to.include("Change a running sync?");
    });
  });

  it("the Config tab says how many devices are cut off, and sends back how many its question was for", async () => {
    const { WingConfigTab, useConfigEdits } = await loadDashboard<{ WingConfigTab: unknown; useConfigEdits: () => object }>("pages/WingPage.js");
    const { configDraftStore } = await loadDashboard<{ configDraftStore: { discard: () => void } }>("pages/config-edits.js");
    const React = (globalThis as unknown as { React: { createElement: (...a: unknown[]) => unknown } }).React;
    const Page = (): unknown => React.createElement(WingConfigTab, { held: useConfigEdits() });
    const bodies: Body[] = [];
    let connected = 0;
    const m = await mountPage(Page, {}, {
      seed: [[["plugin-config", "wing"], { config: { oscPort: 2223 }, schema: { type: "object", properties: { oscPort: { type: "integer" } } } }]],
      answer: (_path, init) => {
        if (init.method !== "PATCH") {
          return undefined;
        }
        const body = init.body as Body;
        if (body.dryRun === true) {
          return { config: { oscPort: 2223 }, asks: { showMode: true, reasons: [], devices: connected, told: [] } };
        }
        bodies.push(body);
        return body.confirm === true && (body.confirmedDevices as number) >= connected
          ? { config: { oscPort: 9000 } }
          : { status: 403, body: { error: "Show mode is on", reasons: ["console A moved (10.0.0.1:2223 -> 10.0.0.1:9000) while devices are routed to it"], devices: connected, told: [{ ask: "console A moved 0123456789abcdef" }] } };
      },
    });
    mounted = m;
    try {
      await m.type(m.container.querySelectorAll("input").find((e) => e.id.endsWith("-oscPort")) as FakeElement, "9000");
      await m.act(async () => {
        const form = m.container.querySelector("form") as FakeElement;
        form.dispatchEvent(fakeEvent("submit", form));
        await new Promise((resolve) => setTimeout(resolve, 40));
      });
      expect(dialog(m)).to.include("connected OSC apps are cut off").and.include("No device is connected there right now, so none is cut off.");
      connected = 2;
      await m.click(button(m, "Confirm and save"), 50);
      expect(dialog(m)).to.include("2 connected devices will be cut off.").and.include("does more than when you confirmed it").and.not.include("settings this change depends on");
      await m.click(button(m, "Confirm and save"), 50);
      expect(bodies.map(({ confirmedAsks }) => confirmedAsks), "with what each question was asked for").to.deep.equal([undefined, [{ ask: "console A moved 0123456789abcdef" }], [{ ask: "console A moved 0123456789abcdef" }]]);
      expect(bodies.map(({ confirm, confirmedDevices }) => [confirm, confirmedDevices])).to.deep.equal([[undefined, undefined], [true, 0], [true, 2]]);
    } finally {
      configDraftStore.discard();
    }
  });
});
