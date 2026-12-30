// BridgeIdentityDirectory on its own, behind a fake bridge, a clock of the test's and MAC lookups it
// answers by hand: how long an identity, a pin and a lost MAC last, who is looked up again and when,
// what a change tells the bridge. The whole bridge is in wing-bridge-identity.test.ts.

import { expect } from "chai";
import { BridgeIdentityDirectory, type ConnectedClient, type IdentityHost, type IdentityResolver } from "../../../src/plugins/wing/wing-bridge-directory.js";
import { BridgeProfileSchema, type BridgeProfile } from "../../../src/plugins/wing/wing-config.js";

const MAC = "aa:bb:cc:dd:ee:ff";
const OTHER_MAC = "aa:bb:cc:dd:ee:01";
const IP = "10.0.0.6";
const MINUTE = 60_000;

const profile = (id: string, match: BridgeProfile["match"]): BridgeProfile => BridgeProfileSchema.parse({ id, name: id, match, mode: "allow" });

/** An ARP table the test fills; `refusing`: the lookup caps are reached. */
class FakeResolver implements IdentityResolver {
  readonly table = new Map<string, string>();
  readonly asked: { ip: string; reserved: boolean }[] = [];
  refusing = false;
  held: string[] = [];
  readonly stats = { lookups: 0, found: 0 };
  private readonly last = new Map<string, Promise<string | null>>();

  tryLookup(ip: string, reserved = false): Promise<string | null> | null {
    this.asked.push({ ip, reserved });
    if (this.refusing) {
      return null;
    }
    const mac = this.table.get(ip) ?? null;
    this.stats.lookups += 1;
    this.stats.found += mac === null ? 0 : 1;
    const answer = Promise.resolve(mac);
    this.last.set(ip, answer);
    return answer;
  }
  tryHeldLookup(ip: string): Promise<string | null> | null {
    this.held.push(ip);
    return Promise.resolve(this.table.get(ip) ?? null);
  }
  running(ip: string): Promise<string | null> | null {
    return this.last.get(ip) ?? null;
  }
  lastFound(): string | null {
    return null;
  }
}

class FakeHost implements IdentityHost {
  list: BridgeProfile[] = [];
  clients: ConnectedClient[] = [];
  readonly changed: string[] = [];
  profiles(): readonly BridgeProfile[] {
    return this.list;
  }
  connected(): ConnectedClient[] {
    return this.clients;
  }
  identityChanged(address: string): void {
    this.changed.push(address);
  }
}

