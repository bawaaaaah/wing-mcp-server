import { expect } from "chai";
import dgram from "node:dgram";
import osc from "osc";
import type { OscArgument } from "osc";
import { WingBridgeOsc, classifyOscRequest, strictAddressIssue, type BridgeBlockedWrite } from "../../../src/plugins/wing/wing-bridge-osc.js";
import { WING_PARAM_CATALOG } from "../../../src/plugins/wing/wing-param-catalog.js";
import { AUX_COUNT, BUS_COUNT, CHANNEL_COUNT, DCA_COUNT, MAIN_COUNT, MATRIX_COUNT } from "../../../src/plugins/wing/wing-node-paths.js";
import { buildClientPolicy, buildGlobalPolicy, buildSafeRules, policyFromRules, type ClientPolicy } from "../../../src/plugins/wing/wing-bridge-safes.js";
import { BridgeProfileSchema, emptyBridgeSafes } from "../../../src/plugins/wing/wing-config.js";
import { REAL_CHANNEL_DUMP } from "./wing-channel-dump.fixture.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const noSources = () => ({ main: null, alt: null });

/** Channel 5 safe for everyone, scenes and /cfg locked with it. */
function blacklistCh5(): ClientPolicy {
  return buildGlobalPolicy({ ...emptyBridgeSafes(), ch: [5] }, noSources, { protectGlobal: true, mode: "blacklist" });
}

/** A musician's tablet: only its own bus 3 mix. */
function allowBus3(): ClientPolicy {
  const profile = BridgeProfileSchema.parse({
    id: "mus",
    name: "Musician",
    match: { model: "SM-T500" },
    mode: "allow",
    scope: "mix",
    allow: { ...emptyBridgeSafes(), bus: [3] },
    applyGlobal: false,
  });
  return buildClientPolicy(profile, policyFromRules(buildSafeRules(emptyBridgeSafes(), noSources)), noSources);
}

/**
 * Sends each address as a write (`args`, a float by default) from one app through a bridge judging
 * with `policy` (null: nothing restricted), and returns the addresses that reached the console.
 */
async function writesForwarded(policy: ClientPolicy | null, addresses: string[], args: OscArgument[] = [{ type: "f", value: -90 }]): Promise<string[]> {
  const consoleSock = dgram.createSocket("udp4");
  await new Promise<void>((resolve) => consoleSock.bind(0, "127.0.0.1", () => resolve()));
  const got: string[] = [];
  consoleSock.on("message", (b) => got.push(osc.readMessage(b, { metadata: true }).address));
  const open = policy ?? policyFromRules(buildSafeRules(emptyBridgeSafes(), noSources));
  const bridge = new WingBridgeOsc({
    port: 0,
    bindAddress: "127.0.0.1",
    consoleHost: "127.0.0.1",
    consolePort: (consoleSock.address() as { port: number }).port,
    getPolicy: () => open,
    // No snap-back reads in the way: only forwarded writes reach the console.
    snapBackDelayMs: 60_000,
  });
  await bridge.start();
  const app = dgram.createSocket("udp4");
  await new Promise<void>((resolve) => app.bind(0, "127.0.0.1", () => resolve()));
  try {
    for (const address of addresses) app.send(Buffer.from(osc.writeMessage({ address, args }, { metadata: true })), bridge.port, "127.0.0.1");
    await sleep(150);
    return got;
  } finally {
    app.close();
    await bridge.close();
    consoleSock.close();
  }
}

