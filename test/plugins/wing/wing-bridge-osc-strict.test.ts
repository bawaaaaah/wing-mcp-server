import { expect } from "chai";
import dgram from "node:dgram";
import osc from "osc";
import type { OscArgument } from "osc";
import { WingBridgeOsc, classifyOscRequest } from "../../../src/plugins/wing/wing-bridge-osc.js";
import { buildClientPolicy, buildGlobalPolicy, buildSafeRules, policyFromRules, type ClientPolicy } from "../../../src/plugins/wing/wing-bridge-safes.js";
import { BridgeProfileSchema, emptyBridgeSafes } from "../../../src/plugins/wing/wing-config.js";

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
    expect(bulk("ch.1.name='a,b',ch.1.fdr=0")).to.deep.equal({ kind: "write", paths: ["/ch/1/name", "/ch/1/fdr"], bulk: true, unresolved: false });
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
