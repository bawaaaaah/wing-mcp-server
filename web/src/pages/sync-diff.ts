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

const lowerFirst = (text: string): string => (/^[A-Z][a-z]/.test(text) ? text.charAt(0).toLowerCase() + text.slice(1) : text);

/** A changed setting's name: "fdr" is "Fader", "send.MX1.lvl" "Send to matrix 1: level", "eq.2g" "EQ band 2 gain". */
export function diffKeyLabel(key: string): string {
  const send = /^(send|main)\.(MX)?(\d+)\.(.+)$/i.exec(key);
  if (send) {
    const [, to = "", matrix, index = "", field = ""] = send;
    return `${to.toLowerCase() === "main" ? "Main" : matrix ? "Send to matrix" : "Send"} ${index}: ${SEND_LABELS[field] ?? field}`;
  }
  const block = Object.keys(BLOCK_LABELS).find((name) => key.startsWith(`${name}.`));
  if (block) {
    return `${BLOCK_LABELS[block]} ${lowerFirst(paramLabel(key.slice(block.length + 1)))}`;
  }
  return STRIP_LABELS[key] ?? paramLabel(key);
}

/** Keys (their last part) that are a switch, 0 or 1. */
const SWITCHES: ReadonlySet<string> = new Set(["on", "mute", "led", "clink", "pre", "pon", "srcauto"]);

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
