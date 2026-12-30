import { paramLabel, WING_COLORS } from "../components/ParamPanel.js";
import { formatDb, formatPan } from "../components/SliderControl.js";
import { formatDiffValue } from "./sync-model.js";

// The Sync now preview's lines in words: a strip's key as the console stores it ("send.MX1.lvl", "2g") and
// its values ("-oo", mute 1). A key not known here is shown as it is, its block named.

/** The strip's own keys; then a send's or a main's. */
const STRIP_LABELS: Readonly<Record<string, string>> = {
  fdr: "Fader",
  pan: "Pan",
  wid: "Width",
  col: "Color",
  icon: "Icon",
  led: "Strip light",
  clink: "Name linked to the source",
};
const SEND_LABELS: Readonly<Record<string, string>> = { on: "on", lvl: "level", pan: "pan", mode: "tap", pre: "pre-fader", plink: "pan link", pon: "ignores channel mute" };

/** What a key's first part names. */
const BLOCK_LABELS: Readonly<Record<string, string>> = {
  eq: "EQ",
  peq: "Pre-EQ",
  gate: "Gate",
  gatesc: "Gate sidechain",
  dyn: "Dynamics",
  dynsc: "Dynamics sidechain",
  dynxo: "Dynamics crossover",
  flt: "Filter",
  preins: "Pre-insert",
  postins: "Post-insert",
  "in.set": "Input",
  "in.conn": "Source",
};

/** Settings whose key says nothing on its own, or something else in another block (`lc` is an effect's low cut too). */
const BLOCK_SETTING_LABELS: Readonly<Record<string, string>> = {
  "gatesc.src": "Gate sidechain source",
  "dynsc.src": "Dynamics sidechain source",
  "flt.lc": "Low cut on",
  "flt.lcf": "Low cut freq",
  "flt.lcs": "Low cut slope",
  "flt.hc": "High cut on",
  "flt.hcf": "High cut freq",
  "flt.hcs": "High cut slope",
  "flt.tf": "Filter model on",
  "flt.tilt": "Filter tilt",
  "in.set.srcauto": "Input automatic source switch",
  "in.set.altsrc": "Input on the alternate source",
  "in.set.inv": "Input polarity invert",
  "in.set.bal": "Input balance",
  "in.set.dlymode": "Input delay unit",
  "in.set.dly": "Input delay",
  "in.set.dlyon": "Input delay on",
  "in.conn.grp": "Source group",
  "in.conn.in": "Source number",
  "in.conn.altgrp": "Alternate source group",
  "in.conn.altin": "Alternate source number",
  "preins.ins": "Pre-insert effect",
  "postins.ins": "Post-insert effect",
  "postins.mode": "Post-insert mode",
  "postins.w": "Post-insert wet/dry mix",
};

const lowerFirst = (text: string): string => (/^[A-Z][a-z]/.test(text) ? text.charAt(0).toLowerCase() + text.slice(1) : text);

/** A changed setting's name: "fdr" is "Fader", "send.MX1.lvl" "Send to matrix 1: level", "eq.2g" "EQ band 2 gain". */
export function diffKeyLabel(key: string): string {
  const send = /^(send|main)\.(MX)?(\d+)\.(.+)$/i.exec(key);
  if (send) {
    const [, to = "", matrix, index = "", field = ""] = send;
    return `${to.toLowerCase() === "main" ? "Main" : matrix ? "Send to matrix" : "Send"} ${index}: ${SEND_LABELS[field] ?? field}`;
  }
  const own = BLOCK_SETTING_LABELS[key];
  if (own !== undefined) {
    return own;
  }
  const block = Object.keys(BLOCK_LABELS).find((name) => key.startsWith(`${name}.`));
  if (block) {
    return `${BLOCK_LABELS[block]} ${lowerFirst(paramLabel(key.slice(block.length + 1)))}`;
  }
  return STRIP_LABELS[key] ?? paramLabel(key);
}

/** The console's own refusals (an ack that is not OK), in words. */
const REFUSALS: Readonly<Record<string, string>> = {
  "VALUE ERROR": "one of the values is not one it takes",
  "NODE NOT FOUND": "it does not have one of these settings",
};
/** Settings named before the rest are counted. */
const REFUSED_NAMED = 6;

/**
 * A strip's write that console `target` refused with `status`: why, and the settings not written (`refused`,
 * absent from an older server's report). The console says no more than that: those before the one it refused may
 * be written all the same. `status` null: the strip also has an error, which its status is of, not of the refusal.
 */
export function refusalText(target: string | null, status: string | null, refused: readonly string[] = []): string {
  const why = status === null ? undefined : REFUSALS[status];
  const lead = status === null ? `Console ${target ?? "B"} also refused some settings.` : `Console ${target ?? "B"} refused it: ${why ? `${why} (${status}).` : `${status}.`}`;
  if (refused.length === 0) {
    return lead;
  }
  const more = refused.length - REFUSED_NAMED;
  const named = refused.slice(0, REFUSED_NAMED).map(diffKeyLabel).join(", ");
  return `${lead} Not written, or only in part: ${named}${more > 0 ? ` and ${more} more` : ""}.`;
}

/** Keys (their last part) that are a switch, 0 or 1. */
const SWITCHES: ReadonlySet<string> = new Set(["on", "mute", "led", "clink", "pre", "pon", "srcauto", "lc", "hc", "tf", "altsrc", "inv", "dlyon"]);

/** A changed setting's value: a level in dB with -∞, a switch On or Off, a pan L or R, a colour by name. */
export function diffValueText(key: string, value: number | string | null): string {
  const field = key.split(".").at(-1) ?? key;
  // The console writes the bottom of a level "-oo".
  const level = value === "-oo" ? -144 : value;
  if (typeof level === "number") {
    if (field === "fdr" || field === "lvl" || value === "-oo") {
      return formatDb(level);
    }
    if (field === "pan") {
      return formatPan(Math.round(level));
    }
    if (SWITCHES.has(field) && (level === 0 || level === 1)) {
      return level === 1 ? "On" : "Off";
    }
    if (key === "col") {
      return WING_COLORS[level - 1]?.name ?? String(level);
    }
  }
  return formatDiffValue(value);
}
