// The Bridge tab in show mode, mounted: every control whose change the server may refuse with 403 asks
// the operator with its reasons. "Answer discovery" sent its change bare: turned back on after the
// discovery port moved, the API's "send it again with confirm: true" was shown as an error.

import { expect } from "chai";
import { configureBridge, setBridgeSafes, WingBridge, type BridgeConfigureInput, type BridgeStatus } from "../../src/plugins/wing/wing-bridge.js";
import type { BridgeConfigureRequest, BridgeSafesRequest } from "../../shared/bridge-dto.js";
import { WingConfirmRequiredError, WingValueError } from "../../src/plugins/wing/wing-errors.js";
import { WingConfigSchema, type WingConfig } from "../../src/plugins/wing/wing-config.js";
import type { WingPluginContext } from "../../src/plugins/wing/wing-plugin.js";
import { WingStateCache } from "../../src/plugins/wing/wing-state-cache.js";
import { mountPage, type FakeElement, type Mounted } from "./mount-dashboard.js";
import { loadDashboard } from "./render-dashboard.js";

const REASON = "console A's discovery port changed (2222 -> 2300) since discovery last ran: tablets no longer find the bridge in their list unless the console answers there, but connected ones stay connected";
const CH1 = { ch: [1], aux: [], bus: [], main: [], mtx: [], dca: [] };

