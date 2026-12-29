// PeerConsoleLink: console B's shared OSC client on its own, behind a fake sync engine and bridge:
// opened only when its endpoint changes, sync attached and let go, the heartbeat counted only while
// sync watches the client it was read from.

import type { ConsoleFailure } from "../../../shared/console-failure.js";
import { WingOscTimeoutError } from "../../../src/plugins/wing/wing-errors.js";
import { expect } from "chai";
import { PeerConsoleLink, type PeerLinkBridge, type PeerLinkClient, type PeerLinkSync } from "../../../src/plugins/wing/wing-peer-link.js";
import type { SyncPeerState } from "../../../src/plugins/wing/wing-sync.js";

class FakePeer implements PeerLinkClient {
  closed = false;
  reads = 0;
  constructor(
    readonly name: string,
    private readonly connectError: Error | null = null,
    private readonly read: () => Promise<unknown> = async () => "WING",
  ) {}
  async connect(): Promise<void> {
    if (this.connectError) {
      throw this.connectError;
    }
  }
  async close(): Promise<void> {
    this.closed = true;
  }
  get(): Promise<unknown> {
    this.reads += 1;
    return this.read();
  }
}

class FakeSync implements PeerLinkSync<FakePeer> {
  readonly events: string[] = [];
  /** The failure code given with each state or heartbeat that has one. */
  readonly codes: string[] = [];
  attach(side: "B", client: FakePeer | null, opts?: { subscribe?: boolean }): void {
    this.events.push(`attach ${side} ${client?.name ?? "none"}${opts?.subscribe ? " subscribe" : ""}`);
  }
  setPeerState(state: SyncPeerState, error?: string, failure?: ConsoleFailure | null): void {
    this.codes.push(...(failure ? [failure.code] : []));
    this.events.push(`state ${state}${error ? ` ${error}` : ""}`);
  }
  noteHeartbeat(side: "B", ok: boolean, error?: string, failure?: ConsoleFailure | null): void {
    this.codes.push(...(failure ? [failure.code] : []));
    this.events.push(`heartbeat ${side} ${String(ok)}${error ? ` ${error}` : ""}`);
  }
}

class FakeBridge implements PeerLinkBridge<FakePeer> {
  readonly attached: (string | null)[] = [];
  attachPeerClient(client: FakePeer | null): void {
    this.attached.push(client?.name ?? null);
  }
}

const quiet = async <T>(run: () => Promise<T>): Promise<T> => {
  const original = console.error;
  console.error = () => undefined;
  try {
    return await run();
  } finally {
    console.error = original;
  }
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(condition: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`waitFor: not met within ${timeoutMs}ms`);
    }
    await sleep(5);
  }
}

function linkOf(heartbeatIntervalMs = 60_000): { link: PeerConsoleLink<FakePeer>; sync: FakeSync; bridge: FakeBridge } {
  const sync = new FakeSync();
  const bridge = new FakeBridge();
  return { link: new PeerConsoleLink({ sync, bridge, heartbeatPath: "/$syscfg/$cnsmdl", heartbeatIntervalMs }), sync, bridge };
}

describe("PeerConsoleLink", () => {
  it("opens a client for a new endpoint, hands it to the bridge, and keeps it while the endpoint stays", async () => {
    const { link, sync, bridge } = linkOf();
    const first = new FakePeer("b1");
    expect(await link.follow("10.0.0.2:2223", () => first, true)).to.equal(true);
    expect(link.client).to.equal(first);
    expect(link.heartbeatTimer).to.not.equal(null);
    expect(bridge.attached).to.deep.equal([null, "b1"]);
    expect(sync.events).to.deep.equal(["attach B none", "state connecting"]);
    let created = 0;
    const second = (): FakePeer => {
      created += 1;
      return new FakePeer("b2");
    };
    expect(await link.follow("10.0.0.2:2223", second, true)).to.equal(true);
    expect(created, "same endpoint: not reopened").to.equal(0);
    await link.disconnect();
  });

  it("attaches sync (connected, or the connect error) and lets go of it, the client staying for the bridge", async () => {
    const { link, sync } = linkOf();
    await quiet(() => link.follow("10.0.0.2:2223", () => new FakePeer("b1", new Error("refused")), true));
    sync.events.length = 0;
    link.settleSync(true);
    expect(link.syncIsAttached).to.equal(true);
    expect(sync.events).to.deep.equal(["state error refused", "attach B b1 subscribe"]);
    sync.events.length = 0;
    link.settleSync(false);
    expect(link.syncIsAttached).to.equal(false);
    expect(link.client?.name).to.equal("b1");
    expect(sync.events).to.deep.equal(["attach B none", "state disabled"]);
    sync.events.length = 0;
    link.settleSync(false);
    expect(sync.events, "already let go: only disabled").to.deep.equal(["state disabled"]);
    await link.disconnect();
  });

  it("gives sync the failure's code with its words: a refused connect, then a heartbeat not answered", async () => {
    const { link, sync } = linkOf(5);
    const refused = Object.assign(new Error("connect ECONNREFUSED 10.0.0.2:2223"), { code: "ECONNREFUSED", syscall: "connect" });
    const unanswered = async (): Promise<never> => {
      throw new WingOscTimeoutError("timed out");
    };
    await quiet(() => link.follow("10.0.0.2:2223", () => new FakePeer("b1", refused, unanswered), true));
    link.settleSync(true);
    expect(sync.codes).to.deep.equal(["ECONNREFUSED"]);
    await waitFor(() => sync.codes.length > 1);
    await link.disconnect();
    expect(sync.codes[1]).to.equal("osc_timeout");
  });

  it("closes the client when nothing wants it any more, and says sync is disabled", async () => {
    const { link, sync, bridge } = linkOf();
    const peer = new FakePeer("b1");
    await link.follow("10.0.0.2:2223", () => peer, false);
    link.settleSync(true);
    sync.events.length = 0;
    expect(await link.follow("", null, false)).to.equal(false);
    expect(peer.closed).to.equal(true);
    expect(link.client).to.equal(null);
    expect(link.heartbeatTimer).to.equal(null);
    expect(link.syncIsAttached).to.equal(false);
    expect(bridge.attached.at(-1)).to.equal(null);
    expect(sync.events).to.deep.equal(["attach B none", "state disabled"]);
  });

  it("counts a heartbeat for sync only while sync is attached to the client it was read from", async () => {
    const { link, sync } = linkOf(20);
    let fail = false;
    const peer = new FakePeer("b1", null, async () => {
      if (fail) {
        throw new Error("timeout");
      }
      return "WING";
    });
    await link.follow("10.0.0.2:2223", () => peer, true);
    await waitFor(() => peer.reads >= 1);
    expect(sync.events.filter((e) => e.startsWith("heartbeat")), "not attached: read, not counted").to.deep.equal([]);
    link.settleSync(true);
    await waitFor(() => sync.events.includes("heartbeat B true"));
    fail = true;
    await waitFor(() => sync.events.includes("heartbeat B false timeout"));
    link.settleSync(false);
    const counted = sync.events.filter((e) => e.startsWith("heartbeat")).length;
    const reads = peer.reads;
    await waitFor(() => peer.reads > reads);
    await sleep(5);
    expect(sync.events.filter((e) => e.startsWith("heartbeat")).length, "let go: no longer counted").to.equal(counted);
    await link.disconnect();
  });
});
