// BridgeListeners on its own, its three listeners fakes that bind nothing (a dry run alone binds, on
// ports of this machine): what a save restarts and in which order, why one is not listening, what a
// dry run tries. The bridge's own listeners are in wing-bridge-listen-errors.test.ts.

import { expect } from "chai";
import dgram from "node:dgram";
import net from "node:net";
import { BridgeListeners, type ListenerKind, type ListenerWiring } from "../../../src/plugins/wing/wing-bridge-listeners.js";
import { bridgeSettingsFromConfig, type BridgeSettings } from "../../../src/plugins/wing/wing-bridge-settings.js";
import { WingConfigSchema } from "../../../src/plugins/wing/wing-config.js";

/** A listener that says what is done to it; `failing`: why its kind cannot listen. */
class FakeListener {
  constructor(
    readonly kind: ListenerKind,
    readonly port: number,
    private readonly rig: Rig,
  ) {}
  async start(): Promise<void> {
    this.rig.log.push(`start ${this.kind} ${this.port}`);
    await this.rig.starting;
    const err = this.rig.failing[this.kind];
    if (err) {
      throw err;
    }
  }
  async stop(): Promise<void> {
    this.rig.log.push(`stop ${this.kind} ${this.port}`);
    await Promise.resolve();
    this.rig.log.push(`stopped ${this.kind} ${this.port}`);
  }
}

class Rig {
  log: string[] = [];
  failing: Partial<Record<ListenerKind, Error>> = {};
  /** While set, start() waits for it. */
  starting: Promise<void> | null = null;
  readonly listeners = new BridgeListeners<Record<ListenerKind, FakeListener>>({
    osc: this.wiring("osc", { kept: (_osc, s) => this.log.push(`kept osc ${s.consoleHost}`), started: () => this.log.push("started osc") }),
    native: this.wiring("native"),
    discovery: this.wiring("discovery", { stopping: () => this.log.push("stopping discovery") }),
  });

  /** What was logged since the last call. */
  took(): string[] {
    return this.log.splice(0);
  }
  private wiring(kind: ListenerKind, more: { kept?: (l: FakeListener, s: BridgeSettings) => void; started?: () => void; stopping?: () => void } = {}): ListenerWiring<FakeListener> {
    return {
      create: (s) => new FakeListener(kind, kind === "osc" ? s.oscPort : s.nativePort, this),
      stop: (listener) => listener.stop(),
      ...more,
    };
  }
}

function settings(overrides: Partial<BridgeSettings> = {}): BridgeSettings {
  return {
    ...bridgeSettingsFromConfig(WingConfigSchema.parse({ host: "10.0.0.1" })),
    enabled: true,
    osc: true,
    native: true,
    discovery: true,
    oscPort: 5001,
    nativePort: 5002,
    bindAddress: "127.0.0.1",
    ...overrides,
  };
}

/** What the listeners bind of an interface saved with spaces around it: the name lookup of " " fails. */
const boundAs = (bridgeBindAddress: string): string => bridgeSettingsFromConfig(WingConfigSchema.parse({ host: "10.0.0.1", bridgeBindAddress })).bindAddress;

const errno = (code: string): Error => Object.assign(new Error(`bind ${code} 127.0.0.1`), { code, syscall: "bind" });

/** A port free (or, `held`, taken until released) on 127.0.0.1. */
async function localPort(protocol: "tcp" | "udp", held = false): Promise<{ port: number; release: () => Promise<void> }> {
  const socket = protocol === "tcp" ? net.createServer() : dgram.createSocket("udp4");
  await new Promise<void>((resolve) => {
    if (socket instanceof net.Server) {
      socket.listen(0, "127.0.0.1", () => resolve());
    } else {
      socket.bind(0, "127.0.0.1", () => resolve());
    }
  });
  const { port } = socket.address() as net.AddressInfo;
  const release = () => new Promise<void>((resolve) => socket.close(() => resolve()));
  if (!held) {
    await release();
  }
  return { port, release };
}