describe("Bridge tab: show mode's question (mounted)", function () {
  this.timeout(10000);
  let WingBridgeTab: unknown;
  let mounted: Mounted | null = null;
  before(async () => {
    ({ WingBridgeTab } = await loadDashboard<{ WingBridgeTab: unknown }>("pages/WingBridgeTab.js"));
  });
  afterEach(async () => {
    await mounted?.unmount();
    mounted = null;
  });

  const checkbox = (m: Mounted, label: string): FakeElement => {
    const field = m.container.querySelectorAll("label").find((e) => e.textContent === label)?.querySelector("input");
    if (!field) {
      throw new Error(`no checkbox ${label}`);
    }
    return field;
  };
  /** Ticked, as a browser does before the click is heard (the stand-in DOM does not). */
  const tick = (m: Mounted, label: string): Promise<void> => {
    const field = checkbox(m, label);
    field.checked = true;
    return m.click(field, 50);
  };
  const dialogButton = (m: Mounted, text: string): FakeElement | undefined => m.doc.body.querySelectorAll("button").find((e) => e.textContent === text);

  for (const [label, field, off] of [
    ["Answer discovery (apps list the bridge)", "discovery", { discovery: false, native: true }],
    ["Serve native apps", "native", { discovery: true, native: false }],
  ] as const) {
    it(`"${label}" turned back on: asked with the server's reasons, sent again only on a yes`, async () => {
      const server = new WingBridge(new WingStateCache()).getStatus();
      const status: BridgeStatus = { ...server, enabled: true, native: { ...server.native, enabled: off.native }, discovery: { ...server.discovery, enabled: off.discovery } };
      const posts: unknown[] = [];
      const m = await mountPage(WingBridgeTab, {}, {
        seed: [[["wing-bridge"], status]],
        answer: (path, init) => {
          if (path.endsWith("/bridge") && init.method === "POST") {
            posts.push(init.body);
            return (init.body as { confirm?: boolean }).confirm === true
              ? status
              : { status: 403, body: { error: `Show mode is on and this bridge change moves devices to another console (${REASON}). Confirm with the operator, then send it again with confirm: true.`, reasons: [REASON] } };
          }
          return path.endsWith("/bridge") ? status : undefined;
        },
      });
      mounted = m;
      await tick(m, label);
      const shown = m.doc.body.textContent;
      expect(shown).to.include(REASON.replace("console A", "Console A").replace(" -> ", "\u00a0→\u00a0"));
      expect(shown, "no API text").to.not.include("confirm: true");
      // A port moved, not a device: the question says neither that it changes console nor counts apps.
      expect(shown).to.not.include("to another console:").and.not.include("connected app is affected");
      expect(posts).to.deep.equal([{ [field]: true }]);
      await m.click(dialogButton(m, "Cancel") as FakeElement, 50);
      expect(posts, "not sent on a no").to.have.length(1);
      expect(m.container.textContent, "nothing left on screen").to.not.include("Show mode is on");
      await tick(m, label);
      await m.click(dialogButton(m, "Confirm and save") as FakeElement, 50);
      expect(posts.at(-1)).to.deep.equal({ [field]: true, confirm: true });
    });
  }

  // The operator's decisions: a part turned off asks while a device is on it, the marked strips and the scene
  // lock whenever they restrict. The server's own gates answer, so the words are the ones it sends.
  describe("a part turned off, the strips' mode, the scene lock: the server's gates answering", () => {
    const SELECT = "The strips marked here are";
    const CASES: { what: string; control: string; value: boolean | string; over: Partial<WingConfig>; devices: { osc: number; native: number }; change: Record<string, unknown>; asked: string | null }[] = [
      { what: "discovery off, a tablet connected", control: "Answer discovery (apps list the bridge)", value: false, over: {}, devices: { osc: 0, native: 1 }, change: { discovery: false }, asked: "The bridge will no longer appear in the apps' list: 1 connected tablet will not find it there again after a disconnection" },
      { what: "discovery off, nobody", control: "Answer discovery (apps list the bridge)", value: false, over: {}, devices: { osc: 0, native: 0 }, change: { discovery: false }, asked: null },
      { what: "only the marked strips writable", control: SELECT, value: "whitelist", over: { bridgeSafes: CH1 }, devices: { osc: 0, native: 0 }, change: { safesMode: "whitelist" }, asked: "The marked strips will be the only ones bridged apps can change: everything else will become read-only for them" },
      { what: "back to everything writable, none marked", control: SELECT, value: "blacklist", over: { bridgeSafesMode: "whitelist" }, devices: { osc: 1, native: 1 }, change: { safesMode: "blacklist" }, asked: null },
      { what: "scene recall locked", control: "Also lock scene recall and console config while anything is safe", value: true, over: { bridgeProtectGlobal: false }, devices: { osc: 0, native: 0 }, change: { protectGlobal: true }, asked: "Scene recall and console config will be locked for bridged apps while any strip is safe" },
      { what: "scene recall unlocked", control: "Also lock scene recall and console config while anything is safe", value: false, over: {}, devices: { osc: 1, native: 1 }, change: { protectGlobal: false }, asked: null },
    ];
    for (const { what, control, value, over, devices, change, asked } of CASES) {
      it(`${what}: ${asked === null ? "sent, nothing asked" : "asked, sent again only on a yes"}`, async () => {
        let config = WingConfigSchema.parse({ host: "10.0.0.1", showMode: true, bridgeEnabled: true, bridgeNative: true, bridgeDiscovery: true, ...over });
        const before = config;
        const server = new WingBridge(new WingStateCache()).getStatus();
        const status = (): BridgeStatus => ({
          ...server,
          enabled: true,
          safes: config.bridgeSafes,
          safesMode: config.bridgeSafesMode,
          protectGlobal: config.bridgeProtectGlobal,
          native: { ...server.native, enabled: config.bridgeNative },
          discovery: { ...server.discovery, enabled: config.bridgeDiscovery },
        });
        const ctx = {
          getConfig: () => config,
          updateConfig: async (patch: Partial<WingConfig>) => (config = { ...config, ...patch }),
          bridge: { getStatus: status, routingGate: () => ({ connected: () => devices }) },
        } as unknown as WingPluginContext;
        const posts: unknown[] = [];
        const m = await mountPage(WingBridgeTab, {}, {
          seed: [[["wing-bridge"], status()]],
          answer: async (path, init) => {
            if (!path.endsWith("/bridge") || init.method !== "POST") {
              return path.endsWith("/bridge") ? status() : undefined;
            }
            posts.push(init.body);
            try {
              return await configureBridge(ctx, init.body as BridgeConfigureInput);
            } catch (err) {
              return { status: 403, body: { error: (err as Error).message, reasons: (err as { reasons: string[] }).reasons } };
            }
          },
        });
        mounted = m;
        const pick = async (): Promise<void> => {
          if (typeof value === "string") {
            await m.type(m.container.querySelectorAll("select").find((e) => e.parentNode?.textContent.startsWith(SELECT)) as FakeElement, value);
            await m.act(() => new Promise((resolve) => setTimeout(resolve, 50)));
            return;
          }
          const field = checkbox(m, control);
          field.checked = value;
          await m.click(field, 50);
        };
        await pick();
        expect(posts).to.deep.equal([change]);
        expect(m.doc.body.textContent, "no API text").to.not.include("confirm: true");
        if (asked === null) {
          expect(dialogButton(m, "Confirm and save"), "nothing asked").to.equal(undefined);
          expect(config).to.not.deep.equal(before);
          return;
        }
        expect(m.doc.body.textContent).to.include(asked);
        await m.click(dialogButton(m, "Cancel") as FakeElement, 50);
        expect(posts, "not sent on a no").to.have.length(1);
        expect(config, "nothing saved").to.equal(before);
        expect(m.container.textContent, "nothing left on screen").to.not.include("Show mode is on");
        await pick();
        await m.click(dialogButton(m, "Confirm and save") as FakeElement, 50);
        expect(posts.at(-1)).to.deep.equal({ ...change, confirm: true });
        expect(config).to.not.deep.equal(before);
      });
    }
  });

  // UI review: "0 connected apps will reconnect to Console B", and the bridge turned back on said "its apps
  // are cut off" beside "No connected app is affected".
  it("no app connected: said as such, by the default console's question and by the bridge turned back on", async () => {
    const server = new WingBridge(new WingStateCache()).getStatus();
    const consoles = { ...server.consoles, A: { ...server.consoles.A, configured: true, host: "10.0.0.1" }, B: { ...server.consoles.B, configured: true, host: "10.0.0.2" } };
    const show = async (status: BridgeStatus, reasons: string[] = []): Promise<Mounted> => {
      mounted = await mountPage(WingBridgeTab, {}, {
        seed: [[["wing-bridge"], status]],
        answer: (path, init) => (!path.endsWith("/bridge") ? undefined : init.method === "POST" && !(init.body as { dryRun?: boolean }).dryRun ? { status: 403, body: { error: "Show mode is on.", reasons } } : status),
      });
      return mounted;
    };
    const on = await show({ ...server, enabled: true, consoles, clients: [] });
    const select = on.container.querySelectorAll("select").find((e) => e.parentNode?.textContent.startsWith("Devices no profile matches")) as FakeElement;
    await on.type(select, "B");
    await on.click(on.container.querySelectorAll("button").find((e) => e.textContent.startsWith("Apply") && e.className === "button--primary") as FakeElement, 50);
    expect(on.doc.body.textContent).to.include("No connected app is affected now.").and.not.include("0 connected");
    await on.unmount();

    const off = await show({ ...server, enabled: false, consoles, clients: [] }, ["the OSC bridge's port changed (2223 -> 3223) since it last ran: apps set to the old one no longer reach it"]);
    await off.click(dialogButton(off, "Turn bridge on") as FakeElement, 50);
    expect(off.doc.body.textContent).to.include("no app is connected now. The apps that reconnect are served as said above.").and.include("apps set to the old one no longer reach it").and.not.include("No connected app is affected").and.not.include("cut off");
  });

  // The operator's decision: the last of the only writable strips unmarked leaves everything read-only.
  for (const [what, press, page] of [
    ["its chip", async (m: Mounted) => m.click(m.container.querySelectorAll("button").find((e) => e.textContent === "Ch 1") as FakeElement, 50), null],
    ["Clear all", async (m: Mounted) => {
      await m.click(dialogButton(m, "Clear all") as FakeElement, 50);
    }, "With no strip allowed, bridged apps can change nothing until you mark strips again."],
  ] as const) {
    it(`the last only writable strip unmarked by ${what}: ${page === null ? "the server's question, sent again on a yes" : "the page's own, once, made from the server's dry run"}, the strip kept on a no`, async () => {
      let config = WingConfigSchema.parse({ host: "10.0.0.1", showMode: true, bridgeEnabled: true, bridgeSafesMode: "whitelist", bridgeSafes: CH1 });
      const server = new WingBridge(new WingStateCache()).getStatus();
      const status = (): BridgeStatus => ({ ...server, enabled: true, safes: config.bridgeSafes, safeCount: config.bridgeSafes.ch.length, safesMode: "whitelist" });
      const ctx = {
        getConfig: () => config,
        updateConfig: async (patch: (now: WingConfig) => Partial<WingConfig>) => (config = { ...config, ...patch(config) }),
        parseConfigChange: (next: WingConfig) => next,
        bridge: { getStatus: status, probeListeners: async () => null, routingGate: () => ({ connected: () => ({ osc: 0, native: 0 }) }) },
      } as unknown as WingPluginContext;
      const m = await mountPage(WingBridgeTab, {}, {
        seed: [[["wing-bridge"], status()]],
        answer: async (path, init) => {
          if (!path.endsWith("/bridge/safes")) {
            return path.endsWith("/bridge") ? status() : undefined;
          }
          const { mode, confirm: confirmed, dryRun, confirmedAsks, ...change } = init.body as BridgeSafesRequest & { mode: "add" | "remove" | "replace" };
          try {
            return await setBridgeSafes(ctx, mode, change, { confirm: confirmed === true, dryRun, confirmedAsks });
          } catch (err) {
            return { status: 403, body: { error: (err as Error).message, reasons: (err as { reasons: string[] }).reasons } };
          }
        },
      });
      mounted = m;
      const asked = page ?? "No strip will be marked any more, and only marked strips are writable: everything will become read-only for bridged apps";
      await press(m);
      expect(m.doc.body.textContent).to.include(asked).and.not.include("confirm: true").and.not.include("also does");
      await m.click(dialogButton(m, "Cancel") as FakeElement, 50);
      expect(config.bridgeSafes.ch).to.deep.equal([1]);
      expect(m.container.querySelectorAll("button").find((e) => e.textContent === "Ch 1")?.getAttribute("aria-pressed"), "shown as it is").to.equal("true");
      await press(m);
      await m.click(m.doc.body.querySelector("dialog")?.querySelectorAll("button").at(-1) as FakeElement, 50);
      expect(config.bridgeSafes.ch).to.deep.equal([]);
      expect(m.doc.body.querySelector("dialog")?.open, "asked once").to.not.equal(true);
    });
  }

  // Final reviews: the question held the list as it was at the click, and "Turn off" sent a bare confirm: true,
  // which lets the server's check at the save pass: a tablet connected meanwhile was cut off unannounced.
  describe("turning the bridge off, moving a port: for the devices the question said", () => {
    const APP = { transport: "native" as const, connectedAt: 0, lastActivity: 0, connections: 1, blocked: 0, identity: { mac: null, model: "iPad", profile: null, console: "A" as const } };
    /** A server, in show mode unless told not, `devices.native` tablets connected to it. */
    async function served(devices: { native: number }, showMode = true) {
      let config = WingConfigSchema.parse({ host: "10.0.0.1", showMode, bridgeEnabled: true, bridgeNative: true });
      const server = new WingBridge(new WingStateCache()).getStatus();
      const status = (): BridgeStatus => ({
        ...server, enabled: config.bridgeEnabled, native: { ...server.native, enabled: true, port: config.bridgeNativePort }, osc: { ...server.osc, enabled: true, port: config.bridgeOscPort } as BridgeStatus["osc"],
        clients: Array.from({ length: devices.native }, (_, i) => ({ ...APP, address: `10.0.0.${i + 20}` })) as unknown as BridgeStatus["clients"],
      });
      const ctx = {
        getConfig: () => config,
        updateConfig: async (patch: Partial<WingConfig>) => (config = { ...config, ...patch }),
        parseConfigChange: (next: WingConfig) => {
          if (next.bridgeNativePort === 2223) {
            throw new WingValueError("bridgeNativePort: refused by the test");
          }
          return next;
        },
        bridge: { getStatus: status, probeListeners: async () => null, routingGate: () => ({ connected: () => ({ osc: 0, native: devices.native }) }) },
      } as unknown as WingPluginContext;
      const posts: Record<string, unknown>[] = [];
      const m = await mountPage(WingBridgeTab, {}, {
        seed: [[["wing-bridge"], status()], [["plugin-config", "wing"], { config }]],
        answer: async (path, init) => {
          if (!path.endsWith("/bridge") || init.method !== "POST") {
            return path.endsWith("/bridge") ? status() : undefined;
          }
          const body = init.body as BridgeConfigureInput;
          const { confirmedAsks, ...sent } = body as BridgeConfigureRequest;
          if (body.dryRun !== true) {
            posts.push({ ...sent, ...(confirmedAsks === undefined ? {} : { told: confirmedAsks.map(({ ask, devices: n }) => [ask.replace(/ [0-9a-f]{16}$/, ""), n]) }) });
          }
          try {
            return await configureBridge(ctx, sent as BridgeConfigureInput, { confirmedAsks });
          } catch (err) {
            if (!(err instanceof WingConfirmRequiredError)) {
              return { status: 422, body: { error: (err as Error).message } };
            }
            const { message, reasons, devices: cut, told, code, showMode: asking } = err;
            return { status: 403, body: { error: message, reasons, devices: cut, told, code, ...(asking ? {} : { showMode: false }) } };
          }
        },
      });
      mounted = m;
      return { m, posts, on: () => config.bridgeEnabled, port: () => config.bridgeNativePort };
    }

    it("a tablet connected as the question opens: counted in it", async () => {
      const devices = { native: 1 };
      const { m, posts, on } = await served(devices);
      devices.native = 2;
      await m.click(dialogButton(m, "Turn bridge off") as FakeElement, 50);
      expect(m.doc.body.querySelector("dialog")?.textContent).to.include("2 connected apps will be disconnected");
      await m.click(dialogButton(m, "Turn off") as FakeElement, 50);
      expect(posts, "its yes says to what").to.deep.equal([{ enabled: false, confirm: true, confirmedDevices: 2, told: [["native off", 2], ["cut off", 2]] }]);
      expect(on()).to.equal(false);
    });

    it("one connected since the list was last read: the server asks again, with both; a yes then turns it off", async () => {
      const devices = { native: 1 };
      const { m, posts, on } = await served(devices);
      await m.click(dialogButton(m, "Turn bridge off") as FakeElement, 50);
      expect(m.doc.body.querySelector("dialog")?.textContent).to.include("1 connected app will be disconnected");
      devices.native = 2;
      await m.click(dialogButton(m, "Turn off") as FakeElement, 50);
      expect(posts).to.deep.equal([{ enabled: false, confirm: true, confirmedDevices: 1, told: [["native off", 1], ["cut off", 1]] }]);
      expect(on(), "not yet").to.equal(true);
      const asked = m.doc.body.querySelector("dialog")?.textContent;
      expect(asked).to.include("2 connected tablets will be disconnected").and.include("1 connected device more than when this was confirmed");
      await m.click(dialogButton(m, "Confirm and save") as FakeElement, 50);
      expect(posts.at(-1)).to.deep.equal({ enabled: false, confirm: true, confirmedDevices: 2, told: [["native off", 2], ["cut off", 2]] });
      expect(on()).to.equal(false);
    });

    // Review: show mode off, the one connected meanwhile was cut off without a word.
    it("show mode off: asked again too, show mode not named", async () => {
      const devices = { native: 1 };
      const { m, posts, on } = await served(devices, false);
      await m.click(dialogButton(m, "Turn bridge off") as FakeElement, 50);
      devices.native = 2;
      await m.click(dialogButton(m, "Turn off") as FakeElement, 50);
      expect(on(), "not yet").to.equal(true);
      const asked = m.doc.body.querySelector("dialog")?.textContent;
      expect(asked).to.include("Confirm again?").and.include("This change does more than when you confirmed it").and.include("2 connected tablets will be disconnected").and.not.match(/show mode/i);
      await m.click(dialogButton(m, "Confirm and save") as FakeElement, 50);
      expect(posts.at(-1)).to.deep.include({ enabled: false, confirm: true, confirmedDevices: 2 });
      expect(on()).to.equal(false);
    });

    it("show mode off, nobody connected: nothing asked", async () => {
      const { m, posts, on } = await served({ native: 0 }, false);
      await m.click(dialogButton(m, "Turn bridge off") as FakeElement, 50);
      expect(m.doc.body.querySelector("dialog")?.open).to.not.equal(true);
      expect([posts, on()]).to.deep.equal([[{ enabled: false }], false]);
    });

    it("the native port, the same", async () => {
      const devices = { native: 1 };
      const { m, posts, port } = await served(devices);
      const field = m.container.querySelectorAll("input").filter((e) => e.type === "number")[1] as FakeElement;
      await m.type(field, "3222");
      await m.click(m.container.querySelectorAll("button").filter((e) => e.textContent === "Apply port").at(-1) as FakeElement, 50);
      devices.native = 3;
      await m.click(dialogButton(m, "Move port") as FakeElement, 50);
      const moved = "the native bridge's port changed (2222 -> 3222): its tablets are cut off";
      expect(posts).to.deep.equal([{ nativePort: 3222, confirm: true, confirmedDevices: 1, told: [[moved, undefined], ["cut off", 1]] }]);
      await m.click(dialogButton(m, "Confirm and save") as FakeElement, 50);
      expect(posts.at(-1)).to.deep.equal({ nativePort: 3222, confirm: true, confirmedDevices: 3, told: [[moved, undefined], ["cut off", 3]] });
      expect(port()).to.equal(3222);
    });

    // Review: turned off with show mode off, their tablets were cut off without a word, where the port asks.
    for (const showMode of [true, false]) {
      it(`native apps no longer served, the same (show mode ${showMode ? "on" : "off"}); nobody connected: nothing asked`, async () => {
        const devices = { native: 2 };
        const { m, posts } = await served(devices, showMode);
        const pick = async (): Promise<void> => {
          const field = checkbox(m, "Serve native apps");
          field.checked = false;
          await m.click(field, 50);
        };
        await pick();
        const asked = m.doc.body.querySelector("dialog")?.textContent;
        expect(asked).to.include("Stop serving native apps?").and.include("2 connected native apps will be disconnected").and.not.include("no longer be served");
        await m.click(dialogButton(m, "Cancel") as FakeElement, 50);
        expect(posts, "not sent on a no").to.deep.equal([]);
        await pick();
        await m.click(dialogButton(m, "Stop serving") as FakeElement, 50);
        expect(posts.at(-1)).to.deep.equal({ native: false, confirm: true, confirmedDevices: 2, told: [["native off", 2], ["cut off", 2]] });
        await m.unmount();
        const none = await served({ native: 0 }, showMode);
        const box = checkbox(none.m, "Serve native apps");
        box.checked = false;
        await none.m.click(box, 50);
        expect(none.m.doc.body.querySelector("dialog")?.open).to.not.equal(true);
        expect(none.posts).to.deep.equal([{ native: false }]);
      });
    }

    it("a port the server refuses: said, nothing asked nor sent to save", async () => {
      const { m, posts, port } = await served({ native: 1 });
      await m.type(m.container.querySelectorAll("input").filter((e) => e.type === "number")[1] as FakeElement, "2223");
      await m.click(m.container.querySelectorAll("button").filter((e) => e.textContent === "Apply port").at(-1) as FakeElement, 50);
      expect(m.doc.body.querySelector("dialog")?.open).to.not.equal(true);
      expect(m.container.textContent).to.include("refused by the test");
      expect([posts, port()]).to.deep.equal([[], 2222]);
    });

    // UI review: the page asked in show mode with nobody connected, where the server does not.
    it("nobody connected: nothing asked, in show mode too, unless the server does", async () => {
      const { m, posts, on } = await served({ native: 0 });
      await m.click(dialogButton(m, "Turn bridge off") as FakeElement, 50);
      expect(m.doc.body.querySelector("dialog")?.open).to.not.equal(true);
      expect(posts).to.deep.equal([{ enabled: false }]);
      expect(on()).to.equal(false);
    });
  });

  // UI review: the button answered no goes with the choice, and the keyboard's focus fell on the page.
  it("'Cancel' beside the default console: the select takes the focus", async () => {
    const server = new WingBridge(new WingStateCache()).getStatus();
    const status = { ...server, enabled: true, consoles: { ...server.consoles, B: { ...server.consoles.B, configured: true, host: "10.0.0.2" } } };
    const m = await mountPage(WingBridgeTab, {}, { seed: [[["wing-bridge"], status]], answer: (path) => (path.endsWith("/bridge") ? status : undefined) });
    mounted = m;
    const select = (): FakeElement => m.container.querySelectorAll("select").find((e) => e.parentNode?.textContent.startsWith("Devices no profile matches")) as FakeElement;
    await m.type(select(), "B");
    const cancel = dialogButton(m, "Cancel") as FakeElement;
    await m.act(() => cancel.focus());
    await m.click(cancel, 30);
    expect(select().value).to.equal("A");
    expect(m.doc.activeElement === select()).to.equal(true);
  });

  // UI review: each of these was disabled while its change was on its way, and a disabled control drops
  // the keyboard's focus on the page.
  it("a setting being saved keeps the keyboard's focus, and takes no other change meanwhile", async () => {
    const server = new WingBridge(new WingStateCache()).getStatus();
    const status: BridgeStatus = {
      ...server, enabled: false, safesMode: "whitelist", safes: { ...server.safes, ch: [1] }, safeCount: 1,
      native: { ...server.native, enabled: true }, discovery: { ...server.discovery, enabled: false },
      consoles: { ...server.consoles, A: { ...server.consoles.A, configured: true, host: "10.0.0.1" }, B: { ...server.consoles.B, configured: true, host: "10.0.0.2" } },
    };
    const selectOf = (m: Mounted, label: string): FakeElement => m.container.querySelectorAll("select").find((e) => e.parentNode?.textContent.startsWith(label)) as FakeElement;
    const cases: [string, (m: Mounted) => FakeElement, string | null][] = [
      ["Turn bridge on", (m) => dialogButton(m, "Turn bridge on") as FakeElement, null],
      ["the scene lock", (m) => checkbox(m, "Also lock scene recall and console config while anything is safe"), null],
      ["Serve native apps", (m) => checkbox(m, "Serve native apps"), null],
      ["Answer discovery", (m) => checkbox(m, "Answer discovery (apps list the bridge)"), null],
      ["the strips' mode", (m) => selectOf(m, "The strips marked here are"), "blacklist"],
      ["their scope", (m) => selectOf(m, "On them"), "full"],
      ["Clear all", (m) => dialogButton(m, "Clear all") as FakeElement, "clear"],
    ];
    for (const [what, find, value] of cases) {
      let posts = 0;
      let answered = (): void => undefined;
      const held = new Promise<void>((resolve) => (answered = resolve));
      const m = await mountPage(WingBridgeTab, {}, {
        seed: [[["wing-bridge"], status]],
        answer: async (path, init) => {
          if (init.method === "POST" && (init.body as { dryRun?: boolean }).dryRun !== true) {
            posts++;
            await held;
          }
          return path.includes("/bridge") ? status : undefined;
        },
      });
      mounted = m;
      const change = async (): Promise<void> => {
        const control = find(m);
        if (control.tagName === "SELECT") {
          await m.type(control, value as string);
        } else {
          control.checked = !control.checked;
          await m.click(control, 20);
        }
        await m.act(() => new Promise((resolve) => setTimeout(resolve, 20)));
      };
      await m.act(() => find(m).focus());
      await change();
      if (value === "clear") {
        await m.click(m.doc.body.querySelector("dialog")?.querySelectorAll("button").at(-1) as FakeElement, 50);
      }
      await m.act(() => m.doc.frame());
      expect(posts, `${what}: on its way`).to.equal(1);
      expect(m.doc.activeElement === find(m), `${what}: has the focus`).to.equal(true);
      await change();
      expect(posts, `${what}: not sent twice`).to.equal(1);
      // The answer rendered before the page goes.
      await m.act(() => (answered(), new Promise((resolve) => setTimeout(resolve, 20))));
      await m.unmount();
      mounted = null;
    }
  });

  // UI review: "Apply name" sent its change bare, and so did other controls of the tab: the refusal
  // was shown in the API's words and nothing was saved. Every control, whatever the server refuses.
  const KINDS = ["Channels", "Aux", "Buses", "Mains", "Matrices", "DCAs"];
  const CONTROLS = [
    "Turn bridge", "Apply port", "Also lock scene recall and console config while anything is safe", "Serve native apps", "Answer discovery (apps list the bridge)", "Apply port", "Apply name",
    // The default console: only while the bridge is on.
    "Devices no profile matches", "Apply", "Cancel",
    "Clear all", "The strips marked here are", "On them", "New profile", "Edit profile Lead", "Delete profile Lead", "Console", "Rights",
    ...KINDS.flatMap((kind) => [`Pick all ${kind}`, `Pick none of ${kind}`]), "Save profile", "Cancel",
  ];
  for (const [state, on] of [["the bridge on", true], ["the bridge off", false]] as const) {
    it(`no control shows the API's words, each refusal is asked (${state})`, async () => {
      const server = new WingBridge(new WingStateCache()).getStatus();
      const profile = { id: "lead", name: "Lead", match: { ip: "10.0.0.9" }, mode: "safes" as const, safes: server.safes, allow: server.safes, scope: "full" as const, applyGlobal: true, console: "A" as const };
      const status: BridgeStatus = {
        ...server,
        enabled: on,
        safesMode: "whitelist",
        safeCount: 1,
        safes: { ...server.safes, ch: [1] },
        profiles: [profile],
        osc: { ...(server.osc ?? {}), port: 2223, listening: on } as BridgeStatus["osc"],
        native: { ...server.native, enabled: true, port: 2222 },
        discovery: { ...server.discovery, enabled: true, name: "FOH" },
        consoles: { ...server.consoles, A: { ...server.consoles.A, configured: true, host: "10.0.0.1" }, B: { ...server.consoles.B, configured: true, host: "10.0.0.2" } },
      };
      const refusal = { status: 403, body: { error: "Show mode is on and this bridge change does something (why). Confirm with the operator, then send it again with confirm: true.", reasons: ["why"] } };
      const nameOf = (path: string, method: string | undefined, body: Record<string, unknown>): string =>
        path.endsWith("/bridge") ? Object.keys(body).filter((key) => key !== "confirm").join() : path.endsWith("/bridge/safes") ? `safes ${String(body.mode)}` : `${method} profile`;
      const [refused, saved] = [new Set<string>(), new Set<string>()];
      /** Confirmed without the server having refused the same change before: the operator read no reason. */
      const unasked: string[] = [];
      let served = "";
      const open = async (): Promise<Mounted> => {
        served = "";
        const m = await mountPage(WingBridgeTab, {}, {
          seed: [[["wing-bridge"], status]],
          answer: (path, init) => {
            const body = (init.body ?? {}) as Record<string, unknown>;
            if ((init.method ?? "GET") === "GET") {
              return path.includes("/bridge") ? status : undefined;
            }
            const { confirm: inBody, dryRun, ...rest } = body;
            const change = Object.fromEntries(Object.entries(rest).filter(([key]) => !key.startsWith("confirmed")));
            const confirmed = inBody === true;
            const sent = JSON.stringify([path, init.method, change]);
            const name = nameOf(path, init.method, change);
            if (dryRun === true) {
              // Its reasons are in the page's own question.
              served = sent;
              refused.add(name);
              return { ...status, asks: { showMode: true, reasons: ["why"], told: [{ ask: "why" }] } };
            }
            if (confirmed && sent === served) {
              served = "";
              saved.add(name);
              return status;
            }
            if (confirmed) {
              unasked.push(name);
            }
            served = sent;
            refused.add(name);
            return refusal;
          },
        });
        mounted = m;
        // Something to apply for each Apply button.
        const texts = m.container.querySelectorAll("input").filter((e) => e.type === "number");
        await m.type(texts[0] as FakeElement, "3223");
        await m.type(texts[1] as FakeElement, "3222");
        await m.type(m.container.querySelectorAll("input").find((e) => e.type === "text") as FakeElement, "Monitors");
        if (on) {
          await m.type(m.container.querySelectorAll("select").find((e) => e.options.map((o) => o.value).join() === "A,B") as FakeElement, "B");
        }
        await m.click(m.byLabel("Edit profile Lead") as FakeElement);
        return m;
      };
      const isChip = (e: FakeElement): boolean => e.className.includes("safe-chip") && !e.className.includes("safe-chips");
      const all = (m: Mounted): FakeElement[] => m.container.querySelectorAll("button, input, select").filter((e) => e.tagName !== "INPUT" || e.type === "checkbox");
      const controls = (m: Mounted): FakeElement[] => all(m).filter((e) => !isChip(e));
      const nameOfControl = (e: FakeElement): string => e.getAttribute("aria-label") ?? (e.tagName === "BUTTON" ? e.textContent : (e.parentNode?.textContent ?? ""));
      const waitFor = (m: Mounted): Promise<void> => m.act(() => new Promise((resolve) => setTimeout(resolve, 20)));
      /** Presses `control`; a refusal is asked, in no API's words, and the change sent again on a yes. */
      const press = async (m: Mounted, control: FakeElement): Promise<void> => {
        const what = nameOfControl(control);
        if (control.tagName === "SELECT") {
          await m.type(control, control.options.find((o) => o.value !== control.value)?.value ?? "");
          await waitFor(m);
        } else {
          control.checked = !control.checked;
          await m.click(control, 20);
        }
        // The page's own question first, answered yes.
        const asked = m.doc.body.querySelector("dialog");
        const yes = asked?.open ? asked.querySelectorAll("button").at(-1) : undefined;
        if (yes && yes.textContent !== "Confirm and save") {
          await m.click(yes, 20);
        }
        expect(m.doc.body.textContent, what).to.not.include("confirm: true");
        if (served !== "") {
          const again = dialogButton(m, "Confirm and save");
          expect(again, `${what}: asked`).to.not.equal(undefined);
          if (control.textContent === "Save profile") {
            expect(m.doc.body.textContent, "its console is the same: no app moves").to.not.include("affected");
          }
          await m.click(again as FakeElement, 20);
          expect(served, `${what}: sent again on a yes`).to.equal("");
        }
      };
      const first = await open();
      const names = controls(first).map(nameOfControl);
      // Every strip, in the global safes' chips then in the open profile's.
      const chips = all(first).filter(isChip).length;
      expect(chips, "strips").to.equal(2 * (40 + 8 + 16 + 4 + 8 + 16));
      for (let i = 0; i < chips; i++) {
        await press(first, all(first).filter(isChip)[i] as FakeElement);
      }
      expect([...refused], "the profile's are only a draft").to.have.members(["safes add", "safes remove"]);
      await first.unmount();
      const expected = CONTROLS.filter((_, i) => on || i < 7 || i > 9);
      expect(names.length, `every other control of the tab: ${names.join(" | ")}`).to.equal(expected.length);
      // A field's text holds its options too, a button's the words it takes while it saves.
      names.forEach((name, i) => expect(name.startsWith(expected[i] as string), `${name} is ${expected[i]}`).to.equal(true));
      for (const i of names.keys()) {
        const m = await open();
        await press(m, controls(m)[i] as FakeElement);
        await m.unmount();
        mounted = null;
      }
      expect(unasked, "confirmed, not asked").to.deep.equal([]);
      expect([...refused]).to.have.members(["enabled", "oscPort", "protectGlobal", "native", "discovery", "nativePort", "name", "safesMode", "safesScope", ...(on ? ["defaultConsole"] : []), "safes add", "safes remove", "safes replace", "POST profile", "PUT profile"]);
      expect([...saved], "each saved on a yes").to.have.members([...refused]);
    }).timeout(60_000);
  }
});
