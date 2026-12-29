// The Sync tab rendered from the server's own sync status (no DOM, no effects; see render-dashboard.ts).

import { expect } from "chai";
import { defaultSyncConfig, WingSyncConfigSchema, type WingSyncConfig } from "../../src/plugins/wing/wing-config.js";
import { WingSyncEngine } from "../../src/plugins/wing/wing-sync.js";
import { friendlyError, livePeerUnsavedReason, peerIsConsoleA, peerPillState, syncProblems, syncSaveProblems } from "../../web/src/pages/sync-model.js";
import { loadDashboard, renderDashboard } from "./render-dashboard.js";

interface Holder {
  edits: WingSyncConfig | null;
  setEdits: () => void;
  editsFrom: WingSyncConfig | null;
  setEditsFrom: () => void;
}

describe("Sync tab: the edits it is handed", () => {
  let WingSyncTab: unknown;

  before(async () => {
    ({ WingSyncTab } = await loadDashboard<{ WingSyncTab: unknown }>("pages/WingSyncTab.js"));
  });

  it("shows the edits the Wing page holds (kept across a tab switch), not the saved settings", async () => {
    const saved = WingSyncConfigSchema.parse({ peerHost: "10.0.0.2" });
    const engine = new WingSyncEngine();
    engine.configure(saved);
    const overview = { config: saved, status: await engine.status() };
    const held: Holder = { edits: { ...defaultSyncConfig(), peerHost: "10.0.0.77" }, setEdits: () => undefined, editsFrom: saved, setEditsFrom: () => undefined };
    const html = await renderDashboard(WingSyncTab, { held }, [[["wing-sync"], overview]]);
    expect(html).to.include('value="10.0.0.77"');
    expect(html).to.not.include('value="10.0.0.2"');
  });

  // UI review at 827e518: a NEW console B typed, then Live sync turned on, started sync toward the
  // SAVED one. While B's address is unsaved, the switch says why it cannot be turned on.
  it("holds Live sync (aria-disabled, the reason named) while a new Console B is typed but not saved", async () => {
    const saved = WingSyncConfigSchema.parse({ peerHost: "10.0.0.2" });
    const engine = new WingSyncEngine();
    engine.configure(saved);
    const overview = { config: saved, status: await engine.status() };
    const held: Holder = { edits: { ...saved, peerHost: "10.0.0.77" }, setEdits: () => undefined, editsFrom: saved, setEditsFrom: () => undefined };
    const html = await renderDashboard(WingSyncTab, { held }, [[["wing-sync"], overview]]);
    const sw = /<button[^>]*role="switch"[^>]*>(?:(?!<\/button>).)*Live sync/.exec(html)?.[0] ?? "";
    expect(sw).to.include('aria-disabled="true"');
    const describedBy = /aria-describedby="([^"]+)"/.exec(sw)?.[1];
    expect(describedBy).to.be.a("string");
    expect(html).to.include(`id="${describedBy}"`);
    expect(html).to.include("Save the new Console B address first: Live sync would start toward the saved one (10.0.0.2:2223).");
  });

  it("leaves Live sync free when Console B is as saved", async () => {
    const saved = WingSyncConfigSchema.parse({ peerHost: "10.0.0.2" });
    const engine = new WingSyncEngine();
    engine.configure(saved);
    const overview = { config: saved, status: await engine.status() };
    const html = await renderDashboard(WingSyncTab, {}, [[["wing-sync"], overview]]);
    const sw = /<button[^>]*role="switch"[^>]*>(?:(?!<\/button>).)*Live sync/.exec(html)?.[0] ?? "";
    expect(sw).to.include('role="switch"');
    expect(sw).to.not.include("aria-disabled");
  });
});

describe("Sync tab: Console B as the operator reads it", () => {
  it("is still connecting until Console B has answered once", () => {
    expect(peerPillState({ state: "connected", lastActivityAt: null })).to.equal("connecting");
    expect(peerPillState({ state: "connected", lastActivityAt: "2026-12-16T00:00:00Z" })).to.equal("connected");
    expect(peerPillState({ state: "error", lastActivityAt: null })).to.equal("error");
  });

  it("names a refused field once, by its label, and by field for the card", () => {
    expect(syncSaveProblems("peerHost: peerHost must not contain spaces")).to.deep.equal({
      text: "Host or IP address: Must not contain spaces",
      byField: { host: "Must not contain spaces" },
    });
    expect(syncSaveProblems("sync.peerOscPort: must be 1 to 65535; something else").byField).to.deep.equal({ port: "Must be 1 to 65535" });
    expect(syncSaveProblems("The second console is not reachable").byField).to.deep.equal({});
  });

  it("knows Console B is Console A itself before asking anything (sync on)", () => {
    const a = { host: "WING-A.local", oscPort: 2223 };
    expect(peerIsConsoleA({ peerHost: "wing-a.local.", peerOscPort: 2223 }, a)).to.equal(true);
    expect(peerIsConsoleA({ peerHost: "wing-a.local", peerOscPort: 2224 }, a)).to.equal(false);
    expect(peerIsConsoleA({ peerHost: "localhost", peerOscPort: 2223 }, { host: "127.0.0.1", oscPort: 2223 })).to.equal(true);
    const on = WingSyncConfigSchema.parse({ enabled: false, peerHost: "wing-a.local" });
    expect(syncProblems({ ...on, enabled: true }, a).map((p) => p.field)).to.deep.equal(["host"]);
    expect(syncProblems({ ...on, enabled: false }, a)).to.deep.equal([]);
  });

  // UI review of 77e3487: "did not answer within 1 s", after some 15 s of "Connecting to console B…".
  it("says a request that timed out in plain words", () => {
    expect(friendlyError("WING OSC request timed out after 1000ms", { code: "osc_timeout" }).text).to.equal("The console did not answer: check that it is on, and its address and OSC port.");
  });

  it("names both addresses when Console B is typed but not saved", () => {
    expect(livePeerUnsavedReason({ peerHost: "10.0.0.7", peerOscPort: 2223 }, { peerHost: "10.0.0.2", peerOscPort: 2223 })).to.match(/saved one \(10\.0\.0\.2:2223\)/);
    expect(livePeerUnsavedReason({ peerHost: " 10.0.0.2 ", peerOscPort: 2223 }, { peerHost: "10.0.0.2", peerOscPort: 2223 })).to.equal(null);
  });
});
