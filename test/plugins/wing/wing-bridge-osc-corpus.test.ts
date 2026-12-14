import { expect } from "chai";
import { classifyOscRequest, DUMP_LEAVES, MAX_REMEMBERED_PATHS, rememberedPathCount, strictAddressIssue } from "../../../src/plugins/wing/wing-bridge-osc.js";
import { buildClientPolicy, buildGlobalPolicy, buildSafeRules, policyFromRules, type ClientPolicy } from "../../../src/plugins/wing/wing-bridge-safes.js";
import { BridgeProfileSchema, emptyBridgeSafes } from "../../../src/plugins/wing/wing-config.js";
import { WING_PARAM_CATALOG, type WingParamMeta } from "../../../src/plugins/wing/wing-param-catalog.js";
import { buildBulkSetString, resolveFlatAssignments } from "../../../src/plugins/wing/wing-value-codec.js";
import { REAL_CHANNEL_DUMP } from "./wing-channel-dump.fixture.js";

const noSources = () => ({ main: null, alt: null });
const open = policyFromRules(buildSafeRules(emptyBridgeSafes(), noSources));
const profile = (o: Record<string, unknown>): ClientPolicy =>
  buildClientPolicy(BridgeProfileSchema.parse({ id: "p", name: "p", match: { model: "X" }, applyGlobal: false, ...o }), open, noSources);
const POLICIES: Record<string, ClientPolicy> = {
  "safe ch 5": buildGlobalPolicy({ ...emptyBridgeSafes(), ch: [5] }, noSources, { protectGlobal: true, mode: "blacklist" }),
  "safe bus 3": buildGlobalPolicy({ ...emptyBridgeSafes(), bus: [3] }, noSources, { protectGlobal: false, mode: "blacklist" }),
  "safe main 1": buildGlobalPolicy({ ...emptyBridgeSafes(), main: [1] }, noSources, { protectGlobal: false, mode: "blacklist" }),
  "safe mtx 2, dca 1": buildGlobalPolicy({ ...emptyBridgeSafes(), mtx: [2], dca: [1] }, noSources, { protectGlobal: false, mode: "blacklist" }),
  "allow bus 3 (mix)": profile({ mode: "allow", scope: "mix", allow: { ...emptyBridgeSafes(), bus: [3] } }),
  "allow ch 1, bus 1 (full)": profile({ mode: "allow", scope: "full", allow: { ...emptyBridgeSafes(), ch: [1], bus: [1] } }),
  "whitelist ch 1-2, bus 1": buildGlobalPolicy({ ...emptyBridgeSafes(), ch: [1, 2], bus: [1] }, noSources, { protectGlobal: false, mode: "whitelist", scope: "full" }),
  "safe ch 1, aux 1, bus 1": buildGlobalPolicy({ ...emptyBridgeSafes(), ch: [1], aux: [1], bus: [1] }, noSources, { protectGlobal: false, mode: "blacklist" }),
  "whitelist bus 3 (mix)": buildGlobalPolicy({ ...emptyBridgeSafes(), bus: [3] }, noSources, { protectGlobal: false, mode: "whitelist", scope: "mix" }),
};

/** A plain write to `path`: passes the strict address check and the policy. */
const plainOk = (policy: ClientPolicy, path: string): boolean => strictAddressIssue(path) === null && policy.refusalFor(path) === null;

/** What the OSC bridge does with `text` sent to `address`: "ok" (forwarded) or why not. */
function verdict(policy: ClientPolicy, address: string, text: string): string {
  const request = classifyOscRequest(address, [{ type: "s", value: text }]);
  if (request.kind !== "write") return `kind ${request.kind}`;
  if (!request.bulk) return policy.refusalFor(address) === null ? "ok" : "policy";
  if (request.unresolved) return "unresolved";
  if (request.paths.some((path) => path.split("/").filter(Boolean).length === 0)) return "root";
  for (const path of request.paths) if (strictAddressIssue(path) !== null) return `strict ${path}`;
  for (const path of [...request.paths, ...(request.alsoJudged ?? [])]) if (policy.refusalFor(path) !== null) return `policy ${path}`;
  return "ok";
}

