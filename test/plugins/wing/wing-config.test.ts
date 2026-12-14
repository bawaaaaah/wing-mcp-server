import { expect } from "chai";
import { WingConfigSchema, WingSyncConfigSchema, defaultWingConfigFromEnv, repairStoredSync, syncPeerHostClash } from "../../../src/plugins/wing/wing-config.js";

describe("WingSyncConfigSchema", () => {
  it("trims peerHost, so every consumer sees the same address", () => {
    const sync = WingSyncConfigSchema.parse({ enabled: true, peerHost: "  10.0.0.2 \t" });
    expect(sync.peerHost).to.equal("10.0.0.2");
    expect(WingSyncConfigSchema.safeParse({ enabled: true, peerHost: "   " }).success).to.equal(false);
    expect(syncPeerHostClash(" 10.0.0.2 ", WingSyncConfigSchema.parse({ enabled: true, peerHost: " 10.0.0.2" }))).to.match(/must differ/);
  });

  it("bounds peerOscPort to 1..65535, and a stored out-of-range port is repaired to the default", () => {
    for (const port of [0, 65536, 1.5]) expect(WingSyncConfigSchema.safeParse({ peerOscPort: port }).success, String(port)).to.equal(false);
    expect(WingSyncConfigSchema.parse({ peerOscPort: 65535 }).peerOscPort).to.equal(65535);
    expect(repairStoredSync({ peerHost: " b ", peerOscPort: 70000 })).to.include({ peerHost: "b", peerOscPort: 2223, enabled: false });
  });
});

describe("WingConfigSchema", () => {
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
      // A console elsewhere on the network: the bridge takes the console's usual port, which is the point.
      expect(WingConfigSchema.parse({ host: "192.168.1.10", bridgeEnabled: true }).bridgeOscPort).to.equal(2223);
    });

    it("rejects the same port for OSC and native, and an out-of-range port", () => {
      expect(() =>
        WingConfigSchema.parse({ host: "192.168.1.10", bridgeEnabled: true, bridgeNative: true, bridgeOscPort: 3000, bridgeNativePort: 3000 }),
      ).to.throw(/bridgeNativePort/);
      expect(() => WingConfigSchema.parse({ host: "192.168.1.10", bridgeOscPort: 0 })).to.throw();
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
