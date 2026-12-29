// Characterization of the bridge's routing decision: for each state a client can be in (no
// profile, identifying, held, refused, routed under a profile or the global safes), what the route
// says, which policy judges its writes, and what the status shows of it. Plus the transports'
// refusals: a route refused by the bridge and a route to a console that is not configured.

import type { RouteRefusal } from "../../../shared/route-refusal.js";
import { expect } from "chai";
import dgram from "node:dgram";
import osc from "osc";
import type { OscArgument } from "osc";
import { MacResolver } from "../../../src/plugins/wing/wing-bridge-identity.js";
import { WingNativeProxy, type NativeSafety } from "../../../src/plugins/wing/wing-bridge-native.js";
import { WingBridgeOsc, type BridgeBlockedWrite } from "../../../src/plugins/wing/wing-bridge-osc.js";
import {
  POLICY_GLOBAL,
  POLICY_PENDING,
  ROUTE_IDENTIFYING,
  assertNever,
  invalidRouteRefusal,
  refusedRoute,
  requireConfigured,
  routedTo,
  type RouteDecision,
  type TransportRoute,
} from "../../../src/plugins/wing/wing-bridge-route.js";
import type { ClientPolicy } from "../../../src/plugins/wing/wing-bridge-safes.js";
import { WingBridge, type BridgeSettings } from "../../../src/plugins/wing/wing-bridge.js";
import { BridgeProfileSchema, emptyBridgeSafes, type BridgeConsole, type BridgeProfile } from "../../../src/plugins/wing/wing-config.js";
import { encodeInt, encodeNodeId } from "../../../src/plugins/wing/wing-native-codec.js";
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
  if (policy === null) {
    return "none";
  }
  for (const [id, side] of Object.entries((bridge as unknown as Sides).sides)) {
    if (side.globalPolicy === policy) {
      return `global:${id}`;
    }
    for (const [profileId, p] of side.profilePolicies) {
      if (p === policy) {
        return `profile:${id}:${profileId}`;
      }
    }
  }
  return "unknown";
}

/** The identity clock (performance.now, monotonic): tests let time pass on it as on Date.now. */
const realPerf = performance.now.bind(performance);
const restorePerf = (): void => {
  delete (performance as { now?: unknown }).now;
};

