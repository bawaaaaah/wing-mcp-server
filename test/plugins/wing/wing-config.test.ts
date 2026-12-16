import { expect } from "chai";
import dgram from "node:dgram";
import { WingOscClient } from "../../../src/plugins/wing/wing-osc-client.js";
import { parseStoredWingConfig, peerHostFormatProblem, WingConfigSchema, WingSyncConfigSchema, defaultWingConfigFromEnv, repairStoredSync, syncPeerHostClash } from "../../../src/plugins/wing/wing-config.js";

describe("two consoles on this machine", () => {
  const bind = (address: string, port = 0) =>
    new Promise<dgram.Socket>((resolve, reject) => {
      const socket = dgram.createSocket("udp4");
      socket.once("error", reject);
      socket.bind(port, address, () => resolve(socket));
    });

  it("127.0.0.1:p and 127.0.0.2:p can be two sockets, yet A and B there are refused as one machine (fail closed)", async function () {
    const a = await bind("127.0.0.1");
    try {
      const port = a.address().port;
      // Linux: two sockets coexist. macOS has no 127.0.0.2 unless aliased (sudo ifconfig lo0 alias 127.0.0.2).
      const b = await bind("127.0.0.2", port).catch(() => null);
      if (!b) {
        this.skip();
      }
      b.close();
      // But a simulator or relay bound to the wildcard answers on 127.0.0.2 as well as on 127.0.0.1:
      // with the same port, A and B are taken as one console.
      const config = { host: "127.0.0.1", oscPort: port, sync: { enabled: true, peerHost: "127.0.0.2", peerOscPort: port } };
      expect(WingConfigSchema.safeParse(config).success).to.equal(false);
      expect(WingConfigSchema.safeParse({ ...config, sync: { ...config.sync, peerHost: "localhost" } }).success, "the same socket").to.equal(false);
      expect(WingConfigSchema.safeParse({ ...config, sync: { ...config.sync, peerOscPort: port + 1 } }).success, "another port").to.equal(true);
    } finally {
      a.close();
    }
  });
});

