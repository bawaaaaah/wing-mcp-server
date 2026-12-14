import { expect } from "chai";
import { classifyOscRequest, strictAddressIssue } from "../../../src/plugins/wing/wing-bridge-osc.js";
import { buildClientPolicy, buildGlobalPolicy, buildSafeRules, policyFromRules, type ClientPolicy } from "../../../src/plugins/wing/wing-bridge-safes.js";
import { BridgeProfileSchema, emptyBridgeSafes } from "../../../src/plugins/wing/wing-config.js";
import { WING_PARAM_CATALOG, type WingParamMeta } from "../../../src/plugins/wing/wing-param-catalog.js";
import { buildBulkSetString } from "../../../src/plugins/wing/wing-value-codec.js";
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