const sample = (meta: WingParamMeta): string => (meta.type === "string" ? "'a b'" : meta.type === "enum" ? String(meta.enumValues?.[0] ?? "X") : "1");

/**
 * Bulk-sets built from the catalog, the way the encoder writes them, sent to every node above them:
 * each one-key and two-sibling-key set. None that only touches writable nodes may be refused, none
 * touching a protected one may pass.
 */
describe("WingBridgeOsc bulk-sets from the catalog: no false refusal, no bypass", function () {
  this.timeout(60_000);
  const writable = WING_PARAM_CATALOG.filter((meta) => !meta.readOnly);

  for (const [name, policy] of Object.entries(POLICIES)) {
    it(`under "${name}"`, () => {
      const refused: string[] = [];
      const bypass: string[] = [];
      let cases = 0;
      const check = (base: string, text: string, ok: boolean) => {
        cases += 1;
        const v = verdict(policy, base, text);
        if (ok && v !== "ok") refused.push(`${base} ${text} -> ${v}`);
        if (!ok && v === "ok") bypass.push(`${base} ${text}`);
      };
      for (const index of ["1", "2", "3", "5"]) {
        const byParent = new Map<string, { meta: WingParamMeta; segments: string[]; ok: boolean }[]>();
        for (const meta of writable) {
          const path = meta.pathTemplate.replace(/\{n\}/g, index);
          const segments = path.split("/").filter(Boolean);
          const ok = plainOk(policy, path);
          const parent = segments.slice(0, -1).join("/");
          byParent.set(parent, [...(byParent.get(parent) ?? []), { meta, segments, ok }]);
          for (let k = 0; k < segments.length; k += 1) check(`/${segments.slice(0, k).join("/")}`, `${segments.slice(k).join(".")}=${sample(meta)}`, ok);
        }
        for (const list of byParent.values()) {
          for (let i = 0; i + 1 < list.length; i += 1) {
            const [a, b] = [list[i], list[i + 1]] as [(typeof list)[number], (typeof list)[number]];
            for (let k = 0; k < a.segments.length; k += 1) {
              const text = `${a.segments.slice(k).join(".")}=${sample(a.meta)},${b.segments.at(-1)}=${sample(b.meta)}`;
              check(`/${a.segments.slice(0, k).join("/")}`, text, a.ok && b.ok);
            }
          }
        }
      }
      expect(cases).to.be.greaterThan(3000);
      expect(refused.slice(0, 10), `${refused.length} of ${cases} refused`).to.deep.equal([]);
      expect(bypass.slice(0, 10), `${bypass.length} of ${cases} let through`).to.deep.equal([]);
    });
  }

  it("the encoder's own strings and a real channel dump, at every node above them, pass where every node they touch may be written", () => {
    const sets: [string, Record<string, number | string>, string[]][] = [
      ["/ch/1", { fdr: -3, mute: 0, name: "Lead Vox", "eq.on": 1, "send.1.lvl": -10, "send.1.on": 1, "send.2.lvl": -5, "in.set.trim": 3, pan: 10 }, ["ch/1"]],
      ["/", { "ch.1.fdr": -3, "ch.1.mute": 0, "ch.2.fdr": -4, "bus.1.fdr": 0, "main.2.mute": 1, "dca.2.fdr": 0 }, ["ch/1", "ch/2", "bus/1", "main/2", "dca/2"]],
      ["/bus/1", { fdr: 0, name: "Wedge 1", "eq.on": 1, "send.MX1.lvl": -5, "main.1.lvl": 0, "main.1.on": 1 }, ["bus/1", "mtx/1", "main/1"]],
      ["/ch", { "1.fdr": 0, "1.mute": 1, "2.fdr": -5, "3.send.4.lvl": -9 }, ["ch/1", "ch/2", "ch/3", "bus/4"]],
      ["/ch", { "1.fdr": 1, "1.mute": 1 }, ["ch/1"]],
    ];
    for (const [name, policy] of Object.entries(POLICIES)) {
      for (const [base, assignments] of sets) {
        const text = buildBulkSetString(assignments);
        const request = classifyOscRequest(base, [{ type: "s", value: text }]);
        const expected = request.kind === "write" && request.paths.every((path) => plainOk(policy, path)) ? "ok" : "refused";
        expect(verdict(policy, base, text) === "ok" ? "ok" : "refused", `${name}: ${base} ${text}`).to.equal(expected);
      }
      for (const [base, text] of [
        ["/ch/1", REAL_CHANNEL_DUMP],
        ["/ch/2", REAL_CHANNEL_DUMP],
        ["/ch/5", REAL_CHANNEL_DUMP],
        ["/ch", `2.${REAL_CHANNEL_DUMP}`],
        ["/", `ch.2.${REAL_CHANNEL_DUMP}`],
      ] as const) {
        const request = classifyOscRequest(base, [{ type: "s", value: text }]);
        const expected = request.kind === "write" && request.paths.every((path) => plainOk(policy, path)) ? "ok" : "refused";
        expect(verdict(policy, base, text) === "ok" ? "ok" : "refused", `${name}: dump at ${base}`).to.equal(expected);
      }
    }
  });
});