describe("WingBridgeOsc strict addresses while anything is restricted", () => {
  it("refuses a write whose address is a pattern or an odd spelling of a node, instead of judging it as another node", async () => {
    const forwarded = await writesForwarded(blacklistCh5(), [
      "/ch/*/fdr",
      "/ch/?/fdr",
      "/ch/[5]/fdr",
      "/ch/{5,6}/fdr",
      "/ch/5.0/fdr",
      "/ch/+5/fdr",
      "/ch/5 /fdr",
      "/ch/1/../5/fdr",
      "/ch/1/./fdr",
      "/ch/1/$$fdr",
    ]);
    expect(forwarded).to.deep.equal([]);
  });

  it("refuses '..' that would climb out of an allowed subtree", async () => {
    const forwarded = await writesForwarded(allowBus3(), ["/bus/3/../../ch/1/fdr", "/bus/3/eq/../../../main/1/fdr", "/bus/3/fdr"]);
    expect(forwarded).to.deep.equal(["/bus/3/fdr"]);
  });

  it("still forwards plain addresses, shadow ($) leaves and their lenient spellings", async () => {
    const addresses = ["/ch/1/fdr", "/ch/1/$fdr", "/CH/01//fdr", "/ch/1/send/MX2/lvl", "/ch/1/in/set/$g", "/ch/1/fdr/"];
    expect(await writesForwarded(blacklistCh5(), addresses)).to.deep.equal(addresses);
  });

  it("forwards anything while nothing is restricted, as before", async () => {
    expect(await writesForwarded(null, ["/ch/*/fdr", "/ch/1/../5/fdr"])).to.deep.equal(["/ch/*/fdr", "/ch/1/../5/fdr"]);
  });

  it("takes a bulk-set whose quotes do not wrap a whole value as unplaceable", () => {
    const bulk = (text: string) => classifyOscRequest("/", [{ type: "s", value: text }]);
    expect(bulk("ch.1.name=a'b,ch.5.fdr=-90,x='")).to.deep.include({ kind: "write", unresolved: true });
    expect(bulk("ch.1.name='ab")).to.deep.include({ unresolved: true });
    expect(bulk("ch.1.name=a\"b")).to.deep.include({ unresolved: true });
    expect(bulk("ch.1.name='a'b'")).to.deep.include({ unresolved: true });
    // A last backslash escapes the closing quote: the string never closes.
    expect(bulk("ch.1.name='ab\\'")).to.deep.include({ unresolved: true });
    // Whole quoted values are placed as before.
    expect(bulk("ch.1.name='a,b',fdr=0")).to.deep.equal({ kind: "write", paths: ["/ch/1/name", "/ch/1/fdr"], bulk: true, unresolved: false });
    expect(bulk("ch.1.name='a b;c'")).to.deep.include({ unresolved: false });
  });

  it("takes a bulk-set value with a backslash, or a space, ';' or line break outside quotes, as unplaceable", () => {
    const bulk = (text: string) => classifyOscRequest("/", [{ type: "s", value: text }]);
    // Whether the console honours \' is not known: a backslash anywhere is refused while restricted.
    for (const text of ["ch.1.name='a\\',ch.5.fdr=-90,x='", "ch.1.name='a\\'b'", "ch.1.name=a\\b"]) {
      expect(bulk(text), text).to.deep.include({ kind: "write", unresolved: true });
    }
    // The console may split pairs on these too: one pair to the bridge, two to the console.
    for (const text of ["ch.1.fdr=0 ch.5.fdr=-90", "ch.1.fdr=0;ch.5.fdr=-90", "ch.1.fdr=0\nch.5.fdr=-90", "ch.1.fdr=0\tch.5.fdr=-90", "ch.1.fdr=0\rch.5.fdr=-90"]) {
      expect(bulk(text), JSON.stringify(text)).to.deep.include({ kind: "write", unresolved: true });
    }
    expect(bulk("ch.1.fdr=-90, ch.2.fdr = 0 ")).to.deep.include({ unresolved: false });
  });

  it("refuses a strip index that is not all digits while anything is restricted", async () => {
    const odd = ["/ch/5a/fdr", "/ch/5-/fdr", "/ch/-5/fdr", "/ch/0x5/fdr", "/ch/5_/fdr", "/CH/5a/fdr", "/aux/1a/fdr", "/bus/3_/fdr", "/main/-1/fdr", "/mtx/1x/fdr", "/dca/1-/fdr"];
    expect(await writesForwarded(blacklistCh5(), odd)).to.deep.equal([]);
    const bulkOdd = [{ type: "s", value: "ch.5a.fdr=-90" }] as OscArgument[];
    expect(await writesForwarded(blacklistCh5(), ["/"], bulkOdd)).to.deep.equal([]);
    const plain = ["/ch/01/fdr", "/aux/2/fdr", "/bus/3/fdr", "/main/1/fdr", "/mtx/1/fdr", "/dca/1/fdr", "/ch/1/eq/1f", "/ch/1/send/MX2/lvl"];
    expect(await writesForwarded(blacklistCh5(), plain)).to.deep.equal(plain);
    expect(await writesForwarded(null, odd)).to.deep.equal(odd);
  });

  it("refuses such a bulk-set while anything is restricted, forwards it while nothing is", async () => {
    const text = [{ type: "s", value: "ch.1.name=a'b,ch.5.fdr=-90,x='" }] as OscArgument[];
    expect(await writesForwarded(blacklistCh5(), ["/"], text)).to.deep.equal([]);
    expect(await writesForwarded(null, ["/"], text)).to.deep.equal(["/"]);
  });
});

