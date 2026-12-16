// The "console is not answering" banner states the server's view of the console, so it must not
// state a view from before the dashboard lost the server.

import { expect } from "chai";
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
});
