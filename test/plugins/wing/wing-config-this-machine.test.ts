// "This machine" in the console comparisons (syncPeerHostClash, syncPeerBridgeClash, the bridge's
// ports against a console on this machine): loopback spellings, and this machine's own interface
// addresses and host name, read from the OS (injectable here). No DNS at validation time: a name
// that merely resolves to one of them is not recognised (a documented limit).
//
// Before, only loopback spellings were: console A given as this machine's LAN address and console B
// as 127.0.0.1 on the same port (the A<->A loop through a simulator bound to every interface) was
// accepted, as were ip6-localhost, ip6-loopback, localhost6 and *.localhost.

import { expect } from "chai";
import os from "node:os";
import { setMachineIdentity, syncPeerHostClash, WingConfigSchema, WingSyncConfigSchema } from "../../../src/plugins/wing/wing-config.js";
import { TEST_MACHINE } from "../../setup/machine-identity.js";

const on = (peerHost: string, peerOscPort = 2223) => WingSyncConfigSchema.parse({ enabled: true, peerHost, peerOscPort });

describe("this machine, in the console comparisons", () => {
  beforeEach(() => setMachineIdentity({ addresses: () => ["127.0.0.1", "192.168.1.50", "fe80::1%eth0", "2001:db8::5"], hostname: () => "FohBox.lan" }));
  afterEach(() => setMachineIdentity(TEST_MACHINE));

  it("takes this machine's LAN address and 127.0.0.1 on the same port as one console (the A<->A loop)", () => {
    expect(syncPeerHostClash("192.168.1.50", on("127.0.0.1"), 2223)).to.match(/must differ/);
    expect(syncPeerHostClash("127.0.0.1", on("192.168.1.50"), 2223)).to.match(/must differ/);
    expect(syncPeerHostClash("::1", on("2001:db8::5"), 2223)).to.match(/must differ/);
    expect(syncPeerHostClash("localhost", on("fe80::1"), 2223), "link-local, scope dropped").to.match(/must differ/);
    // Another port: two consoles. Another address: another machine.
    expect(syncPeerHostClash("192.168.1.50", on("127.0.0.1", 2224), 2223)).to.equal(null);
    expect(syncPeerHostClash("192.168.1.51", on("127.0.0.1"), 2223)).to.equal(null);
  });

  it("takes this machine's host name as this machine: in full when the OS gives a dotted one", () => {
    for (const name of ["fohbox.lan", "FOHBOX.LAN."]) {
      expect(syncPeerHostClash("127.0.0.1", on(name), 2223), name).to.match(/must differ/);
    }
    expect(syncPeerHostClash("127.0.0.1", on("fohbox2"), 2223)).to.equal(null);
    setMachineIdentity({ addresses: () => [], hostname: () => "FohBox" });
    expect(syncPeerHostClash("127.0.0.1", on("fohbox"), 2223), "an undotted one as it is").to.match(/must differ/);
  });

  // Before, the first label of a dotted host name was this machine too: on a machine named
  // wing.studio.lan, a console reached as "wing" (its DNS name on that LAN) was taken for it.
  it("does not take the first label of a dotted host name for this machine (a console may be called that)", () => {
    setMachineIdentity({ addresses: () => ["192.168.1.50"], hostname: () => "wing.studio.lan" });
    expect(syncPeerHostClash("127.0.0.1", on("wing"), 2223)).to.equal(null);
    expect(syncPeerHostClash("127.0.0.1", on("wing.studio.lan"), 2223)).to.match(/must differ/);
  });

  // os.networkInterfaces() throws on some systems (Android/Termux: no access to the interfaces).
  // Before, every config check that compared hosts threw with it.
  it("an OS that cannot list its interfaces or name: this machine is loopback only, nothing throws", () => {
    const boom = (): never => {
      throw new Error("uv_interface_addresses returned Unknown system error 13");
    };
    setMachineIdentity({ addresses: boom, hostname: boom });
    expect(syncPeerHostClash("127.0.0.1", on("192.168.1.50"), 2223)).to.equal(null);
    expect(syncPeerHostClash("127.0.0.1", on("localhost"), 2223)).to.match(/must differ/);
    expect(WingConfigSchema.safeParse({ host: "192.168.1.50", bridgeEnabled: true }).success).to.equal(true);
    setMachineIdentity({ addresses: () => ["192.168.1.50"], hostname: () => "" });
    expect(syncPeerHostClash("127.0.0.1", on("192.168.1.50"), 2223), "an empty host name: the addresses still count").to.match(/must differ/);
  });

  it("takes the other loopback names as this machine: ip6-localhost, ip6-loopback, localhost6, *.localhost", () => {
    for (const name of ["ip6-localhost", "ip6-loopback", "localhost6", "wing.localhost", "a.b.localhost."]) {
      expect(syncPeerHostClash("127.0.0.1", on(name), 2223), name).to.match(/must differ/);
    }
    expect(syncPeerHostClash("127.0.0.1", on("localhost.example"), 2223)).to.equal(null);
  });

  it("keeps the bridge off the ports of a console given as this machine's LAN address", () => {
    expect(WingConfigSchema.safeParse({ host: "192.168.1.50", bridgeEnabled: true }).success).to.equal(false);
    expect(WingConfigSchema.safeParse({ host: "192.168.1.50", bridgeEnabled: true, bridgeOscPort: 3223 }).success).to.equal(true);
    expect(WingConfigSchema.safeParse({ host: "192.168.1.51", bridgeEnabled: true }).success).to.equal(true);
  });

  it("reads the OS by default (interfaces and host name)", () => {
    setMachineIdentity(null);
    // No host name (a container may have none): nothing to recognise by name.
    if (os.hostname().trim() !== "") {
      expect(syncPeerHostClash(os.hostname(), on("127.0.0.1"), 2223)).to.match(/must differ/);
    }
    const lan = Object.values(os.networkInterfaces())
      .flatMap((list) => list ?? [])
      .find((i) => i.family === "IPv4" && !i.internal);
    if (lan) {
      expect(syncPeerHostClash(lan.address, on("127.0.0.1"), 2223)).to.match(/must differ/);
    }
  });
});