/**
 * An independent model of the console reading a bulk-set: each key from the context the pairs before
 * built (leading dots pop), and a key naming no node it has skipped, its context kept, reset to the
 * node the bulk-set was sent to, or left where it stopped descending. Which nodes exist is this
 * test's own list, from evidence only (the catalog's parameters and a real channel dump, each strip
 * with the leaves shown for its own kind), spelled exactly (case, no leading zero, no `$` the catalog
 * lacks). Every node it might write, under any choice of skipped keys, must pass the policy whenever
 * the bridge forwards the bulk-set.
 */
const STRIP_KINDS = ["ch", "aux", "bus", "main", "mtx", "dca"];
/** Leaves to try on every strip: some exist on every kind, some on a few, some on none. */
const STRIP_TOP = ["fdr", "mute", "pan", "wid", "name", "col", "icon", "led", "tags", "clink", "ptap", "mon", "solosafe", "proc", "tapwid", "busmono", "$solo"];
const MODEL_NODES: ReadonlySet<string> = (() => {
  const nodes = new Set<string>();
  const add = (template: string) => {
    for (const n of ["1", "2", "3", "4", "5", "8", "16", "40"]) nodes.add(template.replace(/\{n\}/g, n).replace(/^\//, ""));
  };
  for (const meta of WING_PARAM_CATALOG) add(meta.pathTemplate);
  for (const { path } of resolveFlatAssignments(REAL_CHANNEL_DUMP)) add(`ch/{n}/${path.join("/")}`);
  return nodes;
})();

function modelWrites(address: string, text: string): Set<string> {
  const base = address.split("/").filter(Boolean);
  const keys = text.split(",").filter((pair) => pair.includes("=")).map((pair) => pair.slice(0, pair.indexOf("=")));
  const written = new Set<string>();
  const walk = (i: number, context: string[]): void => {
    if (i === keys.length) return;
    const key = keys[i] as string;
    const dots = /^\.*/.exec(key)?.[0].length ?? 0;
    const own = key.slice(dots).split(".").filter(Boolean);
    if (dots > context.length) return; // popped past the start: nothing placed (the bridge refuses those)
    const node = [...context.slice(0, context.length - dots), ...own];
    const full = [...base, ...node].join("/");
    const exists = MODEL_NODES.has(full);
    if (exists) written.add(`/${full}`);
    walk(i + 1, node.slice(0, -1));
    if (exists) return;
    // Skipped: its context kept, reset to the node sent to, or left where it stopped descending
    // (popped, then any node on the way).
    walk(i + 1, context);
    if (context.length > 0) walk(i + 1, []);
    for (let depth = context.length - dots; depth < node.length - 1; depth += 1) walk(i + 1, node.slice(0, depth));
  };
  walk(0, []);
  return written;
}

describe("WingBridgeOsc bulk-sets against a console that skips unknown keys and keeps its context", function () {
  this.timeout(120_000);

  it("refuses the reported bypasses: doubt about the context is never reset, a misspelled node never makes it sure, every strip's leaves judged", () => {
    const cases: [string, string, string][] = [
      ["safe ch 5", "/ch/5", "send.2.zz=0,lvl=0,fdr=-90"],
      ["safe ch 1, aux 1, bus 1", "/ch/1", "send.3.zz=0,on=1,fdr=-90"],
      ["safe ch 1, aux 1, bus 1", "/ch", "1.send.3.zz=0,on=1,fdr=-90"],
      ["safe ch 1, aux 1, bus 1", "/", "ch.1.send.3.zz=0,on=1,fdr=-90"],
      ["safe ch 5", "/ch/5", "Send.2.lvl=0,fdr=-90"],
      ["safe ch 5", "/ch/5", "send.02.lvl=0,mute=1"],
      ["safe ch 5", "/ch/5", "$send.2.on=1,pan=-100"],
      ["safe main 1", "/main/1", "send.mx1.lvl=0,fdr=-90"],
      ["allow bus 3 (mix)", "/ch/1", "Send.3.lvl=0,pan=-100"],
      ["whitelist bus 3 (mix)", "/ch/1", "send.03.on=1,pan=-100"],
      ["safe ch 1, aux 1, bus 1", "/aux/1", "send.3.zz=0,fdr=-90"],
      ["safe ch 1, aux 1, bus 1", "/aux/1", "send.3.zz=0,mute=1"],
      ["safe ch 1, aux 1, bus 1", "/", "aux.1.send.3.zz=0,name=X"],
      ["safe ch 1, aux 1, bus 1", "/bus/1", "send.MX1.zz=0,tags=X"],
      ["safe ch 1, aux 1, bus 1", "/bus/1", "send.MX1.zz=0,solosafe=1"],
      // Reset to the node sent to after an unknown key.
      ["safe ch 5", "/ch", "2.send.1.lvl=0,.zz=0,5.fdr=-90"],
      ["allow ch 1, bus 1 (full)", "/", "ch.1.fdr=0,zz=0,main.1.fdr=-90"],
      ["safe bus 3", "/bus", "2.main.1.on=0,.zz=0,3.fdr=-90"],
      // Leaves shown for one strip kind only: no evidence another kind has them.
      ["safe ch 5", "/", "ch.2.fdr=0,..dca.2.pan=0,.5.fdr=-90"],
      ["safe bus 3", "/", "bus.2.fdr=0,..dca.2.pan=0,.3.fdr=-90"],
      ["safe ch 5", "/", "ch.2.fdr=0,..aux.2.fdr=0,.5.fdr=-90"],
      ["safe main 1", "/", "main.2.fdr=0,..aux.2.fdr=0,.1.fdr=-90"],
      ["safe ch 5", "/", "aux.2.fdr=0,..ch.2.busmono=0,.5.fdr=-90"],
      ["safe ch 5", "/", "ch.2.fdr=0,..bus.2.postins.on=0,...ch.5.fdr=-90"],
    ];
    const passed = cases.filter(([policy, address, text]) => verdict(POLICIES[policy] as ClientPolicy, address, text) === "ok");
    expect(passed).to.deep.equal([]);
  });

  it("forwards nothing the model might write to a protected node, for unknown keys before every strip's leaves", () => {
    const bypass: string[] = [];
    let cases = 0;
    const heads = ["zz", "send.3.zz", "send.MX1.zz", "eq.zz", "in.set.zz", "main.1.zz", "Send.2.lvl", "send.02.lvl", "$send.2.on", "send.mx1.lvl", "send.3.lvl.zz"];
    const middles = ["", "lvl=0,", "on=1,", "mute=0,", "send.4.lvl=0,"];
    for (const [name, policy] of Object.entries(POLICIES)) {
      for (const kind of STRIP_KINDS) {
        for (const index of ["1", "3", "5"]) {
          for (const head of heads) {
            for (const middle of middles) {
              for (const leaf of STRIP_TOP) {
                const relative = `${head}=0,${middle}${leaf}=1`;
                for (const [address, text] of [
                  [`/${kind}/${index}`, relative],
                  [`/${kind}`, `${index}.${relative}`],
                  ["/", `${kind}.${index}.${relative}`],
                ] as const) {
                  cases += 1;
                  if (verdict(policy, address, text) !== "ok") continue;
                  const reached = [...modelWrites(address, text)].filter((node) => !plainOk(policy, node));
                  if (reached.length > 0) bypass.push(`${name}: ${address} ${text} -> ${reached.join(" ")}`);
                }
              }
            }
          }
        }
      }
    }
    expect(cases).to.be.greaterThan(100_000);
    expect(bypass.slice(0, 10), `${bypass.length} of ${cases} reach a protected node`).to.deep.equal([]);
  });

  it("forwards nothing the model might write to a protected node, for a strip's key, then any other key, then one aimed at a protected node", () => {
    const bypass: string[] = [];
    let cases = 0;
    const tops = [...STRIP_TOP, "zz"];
    const sections = ["send.1.lvl", "send.3.on", "send.MX1.lvl", "main.1.on", "eq.on", "preins.on", "postins.on", "postins.w", "in.set.trim", "zz.on", "send.3.zz", "Send.3.lvl", "send.03.lvl"];
    const lasts = ["fdr", "mute", "5.fdr", "3.fdr", "1.fdr", "2.mute", "main.1.fdr", "send.3.lvl", "ch.5.fdr", "bus.3.fdr", "mtx.2.fdr", "dca.1.fdr", "aux.1.mute"];
    for (const address of ["/", "/ch", "/bus", "/dca", "/ch/2", "/bus/2"]) {
      const depth = address.split("/").filter(Boolean).length;
      const strips = depth === 0 ? STRIP_KINDS.map((kind) => `${kind}.2`) : depth === 1 ? ["2"] : [""];
      const join = (a: string, b: string) => (a ? `${a}.${b}` : b);
      for (const strip of strips) {
        for (const first of ["fdr", "send.1.lvl", "main.1.on"]) {
          const firstDepth = (strip ? strip.split(".").length : 0) + first.split(".").length - 1;
          const middles = [...strips.flatMap((other) => [...tops, ...sections].map((leaf) => ".".repeat(firstDepth) + join(other, leaf))), ...[...tops, ...sections].flatMap((leaf) => [leaf, `.${leaf}`])];
          for (const middle of middles) {
            for (const last of lasts) {
              for (let pops = 0; pops <= 3; pops += 1) {
                const text = `${join(strip, first)}=0,${middle}=0,${".".repeat(pops)}${last}=-90`;
                const request = classifyOscRequest(address, [{ type: "s", value: text }]);
                if (request.kind !== "write" || request.unresolved) continue;
                let written: string[] | null = null;
                for (const [name, policy] of Object.entries(POLICIES)) {
                  cases += 1;
                  if (verdict(policy, address, text) !== "ok") continue;
                  written ??= [...modelWrites(address, text)];
                  const reached = written.filter((node) => !plainOk(policy, node));
                  if (reached.length > 0) bypass.push(`${name}: ${address} ${text} -> ${reached.join(" ")}`);
                }
              }
            }
          }
        }
      }
    }
    expect(cases).to.be.greaterThan(100_000);
    expect(bypass.slice(0, 10), `${bypass.length} of ${cases} reach a protected node`).to.deep.equal([]);
  });

  it("refuses no window of 2, 3 or 5 pairs of a real channel dump, as the encoder writes it, that touches only writable nodes", () => {
    const dump = resolveFlatAssignments(REAL_CHANNEL_DUMP);
    for (const [name, policy] of Object.entries(POLICIES)) {
      const refused: string[] = [];
      const bypass: string[] = [];
      for (const ch of ["1", "2", "5"]) {
        for (const [address, prefix] of [
          [`/ch/${ch}`, []],
          ["/ch", [ch]],
          ["/", ["ch", ch]],
        ] as [string, string[]][]) {
          for (const width of [2, 3, 5]) {
            for (let i = 0; i + width <= dump.length; i += 1) {
              const window = dump.slice(i, i + width);
              const text = buildBulkSetString(Object.fromEntries(window.map((a) => [[...prefix, ...a.path].join("."), a.value])));
              const ok = window.every((a) => plainOk(policy, `/ch/${ch}/${a.path.join("/")}`));
              const v = verdict(policy, address, text);
              if (ok && v !== "ok") refused.push(`${address} ${text} -> ${v}`);
              if (!ok && v === "ok") bypass.push(`${address} ${text}`);
            }
          }
        }
      }
      expect(refused.slice(0, 5), `${name}: ${refused.length} refused`).to.deep.equal([]);
      expect(bypass.slice(0, 5), `${name}: ${bypass.length} let through`).to.deep.equal([]);
    }
  });

  it("is sure of a strip's leaf only with evidence for that kind (the catalog, a channel dump); any other is judged from every context, not refused", () => {
    const sure = (kind: string, leaf: string): boolean => {
      const request = classifyOscRequest("/", [{ type: "s", value: `${kind}.1.${leaf}=1,${leaf.split(".").at(-1)}=1` }]);
      expect(request, `${kind}.1.${leaf}`).to.deep.include({ kind: "write", unresolved: false });
      return request.kind === "write" && (request.alsoJudged ?? []).length === 0;
    };
    const evidenced = (kind: string, leaf: string): boolean => MODEL_NODES.has(`${kind}/1/${leaf.replace(/\./g, "/")}`);
    const wrong: string[] = [];
    // Inserts on the strips that have them (a key through any other branch cannot be placed at all).
    const inserts = ["preins.on", "preins.ins", "postins.on", "postins.mode", "postins.ins", "postins.w"];
    for (const kind of [...STRIP_KINDS, "mgrp"]) {
      for (const leaf of [...STRIP_TOP, "zz", ...(["dca", "mgrp"].includes(kind) ? [] : inserts)]) {
        if (sure(kind, leaf) !== evidenced(kind, leaf)) wrong.push(`${kind}.1.${leaf}`);
      }
    }
    expect(wrong).to.deep.equal([]);
    // The reported ones, spelt out.
    for (const [kind, leaf] of [["dca", "pan"], ["dca", "wid"], ["dca", "tapwid"], ["dca", "busmono"], ["dca", "clink"], ["ch", "busmono"], ["ch", "$solo"], ["aux", "fdr"], ["bus", "tags"], ["main", "solosafe"], ["mtx", "ptap"], ["aux", "postins.on"], ["bus", "preins.ins"]] as const) {
      expect(sure(kind, leaf), `${kind}.${leaf}`).to.equal(false);
    }
    for (const [kind, leaf] of [["dca", "fdr"], ["dca", "$solo"], ["dca", "mon"], ["ch", "tapwid"], ["ch", "postins.w"], ["bus", "busmono"], ["mtx", "fdr"]] as const) {
      expect(sure(kind, leaf), `${kind}.${leaf}`).to.equal(true);
    }
  });

  it("reads a key after an unknown one also from the node sent to, and from the context it kept when it popped", () => {
    const request = classifyOscRequest("/", [{ type: "s", value: "main.1.fdr=0,.2.zz=0,fdr=0" }]);
    // `fdr` from /main/2 (the bridge's path), /main/1 (kept), /main (stopped on the way), / (reset).
    expect(request.kind === "write" ? [...(request.alsoJudged ?? [])].sort() : null).to.deep.equal(["/fdr", "/main/1/fdr", "/main/fdr"]);
    // From the node sent to: `/ch` reset after `.zz`, then `5.fdr` is /ch/5/fdr.
    const reset = classifyOscRequest("/ch", [{ type: "s", value: "2.send.1.lvl=0,.zz=0,5.fdr=-90" }]);
    expect(reset.kind === "write" ? reset.alsoJudged : null).to.include("/ch/5/fdr");
  });

  it("cannot place a pop past the node it was sent to from any context the console may be in", () => {
    expect(classifyOscRequest("/ch/1", [{ type: "s", value: "send.1.lvl=0,..fdr=0" }])).to.deep.include({ unresolved: false });
    expect(classifyOscRequest("/ch/1", [{ type: "s", value: "send.1.zz=0,..fdr=0" }])).to.deep.include({ unresolved: true });
  });

  it("knows every leaf of the real channel dump", () => {
    const shapes = new Set(resolveFlatAssignments(REAL_CHANNEL_DUMP).map(({ path }) => path.map((s) => (/^\d+$/.test(s) ? "#" : /^MX\d+$/.test(s) ? "MX#" : s)).join("/")));
    expect([...DUMP_LEAVES].sort()).to.deep.equal([...shapes].sort());
  });

  it("judges a key's spelling as sent, whatever was sent before: a path judged sure from one node is not from another", () => {
    const policy = POLICIES["safe ch 5"] as ClientPolicy;
    // `lvl` sent to /ch/5/Send/2 first: the same path as `Send.2.lvl` sent to /ch/5, spelt otherwise.
    verdict(policy, "/ch/5/Send/2", "lvl=0");
    expect(verdict(policy, "/ch/5", "Send.2.lvl=0,fdr=-90")).to.not.equal("ok");
    expect(verdict(POLICIES["safe ch 1, aux 1, bus 1"] as ClientPolicy, "/ch/2/Send/2", "lvl=0")).to.equal("ok");
    expect(verdict(POLICIES["safe ch 1, aux 1, bus 1"] as ClientPolicy, "/ch/2", "Send.2.lvl=0,fdr=-90")).to.equal("ok");
    const unsure = classifyOscRequest("/ch/2", [{ type: "s", value: "Send.2.lvl=0,fdr=-90" }]);
    expect(unsure.kind === "write" ? unsure.alsoJudged : null).to.deep.equal(["/ch/2/fdr", "/ch/2/Send/fdr"]);
  });

  it("refuses a bulk-set the console may read from more than 8 contexts, or that may write more than 256 nodes besides its own", () => {
    const unresolved = (address: string, text: string) => classifyOscRequest(address, [{ type: "s", value: text }]).kind === "write" && (classifyOscRequest(address, [{ type: "s", value: text }]) as { unresolved: boolean }).unresolved;
    const unknowns = (n: number) => Array.from({ length: n }, (_, i) => `z${i}=1`).join(",");
    // 5 contexts (/, /ch, /ch/1, /ch/1/in, /ch/1/in/set), each unknown key judged from 4 besides its own.
    expect(unresolved("/", `ch.1.in.set.zz=0,${unknowns(64)}`)).to.equal(false);
    expect(unresolved("/", `ch.1.in.set.zz=0,${unknowns(65)}`)).to.equal(true);
    // Every node on the way down a context: 3 after `ch.1.zz`, 9 after `send.1.zz` too.
    expect(unresolved("/", "ch.1.zz=0,fdr=0")).to.equal(false);
    expect(unresolved("/", "ch.1.zz=0,send.1.zz=0")).to.equal(true);
  });

  it("is not sure of a strip out of range: the keys after it are judged from every context", () => {
    for (const [address, text] of [["/", "ch.41.fdr=0,mute=0"], ["/", "dca.17.fdr=0,mute=0"], ["/ch", "0.fdr=0,mute=0"]] as const) {
      const request = classifyOscRequest(address, [{ type: "s", value: text }]);
      expect(request.kind === "write" ? (request.alsoJudged ?? []).length : 0, `${address} ${text}`).to.be.greaterThan(0);
    }
    expect(classifyOscRequest("/", [{ type: "s", value: "ch.40.fdr=0,mute=0" }])).to.deep.include({ alsoJudged: [] });
  });

  it("forgets the verdicts it remembers once they reach the cap, and judges the same after", () => {
    const before = verdict(POLICIES["safe ch 5"] as ClientPolicy, "/ch", "2.zz=0,5.fdr=-90");
    let peak = 0;
    for (let i = 0; i < MAX_REMEMBERED_PATHS; i += 1) {
      classifyOscRequest("/ch/1", [{ type: "s", value: `z${i}=1` }]);
      peak = Math.max(peak, rememberedPathCount());
    }
    expect(peak, "both caches together").to.be.at.most(2 * MAX_REMEMBERED_PATHS);
    expect(peak).to.be.greaterThan(MAX_REMEMBERED_PATHS);
    expect(rememberedPathCount()).to.be.lessThan(peak);
    expect(verdict(POLICIES["safe ch 5"] as ClientPolicy, "/ch", "2.zz=0,5.fdr=-90")).to.equal(before);
  });

  it("refuses an encoder string with a quote in a value that is not the last (the console's escape reading is not known)", () => {
    const text = buildBulkSetString({ name: "L'orgue", fdr: -3 });
    expect(text).to.equal("name='L\\'orgue',fdr=-3");
    expect(verdict(POLICIES["safe ch 5"] as ClientPolicy, "/ch/1", text)).to.equal("unresolved");
    expect(verdict(POLICIES["safe ch 5"] as ClientPolicy, "/ch/1", buildBulkSetString({ fdr: -3, name: "L'orgue" }))).to.equal("ok");
  });
});
