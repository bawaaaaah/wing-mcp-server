// Regression tests for the second review of per-profile console routing (two consoles behind one
// bridge). Each reproduced a gap the first round of fixes left: a dropped write never snapped back,
// a node map reused for another console, a reconnecting client locked out, a dead-end error, MACs
// that could not be read without a word in the status, retries that outlived the bridge, and a lane
// error that never cleared.

import { expect } from "chai";
import { spawn, spawnSync } from "node:child_process";
import dgram from "node:dgram";
import { EventEmitter } from "node:events";
import osc from "osc";
import { MacResolver, procNetArpLine, systemArpLookup } from "../../../src/plugins/wing/wing-bridge-identity.js";
import { MAX_SESSIONS_PER_ADDRESS, WingNativeProxy } from "../../../src/plugins/wing/wing-bridge-native.js";
import type { ClientPolicy } from "../../../src/plugins/wing/wing-bridge-safes.js";
import { routedTo } from "../../../src/plugins/wing/wing-bridge-route.js";
import { WingBridge, type BridgeSettings } from "../../../src/plugins/wing/wing-bridge.js";
import { WingBridgeShowModeGateError, bridgeRoutingChangesNeedingConfirm } from "../../../src/plugins/wing/wing-show-mode.js";
import { BridgeProfileSchema, WingConfigSchema, emptyBridgeSafes, type BridgeProfile } from "../../../src/plugins/wing/wing-config.js";
import { TOKEN_DATA_REQUEST, TOKEN_DEF_REQUEST, TOKEN_ROOT, encodeFloat, encodeNodeId } from "../../../src/plugins/wing/wing-native-codec.js";
import { WingStateCache } from "../../../src/plugins/wing/wing-state-cache.js";
import { NativeTestClient, WingNativeMock } from "./wing-native-mock.js";
import { bridgeInternals } from "./bridge-internals.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(condition: () => boolean, timeoutMs = 3000, what = "condition"): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`waitFor: ${what} not met within ${timeoutMs}ms`);
    }
    await sleep(10);
  }
}

const profile = (o: Partial<BridgeProfile> & { id: string }): BridgeProfile => BridgeProfileSchema.parse({ name: o.id, mode: "safes", ...o });

const emptyPolicy = { profile: null, empty: true, refusalFor: () => null, allowsUnmapped: true, walkPatterns: () => [] } as unknown as ClientPolicy;

const bridgeSettings = (o: Partial<BridgeSettings> = {}): BridgeSettings => ({
  enabled: true,
  osc: false,
  native: false,
  oscPort: 0,
  nativePort: 0,
  discovery: false,
  bindAddress: "127.0.0.1",
  name: "",
  advertiseHost: "",
  serialMode: "derived",
  protectGlobal: false,
  safes: emptyBridgeSafes(),
  safesMode: "blacklist",
  safesScope: "mix",
  consoleHost: "10.0.0.1",
  consoleOscPort: 2223,
  consoleNativePort: 2222,
  consoleDiscoveryPort: 2222,
  defaultConsole: "A",
  peerHost: "10.0.0.2",
  profiles: [],
  ...o,
});

const withResolver = (bridge: WingBridge, arp: (ip: string) => string): WingBridge => {
  bridgeInternals(bridge).macResolver = new MacResolver(async (ip) => arp(ip));
  return bridge;
};