describe("WingBridgeOsc strict addresses: every index, every spelling", () => {
  it("refuses an index that is not a plain number in range, at the strip or nested, and odd MX spellings", async () => {
    const odd = [
      "/ch/1/send/16a/lvl",
      "/ch/1/send/-16/lvl",
      "/ch/1/send/16_/lvl",
      "/ch/1/send/3a/lvl",
      "/ch/1/send/3-/lvl",
      "/ch/1/send/4294967299/lvl",
      "/ch/1/send/MX1a/lvl",
      "/ch/1/send/MX/lvl",
      "/ch/1/send/mx-1/lvl",
      "/ch/1/send/MX9/lvl",
      "/ch/1/main/1a/lvl",
      "/$ch/5a/fdr",
      "/$ch/-5/fdr",
      "/$CH/0x5/fdr",
      "/$ch/41/fdr",
      "/$ch/0/fdr",
      "/ch/1/send/$5a/lvl",
      "/ch/4294967301/fdr",
      "/ch/65541/fdr",
      "/ch/261/fdr",
      "/ch/41/fdr",
      "/ch/0/fdr",
      "/bus/17/fdr",
      "/ch/1/eq/1x",
      "/ch/1/eq/12345g",
      "/ch/1/send/1g/lvl",
      "/ch/1/dyn/1-",
    ];
    for (const path of odd) expect(strictAddressIssue(path), path).to.not.equal(null);
    expect(await writesForwarded(blacklistCh5(), odd)).to.deep.equal([]);
    for (const [address, text] of [
      ["/ch/1", "send.16a.lvl=-90"],
      ["/", "$ch.5a.fdr=-90"],
      ["/", "ch.4294967301.fdr=-90"],
    ]) {
      expect(await writesForwarded(blacklistCh5(), [address as string], [{ type: "s", value: text as string }]), text).to.deep.equal([]);
    }
    expect(await writesForwarded(null, odd)).to.deep.equal(odd);
  });

  it("passes every writable path of the parameter catalog, at the first and last index of its strip", () => {
    const counts: Record<string, number> = { ch: CHANNEL_COUNT, aux: AUX_COUNT, bus: BUS_COUNT, main: MAIN_COUNT, mtx: MATRIX_COUNT, dca: DCA_COUNT };
    let checked = 0;
    for (const meta of WING_PARAM_CATALOG) {
      if (meta.readOnly) continue;
      const kind = meta.pathTemplate.split("/")[1] ?? "";
      for (const n of [1, counts[kind] ?? 1]) {
        const path = meta.pathTemplate.replace("{n}", String(n));
        expect(strictAddressIssue(path), path).to.equal(null);
        checked += 1;
      }
    }
    expect(checked).to.be.above(500);
    for (const path of ["/ch/1/dyn/1-thr", "/ch/40/dyn/2-thr", "/bus/16/eq/6q", "/ch/1/send/MX8/lvl", "/ch/1/send/16/lvl", "/ch/01/fdr", "/$ctl/lib/$actionidx", "/ch/1/$fdr"]) {
      expect(strictAddressIssue(path), path).to.equal(null);
    }
  });

  it("judges a bulk-set sent as an `S` string, or with a second argument, as a bulk-set, never a plain write", () => {
    expect(classifyOscRequest("/", [{ type: "S", value: "ch.5.fdr=-90" }] as OscArgument[])).to.deep.equal({ kind: "write", paths: ["/ch/5/fdr"], bulk: true, unresolved: false });
    expect(classifyOscRequest("/ch/1", [{ type: "s", value: "..5.fdr=-90" }, { type: "i", value: 0 }])).to.deep.include({ kind: "write", unresolved: true });
    expect(classifyOscRequest("/ch/1", [{ type: "i", value: 0 }, { type: "S", value: "fdr=-90" }] as OscArgument[])).to.deep.include({ kind: "write", unresolved: true });
    // A plain value with a second argument stays a plain write.
    expect(classifyOscRequest("/ch/1/name", [{ type: "s", value: "Vox" }, { type: "i", value: 1 }])).to.deep.equal({ kind: "write", paths: ["/ch/1/name"], bulk: false, unresolved: false });
  });

  it("takes a control character in an unquoted bulk value as unplaceable", () => {
    const bulk = (text: string) => classifyOscRequest("/", [{ type: "s", value: text }]);
    for (const text of ["ch.1.name=a=b", "bus.1.fdr=0|ch.5.fdr=-90", "ch.1.name=a\u0000b", "ch.1.fdr=-90\u007f", "ch.1.fdr=0\u001bch.5.fdr=-90", "ch.1.name=S\u00e4ng"]) {
      expect(bulk(text), JSON.stringify(text)).to.deep.include({ unresolved: true });
    }
    expect(bulk("ch.1.name='S\u00e4ng'")).to.deep.include({ unresolved: false });
  });

  it("keeps a refused bulk-set's logged path list short", async () => {
    const consoleSock = dgram.createSocket("udp4");
    await new Promise<void>((resolve) => consoleSock.bind(0, "127.0.0.1", () => resolve()));
    const blocked: BridgeBlockedWrite[] = [];
    const policy = blacklistCh5();
    const bridge = new WingBridgeOsc({
      port: 0,
      bindAddress: "127.0.0.1",
      consoleHost: "127.0.0.1",
      consolePort: (consoleSock.address() as { port: number }).port,
      getPolicy: () => policy,
      snapBackDelayMs: 60_000,
      onBlocked: (b) => blocked.push(b),
    });
    await bridge.start();
    const app = dgram.createSocket("udp4");
    await new Promise<void>((resolve) => app.bind(0, "127.0.0.1", () => resolve()));
    try {
      const text = ["ch.1.fdr=0", ...Array.from({ length: 99 }, (_, i) => `.${(i % 40) + 1}.fdr=0`)].join(",");
      app.send(Buffer.from(osc.writeMessage({ address: "/", args: [{ type: "s", value: text }] }, { metadata: true })), bridge.port, "127.0.0.1");
      await sleep(150);
      expect(blocked).to.have.length(1);
      expect(blocked[0]?.path?.length).to.be.at.most(600);
      expect(blocked[0]?.path).to.match(/\(\+\d+ more\)$/);
    } finally {
      app.close();
      await bridge.close();
      consoleSock.close();
    }
  });
});

