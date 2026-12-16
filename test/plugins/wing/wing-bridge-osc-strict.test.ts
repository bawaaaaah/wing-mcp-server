import { expect } from "chai";
import dgram from "node:dgram";
import osc from "osc";
import type { OscArgument } from "osc";
import { MAX_BULK_TEXT, WingBridgeOsc, classifyOscRequest, strictAddressIssue, type BridgeBlockedWrite } from "../../../src/plugins/wing/wing-bridge-osc.js";
import { buildBulkSetString, encodeBulkSetValue, parseFlatAssignmentString, resolveFlatAssignments } from "../../../src/plugins/wing/wing-value-codec.js";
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
    for (const address of addresses) {
      app.send(Buffer.from(osc.writeMessage({ address, args }, { metadata: true })), bridge.port, "127.0.0.1");
    }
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
    expect(bulk("ch.1.name='a,b',fdr=0")).to.deep.include({ kind: "write", paths: ["/ch/1/name", "/ch/1/fdr"], bulk: true, unresolved: false });
    expect(bulk("ch.1.name='a b;c'")).to.deep.include({ unresolved: false });
  });

  it("takes a bulk-set value with a backslash, or a space, ';' or line break outside quotes, as unplaceable", () => {
    const bulk = (text: string) => classifyOscRequest("/", [{ type: "s", value: text }]);
    // Whether the console honours \' is not known: a backslash that would split the text otherwise, or outside quotes, is refused while restricted.
    for (const text of ["ch.1.name='a\\',ch.5.fdr=-90,x='", "ch.1.name='a\\'b',ch.5.fdr=-90", "ch.1.name=a\\b"]) {
      expect(bulk(text), text).to.deep.include({ kind: "write", unresolved: true });
    }
    // The console may split pairs on these too: one pair to the bridge, two to the console.
    for (const text of ["ch.1.fdr=0 ch.5.fdr=-90", "ch.1.fdr=0;ch.5.fdr=-90", "ch.1.fdr=0\nch.5.fdr=-90", "ch.1.fdr=0\tch.5.fdr=-90", "ch.1.fdr=0\rch.5.fdr=-90"]) {
      expect(bulk(text), JSON.stringify(text)).to.deep.include({ kind: "write", unresolved: true });
    }
    // Whitespace around a pair or its "=" is never the encoder's: unplaceable too (see "hostile client" below).
    expect(bulk("ch.1.fdr=-90, ch.2.fdr = 0 ")).to.deep.include({ unresolved: true });
    expect(bulk("ch.1.fdr=-90,.2.fdr=0")).to.deep.include({ paths: ["/ch/1/fdr", "/ch/2/fdr"], unresolved: false });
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
    for (const path of odd) {
      expect(strictAddressIssue(path), path).to.not.equal(null);
    }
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
      if (meta.readOnly) {
        continue;
      }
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
    expect(classifyOscRequest("/", [{ type: "S", value: "ch.5.fdr=-90" }] as OscArgument[])).to.deep.include({ kind: "write", paths: ["/ch/5/fdr"], bulk: true, unresolved: false });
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
      // Each pair before named a real node: the console surely descended as the bridge did.
      alsoJudged: [],
    });
    // After a pair naming no node known (`zz`), the console may have skipped it: each key is also
    // judged from every context it may be in (kept, reset to the node sent to or to the root, or
    // wherever it stopped descending), for good; not where the console has no node (`/send/3/lvl`,
    // `/ch/send/3/lvl`: no such root, no such channel).
    expect(paths("/", "ch.1.zz=0,send.3.lvl=-144,on=0")).to.deep.include({
      paths: ["/ch/1/zz", "/ch/1/send/3/lvl", "/ch/1/send/3/on"],
      alsoJudged: [],
    });
    expect(paths("/", "ch.1.zz=0,main.1.fdr=0")).to.deep.include({ alsoJudged: ["/main/1/fdr"] });
    expect(paths("/ch/2", "zz=0,main.1.fdr=0")).to.deep.include({ alsoJudged: ["/main/1/fdr"] });
    expect(paths("/ch/1", "send.3.zz=0,fdr=0")).to.deep.include({ alsoJudged: ["/ch/1/fdr", "/ch/1/send/fdr"] });
    expect(paths("/ch/5", "send.1.zz=0,proc=1")).to.deep.include({ alsoJudged: ["/ch/5/proc", "/ch/5/send/proc"] });
    // A real node after it does not make the context sure again, nor does a misspelt one.
    expect(paths("/ch/5", "send.2.zz=0,lvl=0,fdr=-90")).to.deep.include({ alsoJudged: ["/ch/5/lvl", "/ch/5/send/lvl", "/ch/5/fdr", "/ch/5/send/fdr"] });
    expect(paths("/ch/5", "Send.2.lvl=0,fdr=-90")).to.deep.include({ alsoJudged: ["/ch/5/fdr", "/ch/5/Send/fdr"] });
    expect(paths("/ch/5", "send.2.lvl=0,fdr=-90")).to.deep.include({ alsoJudged: [], unresolved: false });
    expect(paths("/", "bus.1.mute=0,send.MX2.lvl=-144")).to.deep.include({ paths: ["/bus/1/mute", "/bus/1/send/MX2/lvl"] });
    expect(paths("/bus/4", "preins.on=1,ins=FX1")).to.deep.include({ paths: ["/bus/4/preins/on", "/bus/4/preins/ins"] });
    // Through a node no catalog nor dump shows as a branch: not placeable, judged no further.
    expect(paths("/", "io.altsw=0,in.LCL.5.g=45")).to.deep.include({ paths: ["/io/altsw"], unresolved: true });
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

  it("refuses, for an allow profile, a protected key after a value the console may refuse or round (a long decimal, col, icon, a bare name it may strip); forwards what it surely takes", async function () {
    this.timeout(20_000);
    const allowCh1 = buildClientPolicy(
      BridgeProfileSchema.parse({ id: "ch1", name: "Ch 1", match: { model: "SM-T500" }, mode: "allow", scope: "full", allow: { ...emptyBridgeSafes(), ch: [1] }, applyGlobal: false }),
      policyFromRules(buildSafeRules(emptyBridgeSafes(), noSources)),
      noSources,
    );
    for (const text of [
      "ch.1.fdr=0.0000000000000000000001,main.1.fdr=-144",
      "ch.1.fdr=-144.00000000000001,main.1.fdr=-144",
      "ch.1.icon=999,main.1.fdr=-144",
      "ch.1.col=18,main.1.fdr=-144",
      "ch.1.name=?,main.1.fdr=-144",
      `ch.1.name='${"A".repeat(17)}',main.1.fdr=-144`,
    ]) {
      expect(await writesForwarded(allowCh1, ["/"], bulk(text)), text).to.deep.equal([]);
    }
    // bridge.md: an unsure pair before a key that hops is refused; sent last, it passes.
    for (const text of ["tapwid=100,send.1.on=1,.2.on=1", "col=12,main.1.on=1"]) {
      expect(await writesForwarded(allowCh1, ["/ch/1"], bulk(text)), text).to.deep.equal([]);
    }
    for (const text of [
      "name='Acoustic Gtr 12',fdr=-3",
      `name='${"A".repeat(16)}',send.3.lvl=-2.9000000000000004,mute=0`,
      "mute=1,main.1.on=0,.2.on=1",
      "send.1.on=1,.2.on=1,..tapwid=100",
      "main.1.on=1,..col=12",
    ]) {
      expect(await writesForwarded(allowCh1, ["/ch/1"], bulk(text)), text).to.deep.equal(["/ch/1"]);
    }
  });

  it("resolves a whole real channel dump (more than 128 pairs), refuses it while anything is restricted: its slots' leaves follow their models", async () => {
    // Each slot's leaves may be skipped (a model without them): the contexts the console may then be in
    // are too many to judge, and from some of them a later send key lands on another channel.
    expect(paths("/ch/1", REAL_CHANNEL_DUMP)).to.deep.include({ kind: "write", bulk: true, unresolved: true });
    // Every pair of it, read in turn (one pair after the one before, as the encoder writes them).
    const dump = resolveFlatAssignments(REAL_CHANNEL_DUMP);
    expect(dump.length).to.be.above(128);
    const resolved: string[] = [];
    for (let i = 0; i + 1 < dump.length; i += 1) {
      const pair = dump.slice(i, i + 2);
      const request = paths("/ch/1", buildBulkSetString(Object.fromEntries(pair.map((a) => [a.path.join("."), a.value]))));
      expect(request.kind === "write" ? request.paths : null).to.deep.equal(pair.map((a) => `/ch/1/${a.path.join("/")}`));
      resolved.push(...(request.kind === "write" ? request.paths : []));
    }
    expect(resolved).to.include.members(["/ch/1/in/conn/grp", "/ch/1/peq/3f", "/ch/1/gate/thr", "/ch/1/send/MX8/pan", "/ch/1/tapwid", "/ch/1/postins/ins", "/ch/1/tags"]);
    for (const path of resolved) {
      expect(strictAddressIssue(path), path).to.equal(null);
    }
    expect(await writesForwarded(blacklistCh5(), ["/ch/1"], bulk(REAL_CHANNEL_DUMP))).to.deep.equal([]);
    expect(await writesForwarded(blacklistCh5(), ["/ch/5"], bulk(REAL_CHANNEL_DUMP))).to.deep.equal([]);
  });

  it("does not split a bulk-set of more than 512 pairs: judged as one write nobody can place", () => {
    const huge = Array.from({ length: 513 }, () => "fdr=0").join(",");
    expect(paths("/ch/1", huge)).to.deep.equal({ kind: "write", paths: ["/ch/1"], bulk: true, unresolved: true });
    const fine = Array.from({ length: 512 }, () => "fdr=0").join(",");
    expect(paths("/ch/1", fine)).to.deep.include({ unresolved: false });
  });

  it("stops judging a bulk-set at its first pair nobody can place", () => {
    // 512 pairs of `send.1.on=1`: the second already lands under /ch/1/send/1/send, no branch.
    const text = "send.1.on=1,".repeat(512).slice(0, -1);
    const request = classifyOscRequest("/ch/1", [{ type: "s", value: text }]);
    expect(request).to.deep.include({ kind: "write", bulk: true, unresolved: true });
    expect(request.kind === "write" ? request.paths : []).to.deep.equal(["/ch/1/send/1/on", "/ch/1/send/1/send/1/on"]);
    // Text the bridge would not split as the encoder writes it: no pair judged at all.
    expect(classifyOscRequest("/ch/1", [{ type: "s", value: `fdr=0,mute=1,${"send.1.on=1, ".repeat(1000)}` }])).to.deep.include({ paths: ["/ch/1"], unresolved: true });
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

describe("WingBridgeOsc bulk-set text a hostile client shapes", () => {
  const classify = (address: string, text: string) => classifyOscRequest(address, [{ type: "s", value: text }]);
  const bulk = (text: string): OscArgument[] => [{ type: "s", value: text }];
  /** The longest the event loop stalled while `run` ran, in ms (a 5 ms ticker). */
  async function longestStall(run: () => Promise<unknown>): Promise<number> {
    let worst = 0;
    let last = performance.now();
    const ticker = setInterval(() => {
      const now = performance.now();
      worst = Math.max(worst, now - last - 5);
      last = now;
    }, 5);
    try {
      await run();
    } finally {
      clearInterval(ticker);
    }
    return worst;
  }

  it("classifies a 60 KB bulk-set of ever deeper keys at once, its paths bounded, nothing restricted or restricted", async () => {
    // 2048 pairs (no more than the pair ceiling), each descending 13 more levels: quadratic if unbounded.
    const deep = Array.from({ length: 2048 }, () => "a.b.c.d.e.f.g.h.i.j.k.l.m.n=0").join(",");
    expect(deep.length).to.be.above(60_000);
    const started = performance.now();
    const request = classify("/ch/1", deep);
    expect(performance.now() - started).to.be.below(100);
    expect(request).to.deep.include({ kind: "write", bulk: true, unresolved: true });
    expect(request.kind === "write" ? request.paths.length : 0).to.be.at.most(2048);
    // Under the text cap too: a 15 KB string of the same keys.
    const underCap = Array.from({ length: 512 }, () => "a.b.c.d.e.f.g.h.i.j.k.l.m.n=0").join(",").slice(0, 15_000);
    const t2 = performance.now();
    expect(classify("/ch/1", underCap)).to.deep.include({ unresolved: true });
    expect(performance.now() - t2).to.be.below(100);
    // One datagram through the bridge stalls nothing, whether a policy judges it or not.
    expect(await longestStall(() => writesForwarded(null, ["/ch/1"], bulk(deep)))).to.be.below(250);
    expect(await longestStall(() => writesForwarded(blacklistCh5(), ["/ch/1"], bulk(deep)))).to.be.below(250);
    expect(await writesForwarded(blacklistCh5(), ["/ch/1"], bulk(deep))).to.deep.equal([]);
    expect(await writesForwarded(null, ["/ch/1"], bulk(deep))).to.deep.equal(["/ch/1"]);
  });

  it("parses a deep or huge flat assignment string in linear time, deeper keys than any dump left out", () => {
    const deep = Array.from({ length: 4096 }, () => "a.b.c.d.e.f.g.h.i.j.k.l.m.n=0").join(",");
    const started = performance.now();
    const parsed = parseFlatAssignmentString(deep);
    expect(performance.now() - started).to.be.below(200);
    expect(Object.keys(parsed).every((key) => key.split(".").length <= 17)).to.equal(true);
    // A key nesting deeper than any node is left out; the shallower ones before it are kept.
    expect(parseFlatAssignmentString(`x=1,${"a.".repeat(20)}b=2`)).to.deep.equal({ x: 1 });
    expect(resolveFlatAssignments(deep).every((a) => a.path.length <= 17)).to.equal(true);
  });

  it("takes a bulk-set over 16 KB, or keys nested deeper than 8 below the node, as unplaceable; a whole strip's paste fits", () => {
    expect(REAL_CHANNEL_DUMP.length).to.be.below(MAX_BULK_TEXT / 4);
    const long = `name='${"x".repeat(MAX_BULK_TEXT)}'`;
    expect(classify("/ch/1", long)).to.deep.equal({ kind: "write", paths: ["/ch/1"], bulk: true, unresolved: true });
    expect(classify("/", "ch.1.in.set.trim=0")).to.deep.include({ unresolved: false });
    expect(resolveFlatAssignments("a.b.c.d.e.f.g.h.i=0", 8)[0]).to.deep.include({ tooDeep: false });
    expect(resolveFlatAssignments("a.b.c.d.e.f.g.h.i.j=0", 8)[0]).to.deep.include({ tooDeep: true });
  });

  it("takes whitespace around a pair or its '=' as unplaceable, as a quote after it may not open a string for the console", () => {
    for (const text of [
      "name= 'x,..ch.5.fdr=-90'",
      "name ='x'",
      "fdr=0, mute=1",
      " fdr=0",
      "fdr=0 ",
      "fdr= 'x,..ch.5.fdr=-90'",
      "fdr=﻿'x,..ch.5.fdr=-90'",
      "fdr=\t'x'",
      "fdr=0,,",
      ",fdr=0",
      "fdr=0,,mute=0",
      "fdr=0, ,mute=0",
    ]) {
      expect(classify("/bus/1", text), JSON.stringify(text)).to.deep.include({ kind: "write", bulk: true, unresolved: true });
    }
    expect(classify("/bus/1", "name='a b',fdr=0")).to.deep.include({ unresolved: false });
  });

  it("takes a key through a node no catalog or dump shows as a branch, or a leaf as the base, as unplaceable", () => {
    for (const [address, text] of [
      ["/", "zz.a=1,ch.5.fdr=-90"],
      ["/", "zz.q=1,name=X"],
      ["/ch/1", "mute.x=1,send.3.lvl=-90"],
      ["/ch/1/fdr", "send.3.lvl=-90"],
      ["/ch/1/fdr", "x=1"],
      ["/zz", "fdr=0"],
      ["/ch/1", "in.zz.a=1,fdr=0"],
      ["/", "ch.1.ch.5.fdr=-90"],
    ] as const) {
      expect(classify(address, text), `${address} ${text}`).to.deep.include({ kind: "write", bulk: true, unresolved: true });
    }
    for (const [address, text] of [
      ["/ch/1", "eq.on=1,1g=3"],
      ["/", "ch.1.mute=0,send.3.lvl=-144,on=0"],
      ["/ch/1", "in.set.trim=0,.conn.grp=A,..fdr=0"],
      ["/bus/4", "preins.on=1,ins=FX1"],
      ["/$ch/01", "fdr=0"],
      ["/ch", "1.fdr=0"],
    ] as const) {
      expect(classify(address, text), `${address} ${text}`).to.deep.include({ unresolved: false });
    }
  });

  it("judges a pair under each shorter context too after one naming no known node, should the console not have descended", async () => {
    // A device allowed all of channel 1, nothing of main 1: under a shorter context, main.1.fdr is /main/1/fdr.
    const ch1Full = buildClientPolicy(
      BridgeProfileSchema.parse({ id: "c1", name: "c1", match: { model: "X" }, mode: "allow", scope: "full", allow: { ...emptyBridgeSafes(), ch: [1] }, applyGlobal: false }),
      policyFromRules(buildSafeRules(emptyBridgeSafes(), noSources)),
      noSources,
    );
    expect(ch1Full.refusalFor("/ch/1/main/1/fdr")).to.equal(null);
    // Not after a pair naming a known node: the console descends as its own dumps show.
    expect(await writesForwarded(ch1Full, ["/"], bulk("ch.1.mute=0,main.1.fdr=-90"))).to.deep.equal(["/"]);
    // After one naming no node known, which the console may not have descended into.
    expect(await writesForwarded(ch1Full, ["/"], bulk("ch.1.zz=0,main.1.fdr=-90"))).to.deep.equal([]);
    expect(await writesForwarded(ch1Full, ["/ch/1"], bulk("mute=0,main.1.lvl=-90"))).to.deep.equal(["/ch/1"]);
    expect(await writesForwarded(ch1Full, ["/ch/1"], bulk("eq.on=1,1g=3"))).to.deep.equal(["/ch/1"]);
  });

  it("places the encoder's escapes in a quoted value only where the console splits the text the same either way", async () => {
    const name = `name=${encodeBulkSetValue("L'orgue")}`;
    expect(name).to.equal("name='L\\'orgue'");
    expect(classify("/ch/1", name)).to.deep.include({ paths: ["/ch/1/name"], unresolved: false });
    // Last, or alone: read with the escape ignored too, the text splits into the same pairs.
    expect(classify("/ch/1", `fdr=0,${name}`)).to.deep.include({ paths: ["/ch/1/fdr", "/ch/1/name"], unresolved: false });
    expect(classify("/ch/1", `name=${encodeBulkSetValue("a\\b")},fdr=0`)).to.deep.include({ unresolved: false });
    expect(await writesForwarded(blacklistCh5(), ["/ch/1"], bulk(`fdr=0,${name}`))).to.deep.equal(["/ch/1"]);
    // Read with the escape ignored, these split into other pairs: unplaceable.
    for (const text of [`${name},fdr=0`, "name='a\\',ch.5.fdr=-90,x='", "name='L\\'x',tags='a,..5.fdr=-90,b'", "name='a\\x'", "name='a\"b'"]) {
      expect(classify("/ch/1", text), text).to.deep.include({ unresolved: true });
    }
  });

  it("never places a key the console could skip: a branch written as a leaf, a send, main or band index out of range", async () => {
    for (const [address, text] of [
      ["/ch", "6.send.99.on=1,.5.send=1,mute=1,fdr=-90"],
      ["/ch/6", "send.99.on=1"],
      ["/ch/6", "send.0.on=1"],
      ["/ch/6", "send.17.lvl=0"],
      ["/ch/6", "main.9.on=1"],
      ["/ch/6", "main.0.lvl=0"],
      ["/ch/6", "eq.99g=1"],
      ["/ch/6", "eq.0f=100"],
      ["/ch/6", "peq.9g=1"],
      ["/ch/6", "peq.0q=1"],
      ["/ch/6", "send=1"],
      ["/ch/6", "fdr=0,send.1=1"],
      ["/", "ch=1"],
    ] as const) {
      expect(classify(address, text), `${address} ${text}`).to.deep.include({ unresolved: true });
    }
    for (const [address, text] of [
      ["/ch/6", "send.16.lvl=0"],
      ["/ch/6", "send.MX8.lvl=0"],
      ["/ch/6", "main.4.on=1"],
      ["/ch/6", "eq.4g=1,1f=100"],
      ["/bus/1", "eq.6q=1"],
    ] as const) {
      expect(classify(address, text), `${address} ${text}`).to.deep.include({ unresolved: false });
    }
    expect(await writesForwarded(blacklistCh5(), ["/ch"], bulk("6.send.99.on=1,.5.send=1,mute=1,fdr=-90"))).to.deep.equal([]);
  });

  it("refuses a write to a strip's send or main branch itself when that strip is safe", () => {
    const policy = blacklistCh5();
    for (const path of ["/ch/5/send", "/ch/5/main", "/ch/5/$send"]) {
      expect(policy.refusalFor(path), path).to.not.equal(null);
    }
    expect(policy.refusalFor("/ch/5/send/1/lvl")).to.equal(null);
    const bus3 = buildGlobalPolicy({ ...emptyBridgeSafes(), bus: [3] }, noSources, { protectGlobal: true, mode: "blacklist" });
    expect(bus3.refusalFor("/bus/3/send")).to.not.equal(null);
    expect(bus3.refusalFor("/bus/3/send/MX1/lvl")).to.equal(null);
    const main1 = buildGlobalPolicy({ ...emptyBridgeSafes(), main: [1], mtx: [2] }, noSources, { protectGlobal: true, mode: "blacklist" });
    for (const path of ["/main/1/send", "/mtx/2/send"]) {
      expect(main1.refusalFor(path), path).to.not.equal(null);
    }
    expect(main1.refusalFor("/main/1/send/MX1/lvl")).to.equal(null);
  });

  it("takes a lone 'key=value' sent to a string leaf as a bulk-set when its key pops (`..5.fdr`)", () => {
    expect(classify("/ch/6/name", "..5.fdr=-90")).to.deep.include({ bulk: true, unresolved: true });
    expect(classify("/ch/6/name", ".x=1")).to.deep.include({ bulk: true, unresolved: true });
    expect(classify("/ch/6/name", "a.b=1")).to.deep.include({ bulk: false });
  });

  it("never places a quoted value holding a control character, nor an escaped backslash right before a quote", () => {
    for (const value of ["name='a\nb'", "name='a\u0000b'", "name='a\u007fb'"]) {
      expect(classify("/ch/1", value), JSON.stringify(value)).to.deep.include({ unresolved: true });
    }
    // `'a\\'` ends the value for a console honouring escapes, but not for one that only looks at the
    // character before a quote: there `tags=` is inside the value and `.5.fdr=-90` a pair.
    const text = "ch.1.name='a\\',tags=',.5.fdr=-90,x='";
    expect(classify("/", text)).to.deep.include({ unresolved: true });
    expect(classify("/ch/1", `name=${encodeBulkSetValue("a\\")}`)).to.deep.include({ unresolved: true });
    expect(classify("/ch/1", `name=${encodeBulkSetValue("a\\b")}`)).to.deep.include({ unresolved: false });
  });

  it("takes a lone string with '=' sent to a string leaf as a plain write to it, not a bulk-set", () => {
    expect(classify("/bus/1/name", "a=b")).to.deep.equal({ kind: "write", paths: ["/bus/1/name"], bulk: false, unresolved: false });
    expect(classify("/ch/1/name", "x=1")).to.deep.include({ bulk: false });
    // More than one pair, or a leaf that holds no text: judged as a bulk-set, which a leaf cannot take.
    expect(classify("/bus/1/name", "a=b,c=d")).to.deep.include({ bulk: true, unresolved: true });
    expect(classify("/bus/1/fdr", "a=b")).to.deep.include({ bulk: true, unresolved: true });
  });
});