describe("Bridge routing hardening, second review", () => {
  describe("native lanes", () => {
    const hasPython = spawnSync("python3", ["-c", "pass"]).status === 0;
    // A listener whose accept queue is full (SYNs dropped) for `hold` seconds, then prints, as hex,
    // what its first connection sent within a second and a half.
    const SLOW_OPEN = `
import socket, sys, time
s = socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
s.bind(("127.0.0.1", 0)); s.listen(0)
port = s.getsockname()[1]
fill = []
for i in range(3):
    c = socket.socket(); c.setblocking(False)
    try: c.connect(("127.0.0.1", port))
    except BlockingIOError: pass
    fill.append(c)
print(port, flush=True)
time.sleep(float(sys.argv[1]))
for c in fill: c.close()
s.settimeout(20)
while True:
    try: conn, addr = s.accept()
    except Exception: break
    conn.settimeout(1.5)
    data = b""
    try:
        while True:
            d = conn.recv(65536)
            if not d: break
            data += d
    except Exception: pass
    if data:
        print("GOT " + data.hex(), flush=True)
        break
`;

    it("reads back a write dropped for being too old once the console connection opens, so the tablet's control snaps back", async function () {
      if (!hasPython) {
        this.skip();
      }
      this.timeout(20_000);
      const py = spawn("python3", ["-I", "-c", SLOW_OPEN, "3"]);
      let out = "";
      py.stdout.on("data", (d: Buffer) => (out += d.toString()));
      const mockA = new WingNativeMock();
      let portB = 0;
      const proxy = new WingNativeProxy({
        consoleHost: () => "127.0.0.1",
        consolePort: () => 1,
        peerEndpoint: () => ({ host: "127.0.0.1", port: portB }),
        listenPort: 0,
        bindAddress: "127.0.0.1",
        safety: { hasSafes: () => false, policyFor: () => emptyPolicy, walkTargets: () => [], routeFor: () => routedTo("B") },
        timing: { connectTimeoutMs: 10_000, readbackDelayMs: 50, snapbackDelayMs: 50 },
      });
      let tablet: NativeTestClient | null = null;
      try {
        await waitFor(() => out.includes("\n"), 5000, "slow listener up");
        portB = Number(out.trim().split("\n")[0]);
        await proxy.start();
        tablet = await new NativeTestClient().connect(proxy.port, "127.0.0.1");
        const fdr = mockA.idOf("ch/1/fdr");
        tablet.send(encodeNodeId(fdr), encodeFloat(-11));
        await waitFor(() => proxy.getStatus().consoles.B.upstream === "connected", 9000, "B opened");
        await waitFor(() => out.includes("GOT "), 5000, "B's wire captured");
        expect(proxy.blocked.some((b) => /not connected in time: write dropped/.test(b.reason))).to.equal(true);
        const wire = /GOT ([0-9a-f]+)/.exec(out)?.[1] ?? "";
        const id = encodeNodeId(fdr).toString("hex");
        // The value written never reaches B; the node's read does (its reply snaps every tablet back).
        expect(wire).to.not.include(id + encodeFloat(-11).toString("hex"));
        expect(wire).to.include(id);
      } finally {
        tablet?.close();
        await proxy.stop();
        py.kill();
      }
    });

    it("forgets a node map learned without safes when its console moved while the lane was idle", async () => {
      const A = new WingNativeMock();
      const B1 = new WingNativeMock();
      const B2 = new WingNativeMock();
      const { port: pa } = await A.start();
      const { port: p1 } = await B1.start();
      const { port: p2 } = await B2.start();
      B2.renumberSubtree("ch/1");
      let peer = { host: "127.0.0.1", port: p1 };
      let safes = false;
      const pol = { profile: null, empty: false, refusalFor: (p: string) => (/^\/ch\/1\//.test(p) ? "protected" : null), allowsUnmapped: true, walkPatterns: () => ["/ch/1/**"] } as unknown as ClientPolicy;
      const proxy = new WingNativeProxy({
        consoleHost: () => "127.0.0.1",
        consolePort: () => pa,
        peerEndpoint: () => peer,
        listenPort: 0,
        bindAddress: "127.0.0.1",
        safety: {
          hasSafes: () => safes,
          policyFor: () => (safes ? pol : emptyPolicy),
          walkTargets: () => (safes ? ["/ch/1/**"] : []),
          routeFor: () => routedTo("B"),
        },
        timing: { readbackDelayMs: 20, snapbackDelayMs: 20, upstreamLingerMs: 50 },
      });
      await proxy.start();
      try {
        let t = await new NativeTestClient().connect(proxy.port, "127.0.0.1");
        await waitFor(() => proxy.getStatus().consoles.B.upstream === "connected", 3000, "up");
        // The tablet's own listing teaches the map B1's ids, with no safes (no walk).
        t.send([TOKEN_ROOT], [TOKEN_DEF_REQUEST]);
        await sleep(100);
        t.send(encodeNodeId(B1.idOf("ch")), [TOKEN_DEF_REQUEST]);
        await sleep(100);
        t.send(encodeNodeId(B1.idOf("ch/1")), [TOKEN_DEF_REQUEST]);
        await waitFor(() => proxy.getStatus().consoles.B.map.nodes > 0, 2000, "learned");
        t.close();
        await waitFor(() => proxy.getStatus().consoles.B.upstream === "disconnected", 2000, "lingered out");
        peer = { host: "127.0.0.1", port: p2 };
        proxy.recheckRoutes();
        expect(proxy.getStatus().consoles.B.map.nodes).to.equal(0);
        safes = true;
        proxy.markMapStale();
        t = await new NativeTestClient().connect(proxy.port, "127.0.0.1");
        await waitFor(() => proxy.getStatus().consoles.B.map.state === "ready" && proxy.getStatus().consoles.B.upstream === "connected", 3000, "mapped");
        await sleep(100);
        t.send(encodeNodeId(B2.idOf("ch/1/fdr")), encodeFloat(-3));
        await waitFor(() => proxy.blocked.length > 0, 2000, "refused");
        expect(B2.get("ch/1/fdr")).to.equal(-144);
        t.close();
      } finally {
        await proxy.stop();
        for (const m of [A, B1, B2]) {
          await m.stop();
        }
      }
    });

    it("at the per-address cap, closes that address's least recently active connection and serves the newcomer", async () => {
      const mockA = new WingNativeMock();
      const { port: pa } = await mockA.start();
      const proxy = new WingNativeProxy({
        consoleHost: () => "127.0.0.1",
        consolePort: () => pa,
        listenPort: 0,
        bindAddress: "127.0.0.1",
        safety: { hasSafes: () => false, policyFor: () => emptyPolicy, walkTargets: () => [] },
      });
      await proxy.start();
      const clients: NativeTestClient[] = [];
      try {
        expect(MAX_SESSIONS_PER_ADDRESS).to.equal(16);
        for (let i = 0; i < MAX_SESSIONS_PER_ADDRESS; i += 1) {
          clients.push(await new NativeTestClient().connect(proxy.port, "127.0.0.1", "127.0.0.3"));
        }
        await waitFor(() => proxy.getStatus().sessions.length === MAX_SESSIONS_PER_ADDRESS, 2000, "all served");
        await sleep(20);
        // Every connection but the second shows activity: the second is the idlest.
        for (const [i, c] of clients.entries()) {
          if (i !== 1) {
            c.send(encodeNodeId(mockA.idOf("ch/1/fdr")), [TOKEN_DATA_REQUEST]);
          }
        }
        await sleep(50);
        const newcomer = await new NativeTestClient().connect(proxy.port, "127.0.0.1", "127.0.0.3");
        clients.push(newcomer);
        await waitFor(() => clients[1].closed, 2000, "idlest let go");
        await sleep(400);
        expect(newcomer.closed).to.equal(false);
        expect(clients.filter((c) => c.closed)).to.have.lengthOf(1);
        expect(proxy.getStatus().sessions.length).to.equal(MAX_SESSIONS_PER_ADDRESS);
      } finally {
        for (const c of clients) {
          c.close();
        }
        await proxy.stop();
        await mockA.stop();
      }
    });

    it("clears a console's error once it connects, and keeps informational notices apart", async () => {
      const B = new WingNativeMock();
      const { port: pb } = await B.start();
      let peer = { host: "127.0.0.1", port: 1 };
      const proxy = new WingNativeProxy({
        consoleHost: () => "127.0.0.1",
        consolePort: () => 1,
        peerEndpoint: () => peer,
        listenPort: 0,
        bindAddress: "127.0.0.1",
        safety: { hasSafes: () => false, policyFor: () => emptyPolicy, walkTargets: () => [], routeFor: () => routedTo("B") },
      });
      await proxy.start();
      try {
        const refused = await new NativeTestClient().connect(proxy.port, "127.0.0.1");
        refused.send([TOKEN_ROOT], [TOKEN_DEF_REQUEST]);
        await waitFor(() => refused.closed, 3000, "refused (nothing listens on port 1)");
        expect(proxy.getStatus().consoles.B.lastError).to.match(/cannot reach console B/);
        peer = { host: "127.0.0.1", port: pb };
        proxy.recheckRoutes();
        const t = await new NativeTestClient().connect(proxy.port, "127.0.0.1");
        t.send([TOKEN_ROOT], [TOKEN_DEF_REQUEST]);
        await waitFor(() => proxy.getStatus().consoles.B.upstream === "connected", 3000, "connected");
        const status = proxy.getStatus().consoles.B;
        expect(status.lastError).to.equal(null);
        expect(status.notice).to.equal(null);
        // Moving the console now is news, not a failure.
        peer = { host: "127.0.0.1", port: 2 };
        proxy.recheckRoutes();
        const moved = proxy.getStatus().consoles.B;
        expect(moved.lastError).to.equal(null);
        expect(moved.notice?.message).to.match(/console moved to 127\.0\.0\.1:2/);
        expect(moved.notice?.at).to.be.a("number");
        t.close();
      } finally {
        await proxy.stop();
        await B.stop();
      }
    });
  });

  describe("show mode and console A's host", () => {
    it("tells the operator how to move console A, not to use tools that cannot", () => {
      const cfg = (host: string) => WingConfigSchema.parse({ host, showMode: true, bridgeEnabled: true });
      const reasons = bridgeRoutingChangesNeedingConfirm(cfg("10.0.0.1"), cfg("10.0.0.9"));
      const message = new WingBridgeShowModeGateError(reasons).message;
      expect(message).to.match(/turn show mode off or the bridge off to move console A/i);
      expect(message).to.not.match(/wing_bridge_\* tools/);
      // Other routing changes still point at the bridge tools.
      expect(new WingBridgeShowModeGateError([{ kind: "other", text: "default console A -> B" }]).message).to.match(/wing_bridge_\* tools with confirm: true/);
    });
  });

  describe("MAC lookups", () => {
    const TABLE = [
      "IP address       HW type     Flags       HW address            Mask     Device",
      "10.0.0.21        0x1         0x2         aa:bb:cc:00:00:01     *        eth0",
      "10.0.0.210       0x1         0x2         aa:bb:cc:00:00:99     *        eth0",
      "10.0.0.22        0x1         0x0         00:00:00:00:00:00     *        eth0",
      "",
    ].join("\n");

    it("reads /proc/net/arp on Linux without starting a process, and falls back to arp only when it cannot", async () => {
      expect(procNetArpLine(TABLE, "10.0.0.21")).to.match(/aa:bb:cc:00:00:01/);
      expect(procNetArpLine(TABLE, "10.0.0.2")).to.equal("");
      let execs = 0;
      const exec = async () => {
        execs += 1;
        return "? (10.0.0.21) at aa:bb:cc:00:00:02 [ether] on eth0";
      };
      const linux = new MacResolver(systemArpLookup({ platform: "linux", readTable: async () => TABLE, exec }));
      expect(await linux.lookup("10.0.0.21")).to.equal("aa:bb:cc:00:00:01");
      // Incomplete, or not in the table: unknown, and no arp run for the same kernel table.
      expect(await linux.lookup("10.0.0.22")).to.equal(null);
      expect(await linux.lookup("10.0.0.23")).to.equal(null);
      expect(execs).to.equal(0);
      const hidden = new MacResolver(
        systemArpLookup({
          platform: "linux",
          readTable: async () => {
            throw new Error("EACCES");
          },
          exec,
        }),
      );
      expect(await hidden.lookup("10.0.0.21")).to.equal("aa:bb:cc:00:00:02");
      const mac = new MacResolver(systemArpLookup({ platform: "darwin", readTable: async () => TABLE, exec }));
      expect(await mac.lookup("10.0.0.21")).to.equal("aa:bb:cc:00:00:02");
      expect(execs).to.equal(2);
    });

    it("warns in the status when MAC lookups never find a MAC while a profile is keyed on one", async () => {
      const bridge = withResolver(new WingBridge(new WingStateCache()), () => "");
      try {
        await bridge.configure(bridgeSettings({ profiles: [profile({ id: "mon", match: { mac: "aa:bb:cc:00:00:01" }, console: "B" })] }));
        expect(bridge.getStatus().warnings.join()).to.not.match(/ARP/);
        for (const ip of ["10.0.0.21", "10.0.0.22", "10.0.0.23"]) {
          bridge.decideRoute({ address: ip });
        }
        await sleep(10);
        expect(bridge.getStatus().warnings.join()).to.match(/keyed on MAC address, but none of this server's 3 ARP lookups found one/);
        // Without a MAC-keyed profile, nothing to warn about.
        await bridge.configure(bridgeSettings({ profiles: [profile({ id: "mon", match: { ip: "10.0.0.21" }, console: "B" })] }));
        expect(bridge.getStatus().warnings.join()).to.not.match(/ARP/);
      } finally {
        await bridge.close();
      }
    });

    it("serves a quiet OSC app as soon as its MAC shows up, without waiting for its next message", async function () {
      this.timeout(8000);
      const udp = async () => {
        const sock = dgram.createSocket("udp4");
        await new Promise<void>((resolve) => sock.bind(0, "127.0.0.1", () => resolve()));
        return { sock, port: (sock.address() as { port: number }).port };
      };
      const A = await udp();
      const B = await udp();
      const app = await udp();
      let answer = "";
      const bridge = withResolver(new WingBridge(new WingStateCache()), () => answer);
      try {
        await bridge.configure(
          bridgeSettings({
            osc: true,
            consoleHost: "127.0.0.1",
            consoleOscPort: A.port,
            peerHost: "127.0.0.1",
            peerOscPort: B.port,
            profiles: [profile({ id: "mon", match: { mac: "aa:bb:cc:00:00:01" }, console: "B" })],
          }),
        );
        const oscSide = (bridge as unknown as { osc: { port: number; getClients(): { console: string | null }[] } }).osc;
        app.sock.send(Buffer.from(osc.writeMessage({ address: "/ch/1/fdr", args: [] }, { metadata: true })), oscSide.port, "127.0.0.1");
        await waitFor(() => oscSide.getClients().length === 1, 1000, "app seen");
        expect(oscSide.getClients()[0].console).to.equal(null);
        await sleep(50);
        answer = "? (127.0.0.1) at aa:bb:cc:00:00:01 [ether] on lo";
        // The app sends nothing more: the bridge looks again on its own.
        await waitFor(() => oscSide.getClients()[0].console === "B", 3500, "routed to B");
      } finally {
        await bridge.close();
        for (const s of [A, B, app]) {
          s.sock.close();
        }
      }
    });
  });

  describe("console B's input patches", () => {
    const fakeClient = (get: (path: string) => Promise<unknown>) =>
      Object.assign(new EventEmitter(), { get, subscribe: () => Object.assign(new EventEmitter(), { close() {} }) }) as never;
    const failing = (count: { gets: number }) =>
      fakeClient(async () => {
        count.gets += 1;
        throw new Error("timeout");
      });
    const settings = (enabled: boolean) =>
      bridgeSettings({ enabled, safes: { ...emptyBridgeSafes(), ch: [1] }, profiles: [profile({ id: "mon", match: { ip: "10.0.0.21" }, console: "B" })] });
    type Side = { sourcesRetry: { pending: boolean; delayMs: number }; resolveGeneration: number };
    const sideB = (bridge: WingBridge) => (bridge as unknown as { sides: Record<"A" | "B", Side> }).sides.B;

    it("does not retry while the bridge is off, and stops retrying when it is turned off", async () => {
      const count = { gets: 0 };
      const off = new WingBridge(new WingStateCache());
      try {
        await off.configure(settings(false));
        off.attachPeerClient(failing(count));
        await sleep(20);
        expect(sideB(off).sourcesRetry.pending).to.equal(false);
      } finally {
        await off.close();
      }
      const on = new WingBridge(new WingStateCache());
      try {
        await on.configure(settings(true));
        on.attachPeerClient(failing(count));
        await waitFor(() => sideB(on).sourcesRetry.pending, 1000, "retry scheduled");
        expect(sideB(on).sourcesRetry.delayMs, "backing off").to.be.above(1000);
        await on.configure(settings(false));
        expect(sideB(on).sourcesRetry.pending).to.equal(false);
        // Turned back on later, its retries start from the shortest delay, not where they were.
        expect(sideB(on).sourcesRetry.delayMs).to.equal(1000);
      } finally {
        await on.close();
      }
    });

    it("starts a new peer client's retries from the shortest delay, and drops a read still running at close", async () => {
      const count = { gets: 0 };
      const bridge = new WingBridge(new WingStateCache());
      let release: () => void = () => undefined;
      try {
        await bridge.configure(settings(true));
        bridge.attachPeerClient(failing(count));
        await waitFor(() => sideB(bridge).sourcesRetry.pending, 1000, "retry scheduled");
        expect(sideB(bridge).sourcesRetry.delayMs).to.be.above(1000);
        const gate = new Promise<void>((resolve) => (release = resolve));
        bridge.attachPeerClient(
          fakeClient(async () => {
            await gate;
            throw new Error("timeout");
          }),
        );
        expect(sideB(bridge).sourcesRetry.delayMs).to.equal(1000);
        const generation = sideB(bridge).resolveGeneration;
        await bridge.close();
        expect(sideB(bridge).resolveGeneration).to.be.above(generation);
        release();
        await sleep(20);
        expect(sideB(bridge).sourcesRetry.pending).to.equal(false);
      } finally {
        release();
        await bridge.close();
      }
    });
  });
  describe("console A's input patches", () => {
    const fakeClient = (get: (path: string) => Promise<unknown>) =>
      Object.assign(new EventEmitter(), { get, getLastActivityAt: () => null, subscribe: () => Object.assign(new EventEmitter(), { close() {} }) }) as never;
    const leaf = (path: string) => ({ kind: "leaf", value: path.endsWith("/grp") ? "A" : path.endsWith("altgrp") ? "OFF" : 7 });
    const settings = (enabled = true) => bridgeSettings({ enabled, peerHost: "", safes: { ...emptyBridgeSafes(), ch: [1] } });
    type Side = { sourcesRetry: { pending: boolean; delayMs: number }; resolveGeneration: number };
    const sideA = (bridge: WingBridge) => (bridge as unknown as { sides: Record<"A" | "B", Side> }).sides.A;

    it("reads them again, backing off, until A answers (a patch read timed out)", async function () {
      this.timeout(5000);
      let up = false;
      let gets = 0;
      const bridge = new WingBridge(new WingStateCache());
      await bridge.configure(settings());
      bridge.attachClient(
        fakeClient(async (path) => {
          gets += 1;
          if (!up) {
            throw new Error("timeout");
          }
          return leaf(path);
        }),
      );
      try {
        await waitFor(() => sideA(bridge).sourcesRetry.pending, 1000, "retry scheduled");
        expect(bridge.getStatus().consoles.A.safesState).to.equal("resolving");
        up = true;
        const before = gets;
        await waitFor(() => bridge.getStatus().consoles.A.safesState === "ready", 1500, "A's patches read again");
        expect(gets).to.be.above(before);
        expect(sideA(bridge).sourcesRetry.pending).to.equal(false);
        expect(sideA(bridge).sourcesRetry.delayMs).to.equal(1000);
      } finally {
        await bridge.close();
      }
    });

    it("reads them when the bridge is turned on, after A came back while it was off", async () => {
      let up = false;
      const bridge = new WingBridge(new WingStateCache());
      try {
        await bridge.configure(settings(false));
        bridge.attachClient(
          fakeClient(async (path) => {
            if (!up) {
              throw new Error("timeout");
            }
            return leaf(path);
          }),
        );
        await sleep(30);
        expect(bridge.getStatus().consoles.A.safesState).to.equal("resolving");
        expect(sideA(bridge).sourcesRetry.pending).to.equal(false);
        up = true;
        await bridge.configure(settings(true));
        await waitFor(() => bridge.getStatus().consoles.A.safesState === "ready", 1000, "A's patches read on enable");
      } finally {
        await bridge.close();
      }
    });

    it("forgets the previous console's patches when A's client is replaced or goes", async () => {
      const bridge = new WingBridge(new WingStateCache());
      try {
        await bridge.configure(settings());
        bridge.attachClient(fakeClient(async (path) => leaf(path)));
        await waitFor(() => bridge.getStatus().consoles.A.safesState === "ready", 1000, "first console read");
        let release: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => (release = resolve));
        bridge.attachClient(
          fakeClient(async (path) => {
            await gate;
            return leaf(path);
          }),
        );
        // The new console is still being read: nothing of the old one stands for it.
        expect(bridge.getStatus().consoles.A.safesState).to.equal("resolving");
        release();
        await waitFor(() => bridge.getStatus().consoles.A.safesState === "ready", 1000, "new console read");
        bridge.attachClient(null);
        expect(bridge.getStatus().consoles.A.safesState).to.equal("resolving");
      } finally {
        await bridge.close();
      }
    });

    it("stops retrying when A's client goes, when the bridge is turned off, and at close; a new client starts from the shortest delay", async () => {
      const failing = fakeClient(async () => {
        throw new Error("timeout");
      });
      const bridge = new WingBridge(new WingStateCache());
      try {
        await bridge.configure(settings());
        bridge.attachClient(failing);
        await waitFor(() => sideA(bridge).sourcesRetry.pending, 1000, "retry scheduled");
        expect(sideA(bridge).sourcesRetry.delayMs).to.be.above(1000);
        bridge.attachClient(null);
        expect(sideA(bridge).sourcesRetry.pending).to.equal(false);
        expect(sideA(bridge).sourcesRetry.delayMs).to.equal(1000);
        bridge.attachClient(failing);
        await waitFor(() => sideA(bridge).sourcesRetry.pending, 1000, "retry scheduled again");
        await bridge.configure(settings(false));
        expect(sideA(bridge).sourcesRetry.pending).to.equal(false);
        // Turned back on: A's patches are read again (and retried) without a new client.
        await bridge.configure(settings(true));
        await waitFor(() => sideA(bridge).sourcesRetry.pending, 1000, "retry scheduled a third time");
        await bridge.close();
        expect(sideA(bridge).sourcesRetry.pending).to.equal(false);
        await sleep(20);
        expect(sideA(bridge).sourcesRetry.pending).to.equal(false);
      } finally {
        await bridge.close();
      }
    });
  });
});
