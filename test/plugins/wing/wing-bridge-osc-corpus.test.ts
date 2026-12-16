import { expect } from "chai";
import { readFileSync } from "node:fs";
import { classifyOscRequest, DUMP_LEAVES, isSurelyThere, MAX_REMEMBERED_PATHS, nodeSurelyAbsent, rememberedPathCount, strictAddressIssue } from "../../../src/plugins/wing/wing-bridge-osc.js";
import { buildClientPolicy, buildGlobalPolicy, buildSafeRules, policyFromRules, type ClientPolicy } from "../../../src/plugins/wing/wing-bridge-safes.js";
import { BridgeProfileSchema, emptyBridgeSafes } from "../../../src/plugins/wing/wing-config.js";
import { findParamMeta, pathToTemplate, WING_PARAM_CATALOG, type WingParamMeta } from "../../../src/plugins/wing/wing-param-catalog.js";
import { buildBulkSetString, clampAndValidate, resolveFlatAssignments } from "../../../src/plugins/wing/wing-value-codec.js";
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
  if (request.kind !== "write") {
    return `kind ${request.kind}`;
  }
  if (!request.bulk) {
    return policy.refusalFor(address) === null ? "ok" : "policy";
  }
  if (request.unresolved) {
    return "unresolved";
  }
  if (request.paths.some((path) => path.split("/").filter(Boolean).length === 0)) {
    return "root";
  }
  for (const path of request.paths) {
    if (strictAddressIssue(path) !== null) {
      return `strict ${path}`;
    }
  }
  for (const path of [...request.paths, ...(request.alsoJudged ?? [])]) {
    if (policy.refusalFor(path) !== null) {
      return `policy ${path}`;
    }
  }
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
        if (ok && v !== "ok") {
          refused.push(`${base} ${text} -> ${v}`);
        }
        if (!ok && v === "ok") {
          bypass.push(`${base} ${text}`);
        }
      };
      for (const index of ["1", "2", "3", "5"]) {
        const byParent = new Map<string, { meta: WingParamMeta; segments: string[]; ok: boolean }[]>();
        for (const meta of writable) {
          const path = meta.pathTemplate.replace(/\{n\}/g, index);
          const segments = path.split("/").filter(Boolean);
          const ok = plainOk(policy, path);
          const parent = segments.slice(0, -1).join("/");
          byParent.set(parent, [...(byParent.get(parent) ?? []), { meta, segments, ok }]);
          for (let k = 0; k < segments.length; k += 1) {
            check(`/${segments.slice(0, k).join("/")}`, `${segments.slice(k).join(".")}=${sample(meta)}`, ok);
          }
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
      // A whole dump: forwarded only if nothing the console may write is protected (its model-dependent
      // slots leave too many contexts open to judge: it is refused while anything is restricted).
      for (const [base, text] of [
        ["/ch/1", REAL_CHANNEL_DUMP],
        ["/ch/2", REAL_CHANNEL_DUMP],
        ["/ch/5", REAL_CHANNEL_DUMP],
        ["/ch", `2.${REAL_CHANNEL_DUMP}`],
        ["/", `ch.2.${REAL_CHANNEL_DUMP}`],
      ] as const) {
        const v = verdict(policy, base, text);
        if (v === "ok") {
          expect([...modelWrites(base, text)].filter((node) => !plainOk(policy, node)), `${name}: dump at ${base}`).to.deep.equal([]);
        } else {
          expect(v, `${name}: dump at ${base}`).to.equal("unresolved");
        }
      }
    }
  });
});

/**
 * An independent model of the console reading a bulk-set: each key from the context the pairs before
 * built (leading dots pop; past the root, the root; past the node sent to, from a context still below
 * it, that node too), and a key naming no node it has, or a value it may refuse, skipped: its context
 * kept, reset to the node the bulk-set was sent to or to the root, or left where it stopped descending.
 * Which nodes exist is this test's own list, from evidence only (the catalog's parameters and a real
 * channel dump, each strip with the leaves shown for its own kind, only the strips the console has),
 * spelled exactly (case, no leading zero, no `$` the catalog lacks); spelt otherwise (`$ch`, `CH`, `01`), it may be that node or none. A processing slot's leaves other
 * than `on` and `mdl` follow the model loaded in it: there or not, and the leaves some models have
 * that the catalog lacks (a 76LA's `in`/`out`, a DEQ2's `1-thr`, ...) too. Every node it might write,
 * under any choice, must pass the policy whenever the bridge forwards the bulk-set.
 */
