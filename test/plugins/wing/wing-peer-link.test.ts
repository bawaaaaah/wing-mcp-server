// PeerConsoleLink: console B's shared OSC client on its own, behind a fake sync engine and bridge:
// opened only when its endpoint changes, sync attached and let go, the heartbeat counted only while
// sync watches the client it was read from.

import type { ConsoleFailure } from "../../../shared/console-failure.js";
import { WingOscTimeoutError, WingQueueOverflowError, WingQueueWaitTimeoutError } from "../../../src/plugins/wing/wing-errors.js";
import { expect } from "chai";
import { PeerConsoleLink, type PeerLinkBridge, type PeerLinkClient, type PeerLinkSync } from "../../../src/plugins/wing/wing-peer-link.js";
import type { SyncPeerState } from "../../../src/plugins/wing/wing-sync.js";

class FakePeer implements PeerLinkClient {
  /** Times it was closed. */
  closes = 0;
  /** While set, connect() waits for it. */
  connecting: Promise<void> | null = null;
  /** While set, close() waits for it. */
  closing: Promise<void> | null = null;
  reads = 0;
  constructor(
    readonly name: string,
    private readonly connectError: Error | null = null,
    private readonly read: () => Promise<unknown> = async () => "WING",
  ) {}
  get closed(): boolean {
    return this.closes > 0;
  }
  async connect(): Promise<void> {
    await this.connecting;
    if (this.connectError) {
      throw this.connectError;
    }
  }
  async close(): Promise<void> {
    this.closes += 1;
    await this.closing;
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
  doubts = 0;
  peerLinkInDoubt(): void {
    this.doubts += 1;
  }
  answered = 0;
  peerLinkAnswered(): void {
    this.answered += 1;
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

  // UI review: "Connecting…" for some 14 s (two heartbeats, 7 s apart) before a wrong address was said silent.
  it("asks console B as soon as sync watches it, and again shortly after a miss; no more than that before the heartbeat", async () => {
    const link = (read: () => Promise<unknown>) => {
      const sync = new FakeSync();
      return { sync, peer: new FakePeer("b1", null, read), link: new PeerConsoleLink<FakePeer>({ sync, bridge: new FakeBridge(), heartbeatPath: "/x", heartbeatIntervalMs: 60_000, firstAnswerRetryMs: 50 }) };
    };
    const misses = (sync: FakeSync): number => sync.events.filter((e) => e === "heartbeat B false timeout").length;
    const silent = link(async () => {
      throw new Error("timeout");
    });
    await silent.link.follow("10.0.0.2:2223", () => silent.peer, true);
    silent.link.settleSync(true);
    await waitFor(() => misses(silent.sync) === 2);
    await sleep(120);
    expect(silent.peer.reads).to.equal(2);
    // Let go of between the two: the second read is not made.
    silent.link.settleSync(false);
    silent.link.settleSync(true);
    await waitFor(() => misses(silent.sync) === 3);
    silent.link.settleSync(false);
    await sleep(120);
    expect(silent.peer.reads).to.equal(3);
    await silent.link.disconnect();

    const there = link(async () => "WING");
    await there.link.follow("10.0.0.2:2223", () => there.peer, true);
    there.link.settleSync(true);
    await waitFor(() => there.sync.events.includes("heartbeat B true"));
    await sleep(120);
    expect(there.peer.reads).to.equal(1);
    await there.link.disconnect();
  });

  /** A promise and what settles it: a connect (or a close) that ends when the test says so. */
  function deferred(): { promise: Promise<void>; resolve: () => void } {
    let resolve!: () => void;
    return { promise: new Promise<void>((done) => (resolve = done)), resolve };
  }

  it("sync off then on with a read in flight: that read is not the new attachment's, neither a miss nor another retry", async () => {
    const sync = new FakeSync();
    const reads: { reject: (err: Error) => void }[] = [];
    const peer = new FakePeer("b1", null, () => {
      const read = new Promise<void>((_, reject) => reads.push({ reject }));
      return read;
    });
    const link = new PeerConsoleLink<FakePeer>({ sync, bridge: new FakeBridge(), heartbeatPath: "/x", heartbeatIntervalMs: 60_000, firstAnswerRetryMs: 50 });
    const heard = (): string[] => sync.events.filter((e) => e.startsWith("heartbeat"));
    await link.follow("10.0.0.2:2223", () => peer, true);
    link.settleSync(true);
    link.settleSync(false);
    link.settleSync(true);
    expect(reads.length, "one read per attachment").to.equal(2);
    // The first attachment's, then the second's own.
    reads[0]!.reject(new Error("timeout"));
    await sleep(120);
    expect(heard(), "not counted").to.deep.equal([]);
    expect(peer.reads, "and not asked again for it").to.equal(2);
    reads[1]!.reject(new Error("timeout"));
    await waitFor(() => peer.reads === 3);
    expect(heard(), "one miss of its own so far").to.deep.equal(["heartbeat B false timeout"]);
    reads[2]!.reject(new Error("timeout"));
    await waitFor(() => heard().length === 2);
    await sleep(120);
    expect(peer.reads, "one retry").to.equal(3);
    expect((link as unknown as { timers: { size: number } }).timers.size, "the heartbeat alone").to.equal(1);
    await link.disconnect();
  });

  it("a connect that ends after disconnect() is let go of: its client closed, nothing attached, no heartbeat", async () => {
    const { link, sync, bridge } = linkOf();
    const peer = new FakePeer("b1");
    const connect = deferred();
    peer.connecting = connect.promise;
    const following = link.follow("10.0.0.2:2223", () => peer, true);
    await waitFor(() => link.client === peer);
    await link.disconnect();
    sync.events.length = 0;
    connect.resolve();
    expect(await following, "nothing else to do").to.equal(false);
    expect(peer.closes, "again: the socket the connect opened after the first").to.equal(2);
    expect(link.client).to.equal(null);
    expect(link.heartbeatTimer).to.equal(null);
    expect(bridge.attached.filter((name) => name !== null)).to.deep.equal([]);
    expect(sync.events).to.deep.equal([]);
  });

  it("a follow() during the connect of another takes over, whichever ends first", async () => {
    for (const firstEndsLast of [true, false]) {
      const { link, bridge } = linkOf();
      const [first, second] = [new FakePeer("b1", new Error("refused")), new FakePeer("b2")];
      const [one, two] = [deferred(), deferred()];
      first.connecting = one.promise;
      second.connecting = two.promise;
      await quiet(async () => {
        const superseded = link.follow("10.0.0.2:2223", () => first, true);
        await waitFor(() => link.client === first);
        const latest = link.follow("10.0.0.3:2223", () => second, true);
        await waitFor(() => link.client === second);
        for (const end of firstEndsLast ? [two, one] : [one, two]) {
          end.resolve();
          await sleep(5);
        }
        expect(await superseded).to.equal(false);
        expect(await latest).to.equal(true);
      });
      expect(link.client).to.equal(second);
      expect(second.closed).to.equal(false);
      expect(bridge.attached.filter((name) => name !== null)).to.deep.equal(["b2"]);
      // The first's refusal is not the second's.
      link.settleSync(true);
      expect(link.syncIsAttached).to.equal(true);
      expect((link as unknown as { connectError: unknown }).connectError).to.equal(null);
      expect((link as unknown as { timers: { size: number } }).timers.size, "one heartbeat").to.equal(1);
      await link.disconnect();
    }
  });

  it("a follow() waiting for the previous client to close opens nothing once another, or a disconnect, came", async () => {
    const takeovers: ((link: PeerConsoleLink<FakePeer>) => Promise<unknown>)[] = [
      (link) => link.disconnect(),
      (link) => link.follow("", null, false),
      (link) => link.follow("10.0.0.4:2223", () => new FakePeer("b3"), true),
    ];
    for (const [i, takeOver] of takeovers.entries()) {
      const { link } = linkOf();
      const old = new FakePeer("b1");
      const close = deferred();
      old.closing = close.promise;
      await link.follow("10.0.0.2:2223", () => old, true);
      let opened = 0;
      const waiting = link.follow("10.0.0.3:2223", () => {
        opened += 1;
        return new FakePeer("b2");
      }, true);
      await takeOver(link);
      close.resolve();
      expect(await waiting, `takeover ${i}`).to.equal(false);
      expect(opened, `takeover ${i}`).to.equal(0);
      expect(link.client?.name, `takeover ${i}`).to.equal(i === 2 ? "b3" : undefined);
      await link.disconnect();
    }
  });

  it("held by `await using`, is disconnected when the block ends", async () => {
    const peer = new FakePeer("b1");
    {
      await using link = linkOf().link;
      await link.follow("10.0.0.2:2223", () => peer, true);
      expect(peer.closed).to.equal(false);
    }
    expect(peer.closes).to.equal(1);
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

  it("tells the bridge once that console B went silent and once that it is back, sync off", async () => {
    const { link, bridge } = linkOf(10);
    let fail = false;
    const peer = new FakePeer("b1", null, async () => {
      if (fail) {
        throw new Error("timeout");
      }
      return "WING";
    });
    await link.follow("10.0.0.2:2223", () => peer, false);
    await waitFor(() => peer.reads >= 2);
    expect(bridge.doubts, "answering all along").to.equal(0);
    for (const [silent, doubts] of [[true, 1], [false, 2]] as const) {
      fail = silent;
      const from = peer.reads;
      await waitFor(() => peer.reads >= from + 3);
      expect(bridge.doubts).to.equal(doubts);
    }
    await link.disconnect();
  });

  for (const [how, notSent] of [
    ["a full queue", new WingQueueOverflowError("full")],
    ["one waited in too long", new WingQueueWaitTimeoutError("full")],
  ] as const) {
    it(`${how} is a miss for sync, not console B silent for the bridge, told of each answer besides`, async () => {
      const { link, bridge, sync } = linkOf(10);
      let full = false;
      let unsent = 0;
      const peer = new FakePeer("b1", null, async () => {
        if (full && unsent < 2) {
          unsent += 1;
          throw notSent;
        }
        return "WING";
      });
      await link.follow("10.0.0.2:2223", () => peer, true);
      link.settleSync(true);
      await waitFor(() => bridge.answered >= 2);
      full = true;
      await waitFor(() => sync.events.filter((e) => e === "heartbeat B false full").length >= 2);
      const { answered } = bridge;
      await waitFor(() => bridge.answered > answered);
      expect(bridge.doubts, "two in a row").to.equal(0);
      // None sent for long: B may be silent behind it.
      unsent = -10;
      await waitFor(() => bridge.doubts === 1);
      expect(unsent, "the third").to.be.within(-7, -6);
      full = false;
      await waitFor(() => bridge.doubts === 2);
      await link.disconnect();
    });
  }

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
