// The "console is not answering" banner states the server's view of the console, so it must not
// state a view from before the dashboard lost the server.

import { expect } from "chai";
import { mountPage, type FakeElement, type Mounted } from "./mount-dashboard.js";
import { loadDashboard } from "./render-dashboard.js";

type Health = { status: "HEALTHY" | "DEGRADED" | "ERROR"; errorMessage?: string; detail?: Record<string, unknown> };
type BannerHeadline = (health: Health) => { text: string; aboutConsole: boolean };
type BannerHealth = (health: Health | undefined, socket: "idle" | "connecting" | "open", refreshFailed: boolean) => Health | undefined;

describe("Console offline banner", () => {
  let bannerHealth: BannerHealth;
  let bannerHeadline: BannerHeadline;

  before(async () => {
    ({ bannerHealth, bannerHeadline } = await loadDashboard<{ bannerHealth: BannerHealth; bannerHeadline: BannerHeadline }>("components/ConsoleOffline.js"));
  });

  const offline: Health = { status: "ERROR", errorMessage: "No OSC activity in the last 15s." };

  it("states the console's health while the server answers", () => {
    expect(bannerHealth(offline, "open", false)).to.equal(offline);
  });

  it("says nothing of the console while the server cannot be reached", () => {
    expect(bannerHealth(offline, "connecting", false), "live connection reconnecting").to.equal(undefined);
    expect(bannerHealth(offline, "idle", false), "live connection closed").to.equal(undefined);
    expect(bannerHealth(offline, "open", true), "the last refresh of the plugin list failed").to.equal(undefined);
  });

  // Review of 4345fe8: a meter port the server could not listen on read "The console is answering intermittently".
  it("says the meter port cannot be listened on as this server's setting, not the console's doing", () => {
    const meterPort: Health = { status: "DEGRADED", errorMessage: "Meters are not received: …", detail: { meterListenError: "Meters are not received: …" } };
    expect(bannerHeadline(meterPort)).to.deep.equal({ text: "Meters are off: this server cannot listen on its meter port.", aboutConsole: false });
    expect(bannerHeadline({ status: "DEGRADED" })).to.deep.equal({ text: "The console is answering intermittently.", aboutConsole: true });
  });

  // UI review: the Meter TCP port closed read "The console is answering intermittently", OSC answering all along.
  it("the console's meter connection down: said so, the Meter TCP port to check, no Retry, nothing of a console answering or not", async () => {
    for (const meterStatus of ["disconnected", "reconnecting"]) {
      const health: Health = { status: "DEGRADED", errorMessage: `Meter client is ${meterStatus}.`, detail: { meterStatus } };
      expect(bannerHeadline(health)).to.deep.equal({ text: "Meters are off: the meter connection to the console is down.", aboutConsole: false });
      const { ConsoleBanner } = await loadDashboard<{ ConsoleBanner: unknown }>("components/ConsoleOffline.js");
      const m = await mountPage(ConsoleBanner, { health, address: "192.0.2.1:2223", onConfigTab: true, onRetry: () => undefined });
      expect(m.container.textContent).to.include("The server keeps trying. If the rest of the page works, check the Meter TCP port below;").and.not.include("Meter client");
      expect(m.container.querySelectorAll("button")).to.deep.equal([]);
      await m.unmount();
    }
    const both: Health = { status: "ERROR", errorMessage: "No OSC activity", detail: { meterStatus: "disconnected" } };
    expect(bannerHeadline(both).text).to.equal("The console is not answering.");
  });

  // Review of 77e3487: a console switched off after the meter port failed read "Everything else works".
  it("a console not answering comes first, whatever the meter port", () => {
    const both: Health = { status: "ERROR", errorMessage: "No OSC activity", detail: { meterListenError: "Meters are not received: …" } };
    expect(bannerHeadline(both)).to.deep.equal({ text: "The console is not answering.", aboutConsole: true });
  });

  // UI review of 77e3487: "Configuration" on the Config tab itself, "Retry now" for a port of this server.
  it("offers only what leads somewhere: no link on the Config tab, no Retry for the meter port", async () => {
    const { ConsoleBanner } = await loadDashboard<{ ConsoleBanner: unknown }>("components/ConsoleOffline.js");
    const meterPort: Health = { status: "DEGRADED", errorMessage: "Meters are not received: …", detail: { meterListenError: "…" } };
    const offers = async (health: Health, onConfigTab: boolean) => {
      const m = await mountPage(ConsoleBanner, { health, address: "192.0.2.1:2223", onConfigTab, onRetry: () => undefined });
      try {
        const names = (tag: string) => m.container.querySelectorAll(tag).map((e: FakeElement) => e.textContent);
        return { controls: [...names("button"), ...names("a")], text: m.container.textContent ?? "" };
      } finally {
        await m.unmount();
      }
    };
    expect((await offers(offline, false)).controls).to.deep.equal(["Retry now", "Configuration"]);
    expect((await offers(offline, true)).controls).to.deep.equal(["Retry now"]);
    expect((await offers(meterPort, false)).controls).to.deep.equal(["Configuration"]);
    const onConfig = await offers(meterPort, true);
    expect(onConfig.controls).to.deep.equal([]);
    expect(onConfig.text).to.include("change the port below.");
  });

  type Banner = { ConsoleBanner: unknown };
  const button = (m: Mounted): FakeElement => m.container.querySelector("button") as FakeElement;

  // UI review of 344a933: Retry gave no sign of having been pressed.
  it("Retry now says it is asking, keeps the focus, then how it ended", async () => {
    const { ConsoleBanner } = await loadDashboard<Banner>("components/ConsoleOffline.js");
    let asked = 0;
    let settle = (): void => undefined;
    const onRetry = () => {
      asked++;
      return new Promise<void>((resolve) => (settle = resolve));
    };
    const m = await mountPage(ConsoleBanner, { health: offline, address: null, onConfigTab: true, onRetry });
    try {
      const said = () => m.container.querySelector('[role="status"]')?.textContent;
      expect(said()).to.equal("");
      button(m).focus();
      await m.click(button(m));
      expect(button(m).textContent).to.equal("Checking…");
      expect(button(m).getAttribute("aria-disabled")).to.equal("true");
      await m.click(button(m));
      expect(asked, "a second press while it asks").to.equal(1);
      await m.act(async () => {
        settle();
        await Promise.resolve();
      });
      expect(button(m).textContent).to.equal("Retry now");
      expect(m.doc.activeElement).to.equal(button(m));
      expect(said()).to.match(/^Still no answer at \d.*\.$/);
    } finally {
      await m.unmount();
    }
  });

  // UI review: the console back, its meters not yet: the banner stayed without its Retry, the focus on <body>.
  it("Retry now gone while the banner stays: the focus it had goes to the banner, not to its alert (read out by itself)", async () => {
    const { ConsoleBanner } = await loadDashboard<Banner>("components/ConsoleOffline.js");
    const metersDown: Health = { status: "DEGRADED", detail: { meterStatus: "reconnecting" } };
    const props = { address: null, onConfigTab: false, onRetry: () => undefined };
    const m = await mountPage(ConsoleBanner, { ...props, health: offline });
    try {
      button(m).focus();
      await m.setProps({ ...props, health: metersDown });
      expect(m.container.querySelectorAll("button")).to.deep.equal([]);
      const focused = m.doc.activeElement;
      expect(focused).to.equal(m.container.querySelector(".console-banner"));
      expect([focused.getAttribute("role"), focused.getAttribute("aria-label")]).to.deep.equal(["group", "Console connection"]);
      const alert = m.container.querySelector('[role="alert"]');
      expect(alert).to.not.equal(focused);
      expect(alert?.textContent).to.include("Meters are off");
      // The focus elsewhere: left there.
      await m.setProps({ ...props, health: offline });
      const link = m.container.querySelector("a") as FakeElement;
      link.focus();
      await m.setProps({ ...props, health: metersDown });
      expect(m.doc.activeElement).to.equal(link);
    } finally {
      await m.unmount();
    }
  });

  // UI review of 344a933: Enter on "Configuration" left the focus on <body>, the link being gone there.
  it("Configuration gives the focus to the Config tab; the banner gone with the focus gives it to the page", async () => {
    const { ConsoleBanner } = await loadDashboard<Banner>("components/ConsoleOffline.js");
    const React = (globalThis as unknown as { React: { createElement: (...a: unknown[]) => unknown } }).React;
    const Page = ({ config, down }: { config: boolean; down: boolean }): unknown =>
      React.createElement(
        "main",
        { id: "main", tabIndex: -1 },
        down ? React.createElement(ConsoleBanner, { health: offline, address: null, onConfigTab: config, onRetry: () => undefined }) : null,
        React.createElement("button", { id: "wing-tab-config" }, "Config"),
      );
    const m = await mountPage(Page, { config: false, down: true });
    try {
      const link = m.container.querySelector("a") as FakeElement;
      link.focus();
      await m.click(link);
      await m.setProps({ config: true, down: true });
      expect(m.doc.activeElement.id).to.equal("wing-tab-config");
      button(m).focus();
      await m.setProps({ config: true, down: false });
      expect(m.doc.activeElement.id).to.equal("main");
      // The tab reached another way: the focus stays where it is.
      await m.setProps({ config: false, down: true });
      button(m).focus();
      await m.setProps({ config: true, down: true });
      expect(m.doc.activeElement).to.equal(button(m));
    } finally {
      await m.unmount();
    }
  });

  // UI review of 344a933: a green "Live stream connected" over empty meters, the console switched off.
  it("the Meters tab does not say 'connected' while no meters can come", async () => {
    const { WingMetersTab } = await loadDashboard<{ WingMetersTab: unknown }>("pages/WingPage.js");
    const { liveConnection } = await loadDashboard<{ liveConnection: (channel: string) => { getStatus: () => string } }>("api/liveSocket.js");
    const pill = async (health: Health, frame = false): Promise<string> => {
      const connections = ["stream", "control"].map((channel) => liveConnection(channel));
      for (const connection of connections) {
        Object.assign(connection, { getStatus: () => "open", onStatus: () => () => undefined, subscribe: (topic: string, handlers: { onEvent: (data: object, ack: object) => void }) => (frame && topic === "wing:meters" && queueMicrotask(() => handlers.onEvent({ frames: [] }, { columns: {}, scale: 1 })), () => undefined) });
      }
      const m = await mountPage(WingMetersTab, {}, { seed: [[["plugins"], [{ id: "wing", name: "Wing", health }]]] });
      // The other reads all answered (a 404) before the page goes.
      await m.act(() => new Promise((resolve) => setTimeout(resolve, 100)));
      try {
        return m.container.querySelectorAll("p").find((e) => (e.getAttribute("class") ?? "").includes("status-pill"))?.textContent ?? "";
      } finally {
        await m.unmount();
        for (const connection of connections as unknown as Record<string, unknown>[]) {
          delete connection.getStatus;
          delete connection.onStatus;
          delete connection.subscribe;
        }
      }
    };
    expect(await pill(offline)).to.equal("No meters: the console is not answering.");
    expect(await pill({ status: "DEGRADED", detail: { meterListenError: "…" } })).to.include("cannot listen on its meter port");
    // UI review: green for some 20 s over "Waiting for meter data…", the health not yet saying why.
    expect(await pill({ status: "HEALTHY" })).to.equal("Waiting for the console's meters…");
    expect(await pill({ status: "DEGRADED", detail: { meterStatus: "disconnected" } })).to.equal("Meters are off: the meter connection to the console is down.");
    // Meters come: said, whatever the last health read says.
    expect(await pill({ status: "HEALTHY" }, true)).to.equal("Live stream connected");
    expect(await pill(offline, true)).to.equal("Live stream connected");
  });
});