describe("BridgeIdentityDirectory", () => {
  let now: number;
  let host: FakeHost;
  let arp: FakeResolver;
  let directory: BridgeIdentityDirectory;
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  const client = { address: IP };

  beforeEach(() => {
    now = 1000;
    host = new FakeHost();
    arp = new FakeResolver();
    directory = new BridgeIdentityDirectory(host, () => now, arp);
  });
  afterEach(() => directory.stopRecheck());

  it("no profile keyed on MAC: answered at once with no MAC, the lookup's answer kept, the bridge told", async () => {
    arp.table.set(IP, MAC);
    expect(directory.needsMac()).to.equal(false);
    expect(directory.identify(client)).to.deep.equal({ ip: IP, mac: null, model: null });
    await settle();
    expect(directory.identify(client)).to.deep.equal({ ip: IP, mac: MAC, model: null });
    expect(host.changed).to.deep.equal([IP]);
    expect(arp.asked, "asked once").to.have.length(1);
  });

  it("a profile keyed on MAC: being identified until ARP answers, and held from when it was first seen", async () => {
    host.list = [profile("foh", { mac: MAC })];
    arp.table.set(IP, MAC);
    expect(directory.heldFor(client), "never seen").to.equal(0);
    expect(directory.identify(client)).to.equal(null);
    now += 300;
    expect(directory.heldFor(client)).to.equal(300);
    await settle();
    expect(directory.identify(client)?.mac).to.equal(MAC);
    expect(directory.isKnown(client)).to.equal(true);
  });

  it("refused by the lookup caps: held from the first time all the same, asked again at the next one", async () => {
    host.list = [profile("foh", { mac: MAC })];
    arp.table.set(IP, MAC);
    arp.refusing = true;
    expect(directory.identify(client)).to.equal(null);
    now += 10;
    arp.refusing = false;
    expect(directory.identify(client)).to.equal(null);
    expect(directory.heldFor(client)).to.equal(10);
    expect(arp.asked).to.have.length(2);
    await settle();
    expect(directory.identify(client)?.mac).to.equal(MAC);
  });

  it("looked up again every minute once its MAC is known, every second while a profile needs one ARP does not find", async () => {
    host.list = [profile("foh", { mac: MAC })];
    directory.identify(client);
    await settle();
    now += 1000;
    directory.identify(client);
    expect(arp.asked, "a second on, not past it").to.have.length(1);
    now += 1;
    arp.table.set(IP, MAC);
    expect(directory.identify(client), "ARP answered none").to.deep.equal({ ip: IP, mac: null, model: null });
    await settle();
    expect(arp.asked).to.have.length(2);
    now += MINUTE;
    directory.identify(client);
    expect(arp.asked, "a minute on, not past it").to.have.length(2);
    now += 1;
    directory.identify(client);
    expect(arp.asked).to.have.length(3);
  });

  it("a MAC ARP no longer finds is kept 5 minutes, then the client is identified again and the loss said", async () => {
    host.list = [profile("foh", { mac: MAC.toUpperCase() })];
    arp.table.set(IP, MAC);
    directory.identify(client);
    await settle();
    arp.table.clear();
    now += 5 * MINUTE;
    expect(directory.identify(client)?.mac, "kept").to.equal(MAC);
    await settle();
    now += 1;
    expect(directory.isKnown(client), "aged").to.equal(false);
    expect(directory.identify(client), "identified again").to.equal(null);
    expect(directory.heldFor(client), "held from now").to.equal(0);
    // Due at once: its entry starts over.
    await settle();
    expect(directory.identify(client)).to.deep.equal({ ip: IP, mac: null, model: null });
    expect(directory.warnings()).to.have.length(1);
    expect(directory.warnings()[0]).to.match(/^profile "foh"'s MAC aa:bb:cc:dd:ee:ff is no longer in this server's ARP table at 10\.0\.0\.6 /);
    // Found again: said no more.
    arp.table.set(IP, MAC);
    now += 1001;
    directory.identify(client);
    await settle();
    expect(directory.warnings()).to.deep.equal([]);
  });

  it("another MAC found at the IP unpins the first one there, whatever the user agent", async () => {
    host.list = [profile("foh", { mac: MAC })];
    arp.table.set(IP, MAC);
    directory.identify(client);
    await settle();
    expect(directory.isKnown({ address: IP, userAgent: "another app" }), "pinned to the IP").to.equal(true);
    arp.table.set(IP, OTHER_MAC);
    directory.identify({ address: IP, userAgent: "another app" });
    await settle();
    expect(directory.isKnown({ address: IP, userAgent: "a third" })).to.equal(false);
  });

  it("a MAC no profile names any more is forgotten when the profiles change", async () => {
    host.list = [profile("foh", { mac: MAC })];
    arp.table.set(IP, MAC);
    directory.identify(client);
    await settle();
    const other = { address: IP, userAgent: "another app" };
    host.list = [profile("mon", { mac: OTHER_MAC })];
    directory.profilesChanged();
    host.list = [profile("foh", { mac: MAC })];
    directory.profilesChanged();
    expect(directory.isKnown(other)).to.equal(false);
    expect(directory.isKnown(client), "its own entry holds it still").to.equal(true);
  });

  it("a device known by its IP, never by its model alone; an IP named with a MAC needs that MAC", () => {
    const ua = "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X)";
    host.list = [profile("model", { model: "iPad" })];
    expect(directory.isKnown({ address: IP, userAgent: ua })).to.equal(false);
    host.list = [profile("both", { ip: IP, mac: MAC })];
    expect(directory.isKnown(client)).to.equal(false);
    host.list = [profile("ip", { ip: IP })];
    expect(directory.isKnown(client)).to.equal(true);
    expect(arp.asked, "nothing looked up").to.have.length(0);
  });

  it("the reserved lookups: for an IP a profile names, and a tablet holding a session", () => {
    host.list = [profile("ip", { ip: IP }), profile("mac", { mac: MAC })];
    directory.identify(client);
    directory.identify({ address: "10.0.0.7" });
    directory.identify({ address: "10.0.0.8" }, "reserved");
    expect(arp.asked.map((a) => a.reserved)).to.deep.equal([true, false, true]);
  });

  it("whenIdentified: nothing to wait for with no MAC to know, a lookup of its own for an IP named, a shared read otherwise", async () => {
    host.list = [profile("ip", { ip: IP })];
    expect(directory.whenIdentified(client)).to.equal(null);
    host.list = [profile("ip", { ip: IP }), profile("mac", { mac: MAC })];
    await directory.whenIdentified(client);
    expect(arp.asked).to.deep.equal([{ ip: IP, reserved: true }]);
    await directory.whenIdentified({ address: "10.0.0.7" });
    expect(arp.held).to.deep.equal(["10.0.0.7"]);
  });

  it("the recheck: runs only while on and needed, longest unanswered first, a tablet's in the reserve", async () => {
    const realSetInterval = globalThis.setInterval;
    let tick: (() => void) | null = null;
    let timers = 0;
    globalThis.setInterval = ((fn: () => void, ms: number) => {
      tick = fn;
      timers += 1;
      return realSetInterval(() => undefined, ms);
    }) as typeof setInterval;
    try {
      directory.updateRecheck(true);
      expect(timers, "no MAC needed").to.equal(0);
      host.list = [profile("foh", { mac: MAC })];
      directory.updateRecheck(false);
      expect(timers, "bridge off").to.equal(0);
      directory.updateRecheck(true);
      directory.updateRecheck(true);
      expect(timers, "one timer").to.equal(1);
    } finally {
      globalThis.setInterval = realSetInterval;
    }
    host.clients = [
      { address: "10.0.0.1", session: false },
      { address: "10.0.0.2", session: true },
    ];
    directory.identify({ address: "10.0.0.1" });
    await settle();
    arp.asked.length = 0;
    now += 1001;
    tick!();
    expect(arp.asked).to.deep.equal([
      { ip: "10.0.0.2", reserved: true },
      { ip: "10.0.0.1", reserved: false },
    ]);
  });

  it("warns once three lookups found nothing at all while a profile needs a MAC", async () => {
    host.list = [profile("foh", { mac: MAC })];
    for (const n of [1, 2]) {
      directory.identify({ address: `10.0.1.${n}` });
    }
    expect(directory.warnings()).to.deep.equal([]);
    directory.identify({ address: "10.0.1.3" });
    expect(directory.warnings().join()).to.match(/none of this server's 3 ARP lookups found one/);
    host.list = [];
    expect(directory.warnings(), "none needed").to.deep.equal([]);
    await settle();
  });
});