describe("WingSyncConfigSchema", () => {
  it("trims peerHost, so every consumer sees the same address", () => {
    const sync = WingSyncConfigSchema.parse({ enabled: true, peerHost: "  10.0.0.2 \t" });
    expect(sync.peerHost).to.equal("10.0.0.2");
    expect(WingSyncConfigSchema.safeParse({ enabled: true, peerHost: "   " }).success).to.equal(false);
    expect(syncPeerHostClash(" 10.0.0.2 ", WingSyncConfigSchema.parse({ enabled: true, peerHost: " 10.0.0.2" }), 2223)).to.match(/must differ/);
  });

  it("refuses dangerous peerHost values and normalises the odd-but-real ones", () => {
    for (const ok of ["wing-b.local", "192.168.1.51", "b", "::1", "fe80::1", "My-Console2", "wing_b.lan", "-lead.lan", "a..b"]) {
      expect(WingSyncConfigSchema.safeParse({ peerHost: ok }).success, ok).to.equal(true);
    }
    expect(WingSyncConfigSchema.parse({ peerHost: "[fe80::1]" }).peerHost).to.equal("fe80::1");
    expect(WingSyncConfigSchema.parse({ peerHost: "10.0.0.2." }).peerHost).to.equal("10.0.0.2");
    expect(WingSyncConfigSchema.parse({ peerHost: "h\u00f4te.lan" }).peerHost).to.equal("xn--hte-kna.lan");
    const dangerous = ["http://10.0.0.2", "10.0.0.2:2223", "10.0.0.2/24", "a b", "host\nname", "u@host", "a?b", "a#b", "x".repeat(254), "a\u0000b", "a\\b", "a%20b", "a\u0085b", "a\u202eb", "a\ud800b"];
    for (const host of dangerous) {
      const result = WingSyncConfigSchema.safeParse({ peerHost: host });
      expect(result.success, JSON.stringify(host)).to.equal(false);
      if (!result.success) {
        expect(result.error.issues[0]?.message, JSON.stringify(host)).to.match(/peerHost/);
      }
    }
    expect(WingSyncConfigSchema.safeParse({ peerHost: "x".repeat(253) }).success).to.equal(true);
  });

  it("flags a malformed name as a format problem (refused when new, only warned about when stored)", () => {
    for (const bad of ["-lead.lan", "trail-.lan", "a..b", "x".repeat(64) + ".lan", "300.1.1.1", "0x7f.1", "1.2.3.0x4", "wing.12"]) {
      expect(peerHostFormatProblem(bad), bad).to.match(/not a valid hostname/);
    }
    expect(peerHostFormatProblem("fe80::1")).to.match(/IPv6.*IPv4 only/);
    expect(peerHostFormatProblem("::1")).to.match(/IPv6/);
    for (const good of ["wing_b.lan", "wing-b.local.", "10.0.0.2", "b", "0x7f.example", ""]) {
      expect(peerHostFormatProblem(good), good).to.equal(null);
    }
  });

  it("keeps a stored peerHost that is only malformed, with sync as stored (no repair, no issue)", () => {
    const loaded = parseStoredWingConfig({ host: "10.0.0.1", sync: { enabled: true, peerHost: "-b.lan", peerOscPort: 2223 } });
    expect(loaded?.syncIssue).to.equal(null);
    expect(loaded?.config.sync).to.include({ enabled: true, peerHost: "-b.lan" });
    const dangerous = parseStoredWingConfig({ host: "10.0.0.1", sync: { enabled: true, peerHost: "http://b/", peerOscPort: 2223 } });
    expect(dangerous?.syncIssue).to.be.a("string");
    expect(dangerous?.config.sync?.enabled).to.equal(false);
  });

  it("treats loopback aliases, case and a trailing dot as the same console, but only on the same port", () => {
    const on = (peerHost: string, peerOscPort = 2223) => WingSyncConfigSchema.parse({ enabled: true, peerHost, peerOscPort });
    for (const [host, peer] of [
      ["127.0.0.1", "localhost"], ["localhost", "127.0.0.1"], ["LocalHost", "127.0.0.1"], ["::1", "localhost"],
      ["Wing-A.local", "wing-a.LOCAL."], ["wing-a.local.", "WING-A.local"],
      ["127.0.0.1", "::ffff:127.0.0.1"], ["::ffff:127.0.0.1", "localhost"], ["[::1]", "localhost"], ["localhost", "0:0:0:0:0:0:0:1"],
      ["0.0.0.0", "localhost"], ["localhost.localdomain", "127.0.0.1"], ["10.0.0.5", "::ffff:10.0.0.5"], ["::ffff:10.0.0.5", "10.0.0.5"],
      ["fe80::1", "FE80:0:0:0:0:0:0:1"],
    ] as const) {
      expect(syncPeerHostClash(host, on(peer), 2223), `${host} vs ${peer}`).to.match(/must differ/);
    }
    // All of 127/8, localhost, ::1 and the unspecified addresses are one machine, so one console on
    // the same port (fail closed: a simulator bound to the wildcard answers on 127.0.0.2 too).
    for (const [host, peer] of [
      ["::", "127.0.0.1"], ["0.0.0.0", "::1"], ["0.0.0.0", "localhost"], ["127.5.6.7", "127.5.6.7"],
      ["127.0.0.1", "127.0.0.2"], ["127.5.6.7", "localhost"], ["127.1", "127.255.255.254"], ["0.0.0.0", "127.0.0.2"], ["::", "127.9.9.9"],
    ] as const) {
      expect(syncPeerHostClash(host, on(peer), 2223), `${host} vs ${peer}`).to.match(/must differ/);
    }
    // Another port is another console, on any of them.
    expect(syncPeerHostClash("127.0.0.1", on("127.0.0.2", 2224), 2223)).to.equal(null);
    // Not this machine: past a byte's range, 127.0.0.256 is no loopback address.
    expect(syncPeerHostClash("127.0.0.1", on("127.0.0.256"), 2223)).to.equal(null);
    expect(syncPeerHostClash("128.0.0.1", on("127.0.0.1"), 2223)).to.equal(null);
    expect(syncPeerHostClash("::1", on("::2"), 2223)).to.equal(null);
    expect(syncPeerHostClash("[::1]", on("[::2]"), 2223)).to.equal(null);
    expect(syncPeerHostClash("10.0.0.1", on("10.0.0.2"), 2223)).to.equal(null);
    // Two simulators on one machine: same host, different OSC ports.
    expect(syncPeerHostClash("127.0.0.1", on("localhost", 2224), 2223)).to.equal(null);
    expect(syncPeerHostClash("127.0.0.1", on("localhost", 2224), 2224)).to.match(/must differ/);
    expect(WingConfigSchema.safeParse({ host: "127.0.0.1", oscPort: 2223, sync: { enabled: true, peerHost: "localhost", peerOscPort: 2224 } }).success).to.equal(true);
    expect(WingConfigSchema.safeParse({ host: "127.0.0.1", sync: { enabled: true, peerHost: "localhost" } }).success).to.equal(false);
    // The console A port is part of the comparison, both ways.
    const config = (oscPort: number, peerOscPort: number) =>
      WingConfigSchema.safeParse({ host: "127.0.0.1", oscPort, sync: { enabled: true, peerHost: "localhost", peerOscPort } }).success;
    expect(config(3000, 3000), "same host and port").to.equal(false);
    expect(config(3000, 2223), "same host, other port").to.equal(true);
    expect(config(2223, 3000)).to.equal(true);
    // A real hostname never collides with the stand-in for "this machine"; punycode names compare as such.
    expect(syncPeerHostClash("this-machine", on("localhost"), 2223)).to.equal(null);
    expect(syncPeerHostClash("h\u00f4te.lan", on("xn--hte-kna.lan"), 2223)).to.match(/must differ/);
  });

  it("reads the legacy IPv4 spellings a resolver accepts (127.1, 0x7f.1, 0x7f000001, octal) as the address they are", () => {
    const on = (peerHost: string, peerOscPort = 2223) => WingSyncConfigSchema.parse({ enabled: true, peerHost, peerOscPort });
    for (const [host, peer] of [
      ["127.1", "127.0.0.1"], ["0x7f.1", "localhost"], ["0x7f000001", "127.0.0.1"], ["017700000001", "localhost"], ["0177.0.0.1", "127.0.0.1"],
      ["10.5", "10.0.0.5"], ["10.0.5", "10.0.0.5"], ["0xa.0.0.5", "10.0.0.5"], ["167772165", "10.0.0.5"], ["10.0.0.5", "::ffff:10.0.0.5"],
      ["0:0:0:0:0:ffff:7f00:1", "127.1"], ["0:0:0:0:0:ffff:10.0.0.5", "10.5"], ["127.1.", "localhost"], ["0X7F.1", "127.0.0.1"],
      // Leading zeros mean nothing to inet_aton, however many there are.
      ["0000000000000177.0.0.1", "127.0.0.1"], ["0x000000007f000001", "localhost"], ["0000000000012.0.0.5", "10.0.0.5"], ["0x0000000a.0.0.5", "10.0.0.5"],
    ] as const) {
      expect(syncPeerHostClash(host, on(peer), 2223), `${host} vs ${peer}`).to.match(/must differ/);
      expect(syncPeerHostClash(peer, on(host), 2223), `${peer} vs ${host}`).to.match(/must differ/);
    }
    // Another address, or not an address at all: two consoles.
    for (const [host, peer] of [["10.0.0.2", "10.1"], ["10.6", "10.0.0.5"], ["08.1", "8.0.0.1"], ["1.2.3.4.5", "1.2.3.4"], ["256.1", "1.0.0.1"], ["0x7f.example", "127.0.0.1"]] as const) {
      expect(syncPeerHostClash(host, on(peer), 2223), `${host} vs ${peer}`).to.equal(null);
    }
  });

  it("refuses console B being console A for the bridge too (devices routed to B), aliases included, sync on or off", () => {
    const parse = (peerHost: string, over: Record<string, unknown> = {}) =>
      WingConfigSchema.safeParse({ host: "127.0.0.1", bridgeEnabled: true, bridgeOscPort: 3223, bridgeDefaultConsole: "B", sync: { enabled: false, peerHost }, ...over });
    const refused = parse("127.1");
    expect(refused.success).to.equal(false);
    if (!refused.success) {
      expect(refused.error.issues.map((i) => i.message)).to.deep.equal([syncPeerHostClash("127.0.0.1", { enabled: true, peerHost: "127.1", peerOscPort: 2223 }, 2223)]);
    }
    expect(parse("localhost").success).to.equal(false);
    expect(parse("127.0.0.2").success, "127/8 is one machine: the same port is the same console").to.equal(false);
    expect(parse("10.0.0.2").success).to.equal(true);
    // Nothing routed to B, or the bridge off: console B is not used, nothing to refuse.
    expect(parse("127.1", { bridgeDefaultConsole: "A" }).success).to.equal(true);
    expect(parse("127.1", { bridgeEnabled: false }).success).to.equal(true);
    // Two simulators on one machine: another OSC port.
    expect(parse("localhost", { sync: { enabled: false, peerHost: "localhost", peerOscPort: 2224 } }).success).to.equal(true);
  });

  it("refuses a console B on this machine on a port the bridge listens on (bridge on)", () => {
    const parse = (peerHost: string, peerOscPort: number, over: Record<string, unknown> = {}) =>
      WingConfigSchema.safeParse({
        host: "10.0.0.1",
        bridgeEnabled: true,
        bridgeOscPort: 3223,
        bridgeNative: true,
        bridgeNativePort: 3222,
        sync: { enabled: true, peerHost, peerOscPort },
        ...over,
      });
    const messages = (result: ReturnType<typeof parse>) => (result.success ? [] : result.error.issues.map((i) => i.message));
    for (const peer of ["127.0.0.1", "127.0.0.2", "localhost", "0.0.0.0", "::1"]) {
      expect(messages(parse(peer, 3223)).join(), `${peer}: the bridge's OSC port`).to.match(/bridge listens on.*bridgeOscPort/);
      // UDP on the native port: the WING? responder's (discovery on), not the native bridge's TCP.
      expect(messages(parse(peer, 3222, { bridgeDiscovery: true })).join(), `${peer}: the bridge's native port`).to.match(/bridge listens on.*bridgeNativePort/);
      expect(messages(parse(peer, 3222)), `${peer}: TCP only on the native port`).to.deep.equal([]);
    }
    // Console B's native port (meterTcpPort) on the bridge's native port while the native bridge
    // routes devices to B: the bridge would reach itself (see wing-config-bridge-clash.test.ts).
    expect(messages(parse("127.0.0.2", 2223, { meterTcpPort: 3222, bridgeDefaultConsole: "B" })).join()).to.match(/meterTcpPort/);
    expect(messages(parse("127.0.0.2", 2223, { meterTcpPort: 3222 })), "B not routed to: its native port unused").to.deep.equal([]);
    // Routed to by the bridge only (sync off): refused too.
    expect(parse("127.0.0.2", 3223, { sync: { enabled: false, peerHost: "127.0.0.2", peerOscPort: 3223 }, bridgeDefaultConsole: "B" }).success).to.equal(false);
    // Fine: another port, a console B elsewhere, the bridge off, a listener off, B unused.
    expect(parse("127.0.0.2", 2223).success).to.equal(true);
    expect(parse("10.0.0.2", 3223).success).to.equal(true);
    expect(parse("127.0.0.2", 3223, { bridgeEnabled: false }).success).to.equal(true);
    expect(parse("127.0.0.2", 3223, { bridgeOsc: false }).success).to.equal(true);
    expect(parse("127.0.0.2", 3222, { bridgeNative: false, bridgeDiscovery: true }).success).to.equal(true);
    expect(parse("127.0.0.2", 3223, { sync: { enabled: false, peerHost: "127.0.0.2", peerOscPort: 3223 } }).success).to.equal(true);
  });

  it("bounds peerOscPort to 1..65535, and a stored out-of-range port is repaired to the default", () => {
    for (const port of [0, 65536, 1.5]) {
      expect(WingSyncConfigSchema.safeParse({ peerOscPort: port }).success, String(port)).to.equal(false);
    }
    expect(WingSyncConfigSchema.parse({ peerOscPort: 65535 }).peerOscPort).to.equal(65535);
    expect(repairStoredSync({ peerHost: " b ", peerOscPort: 70000 })).to.include({ peerHost: "b", peerOscPort: 2223, enabled: false });
  });
});