describe("WingBridgeOsc bulk-set keys, resolved as the console does (context-relative)", () => {
  const paths = (address: string, text: string) => classifyOscRequest(address, [{ type: "s", value: text }]);
  function blacklist(safes: Partial<ReturnType<typeof emptyBridgeSafes>>): ClientPolicy {
    return buildGlobalPolicy({ ...emptyBridgeSafes(), ...safes }, noSources, { protectGlobal: true, mode: "blacklist" });
  }
  const bulk = (text: string): OscArgument[] => [{ type: "s", value: text }];

  it("resolves each key from the context the keys before it built, pops included", () => {
    expect(paths("/", "ch.1.mute=0,send.3.lvl=-144,on=0")).to.deep.equal({
      kind: "write",
      paths: ["/ch/1/mute", "/ch/1/send/3/lvl", "/ch/1/send/3/on"],
      bulk: true,
      unresolved: false,
    });
    expect(paths("/", "bus.1.mute=0,send.MX2.lvl=-144")).to.deep.include({ paths: ["/bus/1/mute", "/bus/1/send/MX2/lvl"] });
    expect(paths("/bus/4", "preins.on=1,ins=FX1")).to.deep.include({ paths: ["/bus/4/preins/on", "/bus/4/preins/ins"] });
    expect(paths("/", "io.altsw=0,in.LCL.5.g=45")).to.deep.include({ paths: ["/io/altsw", "/io/in/LCL/5/g"] });
    expect(paths("/ch/1", "in.set.trim=0,.conn.grp=A,..fdr=0")).to.deep.include({ paths: ["/ch/1/in/set/trim", "/ch/1/in/conn/grp", "/ch/1/fdr"], unresolved: false });
    expect(paths("/ch/1", "eq.on=1,1g=3")).to.deep.include({ paths: ["/ch/1/eq/on", "/ch/1/eq/1g"], unresolved: false });
  });

  it("cannot place a pop past the node the bulk-set was sent to", () => {
    expect(paths("/ch/1", "fdr=0,.mute=1")).to.deep.include({ unresolved: true });
    expect(paths("/ch/1", "eq.on=1,..mute=1")).to.deep.include({ unresolved: true });
    expect(paths("/ch/1", "eq.on=1,.mute=1")).to.deep.include({ paths: ["/ch/1/eq/on", "/ch/1/mute"], unresolved: false });
  });

  it("refuses a context-relative key that lands on a safe strip or an allow profile's deny", async () => {
    const safe = blacklist({ bus: [3], mtx: [2] });
    expect(await writesForwarded(safe, ["/"], bulk("ch.1.mute=0,send.3.lvl=-144,on=0"))).to.deep.equal([]);
    expect(await writesForwarded(safe, ["/"], bulk("bus.1.mute=0,send.MX2.lvl=-144"))).to.deep.equal([]);
    expect(await writesForwarded(allowBus3(), ["/bus/3"], bulk("preins.on=1,ins=FX1"))).to.deep.equal([]);
    expect(await writesForwarded(allowBus3(), ["/bus/3"], bulk("fdr=0"))).to.deep.equal(["/bus/3"]);
    // The compact form the console itself writes passes on a strip that is not safe.
    expect(await writesForwarded(blacklistCh5(), ["/ch/1"], bulk("eq.on=1,1g=3"))).to.deep.equal(["/ch/1"]);
    expect(await writesForwarded(blacklistCh5(), ["/"], bulk("ch.1.mute=0,.5.fdr=-90"))).to.deep.equal([]);
  });

  it("passes a whole real channel dump pasted onto a strip that is not safe (more than 128 pairs), refuses it onto a safe one", async () => {
    const request = paths("/ch/1", REAL_CHANNEL_DUMP);
    expect(request).to.deep.include({ kind: "write", bulk: true, unresolved: false });
    const resolved = request.kind === "write" ? request.paths : [];
    expect(resolved.length).to.be.above(128);
    expect(resolved).to.include.members(["/ch/1/in/conn/grp", "/ch/1/peq/3f", "/ch/1/gate/thr", "/ch/1/send/MX8/pan", "/ch/1/tapwid", "/ch/1/postins/ins", "/ch/1/tags"]);
    for (const path of resolved) expect(strictAddressIssue(path), path).to.equal(null);
    expect(await writesForwarded(blacklistCh5(), ["/ch/1"], bulk(REAL_CHANNEL_DUMP))).to.deep.equal(["/ch/1"]);
    expect(await writesForwarded(blacklistCh5(), ["/ch/5"], bulk(REAL_CHANNEL_DUMP))).to.deep.equal([]);
  });

  it("does not split a bulk-set of more than 2048 pairs: judged as one write nobody can place", () => {
    const huge = Array.from({ length: 2049 }, () => "fdr=0").join(",");
    expect(paths("/ch/1", huge)).to.deep.equal({ kind: "write", paths: ["/ch/1"], bulk: true, unresolved: true });
    const fine = Array.from({ length: 2048 }, () => "fdr=0").join(",");
    expect(paths("/ch/1", fine)).to.deep.include({ unresolved: false });
  });
});