describe("Bridge route decision (characterization)", () => {
  const realNow = Date.now;
  let bridge: WingBridge;
  let arp: string;

  beforeEach(() => {
    arp = "";
    bridge = new WingBridge(new WingStateCache());
    (bridgeInternals(bridge) as unknown as { macResolver: MacResolver }).macResolver = new MacResolver(async () => arp);
  });

  afterEach(async () => {
    Date.now = realNow;
    restorePerf();
    Object.assign(bridgeInternals(bridge) as unknown as Record<string, unknown>, { osc: null, native: null });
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
      routeRefusal: null,
    };
    const session = { id: 1, address: `${CLIENT.address}:5000`, transport: "tcp", userAgent: null, since: 0, requests: 0, writesForwarded: 0, writesBlocked: 0, metering: false, console: null };
    const noop = () => undefined;
    Object.assign(bridgeInternals(bridge) as unknown as Record<string, unknown>, {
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
      nativeRouteRefusal: nativeStatus?.routeRefusal,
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
      nativeRouteRefusal: null,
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
      nativeRouteRefusal: null,
    });
  });

  it("S1: no profile, console B the default and not configured: the native status says why", async () => {
    await bridge.configure(settings({ defaultConsole: "B", peerHost: "" }));
    connectFakes();
    const seen = observe();
    expect(seen.route).to.deep.equal(routedTo("B", POLICY_GLOBAL));
    expect(seen.nativeRouteError).to.equal(B_NOT_CONFIGURED);
    expect(seen.nativeRouteRefusal).to.deep.equal({ code: "console_unset", console: "B" });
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
      nativeRouteRefusal: null,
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
      nativeRouteRefusal: null,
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
      nativeRouteRefusal: null,
    });
  });

  it("S5: MAC needed and unknown past the hold: refused, never the default console", async () => {
    await bridge.configure(settings({ profiles: [profile({ id: "mon", match: { mac: MAC }, console: "B" })] }));
    connectFakes();
    bridge.decideRoute(CLIENT);
    await sleep(5);
    const t0 = realNow();
    Date.now = () => t0 + 6000;
    performance.now = () => realPerf() + 6000;
    expect(observe()).to.deep.equal({
      route: refusedRoute({ code: "mac_unknown" }, MAC_UNKNOWN),
      policy: "none",
      policyOnA: "none",
      policyOnB: "none",
      oscProfile: null,
      nativeProfile: null,
      nativeRouteError: MAC_UNKNOWN,
      nativeRouteRefusal: { code: "mac_unknown" },
    });
  });

  it("S5: a wall clock set back does not stretch the hold: refused once it ran out on the monotonic clock", async () => {
    await bridge.configure(settings({ profiles: [profile({ id: "mon", match: { mac: MAC }, console: "B" })] }));
    connectFakes();
    bridge.decideRoute(CLIENT);
    await sleep(5);
    const t0 = realNow();
    Date.now = () => t0 - 3_600_000;
    expect(observe().route).to.deep.equal(ROUTE_IDENTIFYING);
    performance.now = () => realPerf() + 6000;
    expect(observe().route).to.deep.equal(refusedRoute({ code: "mac_unknown" }, MAC_UNKNOWN));
  });

  it("S5: a wall clock run ahead of the monotonic one (a suspend) ends the hold as far: refused", async () => {
    await bridge.configure(settings({ profiles: [profile({ id: "mon", match: { mac: MAC }, console: "B" })] }));
    connectFakes();
    bridge.decideRoute(CLIENT);
    await sleep(5);
    const t0 = realNow();
    Date.now = () => t0 + 6000;
    expect(observe().route).to.deep.equal(refusedRoute({ code: "mac_unknown" }, MAC_UNKNOWN));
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
      nativeRouteRefusal: null,
    });
  });

  it("S6: a profile routed to B while B is not configured: the native status says why", async () => {
    await bridge.configure(settings({ peerHost: "", profiles: [profile({ id: "mon", match: { ip: CLIENT.address }, console: "B" })] }));
    connectFakes();
    const seen = observe();
    expect(seen.route).to.deep.equal(routedTo("B", { kind: "profile", id: "mon" }));
    expect(seen.nativeRouteError).to.equal(B_NOT_CONFIGURED);
    expect(seen.nativeRouteRefusal).to.deep.equal({ code: "console_unset", console: "B" });
  });

  it("S6: a profile whose policy is not built (yet): no policy, never the console's global safes", async () => {
    await bridge.configure(settings({ profiles: [profile({ id: "mon", match: { ip: CLIENT.address }, console: "B" })] }));
    (bridge as unknown as Sides).sides.B.profilePolicies.delete("mon");
    expect(bridge.decideRoute(CLIENT)).to.deep.equal(routedTo("B", { kind: "profile", id: "mon" }));
    expect(bridge.policyFor(CLIENT)).to.equal(null);
    expect(bridge.policyFor(CLIENT, "B")).to.equal(null);
    expect(bridge.policyFor(CLIENT, "A")).to.equal(null);
  });

  it("a routed decision whose policy is malformed (no policy, unknown kind): no policy, and policyFor does not throw", async () => {
    await bridge.configure(settings());
    for (const policy of [undefined, null, { kind: "quarantined" }]) {
      const decision = { kind: "routed", console: "A", policy } as unknown as RouteDecision;
      Object.assign(bridge, { decideRoute: () => decision });
      expect(() => bridge.policyFor(CLIENT), JSON.stringify(policy)).not.to.throw();
      expect(bridge.policyFor(CLIENT), JSON.stringify(policy)).to.equal(null);
      expect(bridge.policyFor(CLIENT, "A"), JSON.stringify(policy)).to.equal(null);
    }
  });

  it("a decision of an unknown kind: no policy, and policyFor does not throw", async () => {
    await bridge.configure(settings());
    Object.assign(bridge, { decideRoute: () => ({ kind: "quarantined", console: "A", policy: POLICY_GLOBAL }) });
    expect(() => bridge.policyFor(CLIENT)).not.to.throw();
    expect(bridge.policyFor(CLIENT, "A")).to.equal(null);
  });

  // A console id that is neither A nor B (a cast, plain JS) — "C", or a key every object has — has
  // no side and no policy: nothing is read off a prototype member, nothing throws.
  const ALIEN_CONSOLES = ["C", "constructor", "__proto__", "toString", "hasOwnProperty"];

  it("a routed decision to a console that is neither A nor B: no policy, and policyFor does not throw", async () => {
    await bridge.configure(settings({ profiles: [profile({ id: "mon", match: { ip: CLIENT.address } })] }));
    for (const consoleId of ALIEN_CONSOLES) {
      for (const policy of [POLICY_GLOBAL, { kind: "profile", id: "mon" }, POLICY_PENDING]) {
        const decision = { kind: "routed", console: consoleId, policy } as unknown as RouteDecision;
        Object.assign(bridge, { decideRoute: () => decision });
        const what = `${consoleId} ${JSON.stringify(policy)}`;
        expect(() => bridge.policyFor(CLIENT), what).not.to.throw();
        expect(bridge.policyFor(CLIENT), what).to.equal(null);
        expect(bridge.policyFor(CLIENT, consoleId as BridgeConsole), what).to.equal(null);
        expect(bridge.policyFor(CLIENT, "A"), what).to.equal(null);
      }
    }
  });

  it("the native status: a tablet routed to a console that is neither A nor B is not configured", async () => {
    await bridge.configure(settings());
    connectFakes();
    for (const consoleId of ALIEN_CONSOLES) {
      Object.assign(bridge, { decideRoute: () => routedTo(consoleId as BridgeConsole, POLICY_GLOBAL) });
      const native = bridge.getStatus().clients.find((c) => c.transport === "native");
      expect(native?.routeError, consoleId).to.equal(`routed to console ${consoleId}, which is not configured`);
      expect(native?.routeRefusal, consoleId).to.deep.equal({ code: "route_invalid" });
    }
  });

  it("the native walk targets of a console that is neither A nor B: none, and nothing throws", async () => {
    await bridge.configure(settings({ enabled: true, native: true, bindAddress: "127.0.0.1" }));
    const native = (bridge as unknown as { native: WingNativeProxy | null }).native;
    try {
      expect(native, "native proxy").to.not.equal(null);
      const { safety } = (native as unknown as { opts: { safety: NativeSafety } }).opts;
      expect(safety.walkTargets("A")).to.be.an("array");
      for (const consoleId of ALIEN_CONSOLES) {
        expect(() => safety.walkTargets(consoleId as BridgeConsole), consoleId).not.to.throw();
        expect(safety.walkTargets(consoleId as BridgeConsole), consoleId).to.deep.equal([]);
      }
    } finally {
      // The afterEach drops the bridge's transports before closing it: this one is real, stop it here.
      await native?.stop();
    }
  });

  it("the status of a client whose routed decision has no policy, or one of an unknown kind: profile not known, nothing throws", async () => {
    await bridge.configure(settings());
    connectFakes();
    for (const policy of [undefined, null, { kind: "quarantined" }]) {
      Object.assign(bridge, { decideRoute: () => ({ kind: "routed", console: "A", policy }) });
      let clients: ReturnType<WingBridge["getStatus"]>["clients"] = [];
      expect(() => (clients = bridge.getStatus().clients), JSON.stringify(policy)).not.to.throw();
      for (const client of clients) {
        expect(client.identity?.profile, `${client.transport} ${JSON.stringify(policy)}`).to.equal(undefined);
      }
    }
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
      nativeRouteRefusal: null,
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

    async function refusedApp(route: TransportRoute, expected: string, refusal: RouteRefusal): Promise<void> {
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
        expect(bridge.getClients()[0]).to.deep.include({ console: null, routeError: expected, routeRefusal: refusal });
        expect(bridge.getStats()).to.deep.include({ lastError: `127.0.0.1:${app.port}: ${expected}`, upstreamSockets: 0 });
      } finally {
        await bridge.close();
        for (const s of [A, app]) {
          s.sock.close();
        }
      }
    }

    it("refuses an app the bridge refuses, with the bridge's reason, and reaches no console", async () => {
      await refusedApp(refusedRoute({ code: "mac_not_looked_up" }, "refused for a test"), "refused for a test", { code: "mac_not_looked_up" });
    });

    it("refuses an app routed to console B while B is not configured, with the one sentence", async () => {
      await refusedApp(routedTo("B"), B_NOT_CONFIGURED, { code: "console_unset", console: "B" });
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
      await refusedTablet(refusedRoute({ code: "mac_unknown" }, "refused for a test"), "refused for a test");
    });

    it("lets go of a tablet routed to console B while B is not configured, with the one sentence", async () => {
      await refusedTablet(routedTo("B"), B_NOT_CONFIGURED);
    });
  });
});

