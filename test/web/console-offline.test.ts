// The "console is not answering" banner states the server's view of the console, so it must not
// state a view from before the dashboard lost the server.

import { expect } from "chai";
import { mountPage, type FakeElement } from "./mount-dashboard.js";
import { loadDashboard } from "./render-dashboard.js";

type Health = { status: "HEALTHY" | "DEGRADED" | "UNHEALTHY"; errorMessage?: string; detail?: Record<string, unknown> };
type BannerHeadline = (health: Health) => { text: string; aboutConsole: boolean };
type BannerHealth = (health: Health | undefined, socket: "idle" | "connecting" | "open", refreshFailed: boolean) => Health | undefined;

describe("Console offline banner", () => {
  let bannerHealth: BannerHealth;
  let bannerHeadline: BannerHeadline;

  before(async () => {
    ({ bannerHealth, bannerHeadline } = await loadDashboard<{ bannerHealth: BannerHealth; bannerHeadline: BannerHeadline }>("components/ConsoleOffline.js"));
  });

  const offline: Health = { status: "UNHEALTHY", errorMessage: "No OSC activity in the last 15s." };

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

  // Review of 77e3487: a console switched off after the meter port failed read "Everything else works".
  it("a console not answering comes first, whatever the meter port", () => {
    const both: Health = { status: "UNHEALTHY", errorMessage: "No OSC activity", detail: { meterListenError: "Meters are not received: …" } };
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
});