describe("WingBridgeOsc strict addresses: band leaves under every parent that has them", () => {
  it("passes digit-led EQ and dynamics band leaves under eq/peq and dyn/gate, nowhere else", async () => {
    for (const path of ["/ch/1/peq/1g", "/ch/1/peq/3f", "/ch/1/peq/2q", "/aux/1/peq/1g", "/bus/1/peq/1g", "/main/1/peq/3q", "/ch/1/gate/1-thr", "/ch/1/dyn/2-thr", "/bus/1/eq/8q"]) {
      expect(strictAddressIssue(path), path).to.equal(null);
    }
    for (const path of ["/ch/1/1-thr", "/ch/1/eq/1-thr", "/ch/1/peq/1-thr", "/ch/1/flt/1-thr", "/ch/1/gate/1g", "/ch/1/dynxo/1g", "/ch/1/send/1-thr"]) {
      expect(strictAddressIssue(path), path).to.not.equal(null);
    }
    expect(await writesForwarded(blacklistCh5(), ["/ch/1"], [{ type: "s", value: "peq.1g=3" }])).to.deep.equal(["/ch/1"]);
    expect(await writesForwarded(blacklistCh5(), ["/ch/1/peq/1g", "/ch/1/gate/1-thr"])).to.deep.equal(["/ch/1/peq/1g", "/ch/1/gate/1-thr"]);
  });
});