describe("Route contract (fail closed)", () => {
  it("routedTo with a policy argument always yields a policy: a JS undefined is the pending one, never a route without a policy", () => {
    expect(routedTo("A", undefined as never)).to.deep.equal({ kind: "routed", console: "A", policy: POLICY_PENDING });
    expect(routedTo("B", POLICY_GLOBAL)).to.deep.equal({ kind: "routed", console: "B", policy: POLICY_GLOBAL });
    expect(routedTo("A")).to.deep.equal({ kind: "routed", console: "A" });
    expect(routedTo("A")).not.to.have.property("policy");
  });

  it("requireConfigured asks only about A and B: any other console is refused, whatever `configured` says", () => {
    const asked: unknown[] = [];
    const yes = (consoleId: BridgeConsole) => {
      asked.push(consoleId);
      return true;
    };
    for (const consoleId of ["C", "constructor", "__proto__", "toString", "hasOwnProperty", ""]) {
      expect(requireConfigured(routedTo(consoleId as BridgeConsole), yes), consoleId).to.deep.equal(refusedRoute({ code: "route_invalid" }, `routed to console ${consoleId}, which is not configured`));
    }
    expect(requireConfigured({ kind: "routed", console: 7 } as unknown as TransportRoute, yes)).to.deep.equal(refusedRoute({ code: "route_invalid" }, invalidRouteRefusal({ kind: "routed", console: 7 })));
    expect(asked).to.deep.equal([]);
    expect(requireConfigured(routedTo("A"), yes)).to.deep.equal(routedTo("A"));
    expect(requireConfigured(routedTo("B"), () => false)).to.deep.equal(refusedRoute({ code: "console_unset", console: "B" }, B_NOT_CONFIGURED));
    expect(asked).to.deep.equal(["A"]);
  });

  it("an invalid route is described in 200 characters at most, and describing one never throws", () => {
    const long = invalidRouteRefusal({ kind: "x".repeat(5000) });
    expect(long).to.match(/^invalid route \{"kind":"x+\.\.\.: refused, never served by a console$/);
    expect(long.length).to.be.at.most(260);
    // No toJSON, no toString: JSON throws (a cycle), String throws (no prototype).
    const bare = Object.create(null) as Record<string, unknown>;
    bare.self = bare;
    expect(() => invalidRouteRefusal(bare)).not.to.throw();
    expect(invalidRouteRefusal(bare)).to.equal("invalid route [a value that cannot be shown]: refused, never served by a console");
    const hostile = {
      toJSON: () => {
        throw new Error("no JSON");
      },
      toString: () => {
        throw new Error("no string");
      },
    };
    expect(() => invalidRouteRefusal(hostile)).not.to.throw();
    expect(invalidRouteRefusal("y".repeat(5000)).length).to.be.at.most(260);
  });

  it("assertNever names what was unexpected, a route or anything else", () => {
    expect(() => assertNever({ kind: "quarantined" } as never)).to.throw('unexpected value: {"kind":"quarantined"}');
    expect(() => assertNever({ kind: "quarantined" } as never, "route policy")).to.throw('unexpected route policy: {"kind":"quarantined"}');
  });
});

// A routeFor that hands back something that is not a TransportRoute (a test double, a cast, a
// future lookup returning undefined) must never reach a console: null meant "identifying" before
// the RouteDecision refactor, and an unknown shape is refused. Nothing throws from a socket handler.
describe("Malformed routes from a provided routeFor (fail closed)", () => {
  const NULLISH: [string, unknown][] = [
    ["null", null],
    ["undefined", undefined],
  ];
  const INVALID = /^invalid route /;
  const notConfigured = (consoleId: string) => new RegExp(`^routed to console ${consoleId}, which is not configured$`);
  // A console that is neither A nor B, a prototype key included: no endpoint, refused, never served.
  const MALFORMED: [string, unknown, RegExp][] = [
    ["an unknown kind", { kind: "quarantined" }, INVALID],
    ["the legacy {console} shape", { console: "B" }, INVALID],
    ["the legacy {refuse} shape", { refuse: "no" }, INVALID],
    ["a string", "B", INVALID],
    ...["C", "constructor", "__proto__", "toString", "hasOwnProperty"].map(
      (consoleId): [string, unknown, RegExp] => [`routed to console "${consoleId}"`, { kind: "routed", console: consoleId }, notConfigured(consoleId)],
    ),
  ];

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

    it("recheckRoutes: a lookup that throws refuses each app in turn, the loop goes on, nothing reaches a console", async () => {
      const A = await udp();
      const apps = [await udp(), await udp()];
      let failing = false;
      const bridge = new WingBridgeOsc({
        port: 0,
        bindAddress: "127.0.0.1",
        consoleHost: "127.0.0.1",
        consolePort: A.port,
        peer: null,
        snapBackDelayMs: 10,
        routeFor: () => {
          if (failing) {
            throw new Error("lookup broke");
          }
          return routedTo("A");
        },
        getPolicy: () => emptyPolicy,
      });
      await bridge.start();
      try {
        for (const app of apps) {
          app.sock.send(msg("/ch/2/name"), bridge.port, "127.0.0.1");
        }
        await waitFor(() => A.got.length === 2, 1000, "both apps reach console A");
        failing = true;
        expect(() => bridge.recheckRoutes()).not.to.throw();
        const clients = bridge.getClients();
        expect(clients).to.have.length(2);
        for (const client of clients) {
          expect(client).to.deep.include({ console: null, routeError: "route lookup failed: lookup broke", routeRefusal: { code: "route_lookup_failed" } });
        }
        expect(bridge.getStats()).to.deep.include({ upstreamSockets: 0 });
        for (const app of apps) {
          app.sock.send(msg("/ch/3/fdr", [{ type: "f", value: -9 }]), bridge.port, "127.0.0.1");
        }
        await sleep(100);
        expect(A.got).to.deep.equal(["/ch/2/name", "/ch/2/name"]);
      } finally {
        await bridge.close();
        for (const s of [A, ...apps]) {
          s.sock.close();
        }
      }
    });

    /** A read and a write from one app: what reached console A or B, the refusal, the client's state. */
    async function run(value: unknown) {
      const A = await udp();
      const B = await udp();
      const app = await udp();
      const blocked: BridgeBlockedWrite[] = [];
      const bridge = new WingBridgeOsc({
        port: 0,
        bindAddress: "127.0.0.1",
        consoleHost: "127.0.0.1",
        consolePort: A.port,
        peer: { host: "127.0.0.1", port: B.port },
        snapBackDelayMs: 10,
        routeFor: () => value as TransportRoute,
        getPolicy: () => emptyPolicy,
        onBlocked: (b) => blocked.push(b),
      });
      await bridge.start();
      try {
        app.sock.send(msg("/ch/2/name"), bridge.port, "127.0.0.1");
        app.sock.send(msg("/ch/3/fdr", [{ type: "f", value: -9 }]), bridge.port, "127.0.0.1");
        await waitFor(() => blocked.length === 1, 1000, "write refused");
        await sleep(50);
        expect(A.got, "console A").to.deep.equal([]);
        expect(B.got, "console B").to.deep.equal([]);
        expect(app.got).to.deep.equal([]);
        expect(bridge.getStats()).to.deep.include({ upstreamSockets: 0 });
        return { blocked: blocked[0], client: bridge.getClients()[0], lastError: bridge.getStats().lastError };
      } finally {
        await bridge.close();
        for (const s of [A, B, app]) {
          s.sock.close();
        }
      }
    }

    for (const [label, value] of NULLISH) {
      it(`routeFor returning ${label}: held as identifying, nothing reaches console A or B, and the lookup is shown`, async () => {
        const seen = await run(value);
        expect(seen.blocked).to.deep.include({ console: null, path: "/ch/3/fdr", reason: "identifying the device" });
        expect(seen.client).to.deep.include({ console: null, routeError: null, routeRefusal: null });
        expect(seen.lastError).to.match(new RegExp(`: no route given \\(${label}\\): held as identifying$`));
      });
    }

    for (const [label, value, expected] of MALFORMED) {
      it(`routeFor returning ${label}: refused, nothing reaches console A or B`, async () => {
        const seen = await run(value);
        expect(seen.blocked).to.deep.include({ console: null, path: "/ch/3/fdr" });
        expect(seen.blocked?.reason).to.match(expected);
        expect(seen.client).to.deep.include({ console: null, routeError: seen.blocked?.reason, routeRefusal: { code: "route_invalid" } });
        expect(seen.lastError).to.match(new RegExp(`: ${seen.blocked?.reason.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`));
      });
    }
  });

  describe("native", () => {
    let mockA: WingNativeMock;
    let mockB: WingNativeMock;
    let proxy: WingNativeProxy;
    let route: unknown;
    const tablets: NativeTestClient[] = [];

    beforeEach(async () => {
      mockA = new WingNativeMock();
      mockB = new WingNativeMock();
      const { port: portA } = await mockA.start();
      const { port: portB } = await mockB.start();
      const safety: NativeSafety = { hasSafes: () => false, policyFor: () => emptyPolicy, walkTargets: () => [], routeFor: () => route as TransportRoute };
      proxy = new WingNativeProxy({
        consoleHost: () => "127.0.0.1",
        consolePort: () => portA,
        peerEndpoint: () => ({ host: "127.0.0.1", port: portB }),
        listenPort: 0,
        bindAddress: "127.0.0.1",
        safety,
        timing: { identifyTimeoutMs: 150 },
      });
      await proxy.start();
    });

    afterEach(async () => {
      for (const t of tablets.splice(0)) {
        t.close();
      }
      await proxy.stop();
      await mockA.stop();
      await mockB.stop();
    });

    async function tablet(): Promise<NativeTestClient> {
      const t = await new NativeTestClient().connect(proxy.port, "127.0.0.1");
      tablets.push(t);
      return t;
    }

    function nothingReachedAConsole(): void {
      expect(mockA.connectionsAccepted, "console A").to.equal(0);
      expect(mockB.connectionsAccepted, "console B").to.equal(0);
      expect(mockA.get("ch/2/mute")).to.equal(0);
      expect(mockB.get("ch/2/mute")).to.equal(0);
    }

    for (const [label, value] of NULLISH) {
      it(`routeFor returning ${label}: held as identifying, then let go; no console is opened, the write reaches none`, async () => {
        route = value;
        const t = await tablet();
        t.send(encodeNodeId(mockA.idOf("ch/2/mute")), encodeInt(1));
        await waitFor(() => t.closed, 2000, "tablet let go");
        nothingReachedAConsole();
        expect(proxy.blocked[0]).to.deep.include({ session: true, console: null, reason: "could not be identified in time" });
      });
    }

    it("held as identifying while the wall clock is set back an hour: let go in time all the same (the identity clock)", async () => {
      route = ROUTE_IDENTIFYING;
      const t = await tablet();
      await sleep(30);
      const realNow = Date.now;
      const t0 = realNow();
      Date.now = () => t0 - 3_600_000;
      try {
        await sleep(600);
        expect(t.closed, "let go").to.equal(true);
        expect(proxy.blocked[0]).to.deep.include({ session: true, console: null, reason: "could not be identified in time" });
      } finally {
        Date.now = realNow;
      }
    });

    for (const [label, value, expected] of MALFORMED) {
      it(`routeFor returning ${label}: let go at once; no console is opened, the write reaches none`, async () => {
        route = value;
        const t = await tablet();
        t.send(encodeNodeId(mockA.idOf("ch/2/mute")), encodeInt(1));
        await waitFor(() => t.closed, 2000, "tablet let go");
        nothingReachedAConsole();
        expect(proxy.blocked[0]).to.deep.include({ session: true, console: null });
        expect(proxy.blocked[0]?.reason).to.match(expected);
      });
    }

    for (const [label, value] of NULLISH) {
      it(`recheckRoutes: a bound tablet whose route turns ${label} is let go, not kept`, async () => {
        route = routedTo("A");
        const t = await tablet();
        await waitFor(() => proxy.getStatus().sessions[0]?.console === "A", 2000, "tablet routed to A");
        route = value;
        expect(() => proxy.recheckRoutes()).not.to.throw();
        await waitFor(() => t.closed, 2000, "tablet let go");
        await waitFor(() => proxy.getStatus().sessions.length === 0, 2000, "session gone");
        expect(proxy.getStatus().consoles.A.sessions).to.equal(0);
        expect(proxy.blocked).to.have.length(1);
        expect(proxy.blocked[0]).to.deep.include({ session: true, console: "A" });
        expect(proxy.blocked[0]?.reason).to.match(INVALID);
      });
    }

    it("a route whose kind cannot be read lets the new tablet go, never thrown from the accept handler", async () => {
      route = {
        get kind(): string {
          throw new Error("no kind");
        },
      };
      const t = await tablet();
      await waitFor(() => t.closed, 2000, "tablet let go");
      nothingReachedAConsole();
      expect(proxy.getStatus().sessions).to.have.length(0);
      expect(proxy.blocked[0]).to.deep.include({ session: true, console: null });
      expect(proxy.blocked[0]?.reason).to.match(/no kind/);
    });

    it("recheckRoutes: a lookup that throws lets go of each bound tablet, the loop goes on to the next", async () => {
      route = routedTo("A");
      const first = await tablet();
      const second = await tablet();
      await waitFor(() => proxy.getStatus().sessions.filter((s) => s.console === "A").length === 2, 2000, "both tablets routed to A");
      route = undefined;
      Object.assign((proxy as unknown as { opts: { safety: NativeSafety } }).opts.safety, {
        routeFor: () => {
          throw new Error("lookup broke");
        },
      });
      expect(() => proxy.recheckRoutes()).not.to.throw();
      await waitFor(() => first.closed && second.closed, 2000, "both tablets let go");
      await waitFor(() => proxy.getStatus().sessions.length === 0, 2000, "sessions gone");
      expect(proxy.getStatus().consoles.A.sessions).to.equal(0);
      expect(proxy.blocked.map((b) => b.reason)).to.deep.equal(["route lookup failed: lookup broke", "route lookup failed: lookup broke"]);
    });

    it("recheckRoutes: a bound tablet whose route goes back to identifying is kept, not let go", async () => {
      route = routedTo("A");
      const t = await tablet();
      await waitFor(() => proxy.getStatus().sessions[0]?.console === "A", 2000, "tablet routed to A");
      route = ROUTE_IDENTIFYING;
      proxy.recheckRoutes();
      await sleep(100);
      expect(t.closed).to.equal(false);
      expect(proxy.getStatus().sessions).to.have.length(1);
      expect(proxy.getStatus().sessions[0]).to.deep.include({ console: "A" });
      expect(proxy.blocked).to.deep.equal([]);
    });

    it("recheckRoutes: a malformed route lets go of each bound tablet (fail closed) without throwing, the loop goes on to the next", async () => {
      route = routedTo("A");
      const first = await tablet();
      const second = await tablet();
      await waitFor(() => proxy.getStatus().sessions.filter((s) => s.console === "A").length === 2, 2000, "both tablets routed to A");
      route = { kind: "quarantined" };
      expect(() => proxy.recheckRoutes()).not.to.throw();
      await waitFor(() => first.closed && second.closed, 2000, "both tablets let go");
      expect(proxy.blocked).to.have.length(2);
      for (const entry of proxy.blocked) {
        expect(entry).to.deep.include({ session: true, console: "A" });
        expect(entry.reason).to.match(INVALID);
      }
      await waitFor(() => proxy.getStatus().sessions.length === 0, 2000, "sessions gone");
      expect(proxy.getStatus().consoles.A.sessions).to.equal(0);
    });
  });
});
