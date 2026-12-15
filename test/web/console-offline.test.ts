// The "console is not answering" banner states the server's view of the console, so it must not
// state a view from before the dashboard lost the server.

import { expect } from "chai";
import { loadDashboard } from "./render-dashboard.js";

type Health = { status: "HEALTHY" | "DEGRADED" | "UNHEALTHY"; errorMessage?: string };
type BannerHealth = (health: Health | undefined, socket: "idle" | "connecting" | "open", refreshFailed: boolean) => Health | undefined;

describe("Console offline banner", () => {
  let bannerHealth: BannerHealth;

  before(async () => {
    ({ bannerHealth } = await loadDashboard<{ bannerHealth: BannerHealth }>("components/ConsoleOffline.js"));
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
});
