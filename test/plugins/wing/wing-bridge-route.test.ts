// Characterization of the bridge's routing decision: for each state a client can be in (no
// profile, identifying, held, refused, routed under a profile or the global safes), what the route
// says, which policy judges its writes, and what the status shows of it. Plus the transports'
// refusals: a route refused by the bridge and a route to a console that is not configured.

import { expect } from "chai";
import dgram from "node:dgram";
import osc from "osc";
import type { OscArgument } from "osc";
import { MacResolver } from "../../../src/plugins/wing/wing-bridge-identity.js";
import { WingNativeProxy, type NativeSafety } from "../../../src/plugins/wing/wing-bridge-native.js";
import { WingBridgeOsc, type BridgeBlockedWrite } from "../../../src/plugins/wing/wing-bridge-osc.js";
import { POLICY_GLOBAL, POLICY_PENDING, ROUTE_IDENTIFYING, refusedRoute, routedTo, type TransportRoute } from "../../../src/plugins/wing/wing-bridge-route.js";
import type { ClientPolicy } from "../../../src/plugins/wing/wing-bridge-safes.js";
import { WingBridge, type BridgeSettings } from "../../../src/plugins/wing/wing-bridge.js";
import { BridgeProfileSchema, emptyBridgeSafes, type BridgeConsole, type BridgeProfile } from "../../../src/plugins/wing/wing-config.js";
import { encodeInt, encodeNodeId } from "../../../src/plugins/wing/wing-native-codec.js";
import { WingStateCache } from "../../../src/plugins/wing/wing-state-cache.js";
import { NativeTestClient, WingNativeMock } from "./wing-native-mock.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(condition: () => boolean, timeoutMs = 3000, what = "condition"): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error(`waitFor: ${what} not met within ${timeoutMs}ms`);
    await sleep(10);
  }
}

/** The one sentence for a device routed to console B while B has no address. */
const B_NOT_CONFIGURED = "routed to console B, which is not configured (no sync peer host)";
const MAC_UNKNOWN =
  "MAC address unknown (not in this server's ARP table: another subnet, NAT or no arp tool) while a profile keyed on MAC decides its console: " +
  "refused rather than served by the default console";

const profile = (o: Partial<BridgeProfile> & { id: string }): BridgeProfile => BridgeProfileSchema.parse({ name: o.id, mode: "safes", ...o });

const emptyPolicy = { profile: null, empty: true, refusalFor: () => null, allowsUnmapped: true, walkPatterns: () => [] } as unknown as ClientPolicy;

