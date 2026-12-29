// shared/console-host.ts reads a host without Node, for the dashboard: its IP and punycode readings are
// checked against Node's own, and the two clash checks built on it against each other.

import { expect } from "chai";
import net from "node:net";
import { domainToASCII } from "node:url";
import { canonicalHost, isIP, normalizePeerHost, resolverSpelling } from "../../shared/console-host.js";
import { syncPeerHostClash } from "../../src/plugins/wing/wing-config.js";
import { peerIsConsoleA } from "../../web/src/pages/sync-model.js";

/** Strings drawn from `parts`, the same ones at every run. */
function* drawn(parts: readonly string[], count: number, longest: number): Generator<string> {
  let seed = 20_26;
  const next = (below: number): number => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    return Math.floor((seed / 2_147_483_648) * below);
  };
  for (let i = 0; i < count; i += 1) {
    yield Array.from({ length: 1 + next(longest) }, () => parts[next(parts.length)]).join("");
  }
}

describe("shared/console-host: Node's readings, without Node", () => {
  it("isIP is net.isIP, on addresses and on what looks like one", () => {
    const known = ["127.0.0.1", "256.1.1.1", "01.2.3.4", "1.2.3", "1.2.3.4.", "1.2.3.4.5", "::", "::1", "fe80::1%eth0", "fe80::1%", "[::1]", "::ffff:10.0.0.2", "1:2:3:4:5:6:7:8", "1:2:3:4:5:6:7:8:9", "wing.local", ""];
    for (const host of [...known, ...drawn(["::", "1", ":", "ffff", "127.0.0.1", "%", "eth0", "01", ".", "fe80", "12345", "0", "255", "]"], 20_000, 12)]) {
      expect(isIP(host), JSON.stringify(host)).to.equal(net.isIP(host) !== 0);
    }
  });

  it("a non-ASCII name goes through url.domainToASCII's own punycode, and is kept as typed when it has none", () => {
    for (const host of ["école.local", "ÉCOLE.local", "faß.de", "wing。local", "ｗｉｎｇ", ...drawn(["é", "ß", "。", "ｘ", "a", "B", "1", ".", "-", "_", "/", "?", "#", ":", "@", "%", "[", "\u200d", "💥", "\ud800", "xn--", "²", "א"], 20_000, 6)]) {
      if (!/[^\x00-\x7f]/.test(host) || /\s/.test(host) || /^\[[^\]]*\]$/.test(host)) {
        continue;
      }
      expect(normalizePeerHost(host), JSON.stringify(host)).to.equal(domainToASCII(host) || host);
    }
  });

  it("an address with a zone has no compressed form: kept as typed", () => {
    expect(resolverSpelling("FE80:0::1%Eth0")).to.equal("fe80:0::1%eth0");
  });
});

describe("Console B is console A: the dashboard's check and the server's", () => {
  // Each spelling with the console it names; two of one name are one console for both checks.
  const SPELLINGS: readonly (readonly [host: string, name: string])[] = [
    ["wing-a.local", "a"],
    [" WING-A.local. ", "a"],
    ["wing-b.local", "b"],
    ["École.local", "école"],
    ["xn--cole-9oa.local", "école"],
    ["10.0.0.2", "10.0.0.2"],
    ["10.0.2", "10.0.0.2"],
    ["0x0a.2", "10.0.0.2"],
    ["::ffff:10.0.0.2", "10.0.0.2"],
    ["[::FFFF:a00:2]", "10.0.0.2"],
    ["10.0.0.3", "10.0.0.3"],
    ["fe80::1", "fe80::1"],
    ["[FE80:0::0001]", "fe80::1"],
    ["localhost", "here"],
    ["LocalHost.", "here"],
    ["wing.localhost", "here"],
    ["127.0.0.1", "here"],
    ["127.0.0.2", "here"],
    ["127.1", "here"],
    ["0x7f000001", "here"],
    ["::1", "here"],
    ["[0:0:0:0:0:0:0:1]", "here"],
    ["0.0.0.0", "here"],
    ["::", "here"],
    ["localhost.localdomain", "here"],
    ["127.wing.local", "a name starting with 127."],
    ["localhost.lan", "a name starting with localhost."],
    ["256.1", "not an address"],
  ];

  it("agree on every pair of spellings, and only when the ports match", () => {
    for (const [a, nameOfA] of SPELLINGS) {
      for (const [b, nameOfB] of SPELLINGS) {
        const pair = `${JSON.stringify(a)} and ${JSON.stringify(b)}`;
        const sync = { enabled: true, peerHost: b, peerOscPort: 2223 };
        expect(peerIsConsoleA(sync, { host: a, oscPort: 2223 }), pair).to.equal(nameOfA === nameOfB);
        expect(syncPeerHostClash(a, sync, 2223) !== null, `${pair}, on the server`).to.equal(nameOfA === nameOfB);
        expect(peerIsConsoleA(sync, { host: a, oscPort: 2224 }), `${pair}, other port`).to.equal(false);
        expect(syncPeerHostClash(a, sync, 2224), `${pair}, other port, on the server`).to.equal(null);
      }
    }
  });

  it("no address is no console: never the same one", () => {
    for (const blank of ["", "  "]) {
      expect(peerIsConsoleA({ peerHost: blank, peerOscPort: 2223 }, { host: "", oscPort: 2223 })).to.equal(false);
      expect(syncPeerHostClash("", { enabled: true, peerHost: blank, peerOscPort: 2223 }, 2223)).to.equal(null);
    }
    expect(canonicalHost(" ")).to.equal("");
  });
});