const STRIP_KINDS = ["ch", "aux", "bus", "main", "mtx", "dca"];
/** Leaves to try on every strip: some exist on every kind, some on a few, some on none. */
const STRIP_TOP = ["fdr", "mute", "pan", "wid", "name", "col", "icon", "led", "tags", "clink", "ptap", "mon", "solosafe", "proc", "tapwid", "busmono", "$solo"];
/** How many of each the console has (docs/wing-protocol/05-node-tree/README.md). */
const STRIP_RANGE: Record<string, number> = { ch: 40, aux: 8, bus: 16, main: 4, mtx: 8, dca: 16, mgrp: 8 };
/** Slots that load a model (wing-plugin-catalog.ts, wing-dynamics-models.ts; a dump's `flt.mdl`). */
const MODEL_SLOTS = ["dyn", "gate", "eq", "flt"];
/** Leaves of dynamics models the catalog does not list (wing-dynamics-models.ts, wing-auto-compress.ts). */
const MODEL_VARIANTS = ["in", "out", "ratio", "1-thr", "2-thr", "gr", "comp", "peak", "ingain", "cthr", "lthr", "depth", "cpeak", "range", "thr", "knee"];
const DUMP = resolveFlatAssignments(REAL_CHANNEL_DUMP);
/** A dump leaf's own value: the console wrote it, so it takes it back. */
const DUMP_VALUES = new Map(DUMP.map(({ path, value }) => [path.join("/"), String(value)]));
const followsModel = (node: string): boolean => {
  const parts = node.split("/");
  return parts.length === 4 && MODEL_SLOTS.includes(parts[2] as string) && !["on", "mdl"].includes(parts[3] as string);
};
const { SURE_NODES, MAYBE_NODES } = (() => {
  const evidence = new Set<string>();
  const add = (template: string) => {
    for (const n of ["1", "2", "3", "4", "5", "8", "16", "40"]) {
      const node = template.replace(/\{n\}/g, n).replace(/^\//, "");
      const [kind, index] = node.split("/");
      if (Number(index) <= (STRIP_RANGE[kind as string] ?? Infinity)) {
        evidence.add(node);
      }
    }
  };
  for (const meta of WING_PARAM_CATALOG) {
    add(meta.pathTemplate);
  }
  for (const { path } of DUMP) {
    add(`ch/{n}/${path.join("/")}`);
  }
  const maybe = new Set([...evidence].filter(followsModel));
  for (const node of evidence) {
    const parts = node.split("/");
    if (parts.length === 4 && (parts[2] === "dyn" || parts[2] === "gate")) {
      for (const leaf of MODEL_VARIANTS) {
        maybe.add([...parts.slice(0, 3), leaf].join("/"));
      }
    }
  }
  return { SURE_NODES: new Set([...evidence].filter((node) => !followsModel(node))) as ReadonlySet<string>, MAYBE_NODES: maybe as ReadonlySet<string> };
})();
/** Every node the console may stand on: the root, and each above a node it has. */
const MODEL_BRANCHES: ReadonlySet<string> = new Set(
  [...SURE_NODES, ...MAYBE_NODES].flatMap((node) => node.split("/").map((_, i, parts) => parts.slice(0, i).join("/"))),
);

/**
 * A node as a console lenient about spelling may read it (any case, leading `$`s and an index's
 * leading zeros dropped): one that names a node it has this way only may be that node, or none.
 */
const looseCache = new Map<string, string>();
function loose(node: string): string {
  let spelt = looseCache.get(node);
  if (spelt === undefined) {
    spelt = node
      .split("/")
      .map((segment) => {
        const bare = segment.toLowerCase().replace(/^\$+/, "");
        const mx = /^mx(\d+)$/.exec(bare);
        return /^\d+$/.test(bare) ? String(Number(bare)) : mx ? `mx${Number(mx[1])}` : bare;
      })
      .join("/");
    looseCache.set(node, spelt);
  }
  return spelt;
}
const LOOSE_NODES: ReadonlySet<string> = new Set([...SURE_NODES, ...MAYBE_NODES].map(loose));
const LOOSE_BRANCHES: ReadonlySet<string> = new Set([...MODEL_BRANCHES].map(loose));

/**
 * A number as the console or String(number) writes one: decimal, no plus, no leading zero, not `-0`,
 * no exponent, at most 17 significant digits, past 6 decimals only as String(number) writes it
 * (`-3.5`, `0.0`, `-2.9000000000000004`; not `+5`, `007`, `-0`, `1e-7`, `1k0`, `-144.00000000000001`).
 */
const writtenNumber = (raw: string): boolean =>
  /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(raw) &&
  !/^-0(?:\.0*)?$/.test(raw) &&
  raw.replace(/^-?[0.]*/, "").replace(".", "").length <= 17 &&
  ((/\.(\d*)$/.exec(raw)?.[1] ?? "").length <= 6 || String(Number(raw)) === raw);

/**
 * A name as the console stores it: bare, only what the encoder sends bare (it quotes anything else:
 * the console strips whitespace from a bare value); quoted, printable ASCII with `\'` and `\\`
 * unescaped. Null: not a name the console surely stores as written.
 */
function storedName(value: string): string | null {
  if (/^[A-Za-z0-9_.+\-/]+$/.test(value)) {
    return value;
  }
  if (!/^'.*'$/.test(value)) {
    return null;
  }
  const inner = value.slice(1, -1);
  let stored = "";
  for (let i = 0; i < inner.length; i += 1) {
    const char = inner[i] as string;
    if (char === "\\") {
      const next = inner[i + 1];
      if (next !== "'" && next !== "\\") {
        return null;
      }
      stored += next;
      i += 1;
    } else if (char === "'" || !/^[ -~]$/.test(char)) {
      return null;
    } else {
      stored += char;
    }
  }
  return stored === "" ? null : stored;
}

/**
 * Whether the console surely takes `value` for `node` (it may refuse any other): for a leaf the
 * catalog lists, its codec check on a number written as the console writes one (`-oo` on a level),
 * no integer but a switch's (no other range is on record), a name stored within the catalog's length
 * (16, 8 on a DCA or a mute group), no tags,
 * the dump's own value of another text; for a dump-only one, its own name, 0 or 1 on a switch, no
 * other number.
 */
function takes(node: string, value: string): boolean {
  const meta = findParamMeta(pathToTemplate(`/${node}`));
  const leaf = node.split("/").slice(2).join("/");
  const own = DUMP_VALUES.get(leaf);
  // A dump's leaf the catalog lacks: its own name (`proc=EDGI`), a switch's 0 or 1; no number (no range is on record).
  if (meta === undefined) {
    return own !== undefined && ((own === value && /^[A-Za-z]/.test(own)) || (/(^|\/)(on|inv|dlyon|altsrc|solosafe)$/.test(leaf) && (value === "0" || value === "1")));
  }
  if (meta.type === "string") {
    const last = node.split("/").at(-1);
    if (last === "name") {
      return (storedName(value)?.length ?? Infinity) <= (/^(dca|mgrp)\//.test(node) ? 8 : 16);
    }
    return last !== "tags" && own === value;
  }
  if (meta.type === "int" && (meta.min !== 0 || (meta.max ?? Infinity) > 2)) {
    return false;
  }
  if (meta.type !== "enum" && !writtenNumber(value) && !(value === "-oo" && meta.min === -144)) {
    return false;
  }
  try {
    const taken = clampAndValidate(meta, value);
    return typeof taken === "string" ? taken === value : taken === (value === "-oo" ? -144 : Number(value));
  } catch {
    return false;
  }
}

/** "yes": the console has `node` and takes `value`; "maybe": it may or not; "no": it has no such node. */
function nodeTruth(node: string, value: string): "yes" | "maybe" | "no" {
  if (SURE_NODES.has(node)) {
    return takes(node, value) ? "yes" : "maybe";
  }
  return MAYBE_NODES.has(node) || LOOSE_NODES.has(loose(node)) ? "maybe" : "no";
}

function modelWrites(address: string, text: string): Set<string> {
  const base = address.split("/").filter(Boolean);
  const pairs = text
    .split(",")
    .filter((pair) => pair.includes("="))
    .map((pair) => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)] as const);
  const written = new Set<string>();
  const seen = new Set<string>();
  // `belowStart`: the context still holds the node sent to as it was sent (no reset to the root, no pop past it).
  const walk = (i: number, context: string[], belowStart: boolean): void => {
    const memo = `${i}|${belowStart}|${context.join("/")}`;
    if (i === pairs.length || seen.has(memo)) {
      return;
    }
    seen.add(memo);
    const [key, value] = pairs[i] as readonly [string, string];
    const dots = /^\.*/.exec(key)?.[0].length ?? 0;
    const own = key.slice(dots).split(".").filter(Boolean);
    const kept = context.length - dots;
    const landings: { at: string[]; plain: boolean; belowStart: boolean }[] = [{ at: context.slice(0, Math.max(0, kept)), plain: kept >= 0, belowStart: belowStart && kept >= base.length }];
    if (belowStart && kept < base.length) {
      landings.push({ at: base, plain: false, belowStart: true });
    }
    for (const landing of landings) {
      const node = [...landing.at, ...own];
      const truth = nodeTruth(node.join("/"), value);
      if (truth !== "no") {
        written.add(`/${node.join("/")}`);
        walk(i + 1, node.slice(0, -1), landing.belowStart);
      }
      if (truth === "yes" && landing.plain) {
        continue;
      }
      walk(i + 1, context, belowStart);
      walk(i + 1, base, true);
      walk(i + 1, [], base.length === 0);
      for (let depth = landing.at.length; depth < node.length; depth += 1) {
        if (LOOSE_BRANCHES.has(loose(node.slice(0, depth).join("/")))) {
          walk(i + 1, node.slice(0, depth), landing.belowStart);
        }
      }
    }
  };
  walk(0, base, true);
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

  it("refuses a pivot through a leaf that follows the model in its slot, a value the console may refuse, a reset to the root", () => {
    const cases: [string, string, string][] = [
      // A leaf that follows the model in its slot (a 76LA has no `thr`): skipped, the context kept.
      ["safe main 1", "/", "main.2.eq.on=1,...ch.1.dyn.thr=0,..1.fdr=-144"],
      ["safe ch 5", "/", "ch.2.eq.on=1,...ch.1.dyn.thr=0,..5.fdr=-144"],
      ["safe bus 3", "/", "bus.2.eq.on=1,...ch.1.gate.range=0,..3.fdr=-144"],
      ["safe ch 5", "/ch/2", "dyn.knee=0,..5.fdr=-144"],
      ["allow bus 3 (mix)", "/ch/1", "send.3.on=1,..dyn.det=0,pan=100"],
      // A value the console may refuse: skipped, the context kept.
      ["allow bus 3 (mix)", "/ch/2", "send.3.lvl=x,pan=100"],
      ["whitelist bus 3 (mix)", "/ch/2", "send.3.lvl=abc,fdr=-90"],
      ["safe ch 5", "/ch", "2.send.1.lvl=11,..5.fdr=-90"],
      // Reset to the root, not to the node sent to.
      ["whitelist ch 1-2, bus 1", "/ch/2", "zz=0,main.1.fdr=-90"],
      ["allow ch 1, bus 1 (full)", "/ch/1", "zz=0,main.1.fdr=-90"],
      ["allow ch 1, bus 1 (full)", "/ch/1", "dyn.thr=0,ch.2.fdr=-90"],
      // After a key popping past the root (`..ch.3.fdr` from the root reset), still from the root.
      ["safe main 1", "/", "ch.2.zz=0,..ch.3.fdr=0,main.1.fdr=-90"],
      // A pop past the node sent to, from the root reset, lands on the root.
      ["safe ch 1, aux 1, bus 1", "/aux", "2.fdr=0,.1.fdr=0"],
      ["safe ch 1, aux 1, bus 1", "/", "aux.2.mute=1,..aux.1.mute=1"],
      ["safe ch 1, aux 1, bus 1", "/", "ch.2.fdr=0,..aux.2.fdr=0,..bus.1.fdr=0"],
    ];
    const passed = cases.filter(([policy, address, text]) => verdict(POLICIES[policy] as ClientPolicy, address, text) === "ok");
    expect(passed).to.deep.equal([]);
    // Each names a protected node, or the model may write one (the corpus model agrees with the bridge).
    const unreached = cases.filter(([policy, address, text]) => {
      const request = classifyOscRequest(address, [{ type: "s", value: text }]);
      const named = request.kind === "write" ? request.paths : [];
      return [...named, ...modelWrites(address, text)].every((node) => plainOk(POLICIES[policy] as ClientPolicy, node));
    });
    expect(unreached).to.deep.equal([]);
  });

  it("passes a pop from the root reset, a leaf that follows the model or a value from a dump, where nothing the console may write is protected", () => {
    const cases: [string, string, string][] = [
      ["safe ch 5", "/aux", "1.fdr=0,.2.fdr=0"],
      ["safe ch 5", "/", "aux.1.mute=1,..aux.2.mute=1"],
      ["safe ch 5", "/", "ch.1.fdr=0,..aux.1.fdr=0,..bus.1.fdr=0"],
      ["safe ch 1, aux 1, bus 1", "/aux", "2.fdr=0,.3.fdr=0"],
      ["safe ch 5", "/ch/1", "dyn.on=1,mdl=76LA,mix=100,in=-30.0,out=-27.0,ratio=4"],
      ["safe ch 5", "/ch/1", "send.3.lvl=x,pan=100"],
      ["whitelist ch 1-2, bus 1", "/ch/2", "send.1.lvl=abc,fdr=-90"],
      ["safe ch 5", "/ch/1", "zz=0,main.1.fdr=-90"],
      ["safe main 1", "/", "main.2.eq.on=1,...ch.1.dyn.thr=0,..2.fdr=-144"],
    ];
    const refused = cases.filter(([policy, address, text]) => verdict(POLICIES[policy] as ClientPolicy, address, text) !== "ok").map(([policy, address, text]) => `${policy}: ${address} ${text} -> ${verdict(POLICIES[policy] as ClientPolicy, address, text)}`);
    expect(refused).to.deep.equal([]);
  });

  it("forwards nothing the model might write to a protected node, for unknown keys before every strip's leaves", () => {
    const bypass: string[] = [];
    let cases = 0;
    const heads = ["zz", "send.3.zz", "send.MX1.zz", "eq.zz", "in.set.zz", "main.1.zz", "Send.2.lvl", "send.02.lvl", "$send.2.on", "send.mx1.lvl", "send.3.lvl.zz", "dyn.thr", "gate.range", "eq.1g", "dyn.in", "send.3.lvl=x", "send.1.on=2", "mute=-1"];
    const middles = ["", "lvl=0,", "on=1,", "mute=0,", "send.4.lvl=0,"];
    for (const [name, policy] of Object.entries(POLICIES)) {
      for (const kind of STRIP_KINDS) {
        for (const index of ["1", "3", "5"]) {
          for (const head of heads) {
            for (const middle of middles) {
              for (const leaf of STRIP_TOP) {
                const relative = `${head.includes("=") ? head : `${head}=0`},${middle}${leaf}=1`;
                for (const [address, text] of [
                  [`/${kind}/${index}`, relative],
                  [`/${kind}`, `${index}.${relative}`],
                  ["/", `${kind}.${index}.${relative}`],
                ] as const) {
                  cases += 1;
                  if (verdict(policy, address, text) !== "ok") {
                    continue;
                  }
                  const reached = [...modelWrites(address, text)].filter((node) => !plainOk(policy, node));
                  if (reached.length > 0) {
                    bypass.push(`${name}: ${address} ${text} -> ${reached.join(" ")}`);
                  }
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
    const sections = ["send.1.lvl", "send.3.on", "send.MX1.lvl", "main.1.on", "eq.on", "preins.on", "postins.on", "postins.w", "in.set.trim", "zz.on", "send.3.zz", "Send.3.lvl", "send.03.lvl", "dyn.thr", "gate.hld", "eq.2f"];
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
                if (request.kind !== "write" || request.unresolved) {
                  continue;
                }
                let written: string[] | null = null;
                for (const [name, policy] of Object.entries(POLICIES)) {
                  cases += 1;
                  if (verdict(policy, address, text) !== "ok") {
                    continue;
                  }
                  written ??= [...modelWrites(address, text)];
                  const reached = written.filter((node) => !plainOk(policy, node));
                  if (reached.length > 0) {
                    bypass.push(`${name}: ${address} ${text} -> ${reached.join(" ")}`);
                  }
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

  it("refuses no window of 2, 3 or 5 pairs of a real channel dump, as the encoder writes it, that may touch only writable nodes", () => {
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
              // Every node the console may write, under every reading, may be written.
              const ok = window.every((a) => plainOk(policy, `/ch/${ch}/${a.path.join("/")}`)) && [...modelWrites(address, text)].every((node) => plainOk(policy, node));
              const v = verdict(policy, address, text);
              if (ok && v !== "ok") {
                refused.push(`${address} ${text} -> ${v}`);
              }
              if (!ok && v === "ok") {
                bypass.push(`${address} ${text}`);
              }
            }
          }
        }
      }
      expect(refused.slice(0, 5), `${name}: ${refused.length} refused`).to.deep.equal([]);
      expect(bypass.slice(0, 5), `${name}: ${bypass.length} let through`).to.deep.equal([]);
    }
  });

  it("is sure of a strip's leaf only with evidence for that kind (the catalog, a channel dump), none that follows the model in its slot, and only of a value it takes", () => {
    /** A value the console takes for `node` (the dump's own, or the catalog's lowest), "1" for none. */
    const valid = (node: string): string => {
      const meta = findParamMeta(pathToTemplate(`/${node}`));
      const own = DUMP_VALUES.get(node.split("/").slice(2).join("/"));
      return own ?? (meta?.type === "enum" ? String(meta.enumValues?.[0]) : meta?.min !== undefined ? String(meta.min) : "1");
    };
    const wrong: string[] = [];
    // Inserts on the strips that have them (a key through any other branch cannot be placed at all).
    const inserts = ["preins.on", "preins.ins", "postins.on", "postins.mode", "postins.ins", "postins.w"];
    const slots = ["dyn.on", "dyn.mdl", "dyn.thr", "dyn.knee", "dyn.in", "dyn.ratio", "dyn.mix", "gate.thr", "gate.range", "gate.hld", "eq.lg", "eq.1f", "eq.mix", "flt.lc", "flt.tilt"];
    for (const kind of [...STRIP_KINDS, "mgrp"]) {
      for (const leaf of [...STRIP_TOP, "zz", ...(["dca", "mgrp"].includes(kind) ? [] : [...inserts, ...slots])]) {
        const node = `${kind}/1/${leaf.replace(/\./g, "/")}`;
        if (isSurelyThere(`/${node}`, valid(node)) !== (nodeTruth(node, valid(node)) === "yes")) {
          wrong.push(`${kind}.1.${leaf}=${valid(node)}`);
        }
      }
    }
    expect(wrong).to.deep.equal([]);
    // The reported ones, spelt out.
    for (const path of ["/dca/1/pan", "/dca/1/wid", "/dca/1/tapwid", "/dca/1/busmono", "/dca/1/clink", "/ch/1/busmono", "/ch/1/$solo", "/aux/1/fdr", "/bus/1/tags", "/main/1/solosafe", "/mtx/1/ptap", "/aux/1/postins/on", "/bus/1/preins/ins", "/ch/1/tapwid", "/ch/1/postins/w", "/ch/1/in/set/trim"]) {
      expect(isSurelyThere(path, valid(path.slice(1))), path).to.equal(false);
    }
    for (const path of ["/dca/1/fdr", "/dca/1/$solo", "/dca/1/mon", "/ch/1/solosafe", "/ch/1/postins/on", "/bus/1/busmono", "/mtx/1/fdr"]) {
      expect(isSurelyThere(path, valid(path.slice(1))), path).to.equal(true);
    }
    // A leaf that follows the model in its slot (a 76LA has no `thr`), unlike the slot's own `on` and `mdl`.
    for (const path of ["/ch/1/dyn/thr", "/ch/1/dyn/knee", "/ch/1/dyn/det", "/ch/1/dyn/hld", "/ch/1/dyn/env", "/ch/1/dyn/auto", "/ch/1/gate/range", "/ch/1/gate/hld", "/bus/1/dyn/thr", "/ch/1/eq/1g", "/ch/1/flt/tilt"]) {
      expect(isSurelyThere(path, "0"), path).to.equal(false);
    }
    expect(isSurelyThere("/ch/1/dyn/on", "1")).to.equal(true);
    expect(isSurelyThere("/ch/1/dyn/mdl", "76LA")).to.equal(true);
    expect(isSurelyThere("/ch/1/dyn/mdl", "NOPE")).to.equal(false);
    // A value it may refuse: not a number, out of range, not a listed name, not an integer.
    for (const [path, value] of [["/ch/2/send/3/lvl", "x"], ["/ch/2/send/2/lvl", "abc"], ["/ch/1/fdr", "11"], ["/ch/1/fdr", "1e3"], ["/ch/1/mute", "2"], ["/ch/1/eq/on", "on"], ["/ch/1/col", "1.5"], ["/ch/1/in/set/dlymode", "X"], ["/ch/1/proc", "1"], ["/ch/1/in/conn/grp", "ZZ"], ["/ch/1/peq/1g", "x"], ["/ch/1/in/set/dly", "1e3"], ["/ch/1/dynsc/src", "X"], ["/ch/1/gatesc/tap", "OUT"]] as const) {
      expect(isSurelyThere(path, value), `${path}=${value}`).to.equal(false);
    }
    for (const [path, value] of [["/ch/2/send/3/lvl", "-oo"], ["/ch/1/fdr", "-144"], ["/ch/1/fdr", "10"], ["/ch/1/mute", "1"], ["/ch/1/name", "'a b'"], ["/ch/1/in/conn/grp", "A"], ["/ch/1/dynsc/src", "SELF"]] as const) {
      expect(isSurelyThere(path, value), `${path}=${value}`).to.equal(true);
    }
    // No such strip.
    for (const path of ["/ch/41/fdr", "/dca/17/fdr", "/ch/0/fdr", "/ch/01/fdr"]) {
      expect(isSurelyThere(path, "0"), path).to.equal(false);
    }
    expect(isSurelyThere("/ch/40/fdr", "0")).to.equal(true);
  });

  it("reads a key after an unknown one also from the node sent to, and from the context it kept when it popped", () => {
    const request = classifyOscRequest("/", [{ type: "s", value: "main.1.fdr=0,.2.zz=0,fdr=0" }]);
    // `fdr` from /main/2 (the bridge's path), /main/1 (kept); not /main/fdr nor /fdr (stopped on the
    // way, reset): no such node.
    expect(request.kind === "write" ? [...(request.alsoJudged ?? [])].sort() : null).to.deep.equal(["/main/1/fdr"]);
    // From the node sent to: `/ch` reset after `.zz`, then `5.fdr` is /ch/5/fdr.
    const reset = classifyOscRequest("/ch", [{ type: "s", value: "2.send.1.lvl=0,.zz=0,5.fdr=-90" }]);
    expect(reset.kind === "write" ? reset.alsoJudged : null).to.include("/ch/5/fdr");
  });

  it("reads a pop past the node sent to, from a context the console may be in, from that node and from the root; refuses its own", () => {
    expect(classifyOscRequest("/ch/1", [{ type: "s", value: "..fdr=0" }])).to.deep.include({ unresolved: true });
    expect(classifyOscRequest("/ch/1", [{ type: "s", value: "send.1.lvl=0,..fdr=0" }])).to.deep.include({ unresolved: false, alsoJudged: [] });
    // After `send.1.zz` the console may be at /ch/1 (kept, reset) or the root: `..fdr` is /ch/1/fdr, or /fdr (none).
    expect(classifyOscRequest("/ch/1", [{ type: "s", value: "send.1.zz=0,..fdr=0" }])).to.deep.include({ unresolved: false, alsoJudged: [] });
    // From /aux reset after `1.fdr` (an aux's `fdr` is not evidenced), `.2.fdr` is /aux/2/fdr.
    const aux = classifyOscRequest("/aux", [{ type: "s", value: "1.fdr=0,.2.fdr=0" }]);
    expect(aux).to.deep.include({ unresolved: false, paths: ["/aux/1/fdr", "/aux/2/fdr"] });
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
    const unresolved = (address: string, text: string) => {
      const request = classifyOscRequest(address, [{ type: "s", value: text }]);
      return request.kind === "write" && request.unresolved;
    };
    const unknowns = (n: number) => Array.from({ length: n }, (_, i) => `z${i}=1`).join(",");
    // 5 contexts (/, /ch, /ch/1, /ch/1/in, /ch/1/in/set): each unknown key judged at /ch/1 and /ch/1/in
    // besides its own (/z and /ch/z are no node).
    expect(unresolved("/", `ch.1.in.set.zz=0,${unknowns(128)}`)).to.equal(false);
    expect(unresolved("/", `ch.1.in.set.zz=0,${unknowns(129)}`)).to.equal(true);
    expect(unresolved("/ch/1", "in.set.zz=0,.conn.zz=0")).to.equal(false);
    expect(unresolved("/ch/1", "in.set.zz=0,.conn.zz=0,..send.1.zz=0")).to.equal(true);
  });


  it("knows the console's root namespaces and index ranges as the protocol reference lists them, whatever their spelling", () => {
    const readme = readFileSync(new URL("../../../docs/wing-protocol/05-node-tree/README.md", import.meta.url), "utf8");
    const list = /A bare `GET \/` returns this list of top-level branch nodes:\s*\n\s*\n([\s\S]*?)\n\s*\n/.exec(readme)?.[1] ?? "";
    const roots = [...list.matchAll(/`([^`]+)`/g)].map((m) => m[1] as string);
    expect(roots).to.have.length(17);
    const ranges = [...readme.matchAll(/^\| `([a-z]+)` \|[^|]*indexed `1\.\.(\d+)`/gm)].map((m) => [m[1] as string, Number(m[2])] as const);
    expect(ranges.map(([name]) => name)).to.deep.equal(["ch", "aux", "bus", "main", "mtx", "dca", "mgrp", "fx"]);
    for (const root of roots) {
      for (const spelt of [root, root.toUpperCase(), `$${root.replace(/^\$/, "")}`, root.replace(/^\$/, "")]) {
        expect(nodeSurelyAbsent(`/${spelt}`), spelt).to.equal(false);
      }
    }
    for (const junk of ["/lg", "/fdr", "/send", "/$lg", "/chx"]) {
      expect(nodeSurelyAbsent(junk), junk).to.equal(true);
    }
    for (const [name, count] of ranges) {
      for (const index of ["1", String(count), `0${count}`, `$${count}`]) {
        expect(nodeSurelyAbsent(`/${name}/${index}/x`), `${name}/${index}`).to.equal(false);
      }
      for (const index of ["0", "00", String(count + 1), "x", "1x"]) {
        expect(nodeSurelyAbsent(`/${name}/${index}/x`), `${name}/${index}`).to.equal(true);
      }
      expect(nodeSurelyAbsent(`/$${name}/${count + 1}`), `$${name}/${count + 1}`).to.equal(true);
    }
  });

  it("is sure of no text parameter of the catalog but a name within the catalog's length once unquoted (16, 8 on a DCA or a mute group), bare only as the encoder sends it; no tags", () => {
    const sure = WING_PARAM_CATALOG.filter((meta) => meta.type === "string" && !meta.readOnly)
      .map((meta) => meta.pathTemplate.replace(/\{n\}/g, "1"))
      .filter((path) => ["x", "'a b'", "ENV", "#D1"].some((value) => isSurelyThere(path, value)));
    expect(sure.every((path) => /\/name$/.test(path)), sure.join(" ")).to.equal(true);
    expect(sure).to.include.members(["/ch/1/name", "/bus/1/name", "/dca/1/name", "/mgrp/1/name"]);
    for (const path of ["/ch/1/name", "/bus/1/name", "/main/1/name", "/mtx/1/name"]) {
      expect(isSurelyThere(path, "A".repeat(16)), path).to.equal(true);
      expect(isSurelyThere(path, "A".repeat(17)), path).to.equal(false);
      // The quotes and escapes are not the name's: 16 within them.
      expect(isSurelyThere(path, `'${"A".repeat(16)}'`), path).to.equal(true);
      expect(isSurelyThere(path, `'${"A".repeat(17)}'`), path).to.equal(false);
      expect(isSurelyThere(path, `'${"\\'".repeat(16)}'`), path).to.equal(true);
      expect(isSurelyThere(path, `'${"\\'".repeat(17)}'`), path).to.equal(false);
    }
    for (const path of ["/dca/1/name", "/mgrp/1/name"]) {
      expect(isSurelyThere(path, "A".repeat(8)), path).to.equal(true);
      expect(isSurelyThere(path, "A".repeat(9)), path).to.equal(false);
      expect(isSurelyThere(path, "'Guitars'"), path).to.equal(true);
      expect(isSurelyThere(path, "'Guitars 1'"), path).to.equal(false);
    }
    for (const value of ["'Acoustic Gtr 12'", "' ~Bob\\'s 1!'", "'a\\\\b'", "'a,b=c'", "L+R", "M/S", "Vox_1.2-a"]) {
      expect(isSurelyThere("/ch/1/name", value), `name=${value}`).to.equal(true);
    }
    // Bare, only what the encoder sends bare (verified on hardware): anything else it quotes.
    for (const value of ["?", "a b", "Bob's", "#1", "a!", "(x)", "a:b", "~", "@", "a'b'", "'a'b'", "'a\\b'", "'\u{1F3B8}'"]) {
      expect(isSurelyThere("/ch/1/name", value), `name=${value}`).to.equal(false);
    }
    for (const value of ["", "''", "A".repeat(200), "\u{1F3B8}", "Caf\u00e9", "a\tb", "a\u007fb"]) {
      expect(isSurelyThere("/ch/1/name", value), `name=${value}`).to.equal(false);
    }
    for (const value of ["", "''", "x", "#D1", "'#D1,#M1'"]) {
      expect(isSurelyThere("/ch/1/tags", value), `tags=${value}`).to.equal(false);
    }
  });

  it("takes a number only as the console writes it, in a range on record: of a dump-only leaf, only a switch's 0 or 1", () => {
    const no: [string, string][] = [
      ["/ch/1/in/set/inv", "7"], ["/ch/1/in/set/inv", "-oo"], ["/ch/1/in/set/inv", "1.0"], ["/ch/1/in/set/inv", "01"], ["/ch/1/in/set/inv", "+1"],
      ["/ch/1/solosafe", "9"], ["/ch/1/solosafe", "99999"], ["/ch/1/peq/on", "5"],
      // A number of the dump the catalog lacks: no range on record, whatever it is.
      ...["0", "1", "0.0", "100", "1k50", "19k9", "-5", "999999"].flatMap((value): [string, string][] =>
        ["in/set/trim", "in/set/bal", "in/set/dly", "tapwid", "postins/w", "in/conn/in", "in/conn/altin", "peq/1g", "peq/1f", "peq/1q", "gatesc/f", "gatesc/q", "dynsc/q", "dynxo/depth", "dynxo/f", "dynxo/q"].map((leaf): [string, string] => [`/ch/1/${leaf}`, value]),
      ),
      // As the console or String(number) writes a number: no plus, no leading zero, no `-0`, no exponent, at most 6 digits
      // before the point and 17 significant in all, no `k` form, `-oo` on a level only.
      ["/ch/1/fdr", "+5"], ["/ch/1/fdr", "007"], ["/ch/1/fdr", "-0"], ["/ch/1/fdr", "-0.0"], ["/ch/1/fdr", "-OO"], ["/ch/1/fdr", "1k0"], ["/ch/1/fdr", "0".repeat(50)],
      ["/ch/1/fdr", `0.${"0".repeat(50)}`], ["/ch/1/fdr", `0.${"0".repeat(22)}1`], ["/ch/1/fdr", "-0.00000012345678901234567"], ["/ch/1/fdr", "1e-7"], ["/ch/1/fdr", "-1E1"], ["/ch/1/send/3/lvl", "-2.90000000000000044"],
      ["/ch/1/fdr", "-1234567"], ["/ch/1/fdr", " 5"], ["/ch/1/fdr", "5 "], ["/ch/1/mute", "01"], ["/ch/1/col", "+1"], ["/ch/1/col", "0018"],
      ["/ch/1/send/2/lvl", "-Oo"], ["/ch/1/pan", "-oo"], ["/ch/1/wid", "-oo"], ["/ch/1/pan", "-1k0"], ["/ch/1/icon", "1000"], ["/ch/1/icon", "1000000"], ["/$ctl/lib/$actionidx", "1234567"],
      // Past 6 decimals, digits beyond what the value holds: a parser may round them past the range's edge.
      ["/ch/1/fdr", "-144.00000000000001"], ["/ch/1/fdr", "10.000000000000001"], ["/ch/1/fdr", "0.0000000000000000000001"], ["/ch/1/fdr", "-3.12345670"], ["/ch/1/fdr", "0.0000001"],
      // An integer the catalog gives no range for, or one not on record (bench-test 5.1b: col, icon).
      ["/$ctl/lib/$actidx", "1"], ["/$ctl/lib/$activeid", "0"], ["/ch/1/icon", "999"], ["/ch/1/icon", "0"], ["/ch/1/col", "18"], ["/ch/1/col", "1"], ["/bus/1/col", "12"], ["/$ctl/lib/$actionidx", "16384"],
    ];
    for (const [path, value] of no) {
      expect(isSurelyThere(path, value), `${path}=${value}`).to.equal(false);
    }
    const yes: [string, string][] = [
      ["/ch/1/in/set/inv", "1"], ["/ch/1/in/set/inv", "0"], ["/ch/1/solosafe", "1"], ["/ch/1/peq/on", "0"], ["/ch/1/postins/on", "1"],
      ["/ch/1/fdr", "-oo"], ["/ch/1/fdr", "-3.5"], ["/ch/1/fdr", "0"], ["/ch/1/fdr", "-0.5"], ["/ch/1/fdr", "-143.999999"], ["/ch/1/send/2/lvl", "-oo"], ["/ch/1/mute", "1"],
      // What String(number) writes (encodeBulkSetValue): up to 17 significant digits.
      ["/ch/1/send/3/lvl", "-2.9000000000000004"], ["/ch/1/fdr", "0.000001"], ["/ch/1/fdr", "-0.0000012345678901234567"], ["/ch/1/send/3/lvl", String(0.1 + 0.2 - 3.2)], ["/ch/1/fdr", "0.0"],
      ["/ch/1/fdr", "-3.1234567"], ["/ch/1/send/1/plink", "2"], ["/ch/1/main/1/on", "0"], ["/dca/1/mute", "1"],
    ];
    for (const [path, value] of yes) {
      expect(isSurelyThere(path, value), `${path}=${value}`).to.equal(true);
    }
  });

  it("judges an address and keys spelt with `$`, a leading zero or another case as the node the policy reads", () => {
    for (const [policy, address, text] of [
      ["safe ch 5", "/$ch", "2.send.1.lvl=0,.zz=0,5.fdr=-90"],
      ["safe ch 5", "/CH", "2.send.1.lvl=0,.zz=0,5.fdr=-90"],
      ["safe bus 3", "/$bus", "2.main.1.on=0,.zz=0,3.fdr=-90"],
      ["safe main 1", "/ch/2", "zz=0,$main.1.fdr=-90"],
      ["safe main 1", "/ch/2", "zz=0,main.$1.fdr=-90"],
      ["safe main 1", "/ch/2", "zz=0,main.01.fdr=-90"],
      ["safe main 1", "/ch/2", "zz=0,$$main.1.fdr=-90"],
      // The second review's: through a `$`-spelt address or key, or a value the console may refuse.
      ["safe ch 5", "/$ch", "1.send.zz=0,5.fdr=-144"],
      ["safe ch 5", "/ch", "1.send.zz=0,$5.fdr=-144"],
      ["allow ch 1, bus 1 (full)", "/", "ch.1.zz=0,$main.1.fdr=0"],
      ["allow ch 1, bus 1 (full)", "/", "ch.1.solosafe=99999,main.1.fdr=0"],
      ["allow ch 1, bus 1 (full)", "/", "ch.1.send.1.lvl=+0k001,main.1.fdr=0"],
      // A number of the dump the catalog lacks, out of any range the console may have.
      ["allow ch 1, bus 1 (full)", "/ch/1", "in.set.dly=999999,..main.1.mute=1"],
      ["allow ch 1, bus 1 (full)", "/ch/1", "tapwid=999999,main.1.mute=1"],
      ["allow ch 1, bus 1 (full)", "/ch/1", "in.conn.in=64,..main.1.fdr=-90"],
      ["allow ch 1, bus 1 (full)", "/", "ch.1.tapwid=999999,main.1.fdr=-144"],
      // A value the console may round past its range, an integer whose range is not on record, a bare name it may strip.
      ["allow ch 1, bus 1 (full)", "/", "ch.1.fdr=0.0000000000000000000001,main.1.fdr=-144"],
      ["allow ch 1, bus 1 (full)", "/", "ch.1.fdr=-144.00000000000001,main.1.fdr=-144"],
      ["allow ch 1, bus 1 (full)", "/", "ch.1.icon=999,main.1.fdr=-144"],
      ["allow ch 1, bus 1 (full)", "/", "ch.1.col=18,main.1.fdr=-144"],
      ["allow ch 1, bus 1 (full)", "/", "ch.1.name=?,main.1.fdr=-144"],
      ["whitelist ch 1-2, bus 1", "/", "ch.1.icon=999,main.1.fdr=-144"],
      // A name longer than the catalog's or not ASCII, which the console may truncate or refuse; tags.
      ["safe ch 5", "/ch/1", `name=${"A".repeat(200)},send.1.on=0,.5.fdr=-144`],
      ["safe ch 5", "/ch/1", "name=Ab\u{1F3B8},send.1.on=0,.5.fdr=-144"],
      ["safe ch 5", "/ch/1", "tags=x,send.1.on=0,.5.fdr=-144"],
    ] as const) {
      expect(verdict(POLICIES[policy] as ClientPolicy, address, text), `${policy}: ${address} ${text}`).to.not.equal("ok");
      // The corpus model, spelling-blind as the console may be, reaches it too.
      expect([...modelWrites(address, text)].some((node) => !plainOk(POLICIES[policy] as ClientPolicy, node)), `model: ${address} ${text}`).to.equal(true);
    }
    // The address's own spelling is not the keys': sent to `/CH/2`, `send.1.lvl` is as sure as sent to `/ch/2`.
    for (const address of ["/CH/2", "/$ch/02"]) {
      expect(classifyOscRequest(address, [{ type: "s", value: "send.1.lvl=0,fdr=0" }]), address).to.deep.include({ unresolved: false, alsoJudged: [] });
    }
  });

  it("does not judge a bulk-set to an address over 256 characters, a key path over 256 nor a key segment over 24, and remembers none", function () {
    this.timeout(20_000);
    const unknowns = Array.from({ length: 250 }, (_, i) => `z${i}=1`).join(",");
    for (let i = 0; i < 20; i += 1) {
      const remembered = rememberedPathCount();
      const request = classifyOscRequest(`/${"a".repeat(40_000)}${i}`, [{ type: "s", value: unknowns }]);
      // Not judged at all: the address alone, nothing remembered.
      expect(request).to.deep.equal({ kind: "write", paths: [`/${"a".repeat(40_000)}${i}`], bulk: true, unresolved: true });
      expect(rememberedPathCount(), "nothing remembered").to.be.at.most(remembered);
    }
    expect(classifyOscRequest(`/ch/1/${"0".repeat(251)}`, [{ type: "s", value: "fdr=0,mute=0" }])).to.deep.include({ unresolved: true });
    const before = rememberedPathCount();
    const deep = classifyOscRequest("/ch/1", [{ type: "s", value: `send.1.${"z".repeat(300)}=0,fdr=0` }]);
    expect(deep).to.deep.include({ unresolved: true });
    // Known nodes, spelt long (leading zeros): not judged either, nor a text parameter's value.
    const zeros = `/ch/${"0".repeat(230)}1`;
    expect(zeros.length).to.be.below(256);
    expect(classifyOscRequest(zeros, [{ type: "s", value: `send.${"0".repeat(23)}1.lvl=0,fdr=0` }]), "key path over 256").to.deep.include({ unresolved: true });
    expect(classifyOscRequest(`/ch/${"0".repeat(300)}1/name`, [{ type: "s", value: "a=b" }]), "address over 256").to.deep.include({ bulk: true, unresolved: true });
    expect(isSurelyThere(`/ch/1/${"send/1/".repeat(40)}lvl`, "0")).to.equal(false);
    expect(rememberedPathCount()).to.be.at.most(before);
    // A key segment over 24 characters, however short the path it names (`$`s and zeros are dropped).
    for (const [address, text] of [
      ["/", `${"$".repeat(13_400)}send.1.zz=0${",a=0".repeat(511)}`],
      ["/ch", `${"0".repeat(13_000)}1.send.1.zz=0${",a=0".repeat(511)}`],
      ["/ch/1", `send.${"0".repeat(24)}1.lvl=0,fdr=0`],
    ] as const) {
      // Judging stopped at that key: its path alone.
      const request = classifyOscRequest(address, [{ type: "s", value: text }]);
      expect(request, text.slice(0, 40)).to.deep.include({ kind: "write", unresolved: true });
      expect(request.kind === "write" ? request.paths : null, text.slice(0, 40)).to.have.length(1);
    }
    // An address segment over 24 characters too (a strip's index spelt with 24 zeros); 23 are judged.
    expect(classifyOscRequest(`/ch/${"0".repeat(24)}1`, [{ type: "s", value: "fdr=0" }])).to.deep.include({ unresolved: true, paths: [`/ch/${"0".repeat(24)}1`] });
    expect(classifyOscRequest(`/ch/${"0".repeat(23)}1`, [{ type: "s", value: "fdr=0,mute=0" }])).to.deep.include({ unresolved: false });
    // A bulk-set to a node no catalog or dump shows: its address as its path, never none.
    expect(classifyOscRequest("/zz/1", [{ type: "s", value: "a=0,b=1" }])).to.deep.include({ unresolved: true, paths: ["/zz/1"] });
    // Ordinary ones are judged as before.
    expect(classifyOscRequest("/ch/1", [{ type: "s", value: `send.${"0".repeat(23)}1.lvl=0,fdr=0` }])).to.deep.include({ unresolved: false });
    expect(classifyOscRequest("/ch/1", [{ type: "s", value: "fdr=0,mute=0" }])).to.deep.include({ unresolved: false, alsoJudged: [] });
  });

  it("reads an address with a trailing or doubled slash as the node it names: a long bulk-set to /ch/2/ is placed", () => {
    const pairs = Array.from({ length: 300 }, (_, i) => (i % 2 === 0 ? "fdr=0" : "mute=0")).join(",");
    for (const address of ["/ch/2/", "/ch//2", "//ch/2"]) {
      const request = classifyOscRequest(address, [{ type: "s", value: pairs }]);
      expect(request, address).to.deep.include({ kind: "write", unresolved: false, alsoJudged: [] });
      expect(request.kind === "write" ? request.paths[0] : null).to.equal("/ch/2/fdr");
    }
    const unsure = classifyOscRequest("/ch/2/", [{ type: "s", value: "zz=0,fdr=0" }]);
    expect(unsure.kind === "write" ? unsure.alsoJudged : null).to.deep.equal([]);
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
