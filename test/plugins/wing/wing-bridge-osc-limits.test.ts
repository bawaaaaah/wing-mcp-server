import { expect } from "chai";
import dgram from "node:dgram";
import osc from "osc";
import type { OscArgument } from "osc";
import { WingBridgeOsc, type WingBridgeOscOptions } from "../../../src/plugins/wing/wing-bridge-osc.js";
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

  beforeEach(async () => {
    consoleSock = await udp();
    // The console answers every read with the same address.
    consoleSock.sock.on("message", (b, r) => consoleSock.sock.send(b, r.port, r.address));
    bridge = await start();
  });

  afterEach(async () => {
    for (const b of open) await b.close();
    open.clear();
    for (const s of sockets.splice(0)) s.close();
    consoleSock.sock.close();
  });

  it("holds at most two /%port/ reply ports per address: 8 forged hosts x 8 ports cannot fill the 64 slots", async () => {
    for (let host = 2; host <= 9; host += 1) {
      const forger = await app(`127.0.0.${host}`);
      for (let p = 0; p < 8; p += 1) forger.sock.send(msg(`/%${40000 + p}/*s`), bridge.port, "127.0.0.1");
    }
    await sleep(150);
    const clients = bridge.getClients();
    for (let host = 2; host <= 9; host += 1) expect(clients.filter((c) => c.address === `127.0.0.${host}`).length).to.be.at.most(2);
    const legit = await app("127.0.0.100");
    legit.sock.send(msg("/ch/1/fdr"), bridge.port, "127.0.0.1");
    await sleep(150);
    expect(legit.got).to.deep.equal(["/ch/1/fdr"]);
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
    expect(b.getStats().lastError).to.match(/none of them may be let go/);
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
    expect(b.getStats().lastError).to.match(new RegExp(`127\\.0\\.0\\.3:${crowd[1]?.port}, the least recently seen, let go`));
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

  it("never lets a known device go for an unknown one when every slot is taken", async () => {
    const b = await start({ maxClients: 2, isKnown: (c) => c.address !== "127.0.0.100" });
    const known = [await app("127.0.0.2"), await app("127.0.0.3")];
    for (const c of known) c.sock.send(msg("/*s"), b.port, "127.0.0.1");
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
    for (let i = 0; i < 4; i += 1) forger.sock.send(msg(`/%${30000 + i}/x`), bridge.port, "127.0.0.1");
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
    for (const a of apps) a.sock.send(msg(`/%${a.port}/ch/1/fdr`), bridge.port, "127.0.0.1");
    await sleep(150);
    for (const a of apps) expect(a.got).to.deep.equal(["/ch/1/fdr"]);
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

  it("/%port/: only distinct new ports count against the window, not ports the address used again", async () => {
    const receivers = [await app(), await app(), await app()];
    const sender = await app();
    // Three ports, two held at a time: each comes back after the other two pushed it out.
    for (let round = 0; round < 3; round += 1) {
      for (const r of receivers) {
        sender.sock.send(msg(`/%${r.port}/ch/1/fdr`), bridge.port, "127.0.0.1");
        await sleep(20);
      }
    }
    await sleep(100);
    expect(bridge.getStats().dropped).to.equal(0);
    for (const r of receivers) expect(r.got).to.have.length(3);
  });

  it("/%port/: remembers the 8 reply ports per address used last", async () => {
    const b = await start({ replyPortsPerWindow: 100 });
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
    const victims = [await app(), await app(), await app(), await app(), await app(), await app()];
    const sender = await app();
    for (const v of victims) sender.sock.send(msg(`/%${v.port}/*s`), bridge.port, "127.0.0.1");
    await sleep(100);
    bridge.handleConsolePush("/ch/1/fdr", [{ type: "f", value: 0.5 }]);
    await sleep(100);
    // Two reply ports held at most, out of the four the window let it open.
    expect(victims.filter((v) => v.got.length > 0)).to.have.length(2);
    expect(bridge.getStats().dropped).to.equal(2);
    expect(bridge.getStats().lastError).to.match(/new \/%port\/ reply ports/);
  });
});
