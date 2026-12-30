import { expect } from "chai";
import dgram from "node:dgram";
import osc from "osc";
import type { OscArgument } from "osc";
import { TABLE_READ_INTERVAL_MS, TABLE_READ_TIMEOUT_MS } from "../../../src/plugins/wing/wing-bridge-identity.js";
import { HOLD_TIMEOUT_MS, WingBridgeOsc, type WingBridgeOscOptions } from "../../../src/plugins/wing/wing-bridge-osc.js";
import { routedTo } from "../../../src/plugins/wing/wing-bridge-route.js";
import { policyFromRules, buildSafeRules } from "../../../src/plugins/wing/wing-bridge-safes.js";
import { emptyBridgeSafes } from "../../../src/plugins/wing/wing-config.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const msg = (address: string, args: OscArgument[] = []) => Buffer.from(osc.writeMessage({ address, args }, { metadata: true }));

/** A UDP socket on one loopback address (127.0.0.x looks like another device), counting what it receives. */
async function udp(address = "127.0.0.1"): Promise<{ sock: dgram.Socket; port: number; got: string[] }> {
  const sock = dgram.createSocket("udp4");
  await new Promise<void>((resolve) => sock.bind(0, address, () => resolve()));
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

/** What a client may make the OSC bridge hold, and where it may make it send. */
describe("WingBridgeOsc limits (untrusted apps)", () => {
  let consoleSock: Awaited<ReturnType<typeof udp>>;
  let bridge: WingBridgeOsc;
  const sockets: dgram.Socket[] = [];
  const open = new Set<WingBridgeOsc>();

  async function start(opts: Partial<WingBridgeOscOptions> = {}): Promise<WingBridgeOsc> {
    const b = new WingBridgeOsc({
      port: 0,
      bindAddress: "127.0.0.1",
      consoleHost: "127.0.0.1",
      consolePort: consoleSock.port,
      getPolicy: () => policyFromRules(buildSafeRules(emptyBridgeSafes(), () => undefined)),
      ...opts,
    });
    await b.start();
    open.add(b);
    return b;
  }

  async function app(address = "127.0.0.1"): Promise<Awaited<ReturnType<typeof udp>>> {
    const a = await udp(address);
    sockets.push(a.sock);
    return a;
  }

  /**
   * Makes `sender` an app in use on `b`: subscribed, and three reads answered by the console (sent
   * with a `/%port/` prefix when `replyPort` is given, so the client is that reply port's).
   */
  async function inUse(b: WingBridgeOsc, sender: dgram.Socket, replyPort?: number): Promise<void> {
    const prefix = replyPort === undefined ? "" : `/%${replyPort}`;
    sender.send(msg(`${prefix}/*s`), b.port, "127.0.0.1");
    for (let i = 0; i < 3; i += 1) {
      sender.send(msg(`${prefix}/ch/1/fdr`), b.port, "127.0.0.1");
      await sleep(10);
    }
    await sleep(40);
  }

  beforeEach(async () => {
    consoleSock = await udp();
    // The console answers every read with the same address.
    consoleSock.sock.on("message", (b, r) => consoleSock.sock.send(b, r.port, r.address));
    bridge = await start();
  });

  afterEach(async () => {
    for (const b of open) {
      await b.close();
    }
    open.clear();
    for (const s of sockets.splice(0)) {
      s.close();
    }
    consoleSock.sock.close();
  });

  it("holds at most two /%port/ reply ports per address: 8 forged hosts x 8 ports cannot fill the 64 slots", async () => {
    for (let host = 2; host <= 9; host += 1) {
      const forger = await app(`127.0.0.${host}`);
      for (let p = 0; p < 8; p += 1) {
        forger.sock.send(msg(`/%${40000 + p}/*s`), bridge.port, "127.0.0.1");
      }
    }
    await sleep(150);
    const clients = bridge.getClients();
    for (let host = 2; host <= 9; host += 1) {
      expect(clients.filter((c) => c.address === `127.0.0.${host}`).length).to.be.at.most(2);
    }
    const legit = await app("127.0.0.100");
    legit.sock.send(msg("/ch/1/fdr"), bridge.port, "127.0.0.1");
    await sleep(150);
    expect(legit.got).to.deep.equal(["/ch/1/fdr"]);
  });

  // What show mode counts as connected (WingBridge.routingGate) when the bridge is turned off under OSC apps: UDP has no
  // connection to look at. The 10 s after which an app may lose its slot to a newcomer are not it.
  it("an app is held 30 s after it last spoke, a surface nobody touches included, then forgotten", async () => {
    const quiet = await app();
    quiet.sock.send(msg("/ch/1/fdr"), bridge.port, "127.0.0.1");
    await sleep(100);
    const sweep = (): number => {
      (bridge as unknown as { sweep(): void }).sweep();
      return bridge.getClients().length;
    };
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + 29_000;
      expect(sweep(), "after 29 s").to.equal(1);
      Date.now = () => realNow() + 31_000;
      expect(sweep(), "after 31 s").to.equal(0);
    } finally {
      Date.now = realNow;
    }
  });

  it("every slot taken, one client per address: a new app from yet another address is ignored, nobody let go", async () => {
    const b = await start({ maxClients: 4 });
    const crowd = [await app("127.0.0.2"), await app("127.0.0.3"), await app("127.0.0.4"), await app("127.0.0.5")];
    for (const c of crowd) {
      c.sock.send(msg("/*s"), b.port, "127.0.0.1");
      await sleep(5);
    }
    await sleep(50);
    const late = await app("127.0.0.100");
    late.sock.send(msg("/ch/1/fdr"), b.port, "127.0.0.1");
    await sleep(150);
    expect(late.got).to.deep.equal([]);
    expect(b.getClients().map((c) => c.address).sort()).to.deep.equal(["127.0.0.2", "127.0.0.3", "127.0.0.4", "127.0.0.5"]);
    expect(b.getStats().lastError).to.match(/every address holds as many as 127\.0\.0\.100 .*none may be let go/);
  });

  it("every slot taken: an address holding two makes room for a new app, its least recently seen one", async () => {
    const b = await start({ maxClients: 4 });
    const crowd = [await app("127.0.0.2"), await app("127.0.0.3"), await app("127.0.0.4"), await app("127.0.0.3")];
    for (const c of crowd) {
      c.sock.send(msg("/*s"), b.port, "127.0.0.1");
      await sleep(5);
    }
    await sleep(50);
    expect(b.getClients()).to.have.length(4);
    const legit = await app("127.0.0.100");
    legit.sock.send(msg("/ch/1/fdr"), b.port, "127.0.0.1");
    await sleep(150);
    expect(legit.got).to.deep.equal(["/ch/1/fdr"]);
    expect(b.getClients().map((c) => c.address).sort()).to.deep.equal(["127.0.0.100", "127.0.0.2", "127.0.0.3", "127.0.0.4"]);
    expect(b.getStats().lastError).to.match(new RegExp(`127\\.0\\.0\\.3:${crowd[1]?.port} let go for .* \\(the least recently seen of the address holding the most\\)`));
  });

  it("a full house: 64 forged clients from 64 addresses let no client go", async () => {
    const subscriber = await app("127.0.0.250");
    subscriber.sock.send(msg("/*s"), bridge.port, "127.0.0.1");
    await sleep(50);
    for (let host = 2; host <= 65; host += 1) {
      const forger = await app(`127.0.0.${host}`);
      forger.sock.send(msg("/x"), bridge.port, "127.0.0.1");
    }
    await sleep(150);
    const held = bridge.getClients().map((c) => c.address);
    expect(held).to.include("127.0.0.250");
    expect(held).to.have.length(64);
    // The first 63 forged ones fitted; the 64th was ignored, nobody let go for it.
    expect(held).to.include("127.0.0.64");
    expect(held).to.not.include("127.0.0.65");
  });

  it("a full house: forged clients from 8 addresses make room from their own, a subscriber elsewhere stays", async () => {
    const subscriber = await app("127.0.0.50");
    subscriber.sock.send(msg("/*s"), bridge.port, "127.0.0.1");
    await sleep(50);
    for (let host = 2; host <= 9; host += 1) {
      for (let p = 0; p < 8; p += 1) {
        const forger = await app(`127.0.0.${host}`);
        forger.sock.send(msg("/x"), bridge.port, "127.0.0.1");
      }
      await sleep(10);
    }
    await sleep(100);
    expect(bridge.getClients().filter((c) => c.address === "127.0.0.50")).to.have.length(1);
    expect(bridge.getClients()).to.have.length(64);
    bridge.handleConsolePush("/ch/1/fdr", [{ type: "f", value: 0.5 }]);
    await sleep(100);
    expect(subscriber.got).to.include("/ch/1/fdr");
  });

  it("every slot taken, one client per address: a known device still gets in, the least recently seen unknown app goes", async () => {
    const b = await start({ maxClients: 4, isKnown: (c) => c.address === "127.0.0.100" || c.address === "127.0.0.2" });
    const crowd = [await app("127.0.0.2"), await app("127.0.0.3"), await app("127.0.0.4"), await app("127.0.0.5")];
    for (const c of crowd) {
      c.sock.send(msg("/*s"), b.port, "127.0.0.1");
      await sleep(5);
    }
    await sleep(50);
    const known = await app("127.0.0.100");
    known.sock.send(msg("/ch/1/fdr"), b.port, "127.0.0.1");
    await sleep(150);
    expect(known.got).to.deep.equal(["/ch/1/fdr"]);
    expect(b.getClients().map((c) => c.address).sort()).to.deep.equal(["127.0.0.100", "127.0.0.2", "127.0.0.4", "127.0.0.5"]);
    expect(b.getStats().lastError).to.match(/127\.0\.0\.3:\d+ let go for 127\.0\.0\.100:\d+ \(a profiled device\)/);
  });

  it("every slot taken by known devices: a known newcomer replaces one only from a more crowded address", async () => {
    const b = await start({ maxClients: 3, isKnown: () => true });
    const crowd = [await app("127.0.0.2"), await app("127.0.0.3"), await app("127.0.0.2")];
    for (const c of crowd) {
      c.sock.send(msg("/*s"), b.port, "127.0.0.1");
      await sleep(5);
    }
    await sleep(50);
    const known = await app("127.0.0.100");
    known.sock.send(msg("/ch/1/fdr"), b.port, "127.0.0.1");
    await sleep(150);
    expect(known.got).to.deep.equal(["/ch/1/fdr"]);
    expect(b.getClients().map((c) => c.address).sort()).to.deep.equal(["127.0.0.100", "127.0.0.2", "127.0.0.3"]);
    // Every address holding one known device: the next known newcomer is refused.
    const late = await app("127.0.0.101");
    late.sock.send(msg("/ch/1/fdr"), b.port, "127.0.0.1");
    await sleep(150);
    expect(late.got).to.deep.equal([]);
    expect(b.getStats().lastError).to.match(/none may be let go/);
  });

  it("never lets a known device go for an unknown one when every slot is taken", async () => {
    const b = await start({ maxClients: 2, isKnown: (c) => c.address !== "127.0.0.100" });
    const known = [await app("127.0.0.2"), await app("127.0.0.3")];
    for (const c of known) {
      c.sock.send(msg("/*s"), b.port, "127.0.0.1");
    }
    await sleep(50);
    const stranger = await app("127.0.0.100");
    stranger.sock.send(msg("/ch/1/fdr"), b.port, "127.0.0.1");
    await sleep(150);
    expect(stranger.got).to.deep.equal([]);
    expect(b.getClients().map((c) => c.address).sort()).to.deep.equal(["127.0.0.2", "127.0.0.3"]);
    expect(b.getStats().dropped).to.equal(1);
  });

  it("/%port/: forged new ports from an app's address never lock that app's own reply port out", async () => {
    const rx = await app("127.0.0.50");
    const legit = await app("127.0.0.50");
    legit.sock.send(msg(`/%${rx.port}/ch/1/fdr`), bridge.port, "127.0.0.1");
    await sleep(100);
    expect(rx.got).to.deep.equal(["/ch/1/fdr"]);
    const forger = await app("127.0.0.50");
    for (let i = 0; i < 4; i += 1) {
      forger.sock.send(msg(`/%${30000 + i}/x`), bridge.port, "127.0.0.1");
    }
    await sleep(100);
    rx.got.length = 0;
    for (let i = 0; i < 5; i += 1) {
      legit.sock.send(msg(`/%${rx.port}/ch/1/fdr`), bridge.port, "127.0.0.1");
      await sleep(40);
    }
    await sleep(100);
    expect(rx.got, String(bridge.getStats().lastError)).to.have.length(5);
  });

  it("/%port/ naming the sender's own port is a plain client: no reply-port cap or window applies", async () => {
    const apps = [await app(), await app(), await app(), await app(), await app()];
    for (const a of apps) {
      a.sock.send(msg(`/%${a.port}/ch/1/fdr`), bridge.port, "127.0.0.1");
    }
    await sleep(150);
    for (const a of apps) {
      expect(a.got).to.deep.equal(["/ch/1/fdr"]);
    }
    expect(bridge.getClients()).to.have.length(5);
    expect(bridge.getStats().dropped).to.equal(0);
  });

  it("a route whose kind cannot be read refuses the app, never thrown from the socket handler or a recheck", async () => {
    const b = await start({
      routeFor: () =>
        ({
          get kind(): string {
            throw new Error("no kind");
          },
        }) as never,
    });
    const a = await app();
    a.sock.send(msg("/ch/1/fdr"), b.port, "127.0.0.1");
    await sleep(100);
    expect(a.got).to.deep.equal([]);
    expect(consoleSock.got).to.deep.equal([]);
    expect(b.getClients()[0]).to.deep.include({ console: null });
    expect(b.getClients()[0]?.routeError).to.match(/no kind/);
    expect(() => b.recheckRoutes()).not.to.throw();
    expect(b.getClients()[0]?.routeError).to.match(/no kind/);
  });

  it("recheckRoutes(address) routes again the apps at that address only", async () => {
    const asked: string[] = [];
    const b = await start({ routeFor: (c) => (asked.push(c.address), routedTo("A")) });
    for (const host of ["127.0.0.2", "127.0.0.3", "127.0.0.3"]) {
      (await app(host)).sock.send(msg("/x"), b.port, "127.0.0.1");
    }
    await sleep(80);
    asked.length = 0;
    b.recheckRoutes("127.0.0.3");
    expect(asked).to.deep.equal(["127.0.0.3", "127.0.0.3"]);
    asked.length = 0;
    b.recheckRoutes();
    expect(asked.sort()).to.deep.equal(["127.0.0.2", "127.0.0.3", "127.0.0.3"]);
  });

  it("/%port/: only distinct new ports count against the window, not ports the address used again", async () => {
    // Any client may be let go at once (none is ever "recently active"): only the window limits.
    const b = await start({ clientIdleMs: 0 });
    const receivers = [await app(), await app(), await app()];
    const sender = await app();
    // Three ports, two held at a time: each comes back after the other two pushed it out.
    for (let round = 0; round < 3; round += 1) {
      for (const r of receivers) {
        sender.sock.send(msg(`/%${r.port}/ch/1/fdr`), b.port, "127.0.0.1");
        await sleep(20);
      }
    }
    await sleep(100);
    expect(b.getStats().dropped).to.equal(0);
    for (const r of receivers) {
      expect(r.got).to.have.length(3);
    }
  });

  it("/%port/: remembers the 8 reply ports per address used last", async () => {
    const b = await start({ replyPortsPerWindow: 100, clientIdleMs: 0 });
    const sender = await app();
    // 31000 used again after seven others: it is among the last used, and stays.
    for (const port of [31000, 31001, 31002, 31003, 31004, 31005, 31006, 31007, 31000, 31008, 31009]) {
      sender.sock.send(msg(`/%${port}/x`), b.port, "127.0.0.1");
      await sleep(5);
    }
    await sleep(100);
    const used = (b as unknown as { replyPortsUsed: { get(address: string): Map<number, number> | undefined } }).replyPortsUsed.get("127.0.0.1");
    expect([...(used?.keys() ?? [])]).to.deep.equal([31003, 31004, 31005, 31006, 31007, 31000, 31008, 31009]);
  });

  it("opens at most four new /%port/ reply ports per address in ten seconds (no aiming pushes at many ports)", async () => {
    const b = await start({ maxReplyPortsPerAddress: 10 });
    const victims = [await app(), await app(), await app(), await app(), await app(), await app()];
    const sender = await app();
    for (const v of victims) {
      sender.sock.send(msg(`/%${v.port}/*s`), b.port, "127.0.0.1");
    }
    await sleep(100);
    b.handleConsolePush("/ch/1/fdr", [{ type: "f", value: 0.5 }]);
    await sleep(100);
    expect(victims.filter((v) => v.got.length > 0)).to.have.length(4);
    expect(b.getStats().dropped).to.equal(2);
    expect(b.getStats().lastError).to.match(/new \/%port\/ reply ports/);
  });

  it("/%port/: at the 2 reply ports cap, a new one is ignored while both are in use: nobody let go", async () => {
    const victims = [await app(), await app(), await app(), await app()];
    const sender = await app();
    for (const v of victims.slice(0, 2)) {
      await inUse(bridge, sender.sock, v.port);
    }
    for (const v of victims.slice(2)) {
      sender.sock.send(msg(`/%${v.port}/*s`), bridge.port, "127.0.0.1");
    }
    await sleep(100);
    for (const v of victims) {
      v.got.length = 0;
    }
    bridge.handleConsolePush("/ch/1/fdr", [{ type: "f", value: 0.5 }]);
    await sleep(100);
    expect(victims.map((v) => v.got.length > 0)).to.deep.equal([true, true, false, false]);
    expect(bridge.getStats().dropped).to.equal(2);
    expect(bridge.getStats().lastError).to.match(/2 \/%port\/ reply ports in use, every one subscribed and answered/);
  });

  it("/%port/: an app's reply port in use is never let go for forged ports, remembered ones included", async () => {
    // Room for many clients per address: only the reply-port cap is at work.
    const b = await start({ maxClientsPerAddress: 32 });
    const rx = await app("127.0.0.50");
    const legit = await app("127.0.0.50");
    await inUse(b, legit.sock, rx.port);
    // Eight ports this address was served on lately (remembered: they skip the new-port window).
    const forged = Array.from({ length: 8 }, (_, i) => 32000 + i);
    const used = (b as unknown as { replyPortsUsed: { set(address: string, ports: Map<number, number>): void } }).replyPortsUsed;
    used.set("127.0.0.50", new Map([...forged.map((port): [number, number] => [port, Date.now()]), [rx.port, Date.now()]]));
    const forger = await app("127.0.0.50");
    for (let round = 0; round < 3; round += 1) {
      for (const port of forged) {
        forger.sock.send(msg(`/%${port}/*s`), b.port, "127.0.0.1");
      }
      await sleep(20);
    }
    await sleep(50);
    rx.got.length = 0;
    b.handleConsolePush("/ch/1/fdr", [{ type: "f", value: 0.5 }]);
    await sleep(100);
    expect(rx.got, String(b.getStats().lastError)).to.include("/ch/1/fdr");
    const held = b.getClients().filter((c) => c.address === "127.0.0.50");
    expect(held.map((c) => c.port)).to.include(rx.port);
    expect(held).to.have.length(2);
  });

  it("per-address cap: one-shot senders from one address (a fresh socket per message) all get through", async () => {
    const writes = consoleSock.got.length;
    for (let i = 0; i < 20; i += 1) {
      const once = await app("127.0.0.7");
      once.sock.send(msg("/ch/1/mute", [{ type: "i", value: i % 2 }]), bridge.port, "127.0.0.1");
      await sleep(20);
    }
    await sleep(100);
    expect(consoleSock.got.length - writes).to.equal(20);
    expect(bridge.getClients().filter((c) => c.address === "127.0.0.7").length).to.be.at.most(8);
  });

  it("per-address cap: forged subscribers from an app's address never lock the app out", async () => {
    const forged: Awaited<ReturnType<typeof app>>[] = [];
    for (let i = 0; i < 8; i += 1) {
      forged.push(await app("127.0.0.9"));
    }
    // Each of the 8 slots held by a forged subscriber past its first datagrams, renewed all along.
    for (let round = 0; round < 3; round += 1) {
      for (const f of forged) {
        f.sock.send(msg("/*s"), bridge.port, "127.0.0.1");
      }
    }
    await sleep(30);
    expect(bridge.getClients().filter((c) => c.address === "127.0.0.9").map((c) => c.messages)).to.deep.equal([3, 3, 3, 3, 3, 3, 3, 3]);
    const keep = setInterval(() => {
      for (const f of forged) {
        f.sock.send(msg("/*s"), bridge.port, "127.0.0.1");
      }
    }, 30);
    try {
      await sleep(80);
      let served = 0;
      for (let i = 0; i < 5; i += 1) {
        const restart = await app("127.0.0.9");
        restart.sock.send(msg("/ch/1/fdr"), bridge.port, "127.0.0.1");
        await sleep(60);
        if (restart.got.includes("/ch/1/fdr")) {
          served += 1;
        }
      }
      expect(served, String(bridge.getStats().lastError)).to.equal(5);
    } finally {
      clearInterval(keep);
    }
  });

  it("per-address cap: forged datagrams never push out an app in use (subscribed, answered, active)", async () => {
    const live = await app("127.0.0.60");
    await inUse(bridge, live.sock);
    const others: Awaited<ReturnType<typeof app>>[] = [];
    for (let i = 0; i < 7; i += 1) {
      const other = await app("127.0.0.60");
      await inUse(bridge, other.sock);
      others.push(other);
    }
    for (let i = 0; i < 12; i += 1) {
      (await app("127.0.0.60")).sock.send(msg("/*s"), bridge.port, "127.0.0.1");
    }
    await sleep(100);
    live.got.length = 0;
    bridge.handleConsolePush("/ch/1/fdr", [{ type: "f", value: 0.5 }]);
    await sleep(100);
    expect(live.got).to.include("/ch/1/fdr");
    const held = bridge.getClients().filter((c) => c.address === "127.0.0.60");
    expect(held.map((c) => c.port).sort()).to.deep.equal([live.port, ...others.map((o) => o.port)].sort());
    expect(bridge.getStats().lastError).to.match(/127\.0\.0\.60: 8 clients from this address, every one subscribed and answered/);
  });

  it("per-address cap: an app in use goes once it has been silent for clientIdleMs; a profiled address lets its own go", async () => {
    let b = await start({ maxClientsPerAddress: 2, clientIdleMs: 150 });
    const pair = [await app("127.0.0.60"), await app("127.0.0.60")];
    for (const a of pair) {
      await inUse(b, a.sock);
    }
    const early = await app("127.0.0.60");
    early.sock.send(msg("/ch/1/fdr"), b.port, "127.0.0.1");
    await sleep(50);
    expect(early.got).to.deep.equal([]);
    await sleep(150);
    // Both silent past clientIdleMs: the least recently seen goes.
    const late = await app("127.0.0.60");
    late.sock.send(msg("/ch/1/fdr"), b.port, "127.0.0.1");
    await sleep(60);
    expect(late.got).to.deep.equal(["/ch/1/fdr"]);
    expect(b.getClients().map((c) => c.port).sort()).to.deep.equal([late.port, pair[1]?.port].sort());

    // A profiled address: its apps in use are protected from datagrams forged from its IP too ...
    b = await start({ maxClientsPerAddress: 2, clientIdleMs: 10_000, isKnown: (c) => c.address === "127.0.0.61" });
    const own = [await app("127.0.0.61"), await app("127.0.0.61")];
    for (const a of own) {
      await inUse(b, a.sock);
    }
    const third = await app("127.0.0.61");
    third.sock.send(msg("/ch/1/fdr"), b.port, "127.0.0.1");
    await sleep(60);
    expect(third.got).to.deep.equal([]);
    expect(b.getStats().lastError).to.match(/127\.0\.0\.61: 2 clients from this address, every one subscribed and answered/);
    // ... but a reply port it was served on lately (the app restarted) takes the least recently seen one's place.
    const rx = await app("127.0.0.61");
    const used = (b as unknown as { replyPortsUsed: { set(address: string, ports: Map<number, number>): void } }).replyPortsUsed;
    used.set("127.0.0.61", new Map([[rx.port, Date.now()]]));
    third.sock.send(msg(`/%${rx.port}/ch/1/fdr`), b.port, "127.0.0.1");
    await sleep(60);
    expect(rx.got).to.deep.equal(["/ch/1/fdr"]);
    expect(b.getClients().filter((c) => c.address === "127.0.0.61").map((c) => c.port).sort()).to.deep.equal([own[1]?.port, rx.port].sort());
    expect(b.getStats().lastError).to.match(/127\.0\.0\.61:\d+ \(in use\) let go for 127\.0\.0\.61:\d+/);
  });

  it("per-address cap: an unprofiled address's apps in use stay, whatever reply port (remembered or not) a newcomer names", async () => {
    const b = await start({ maxClientsPerAddress: 2, clientIdleMs: 10_000 });
    const pair = [await app("127.0.0.64"), await app("127.0.0.64")];
    for (const a of pair) {
      await inUse(b, a.sock);
    }
    const rx = await app("127.0.0.64");
    const used = (b as unknown as { replyPortsUsed: { set(address: string, ports: Map<number, number>): void } }).replyPortsUsed;
    used.set("127.0.0.64", new Map([[rx.port, Date.now()]]));
    pair[0]?.sock.send(msg(`/%${rx.port}/ch/1/fdr`), b.port, "127.0.0.1");
    await sleep(60);
    expect(rx.got).to.deep.equal([]);
    expect(b.getClients().map((c) => c.port).sort()).to.deep.equal(pair.map((a) => a.port).sort());
    expect(b.getStats().lastError).to.match(/127\.0\.0\.64: 2 clients from this address, every one subscribed and answered/);
  });

  it("a full house: a profiled address's app restarting on a remembered reply port makes room from its own, even in use", async () => {
    const b = await start({ maxClients: 4, clientIdleMs: 10_000, isKnown: (c) => c.address === "127.0.0.100" });
    const own = [await app("127.0.0.100"), await app("127.0.0.100")];
    for (const a of own) {
      await inUse(b, a.sock);
    }
    const others = [await app("127.0.0.2"), await app("127.0.0.3")];
    for (const a of others) {
      await inUse(b, a.sock);
    }
    expect(b.getClients()).to.have.length(4);
    // Not remembered: its apps in use stay, and so do the unknown ones (no more crowded than it).
    const forged = await app("127.0.0.100");
    forged.sock.send(msg("/ch/1/fdr"), b.port, "127.0.0.1");
    await sleep(40);
    expect(forged.got).to.deep.equal([]);
    const rx = await app("127.0.0.100");
    const used = (b as unknown as { replyPortsUsed: { set(address: string, ports: Map<number, number>): void } }).replyPortsUsed;
    used.set("127.0.0.100", new Map([[rx.port, Date.now()]]));
    own[1]?.sock.send(msg(`/%${rx.port}/ch/1/fdr`), b.port, "127.0.0.1");
    await sleep(60);
    expect(rx.got).to.deep.equal(["/ch/1/fdr"]);
    expect(b.getClients().map((c) => c.port).sort()).to.deep.equal([own[1]?.port, rx.port, ...others.map((a) => a.port)].sort());
  });

  it("per-address cap: forged datagrams from a profiled IP never push out its app in use; one not in use goes, and says so", async () => {
    const b = await start({ maxClientsPerAddress: 2, isKnown: (c) => c.address === "127.0.0.62" });
    const live = await app("127.0.0.62");
    await inUse(b, live.sock);
    const idle = await app("127.0.0.62");
    idle.sock.send(msg("/*s"), b.port, "127.0.0.1");
    await sleep(30);
    for (let i = 0; i < 4; i += 1) {
      const forged = await app("127.0.0.62");
      forged.sock.send(msg("/*s"), b.port, "127.0.0.1");
      await sleep(20);
    }
    expect(b.getClients().filter((c) => c.address === "127.0.0.62").map((c) => c.port)).to.include(live.port);
    expect(b.getStats().lastError).to.match(/127\.0\.0\.62:\d+ let go for 127\.0\.0\.62:\d+/);
    live.got.length = 0;
    b.handleConsolePush("/ch/1/fdr", [{ type: "f", value: 0.5 }]);
    await sleep(60);
    expect(live.got).to.include("/ch/1/fdr");
  });

  it("a full house: datagrams forged from a profiled IP make room from that IP, never from unknown apps in use", async () => {
    const b = await start({ maxClients: 9, maxClientsPerAddress: 16, isKnown: (c) => c.address === "127.0.0.70" });
    const others = [];
    for (let i = 0; i < 8; i += 1) {
      others.push(await app(`127.0.0.${80 + i}`));
    }
    for (const o of others) {
      await inUse(b, o.sock);
    }
    const live = await app("127.0.0.70");
    await inUse(b, live.sock);
    expect(b.getClients()).to.have.length(9);
    for (let i = 0; i < 8; i += 1) {
      const forged = await app("127.0.0.70");
      forged.sock.send(msg("/ch/1/fdr"), b.port, "127.0.0.1");
      await sleep(15);
    }
    const addresses = b.getClients().map((c) => c.address);
    expect(addresses.filter((a) => a !== "127.0.0.70")).to.have.length(8);
    expect(b.getClients().map((c) => c.port)).to.include(live.port);
  });

  it("a full house: a profiled newcomer's first client gets in at a tie; its next ones make room from its own", async () => {
    const b = await start({ maxClients: 6, isKnown: (c) => c.address === "127.0.0.100" });
    for (let i = 0; i < 6; i += 1) {
      const c = await app(`127.0.0.${2 + i}`);
      c.sock.send(msg("/*s"), b.port, "127.0.0.1");
      await sleep(5);
    }
    await sleep(30);
    const unknownHeld = () => b.getClients().filter((c) => c.address !== "127.0.0.100").length;
    const first = await app("127.0.0.100");
    first.sock.send(msg("/ch/1/fdr"), b.port, "127.0.0.1");
    await sleep(40);
    expect(unknownHeld()).to.equal(5);
    for (let i = 0; i < 4; i += 1) {
      const more = await app("127.0.0.100");
      more.sock.send(msg("/ch/1/fdr"), b.port, "127.0.0.1");
      await sleep(30);
    }
    expect(unknownHeld()).to.equal(5);
    expect(b.getClients().filter((c) => c.address === "127.0.0.100")).to.have.length(1);
  });

  describe("a full house: a newcomer not known yet is identified before it is decided on", () => {
    /** `b` holding its `maxClients` slots, one forged client per address. */
    async function fill(b: WingBridgeOsc, n: number): Promise<void> {
      for (let i = 0; i < n; i += 1) {
        (await app(`127.0.0.${2 + i}`)).sock.send(msg("/*s"), b.port, "127.0.0.1");
      }
      await sleep(40);
      expect(b.getClients()).to.have.length(n);
    }
    /** What the console was sent: each datagram's address and first argument. */
    function consoleGot(): string[] {
      const got: string[] = [];
      consoleSock.sock.on("message", (b) => {
        const m = osc.readMessage(b, { metadata: true });
        const first = (Array.isArray(m.args) ? m.args[0] : m.args) as { value?: unknown } | undefined;
        got.push(`${m.address} ${String(first?.value)}`);
      });
      return got;
    }

    it("held while identified, then handled again once, in order: the first and the latest 2, admitted when it turned out known", async () => {
      let known = false;
      let done = (): void => {};
      const calls: string[] = [];
      const b = await start({
        maxClients: 4,
        isKnown: (c) => known && c.address === "127.0.0.100",
        identify: (c) => {
          calls.push(c.address);
          return new Promise<void>((resolve) => (done = resolve));
        },
      });
      // One crowded address, so both of the device's apps may stay once it is known.
      for (let i = 0; i < 4; i += 1) {
        (await app("127.0.0.2")).sock.send(msg("/*s"), b.port, "127.0.0.1");
      }
      await sleep(40);
      expect(b.getClients()).to.have.length(4);
      const got = consoleGot();
      const newcomer = await app("127.0.0.100");
      // An app's start: a subscription, then writes; and a second app on the same device.
      newcomer.sock.send(msg("/*s"), b.port, "127.0.0.1");
      await sleep(10);
      for (const value of [1, 2, 3]) {
        newcomer.sock.send(msg("/ch/1/fdr", [{ type: "f", value }]), b.port, "127.0.0.1");
        await sleep(10);
      }
      const other = await app("127.0.0.100");
      other.sock.send(msg("/ch/2/fdr", [{ type: "f", value: 9 }]), b.port, "127.0.0.1");
      await sleep(20);
      expect(calls).to.deep.equal(["127.0.0.100"]);
      expect(b.getStats().lastError).to.match(/identifying 127\.0\.0\.100 before deciding/);
      expect(got).to.deep.equal([]);
      known = true;
      done();
      await sleep(60);
      // Its subscription kept (the first), the 2 latest after it, in order; 2 in between dropped.
      expect(got).to.deep.equal(["/ch/1/fdr 3", "/ch/2/fdr 9"]);
      const clients = b.getClients().filter((c) => c.address === "127.0.0.100");
      expect(clients.map((c) => c.port).sort()).to.deep.equal([newcomer.port, other.port].sort());
      expect(clients.find((c) => c.port === newcomer.port)?.subscription).to.equal("/*s");
      expect(b.getStats().messagesIn).to.equal(4 + 5);
      expect(b.getStats().dropped).to.equal(2);
    });

    it("a held write is dropped, not replayed, once a newer one from that client was served; its held subscription is kept", async () => {
      let done = (): void => {};
      const b = await start({ maxClients: 4, isKnown: () => false, identify: () => new Promise<void>((resolve) => (done = resolve)) });
      await fill(b, 4);
      const got = consoleGot();
      const newcomer = await app("127.0.0.100");
      newcomer.sock.send(msg("/*s"), b.port, "127.0.0.1");
      await sleep(10);
      newcomer.sock.send(msg("/ch/1/fdr", [{ type: "f", value: -10 }]), b.port, "127.0.0.1");
      await sleep(20);
      // A slot frees meanwhile: its next datagram is served at once.
      const internals = b as unknown as { clients: Map<string, unknown>; dropClient(entry: [string, unknown]): void };
      const [key, client] = [...internals.clients.entries()][0] as [string, unknown];
      internals.dropClient([key, client]);
      newcomer.sock.send(msg("/ch/1/fdr", [{ type: "f", value: -5 }]), b.port, "127.0.0.1");
      await sleep(20);
      done();
      await sleep(40);
      expect(got).to.deep.equal(["/ch/1/fdr -5"]);
      expect(b.getStats().dropped).to.equal(1);
      expect(b.getClients().find((c) => c.port === newcomer.port)?.subscription).to.equal("/*s");
    });

    it("a hold released at its timeout is never replayed by its late answer, nor does that answer take a later hold's datagrams", async function () {
      this.timeout(20_000);
      let known = false;
      let answer = (): void => {};
      // The same lookup still running when the address is held again: both holds wait on it.
      const lookup = new Promise<void>((resolve) => (answer = resolve));
      const b = await start({ maxClients: 4, isKnown: (c) => known && c.address === "127.0.0.100", identify: () => lookup });
      await fill(b, 4);
      const got = consoleGot();
      const newcomer = await app("127.0.0.100");
      newcomer.sock.send(msg("/ch/1/fdr", [{ type: "f", value: -10 }]), b.port, "127.0.0.1");
      await sleep(HOLD_TIMEOUT_MS + 100);
      expect(b.getStats().dropped).to.equal(1);
      newcomer.sock.send(msg("/ch/1/fdr", [{ type: "f", value: -5 }]), b.port, "127.0.0.1");
      await sleep(50);
      known = true;
      answer();
      await sleep(50);
      expect(got).to.deep.equal(["/ch/1/fdr -5"]);
      // The second hold's own timer was cleared when it was replayed.
      await sleep(HOLD_TIMEOUT_MS + 100);
      expect(b.getStats().dropped).to.equal(1);
    });

    it("waits for identifying as long as two table reads one after the other may take before each is given up (5 s)", async function () {
      this.timeout(20_000);
      let known = false;
      const b = await start({
        maxClients: 4,
        isKnown: (c) => known && c.address === "127.0.0.100",
        identify: () =>
          new Promise<void>((resolve) =>
            setTimeout(() => {
              known = true;
              resolve();
            }, 2 * TABLE_READ_TIMEOUT_MS),
          ),
      });
      expect(HOLD_TIMEOUT_MS).to.be.above(2 * TABLE_READ_TIMEOUT_MS + TABLE_READ_INTERVAL_MS / 2);
      for (let i = 0; i < 4; i += 1) {
        (await app("127.0.0.2")).sock.send(msg("/*s"), b.port, "127.0.0.1");
      }
      await sleep(40);
      const got = consoleGot();
      const newcomer = await app("127.0.0.100");
      newcomer.sock.send(msg("/ch/1/fdr", [{ type: "f", value: 7 }]), b.port, "127.0.0.1");
      // However late the timers fire on a loaded machine: replayed once identified, never dropped first.
      await sleep(2 * TABLE_READ_TIMEOUT_MS);
      for (let waited = 0; got.length === 0 && waited < 3000; waited += 50) {
        await sleep(50);
      }
      expect(b.getStats().dropped).to.equal(0);
      expect(got).to.deep.equal(["/ch/1/fdr 7"]);
    });

    it("released after 5.3 s should identifying it never end: counted dropped, the address free to be held again", async function () {
      this.timeout(20_000);
      const calls: string[] = [];
      const b = await start({
        maxClients: 4,
        identify: (c) => {
          calls.push(c.address);
          return new Promise<void>(() => undefined);
        },
      });
      await fill(b, 4);
      const newcomer = await app("127.0.0.100");
      newcomer.sock.send(msg("/ch/1/fdr"), b.port, "127.0.0.1");
      newcomer.sock.send(msg("/ch/1/mute"), b.port, "127.0.0.1");
      await sleep(HOLD_TIMEOUT_MS - 200);
      expect(b.getStats().dropped).to.equal(0);
      await sleep(400);
      expect(b.getStats().dropped).to.equal(2);
      expect(b.getStats().lastError).to.include(`127.0.0.100 not identified within ${HOLD_TIMEOUT_MS / 1000} s`);
      newcomer.sock.send(msg("/ch/1/fdr"), b.port, "127.0.0.1");
      await sleep(30);
      expect(calls).to.deep.equal(["127.0.0.100", "127.0.0.100"]);
    });

    it("a hold's timeout ends once identified: a later hold of the address gets its own 5.3 s", async function () {
      this.timeout(20_000);
      let identifications = 0;
      const b = await start({
        maxClients: 4,
        identify: () => {
          identifications += 1;
          // The first settles at once (still not known: dropped at the cap), the next never.
          return identifications === 1 ? Promise.resolve() : new Promise<void>(() => undefined);
        },
      });
      await fill(b, 4);
      const newcomer = await app("127.0.0.100");
      newcomer.sock.send(msg("/ch/1/fdr"), b.port, "127.0.0.1");
      await sleep(1000);
      expect(b.getStats().dropped).to.equal(1);
      newcomer.sock.send(msg("/ch/1/mute"), b.port, "127.0.0.1");
      await sleep(HOLD_TIMEOUT_MS - 700);
      // 300 ms past the first hold's timeout, 700 ms short of the second's: still held.
      expect(identifications).to.equal(2);
      expect(b.getStats().dropped).to.equal(1);
      await sleep(1000);
      expect(b.getStats().dropped).to.equal(2);
    });

    it("a /%port/ newcomer held is charged its reply port once, when admitted", async () => {
      let known = false;
      let done = (): void => {};
      const b = await start({ maxClients: 4, isKnown: (c) => known && c.address === "127.0.0.100", identify: () => new Promise<void>((resolve) => (done = resolve)) });
      await fill(b, 4);
      const newcomer = await app("127.0.0.100");
      const rx = await app("127.0.0.100");
      newcomer.sock.send(msg(`/%${rx.port}/ch/1/fdr`), b.port, "127.0.0.1");
      await sleep(20);
      const openings = (b as unknown as { replyPortOpenings: Map<string, number[]> }).replyPortOpenings;
      expect(openings.get("127.0.0.100") ?? []).to.have.length(0);
      known = true;
      done();
      await sleep(40);
      expect(rx.got).to.deep.equal(["/ch/1/fdr"]);
      expect(openings.get("127.0.0.100")).to.have.length(1);
    });

    it("tried again once only: still not known, it is ignored (and counted dropped once)", async () => {
      const calls: string[] = [];
      const b = await start({
        maxClients: 4,
        identify: (c) => {
          calls.push(c.address);
          // Settled at once; past a few calls, nothing to wait for: an endless retry fails here, not hangs.
          return calls.length > 5 ? null : Promise.resolve();
        },
      });
      await fill(b, 4);
      const stranger = await app("127.0.0.100");
      stranger.sock.send(msg("/ch/1/fdr"), b.port, "127.0.0.1");
      await sleep(40);
      expect(calls).to.deep.equal(["127.0.0.100"]);
      expect(b.getClients().map((c) => c.address)).to.not.include("127.0.0.100");
      expect(b.getStats().lastError).to.match(/ignoring 127\.0\.0\.100/);
      expect(b.getStats().messagesIn).to.equal(4 + 1);
      expect(b.getStats().dropped).to.equal(1);
    });

    it("nothing to wait for (identify says null): ignored at once", async () => {
      const b = await start({ maxClients: 4, identify: () => null });
      await fill(b, 4);
      const stranger = await app("127.0.0.100");
      stranger.sock.send(msg("/ch/1/fdr"), b.port, "127.0.0.1");
      await sleep(30);
      expect(b.getStats().lastError).to.match(/ignoring 127\.0\.0\.100/);
      expect(b.getStats().dropped).to.equal(1);
    });

    for (const [what, fail] of [
      ["throws", (): Promise<void> => {
        throw new Error("arp");
      }],
      ["fails", (): Promise<void> => Promise.reject(new Error("arp"))],
    ] as const) {
      it(`identifying it ${what}: tried again (or at once) as not known, ignored`, async () => {
        let calls = 0;
        // Past a few calls, nothing to wait for: an endless retry fails here, not hangs.
        const b = await start({ maxClients: 4, identify: () => (++calls > 5 ? null : fail()) });
        await fill(b, 4);
        const stranger = await app("127.0.0.100");
        stranger.sock.send(msg("/ch/1/fdr"), b.port, "127.0.0.1");
        await sleep(30);
        expect(b.getStats().lastError).to.match(/ignoring 127\.0\.0\.100/);
        expect(b.getStats().dropped).to.equal(1);
        expect(calls).to.equal(1);
      });
    }

    it("at most 16 addresses held at once, the others identified unheld; none handled after close", async () => {
      const calls: string[] = [];
      const pending: (() => void)[] = [];
      const b = await start({
        maxClients: 4,
        isKnown: () => true,
        identify: (c) => {
          calls.push(c.address);
          return new Promise<void>((resolve) => pending.push(resolve));
        },
      });
      // Every client known (isKnown) once in: fill first, then let the newcomers be unknown.
      await fill(b, 4);
      (b as unknown as { opts: { isKnown: (c: { address: string }) => boolean } }).opts.isKnown = () => false;
      for (let i = 0; i < 20; i += 1) {
        (await app(`127.0.1.${i + 1}`)).sock.send(msg("/ch/1/fdr"), b.port, "127.0.0.1");
      }
      await sleep(60);
      // 16 held; the 4 others not held, but identified all the same (their next datagram is decided knowing them).
      expect(calls).to.have.length(20);
      expect((b as unknown as { awaitingIdentity: Map<string, unknown> }).awaitingIdentity.size).to.equal(16);
      expect(b.getStats().dropped).to.equal(4);
      await b.close();
      open.delete(b);
      for (const resolve of pending) {
        resolve();
      }
      await sleep(30);
      expect(b.getClients()).to.deep.equal([]);
    });
  });

  it("per-address cap: an app polling without a subscription, or whose subscription lapsed, is not in use", async () => {
    const b = await start({ maxClientsPerAddress: 1, subscriptionTimeoutMs: 100 });
    const poller = await app("127.0.0.62");
    for (let i = 0; i < 3; i += 1) {
      poller.sock.send(msg("/ch/1/fdr"), b.port, "127.0.0.1");
    }
    await sleep(40);
    const next = await app("127.0.0.62");
    await inUse(b, next.sock);
    expect(b.getClients().map((c) => c.port)).to.deep.equal([next.port]);
    // Still reading, but its subscription not renewed: a newcomer from its address may take its place.
    for (let i = 0; i < 4; i += 1) {
      next.sock.send(msg("/ch/1/fdr"), b.port, "127.0.0.1");
      await sleep(30);
    }
    const last = await app("127.0.0.62");
    last.sock.send(msg("/ch/1/fdr"), b.port, "127.0.0.1");
    await sleep(40);
    expect(last.got).to.deep.equal(["/ch/1/fdr"]);
    // Subscribed and answered, but after two datagrams only (as a forger can be): not in use yet.
    const brief = await app("127.0.0.63");
    brief.sock.send(msg("/*s"), b.port, "127.0.0.1");
    brief.sock.send(msg("/ch/1/fdr"), b.port, "127.0.0.1");
    await sleep(40);
    const after = await app("127.0.0.63");
    after.sock.send(msg("/ch/1/fdr"), b.port, "127.0.0.1");
    await sleep(40);
    expect(after.got).to.deep.equal(["/ch/1/fdr"]);
  });

  it("a full house: a forged datagram from the address of an app in use never takes its place", async () => {
    const b = await start({ maxClients: 4 });
    const live = await app("127.0.0.200");
    await inUse(b, live.sock);
    for (const host of [2, 3, 4]) {
      (await app(`127.0.0.${host}`)).sock.send(msg("/x"), b.port, "127.0.0.1");
    }
    await sleep(50);
    const forged = await app("127.0.0.200");
    forged.sock.send(msg("/*"), b.port, "127.0.0.1");
    await sleep(50);
    live.got.length = 0;
    b.handleConsolePush("/ch/1/fdr", [{ type: "f", value: 0.5 }]);
    await sleep(100);
    expect(live.got).to.include("/ch/1/fdr");
    expect(b.getClients().map((c) => c.port)).to.include(live.port).and.not.include(forged.port);
    // An app of that address not in use (never subscribed) makes room for its own newcomer.
    const b2 = await start({ maxClients: 2 });
    const idle = await app("127.0.0.201");
    idle.sock.send(msg("/x"), b2.port, "127.0.0.1");
    (await app("127.0.0.2")).sock.send(msg("/x"), b2.port, "127.0.0.1");
    await sleep(50);
    const next = await app("127.0.0.201");
    next.sock.send(msg("/ch/1/fdr"), b2.port, "127.0.0.1");
    await sleep(60);
    expect(next.got).to.deep.equal(["/ch/1/fdr"]);
    expect(b2.getClients().map((c) => c.port)).to.not.include(idle.port);
  });
});