describe("WingConfigSchema", () => {
  it("normalises the console host as peerHost is (trimmed, no brackets, no trailing dot on an address) and refuses what cannot be a host", () => {
    expect(WingConfigSchema.parse({ host: " 10.0.0.1 " }).host).to.equal("10.0.0.1");
    expect(WingConfigSchema.parse({ host: "[::1]" }).host).to.equal("::1");
    expect(WingConfigSchema.parse({ host: "10.0.0.1." }).host).to.equal("10.0.0.1");
    expect(WingConfigSchema.parse({ host: "wing.local" }).host).to.equal("wing.local");
    expect(WingConfigSchema.parse({ host: "" }).host).to.equal("");
    for (const bad of ["http://10.0.0.1", "10.0.0.1/24", "a b", "u@h", "h\nx", "x".repeat(254)]) {
      const result = WingConfigSchema.safeParse({ host: bad });
      expect(result.success, JSON.stringify(bad)).to.equal(false);
      if (!result.success) {
        expect(result.error.issues[0]?.path, bad).to.deep.equal(["host"]);
      }
    }
    const withPort = WingConfigSchema.safeParse({ host: "10.0.0.1:2223" });
    expect(withPort.success).to.equal(false);
    if (!withPort.success) {
      expect(withPort.error.issues[0]?.message).to.match(/^host .*oscPort/);
    }
  });

  it("a console on this machine spelt 127.1 still keeps the bridge off its ports", () => {
    expect(WingConfigSchema.safeParse({ host: "127.1", bridgeEnabled: true, bridgeOscPort: 2223 }).success).to.equal(false);
    expect(WingConfigSchema.safeParse({ host: "::ffff:127.0.0.1", bridgeEnabled: true, bridgeOscPort: 2223 }).success).to.equal(false);
  });

  it("defaults the OSC mirror to disabled with an empty target", () => {
    const parsed = WingConfigSchema.parse({ host: "192.168.1.10" });
    expect(parsed.oscMirrorEnabled).to.equal(false);
    expect(parsed.oscMirrorHost).to.equal("");
    expect(parsed.oscMirrorPort).to.equal(0);
  });

  it("accepts a fully-disabled mirror even with a leftover host/port from a previous session", () => {
    const parsed = WingConfigSchema.parse({ host: "192.168.1.10", oscMirrorEnabled: false, oscMirrorHost: "10.0.0.5", oscMirrorPort: 9000 });
    expect(parsed.oscMirrorEnabled).to.equal(false);
  });

  it("accepts enabling the mirror with a valid host and port", () => {
    const parsed = WingConfigSchema.parse({ host: "192.168.1.10", oscMirrorEnabled: true, oscMirrorHost: "10.0.0.5", oscMirrorPort: 9000 });
    expect(parsed).to.deep.include({ oscMirrorEnabled: true, oscMirrorHost: "10.0.0.5", oscMirrorPort: 9000 });
  });

  it("rejects enabling the mirror without a host", () => {
    expect(() => WingConfigSchema.parse({ host: "192.168.1.10", oscMirrorEnabled: true, oscMirrorPort: 9000 })).to.throw();
  });

  it("rejects enabling the mirror with an out-of-range port", () => {
    expect(() => WingConfigSchema.parse({ host: "192.168.1.10", oscMirrorEnabled: true, oscMirrorHost: "10.0.0.5", oscMirrorPort: 0 })).to.throw();
    expect(() => WingConfigSchema.parse({ host: "192.168.1.10", oscMirrorEnabled: true, oscMirrorHost: "10.0.0.5", oscMirrorPort: 70000 })).to.throw();
  });

  // Before, a port was checked only once the mirror was on: -5 or 99999999 was saved while it was off,
  // and turning it on later failed on a value saved long before.
  it("refuses an out-of-range mirror port while the mirror is off too (0: none set)", () => {
    for (const port of [-5, 65536, 99999999]) {
      const result = WingConfigSchema.safeParse({ host: "192.168.1.10", oscMirrorEnabled: false, oscMirrorPort: port });
      expect(result.success, String(port)).to.equal(false);
      expect(result.error?.issues.map((i) => i.path.join("."))).to.include("oscMirrorPort");
    }
    for (const port of [0, -0, 1, 65535]) {
      expect(WingConfigSchema.safeParse({ host: "192.168.1.10", oscMirrorEnabled: false, oscMirrorPort: port }).success, String(port)).to.equal(true);
    }
  });

  it("rejects an out-of-range connection port (oscPort/discoveryPort/meterTcpPort/meterUdpPort)", () => {
    expect(() => WingConfigSchema.parse({ host: "192.168.1.10", oscPort: -1 })).to.throw();
    expect(() => WingConfigSchema.parse({ host: "192.168.1.10", oscPort: 70000 })).to.throw();
    expect(() => WingConfigSchema.parse({ host: "192.168.1.10", discoveryPort: 0 })).to.throw();
    expect(() => WingConfigSchema.parse({ host: "192.168.1.10", meterTcpPort: 0 })).to.throw();
    expect(() => WingConfigSchema.parse({ host: "192.168.1.10", meterUdpPort: 0 })).to.throw();
  });

  it("accepts default and custom connection ports within 1..65535", () => {
    const defaults = WingConfigSchema.parse({ host: "192.168.1.10" });
    expect(defaults).to.deep.include({ oscPort: 2223, discoveryPort: 2222, meterTcpPort: 2222, meterUdpPort: 14135 });
    const custom = WingConfigSchema.parse({ host: "192.168.1.10", oscPort: 1, discoveryPort: 65535 });
    expect(custom).to.deep.include({ oscPort: 1, discoveryPort: 65535 });
  });

  describe("bridge", () => {
    it("defaults to off, OSC on 2223, global protection on and no safes", () => {
      const parsed = WingConfigSchema.parse({ host: "192.168.1.10" });
      expect(parsed).to.deep.include({ bridgeEnabled: false, bridgeOsc: true, bridgeOscPort: 2223, bridgeDiscovery: false, bridgeProtectGlobal: true });
      expect(parsed.bridgeSafes).to.deep.equal({ ch: [], aux: [], bus: [], main: [], mtx: [], dca: [] });
    });

    it("rejects the console's own ports when the console runs on this machine", () => {
      expect(() => WingConfigSchema.parse({ host: "127.0.0.1", bridgeEnabled: true })).to.throw(/bridgeOscPort/);
      expect(WingConfigSchema.parse({ host: "127.0.0.1", bridgeEnabled: true, bridgeOscPort: 3223 }).bridgeOscPort).to.equal(3223);
      // Any address of 127/8 is this machine (127.0.0.2 here), but not past a byte's range.
      for (const local of ["127.0.0.2", "127.255.255.254", "localhost", "0.0.0.0"]) {
        expect(() => WingConfigSchema.parse({ host: local, bridgeEnabled: true }), local).to.throw(/bridgeOscPort/);
      }
      for (const elsewhere of ["127.0.0.256", "127.999.1.1"]) {
        expect(WingConfigSchema.safeParse({ host: elsewhere, bridgeEnabled: true }).error?.issues.map((i) => i.path[0]) ?? [], elsewhere).to.not.include("bridgeOscPort");
      }
      // A console elsewhere on the network: the bridge takes the console's usual port, which is the point.
      expect(WingConfigSchema.parse({ host: "192.168.1.10", bridgeEnabled: true }).bridgeOscPort).to.equal(2223);
    });

    // Compared as the bridge binds them (as for console B, syncPeerBridgeClash): the native bridge is
    // TCP on bridgeNativePort, its WING? responder UDP there (native and discovery both on: discovery
    // alone listens on nothing), the OSC bridge UDP on bridgeOscPort. Before, discovery alone, or a TCP
    // port against the console's UDP ones, was refused: a working setup could not be saved.
    it("checks a console on this machine against the ports the bridge really binds, by protocol", () => {
      const local = { host: "127.0.0.1", bridgeEnabled: true, bridgeOscPort: 3223, oscPort: 2223, discoveryPort: 2222, meterTcpPort: 2224 };
      const fields = (over: Record<string, unknown>) => WingConfigSchema.safeParse({ ...local, ...over }).error?.issues.map((i) => i.path[0]) ?? [];
      // Discovery without the native bridge: nothing listens on the native port.
      expect(fields({ bridgeDiscovery: true, bridgeNativePort: 2222 })).to.deep.equal([]);
      // Native alone: TCP, against the console's TCP port only.
      expect(fields({ bridgeNative: true, bridgeNativePort: 2222 })).to.deep.equal([]);
      expect(fields({ bridgeNative: true, bridgeNativePort: 2224 })).to.deep.equal(["bridgeNativePort"]);
      // Native with discovery: UDP too, against the console's UDP ports.
      expect(fields({ bridgeNative: true, bridgeDiscovery: true, bridgeNativePort: 2222 })).to.deep.equal(["bridgeNativePort"]);
      expect(fields({ bridgeNative: true, bridgeDiscovery: true, bridgeNativePort: 2223 })).to.deep.equal(["bridgeNativePort"]);
      // The OSC bridge: UDP, against the console's UDP ports only.
      expect(fields({ bridgeOscPort: 2224 })).to.deep.equal([]);
      expect(fields({ bridgeOscPort: 2222 })).to.deep.equal(["bridgeOscPort"]);
    });

    // The OSC bridge is UDP, the native one TCP: one port number serves both. Only the WING? responder
    // (discovery, UDP on the native port) takes the OSC bridge's UDP port. Before, refused either way.
    it("rejects the same port for OSC and native only where both are UDP (discovery on), and an out-of-range port", () => {
      expect(() =>
        WingConfigSchema.parse({ host: "192.168.1.10", bridgeEnabled: true, bridgeNative: true, bridgeDiscovery: true, bridgeOscPort: 3000, bridgeNativePort: 3000 }),
      ).to.throw(/bridgeNativePort/);
      expect(WingConfigSchema.parse({ host: "192.168.1.10", bridgeEnabled: true, bridgeNative: true, bridgeOscPort: 3000, bridgeNativePort: 3000 }).bridgeNativePort).to.equal(3000);
      expect(() => WingConfigSchema.parse({ host: "192.168.1.10", bridgeOscPort: 0 })).to.throw();
    });

    it("takes bridgeAllowedOrigins entries as scheme://host[:port] or \"null\" only", () => {
      const parse = (origins: string[]) => WingConfigSchema.parse({ host: "192.168.1.10", bridgeAllowedOrigins: origins }).bridgeAllowedOrigins;
      const good = ["https://ipad.local", "http://10.0.0.5:8080", "HTTPS://iPad.Local/", "null", "capacitor://localhost", "http://[fe80::1]:8080"];
      expect(parse(good)).to.deep.equal(good);
      for (const bad of ["https://ipad.local/app", "https://*.local", "*", "ipad.local", "https://ipad.local:port", "https://ipad.local?x=1", "https://ipad.local#x", "https://ip ad.local", "https://"]) {
        expect(() => parse([bad]), bad).to.throw(/bridgeAllowedOrigins/);
      }
    });

    it("reads safes from WING_BRIDGE_SAFE_* lists", () => {
      const saved = { ...process.env };
      try {
        process.env.WING_BRIDGE_ENABLED = "true";
        process.env.WING_BRIDGE_SAFE_CH = "1, 5,x,0";
        process.env.WING_BRIDGE_SAFE_BUS = "16";
        const config = defaultWingConfigFromEnv();
        expect(config.bridgeEnabled).to.equal(true);
        expect(config.bridgeSafes).to.deep.include({ ch: [1, 5], bus: [16], dca: [] });
      } finally {
        process.env = saved;
      }
    });
  });
});

describe("WING_OSC_STRICT_SOURCE_PORT", () => {
  const KEY = "WING_OSC_STRICT_SOURCE_PORT";
  let saved: string | undefined;
  beforeEach(() => void (saved = process.env[KEY]));
  afterEach(() => {
    if (saved === undefined) {
      delete process.env[KEY];
    } else {
      process.env[KEY] = saved;
    }
  });

  it("seeds the config key (off unless set)", () => {
    delete process.env[KEY];
    expect(defaultWingConfigFromEnv().oscStrictSourcePort).to.equal(false);
    process.env[KEY] = "true";
    expect(defaultWingConfigFromEnv().oscStrictSourcePort).to.equal(true);
  });

  it("is the client's fallback when the option is not given, and the option wins", () => {
    const strict = (opts: { strictSourcePort?: boolean }) =>
      (new WingOscClient({ host: "127.0.0.1", ...opts }) as unknown as { strictSourcePort: boolean }).strictSourcePort;
    delete process.env[KEY];
    expect(strict({})).to.equal(false);
    process.env[KEY] = "true";
    expect(strict({})).to.equal(true);
    expect(strict({ strictSourcePort: false })).to.equal(false);
  });
});