const settings = (o: Partial<BridgeSettings> = {}): BridgeSettings => ({
  enabled: false,
  osc: false,
  native: false,
  oscPort: 0,
  nativePort: 0,
  discovery: false,
  bindAddress: "",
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

const CLIENT = { address: "10.0.0.21" };
const MAC = "aa:bb:cc:00:00:01";
const ARP_FOUND = `? (10.0.0.21) at ${MAC} [ether] on eth0`;

interface Sides {
  sides: Record<BridgeConsole, { globalPolicy: ClientPolicy; profilePolicies: Map<string, ClientPolicy> }>;
}

/** Which policy object it is: none, a console's global safes, or a console's profile. */
function policyName(bridge: WingBridge, policy: ClientPolicy | null): string {
  if (policy === null) return "none";
  for (const [id, side] of Object.entries((bridge as unknown as Sides).sides)) {
    if (side.globalPolicy === policy) return `global:${id}`;
    for (const [profileId, p] of side.profilePolicies) if (p === policy) return `profile:${id}:${profileId}`;
  }
  return "unknown";
}

describe("Bridge route decision (characterization)", () => {
  const realNow = Date.now;
  let bridge: WingBridge;
  let arp: string;

  beforeEach(() => {
    arp = "";
    bridge = new WingBridge(new WingStateCache());
    (bridge as unknown as { macResolver: MacResolver }).macResolver = new MacResolver(async () => arp);
  });

  afterEach(async () => {
    Date.now = realNow;
    Object.assign(bridge as unknown as Record<string, unknown>, { osc: null, native: null });
    await bridge.close();
  });

  /** One OSC app and one native tablet (not tied to a console yet) from CLIENT's address, so the status shows both. */
  function connectFakes(): void {
    const oscClient = {
      address: CLIENT.address,
      port: 9000,
      firstSeenAt: 0,
      lastSeenAt: 0,
      messages: 0,
      writesForwarded: 0,
      writesBlocked: 0,
      subscription: null,
      console: null,
      routeError: null,
    };
    const session = { id: 1, address: `${CLIENT.address}:5000`, transport: "tcp", userAgent: null, since: 0, requests: 0, writesForwarded: 0, writesBlocked: 0, metering: false, console: null };
    const noop = () => undefined;
    Object.assign(bridge as unknown as Record<string, unknown>, {
      osc: { getClients: () => [oscClient], getStats: () => ({ consoles: { A: { upstreamSockets: 0 }, B: { upstreamSockets: 0 } } }), recheckRoutes: noop },
      native: { getStatus: () => ({ sessions: [session], consoles: { A: null, B: null } }), recheckRoutes: noop },
    });
  }

  /** Route, policy (any console, then A only, then B only), and what the status shows, all read at the same instant. */
  function observe() {
    const route = bridge.decideRoute(CLIENT);
    const policy = policyName(bridge, bridge.policyFor(CLIENT));
    const policyOnA = policyName(bridge, bridge.policyFor(CLIENT, "A"));
    const policyOnB = policyName(bridge, bridge.policyFor(CLIENT, "B"));
    const clients = bridge.getStatus().clients;
    const oscStatus = clients.find((c) => c.transport === "osc");
    const nativeStatus = clients.find((c) => c.transport === "native");
    return {
      route,
      policy,
      policyOnA,
      policyOnB,
      oscProfile: oscStatus?.identity?.profile,
      nativeProfile: nativeStatus?.identity?.profile,
      nativeRouteError: nativeStatus?.routeError,
    };
  }

  it("S1: no profile: the default console, the global safes", async () => {
    await bridge.configure(settings());
    connectFakes();
    expect(observe()).to.deep.equal({
      route: routedTo("A", POLICY_GLOBAL),
      policy: "global:A",
      policyOnA: "global:A",
      policyOnB: "none",
      oscProfile: null,
      nativeProfile: null,
      nativeRouteError: null,
    });
  });

  it("S1: no profile and console B the default: B's global safes", async () => {
    await bridge.configure(settings({ defaultConsole: "B" }));
    connectFakes();
    expect(observe()).to.deep.equal({
      route: routedTo("B", POLICY_GLOBAL),
      policy: "global:B",
      policyOnA: "none",
      policyOnB: "global:B",
      oscProfile: null,
      nativeProfile: null,
      nativeRouteError: null,
    });
  });

  it("S1: no profile, console B the default and not configured: the native status says why", async () => {
    await bridge.configure(settings({ defaultConsole: "B", peerHost: "" }));
    connectFakes();
    const seen = observe();
    expect(seen.route).to.deep.equal(routedTo("B", POLICY_GLOBAL));
    expect(seen.nativeRouteError).to.equal(B_NOT_CONFIGURED);
  });

  it("S2: everything on one console, identity pending: routed, no policy, profile unknown", async () => {
    await bridge.configure(settings({ profiles: [profile({ id: "mine", match: { mac: MAC } })] }));
    connectFakes();
    const seen = observe();
    expect(seen).to.deep.equal({
      route: routedTo("A", POLICY_PENDING),
      policy: "none",
      policyOnA: "none",
      policyOnB: "none",
      oscProfile: undefined,
      nativeProfile: undefined,
      nativeRouteError: null,
    });
  });

  it("S3: a device routed to B, identity pending: held, no policy anywhere", async () => {
    await bridge.configure(settings({ profiles: [profile({ id: "mon", match: { mac: MAC }, console: "B" })] }));
    connectFakes();
    expect(observe()).to.deep.equal({
      route: ROUTE_IDENTIFYING,
      policy: "none",
      policyOnA: "none",
      policyOnB: "none",
      oscProfile: undefined,
      nativeProfile: undefined,
      nativeRouteError: null,
    });
  });

  it("S4: MAC needed and unknown, within the hold: still held", async () => {
    await bridge.configure(settings({ profiles: [profile({ id: "mon", match: { mac: MAC }, console: "B" })] }));
    connectFakes();
    bridge.decideRoute(CLIENT);
    await sleep(5);
    expect(observe()).to.deep.equal({
      route: ROUTE_IDENTIFYING,
      policy: "none",
      policyOnA: "none",
      policyOnB: "none",
      oscProfile: undefined,
      nativeProfile: undefined,
      nativeRouteError: null,
    });
  });

  it("S5: MAC needed and unknown past the hold: refused, never the default console", async () => {
    await bridge.configure(settings({ profiles: [profile({ id: "mon", match: { mac: MAC }, console: "B" })] }));
    connectFakes();
    bridge.decideRoute(CLIENT);
    await sleep(5);
    const t0 = realNow();
    Date.now = () => t0 + 6000;
    expect(observe()).to.deep.equal({
      route: refusedRoute(MAC_UNKNOWN),
      policy: "none",
      policyOnA: "none",
      policyOnB: "none",
      oscProfile: null,
      nativeProfile: null,
      nativeRouteError: MAC_UNKNOWN,
    });
  });

  it("S6: a profile matches: its console and its policy, none on the other console", async () => {
    arp = ARP_FOUND;
    await bridge.configure(settings({ profiles: [profile({ id: "mon", match: { mac: MAC }, console: "B" })] }));
    connectFakes();
    bridge.decideRoute(CLIENT);
    await sleep(5);
    expect(observe()).to.deep.equal({
      route: routedTo("B", { kind: "profile", id: "mon" }),
      policy: "profile:B:mon",
      policyOnA: "none",
      policyOnB: "profile:B:mon",
      oscProfile: "mon",
      nativeProfile: "mon",
      nativeRouteError: null,
    });
  });

  it("S6: a profile routed to B while B is not configured: the native status says why", async () => {
    await bridge.configure(settings({ peerHost: "", profiles: [profile({ id: "mon", match: { ip: CLIENT.address }, console: "B" })] }));
    connectFakes();
    const seen = observe();
    expect(seen.route).to.deep.equal(routedTo("B", { kind: "profile", id: "mon" }));
    expect(seen.nativeRouteError).to.equal(B_NOT_CONFIGURED);
  });

  it("S7: profiles, none matches: the default console, the global safes", async () => {
    await bridge.configure(settings({ profiles: [profile({ id: "mon", match: { ip: "10.0.0.99" }, console: "B" })] }));
    connectFakes();
    expect(observe()).to.deep.equal({
      route: routedTo("A", POLICY_GLOBAL),
      policy: "global:A",
      policyOnA: "global:A",
      policyOnB: "none",
      oscProfile: null,
      nativeProfile: null,
      nativeRouteError: null,
    });
  });
});

describe("Transport refusals (characterization)", () => {
  describe("OSC", () => {
    async function udp(): Promise<{ sock: dgram.Socket; port: number; got: string[] }> {
      const sock = dgram.createSocket("udp4");
      await new Promise<void>((resolve) => sock.bind(0, "127.0.0.1", () => resolve()));
      const got: string[] = [];
      sock.on("message", (b) => {
        try {
          got.push(osc.readMessage(b, { metadata: true }).address);
        } catch {
          got.push("?");
        }
      });
      return { sock, port: (sock.address() as { port: number }).port, got };
    }
    const msg = (address: string, args: OscArgument[] = []) => Buffer.from(osc.writeMessage({ address, args }, { metadata: true }));

    async function refusedApp(route: TransportRoute, expected: string): Promise<void> {
      const A = await udp();
      const app = await udp();
      const blocked: BridgeBlockedWrite[] = [];
      const bridge = new WingBridgeOsc({
        port: 0,
        bindAddress: "127.0.0.1",
        consoleHost: "127.0.0.1",
        consolePort: A.port,
        peer: null,
        snapBackDelayMs: 10,
        routeFor: () => route,
        getPolicy: () => emptyPolicy,
        onBlocked: (b) => blocked.push(b),
      });
      await bridge.start();
      try {
        app.sock.send(msg("/ch/2/name"), bridge.port, "127.0.0.1");
        app.sock.send(msg("/ch/3/fdr", [{ type: "f", value: -9 }]), bridge.port, "127.0.0.1");
        await waitFor(() => blocked.length === 1, 1000, "write refused");
        await sleep(50);
        expect(A.got).to.deep.equal([]);
        expect(app.got).to.deep.equal([]);
        expect(blocked[0]).to.deep.include({ console: null, path: "/ch/3/fdr", reason: expected });
        expect(bridge.getClients()[0]).to.deep.include({ console: null, routeError: expected });
        expect(bridge.getStats()).to.deep.include({ lastError: `127.0.0.1:${app.port}: ${expected}`, upstreamSockets: 0 });
      } finally {
        await bridge.close();
        for (const s of [A, app]) s.sock.close();
      }
    }

    it("refuses an app the bridge refuses, with the bridge's reason, and reaches no console", async () => {
      await refusedApp(refusedRoute("refused for a test"), "refused for a test");
    });

    it("refuses an app routed to console B while B is not configured, with the one sentence", async () => {
      await refusedApp(routedTo("B"), B_NOT_CONFIGURED);
    });
  });

  describe("native", () => {
    async function refusedTablet(route: TransportRoute, expected: string): Promise<void> {
      const mockA = new WingNativeMock();
      const { port: portA } = await mockA.start();
      const safety: NativeSafety = { hasSafes: () => false, policyFor: () => emptyPolicy, walkTargets: () => [], routeFor: () => route };
      const proxy = new WingNativeProxy({
        consoleHost: () => "127.0.0.1",
        consolePort: () => portA,
        peerEndpoint: () => null,
        listenPort: 0,
        bindAddress: "127.0.0.1",
        safety,
      });
      await proxy.start();
      const tablet = await new NativeTestClient().connect(proxy.port, "127.0.0.1");
      try {
        tablet.send(encodeNodeId(mockA.idOf("ch/2/mute")), encodeInt(1));
        await waitFor(() => tablet.closed, 2000, "tablet let go");
        expect(mockA.connectionsAccepted).to.equal(0);
        expect(proxy.blocked).to.have.length(1);
        expect(proxy.blocked[0]).to.deep.include({ session: true, console: null, reason: expected });
      } finally {
        tablet.close();
        await proxy.stop();
        await mockA.stop();
      }
    }

    it("lets go of a tablet the bridge refuses, with the bridge's reason, and opens no console", async () => {
      await refusedTablet(refusedRoute("refused for a test"), "refused for a test");
    });

    it("lets go of a tablet routed to console B while B is not configured, with the one sentence", async () => {
      await refusedTablet(routedTo("B"), B_NOT_CONFIGURED);
    });
  });
});