describe("BridgeListeners", () => {
  it("bind the interface saved without the spaces around it, a blank one being every interface", () => {
    expect([" ", "10.0.0.5 ", "0.0.0.0 ", "::"].map(boundAs)).to.deep.equal(["", "10.0.0.5", "0.0.0.0", "::"]);
  });

  let rig: Rig;
  let logged: string[];
  const original = console.error;
  beforeEach(() => {
    rig = new Rig();
    logged = [];
    console.error = (message: string) => logged.push(message);
  });
  afterEach(() => {
    console.error = original;
  });

  it("starts what is on, OSC, native then discovery, and restarts nothing when nothing of it changed", async () => {
    await rig.listeners.apply(settings());
    expect(rig.took().filter((l) => !l.startsWith("stopping"))).to.deep.equal(["start osc 5001", "started osc", "start native 5002", "start discovery 5002"]);
    expect(rig.listeners.get("native")?.port).to.equal(5002);
    // The safes, the profiles, the console's host retyped: in place.
    await rig.listeners.apply(settings({ consoleHost: "10.0.0.1", protectGlobal: false, defaultConsole: "B" }));
    expect(rig.took()).to.deep.equal(["kept osc 10.0.0.1"]);
    expect(rig.listeners.errorSummary()).to.equal(null);
  });

  it("only the listener whose settings changed is restarted; discovery follows the native one", async () => {
    await rig.listeners.apply(settings());
    rig.took();
    await rig.listeners.apply(settings({ oscPort: 5003 }));
    expect(rig.took()).to.deep.equal(["stop osc 5001", "stopped osc 5001", "start osc 5003", "started osc"]);
    await rig.listeners.apply(settings({ oscPort: 5003, name: "FOH" }));
    expect(rig.took().filter((l) => l.startsWith("start "))).to.deep.equal(["start discovery 5002"]);
    await rig.listeners.apply(settings({ oscPort: 5003, name: "FOH", consoleNativePort: 7 }));
    expect(rig.took().filter((l) => l.startsWith("start "))).to.deep.equal(["start native 5002", "start discovery 5002"]);
  });

  it("the interface retyped from empty to 0.0.0.0, or back, is the same: nothing restarts", async () => {
    await rig.listeners.apply(settings({ bindAddress: "" }));
    rig.took();
    for (const bindAddress of ["0.0.0.0", ""]) {
      await rig.listeners.apply(settings({ bindAddress }));
      expect(rig.took(), bindAddress).to.deep.equal(["kept osc 10.0.0.1"]);
    }
  });

  it("every listener a save restarts is stopped before any starts (ports may change hands)", async () => {
    await rig.listeners.apply(settings());
    rig.took();
    await rig.listeners.apply(settings({ oscPort: 5002, nativePort: 5001 }));
    const log = rig.took();
    const firstStart = log.findIndex((l) => l.startsWith("start "));
    expect(log.slice(0, firstStart).filter((l) => l.startsWith("stopped"))).to.have.members(["stopped osc 5001", "stopped native 5002", "stopped discovery 5002"]);
    expect(log.slice(firstStart).filter((l) => l.startsWith("stopp") && !l.startsWith("stopping"))).to.deep.equal([]);
  });

  it("turned off: stopped, not started again", async () => {
    await rig.listeners.apply(settings());
    rig.took();
    await rig.listeners.apply(settings({ enabled: false }));
    expect(rig.took().filter((l) => l.startsWith("start"))).to.deep.equal([]);
    for (const kind of ["osc", "native", "discovery"] as const) {
      expect(rig.listeners.get(kind), kind).to.equal(null);
    }
    expect(rig.listeners.errors).to.deep.equal({ osc: null, native: null, discovery: null });
  });

  it("one that fails to listen says why, is let go, and is tried again at the next save, once", async () => {
    rig.failing.osc = errno("EADDRINUSE");
    await rig.listeners.apply(settings());
    expect(rig.listeners.get("osc")).to.equal(null);
    expect(rig.took()).to.include("stop osc 5001");
    expect(rig.listeners.errors.osc).to.match(/^The OSC bridge could not listen: port 5001 is already in use/);
    expect(rig.listeners.errorSummary()).to.equal(rig.listeners.errors.osc);
    expect(logged).to.deep.equal(["[wing-bridge] OSC bridge could not listen on port 5001: bind EADDRINUSE 127.0.0.1"]);
    delete rig.failing.osc;
    await Promise.all([rig.listeners.apply(settings()), rig.listeners.apply(settings())]);
    expect(rig.took().filter((l) => l.startsWith("start osc"))).to.have.length(1);
    expect(rig.listeners.errors.osc).to.equal(null);
  });

  it("the native listener refused is not even made, and discovery says it announces nothing", async () => {
    await rig.listeners.apply(settings({ nativeRefusal: "bridgeNativePort: port 5002 is this server's own" }));
    expect(rig.took().filter((l) => l.startsWith("start "))).to.deep.equal(["start osc 5001"]);
    expect(rig.listeners.errors.native).to.equal("The native bridge was not started: port 5002 is this server's own");
    expect(rig.listeners.errors.discovery).to.match(/^Discovery is not answered, .* which is not listening\.$/);
    expect(rig.listeners.errorSummary()).to.equal(`${rig.listeners.errors.native} ${rig.listeners.errors.discovery}`);
  });

  it("close() waits for the restart running, stops all, and the next apply() starts them anew", async () => {
    let go = (): void => undefined;
    rig.starting = new Promise((resolve) => (go = resolve));
    const applying = rig.listeners.apply(settings());
    const closing = rig.listeners.close();
    go();
    await Promise.all([applying, closing]);
    expect(rig.took().filter((l) => l.startsWith("stopped"))).to.deep.equal(["stopped osc 5001", "stopped native 5002", "stopped discovery 5002"]);
    expect(rig.listeners.get("osc")).to.equal(null);
    await rig.listeners.apply(settings());
    expect(rig.took().filter((l) => l.startsWith("start "))).to.have.length(3);
  });

  describe("probe", () => {
    it("tries only what changes, and names the setting of the first that could not listen", async () => {
      const [taken, free] = [await localPort("udp", true), await localPort("udp")];
      try {
        // Nothing of the fakes is bound: 5001 is the endpoint OSC is on, not tried again.
        const base = settings({ native: false, oscPort: taken.port });
        await rig.listeners.apply(base);
        expect(await rig.listeners.probe(base), "as it is").to.equal(null);
        expect(await rig.listeners.probe({ ...base, oscPort: free.port }), "a free port").to.equal(null);
        await rig.listeners.apply({ ...base, oscPort: free.port });
        const refused = await rig.listeners.probe(base);
        expect(refused?.field).to.equal("bridgeOscPort");
        expect(refused?.message).to.match(new RegExp(`^the OSC bridge would not listen: port ${taken.port} is already in use`));
        expect(await rig.listeners.probe({ ...base, enabled: false }), "off").to.equal(null);
      } finally {
        await taken.release();
      }
    });

    it("a port another listener gives up counts as free; the native one refused is not tried", async () => {
      const [a, b] = [await localPort("udp", true), await localPort("tcp", true)];
      try {
        // Both held for real, as live listeners would hold them.
        const base = settings({ discovery: true, oscPort: 5001, nativePort: a.port });
        await rig.listeners.apply(base);
        const moved = { ...base, oscPort: a.port, nativePort: b.port };
        expect(await rig.listeners.probe({ ...moved, discovery: false, nativeRefusal: "bridgeNativePort: refused" })).to.equal(null);
        const native = await rig.listeners.probe({ ...moved, discovery: false });
        expect(native?.field).to.equal("bridgeNativePort");
        expect(native?.message).to.match(/^the native bridge would not listen/);
      } finally {
        await a.release();
        await b.release();
      }
    });

    it("waits for a restart running, and answers from what it leaves", async () => {
      const free = await localPort("udp");
      let go = (): void => undefined;
      rig.starting = new Promise((resolve) => (go = resolve));
      const s = settings({ native: false, oscPort: free.port });
      const applying = rig.listeners.apply(s);
      let answered = false;
      const probing = rig.listeners.probe(s).then((answer) => {
        answered = true;
        return answer;
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(answered).to.equal(false);
      go();
      await applying;
      expect(await probing).to.equal(null);
    });
  });
});
