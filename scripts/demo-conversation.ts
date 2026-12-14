// The "ask your assistant" picture of the README: a short conversation in which an assistant sets up a
// console, with the tool calls really made, over MCP, against the simulated console, and their results
// really read back. Only the assistant's wording is written by hand, and the picture says so.
//
// Used by scripts/screenshots.ts; it does not start anything itself.

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

export interface ToolGroup {
  tool: string;
  calls: number;
}

export interface Turn {
  role: "user" | "assistant";
  /** Paragraphs; lines starting with "- " are bullets, "```" fences a monospace block. */
  text: string;
  tools?: ToolGroup[];
  /** A file the assistant hands over, drawn as a card under the text. */
  file?: { name: string; detail: string };
}

// The console's colour palette (wing_set_scribble documents it): the words of the request, as numbers.
const COLOUR = { blue: 1, green: 5, lime: 6, yellow: 7, pink: 11, purple: 12, orange: 15, white: 18 } as const;

const USER_PATCH = `For the Christmas show I need to set up the patch on my desk. First, patch all the inputs on AES B, in order, and name and colour each input like its channel. Then match the icons to the instruments.

Singers, on the first 8 strips
Karina purple
Armanda pink
Morgane pink
Bedsaida pink
Stanley pink
Theo pink

Instruments, from 9
GTR.A light green
GTR.E dark green
Piano blue

Drums, from 17, all in yellow
Kick, snare, hi-hat, toms, overheads…

Take the drums off the main and send them POST-fader to BUS 16. Rename that bus Drums, make it yellow, and send it to the main.`;

const USER_GAIN = "Now run the auto gain on the singers.";
const USER_LOWCUT = "Add a low cut at 120 Hz on the singers' channels.";
const USER_CHECK = `I got more info for the day of the concert. Can you check my patch against it? Here is the message I received:

> Hello, here is what we need for the Christmas show:
> - 6 singers, 1 of them the lead
> - a wireless mic for the host
> - 1 acoustic drum kit
> - 2 guitars: one acoustic, the other electric, in stereo for the electric
> - 1 piano, in stereo
> We are still waiting for confirmation, but we may have a violin.`;
const USER_FINISH = `Yes. Put the electric guitar and the piano in stereo, on the first free inputs, preferably after the instruments, and tell me where you patched them. Then add the HF mic in white on the first empty strip after the singers, and a violin in orange on the first empty strip after the instruments. Patch the HF on local 1, and the violin on AES A 8 if it is free. Match the icons to the strips.

Then make the patch PDF, so I can send it to the team who will help me set up on the day.`;
const USER_MIX = "In Karina's monitor mix, add 3 dB on Karina's strip and take 3 dB off Morgane.";
const USER_ROUTE = "Route AES A 1 to Karina. Then route Karina's monitor bus to AES A 1-2, and check that the Karina bus is in stereo.";

interface Strip {
  channel: number;
  name: string;
  col: number;
  /** A word for wing_icon_search: the console's icon is looked up, not guessed. */
  icon: string;
}

const SINGERS: Strip[] = [
  { channel: 1, name: "Karina", col: COLOUR.purple, icon: "femme" },
  { channel: 2, name: "Armanda", col: COLOUR.pink, icon: "femme" },
  { channel: 3, name: "Morgane", col: COLOUR.pink, icon: "femme" },
  { channel: 4, name: "Bedsaida", col: COLOUR.pink, icon: "femme" },
  { channel: 5, name: "Stanley", col: COLOUR.pink, icon: "homme" },
  { channel: 6, name: "Theo", col: COLOUR.pink, icon: "homme" },
];
const BAND: Strip[] = [
  { channel: 9, name: "GTR.A", col: COLOUR.lime, icon: "acoustique" },
  { channel: 10, name: "GTR.E", col: COLOUR.green, icon: "électrique" },
  { channel: 11, name: "Piano", col: COLOUR.blue, icon: "piano" },
];
const DRUMS: Strip[] = [
  { channel: 17, name: "Kick", col: COLOUR.yellow, icon: "kick" },
  { channel: 18, name: "Snare", col: COLOUR.yellow, icon: "snare" },
  { channel: 19, name: "Hi-Hat", col: COLOUR.yellow, icon: "hi-hat" },
  { channel: 20, name: "Tom 1", col: COLOUR.yellow, icon: "tom aigu" },
  { channel: 21, name: "Tom 2", col: COLOUR.yellow, icon: "tom medium" },
  { channel: 22, name: "Floor Tom", col: COLOUR.yellow, icon: "floor tom" },
  { channel: 23, name: "OH L", col: COLOUR.yellow, icon: "cymbale" },
  { channel: 24, name: "OH R", col: COLOUR.yellow, icon: "cymbale" },
];
const DRUM_BUS = 16;

export interface Conversations {
  /** The patch of the show: the long first request. */
  setup: Turn[];
  /** Four short requests that follow. */
  followups: Turn[];
  /** The patch checked against the message received for the concert. Read-only. */
  check: Turn[];
  /** The HF mic and the violin added, then the patch sheet made. */
  finish: Turn[];
}

export async function runConversation(baseUrl: string, token: string): Promise<Conversations> {
  const client = new Client({ name: "readme-demo", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  let groups = new Map<string, number>();

  async function call(name: string, args: Record<string, unknown>): Promise<string> {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as { type: string; text?: string }[]).map((c) => c.text ?? "").join("\n");
    if (result.isError || /MISMATCH|^error\b/im.test(text)) throw new Error(`${name} ${JSON.stringify(args)} failed: ${text}`);
    groups.set(name, (groups.get(name) ?? 0) + 1);
    return text;
  }
  const takeTools = (): ToolGroup[] => {
    const out = [...groups].map(([tool, calls]) => ({ tool, calls }));
    groups = new Map();
    return out;
  };
  /**
   * The input patch table, read until `ok` accepts it (five seconds at most). The simulated console refreshes what
   * a strip shows a quarter of a second after a write; a real one pushes it at once. Counted as one call.
   */
  async function patchUntil(ok: (table: string) => boolean, failure: string): Promise<string> {
    let table = "";
    for (let attempt = 0; attempt < 25; attempt++) {
      const res = await client.callTool({ name: "wing_input_patch", arguments: { strips: "ch" } });
      table = (res.content as { text?: string }[]).map((c) => c.text ?? "").join("\n");
      if (res.isError) throw new Error(`wing_input_patch failed:\n${table}`);
      if (ok(table)) {
        groups.set("wing_input_patch", (groups.get("wing_input_patch") ?? 0) + 1);
        return table;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error(`${failure}:\n${table}`);
  }
  /** The id of the best icon for a word, as wing_icon_search lists it ("  200: Grosse caisse ..."). */
  async function icon(word: string): Promise<number> {
    const text = await call("wing_icon_search", { query: word, limit: 1 });
    const id = /(\d+):/.exec(text)?.[1];
    if (!id) throw new Error(`No icon for "${word}"`);
    return Number(id);
  }
  async function style(strip: Strip): Promise<void> {
    await call("wing_channel_set_name", { channel: strip.channel, name: strip.name });
    await call("wing_set_scribble", { type: "channel", index: strip.channel, col: strip.col, icon: await icon(strip.icon) });
  }

  /** The physical input carries the strip's name and colour too: that is what the stage patch sheet draws. */
  async function labelInput(group: string, index: number, strip: { name: string; col: number } | null, preampDb?: number): Promise<void> {
    await call("wing_set_source", { group, index, name: strip?.name ?? "", col: strip?.col ?? 1, ...(preampDb === undefined ? {} : { gain: preampDb }) });
  }

  // Staging, not shown: the desk starts from an older show. Every strip the request does not use is
  // blank and unpatched (it frees strips 7 and 12 for the HF and the violin, local input 1 and AES50-A 8).
  // The stage boxes: the band is on a DL32 on AES50-B, and AES50-A is a DL8 (8 inputs, 8 outputs) for the monitors.
  const boxes = await client.callTool({
    name: "wing_set_box_map",
    arguments: {
      boxMap: {
        LCL: [{ range: [1, 8], device: "Local", model: "Behringer WING Full" }],
        A: [{ range: [1, 8], device: "DL8 Monitor", model: "Midas DL8" }],
        B: [{ range: [1, 32], device: "DL32 Stage", model: "Midas DL32" }],
      },
    },
  });
  if (boxes.isError) throw new Error(`Staging the box map failed: ${JSON.stringify(boxes.content)}`);
  // The inputs of AES50-A and of the local ports are blank. The unused strips are blank and unpatched, and so are the old show's monitor outputs.
  const show = [...SINGERS, ...BAND, ...DRUMS];
  const stage = async (path: string, value: string | number): Promise<void> => {
    const r = await client.callTool({ name: "wing_set", arguments: { path, value } });
    if (r.isError) throw new Error(`Staging ${path} failed: ${JSON.stringify(r.content)}`);
  };
  for (let n = 1; n <= 40; n++) {
    const strip = show.find((x) => x.channel === n);
    if (n <= 24) await stage(`/io/in/A/${n}/name`, "");
    else await stage(`/io/in/LCL/${n - 24}/name`, "");
    if (n <= 24) await stage(`/io/in/A/${n}/col`, 17); // Gray: no blank strip or input looks like the blue of the piano
    await stage(`/ch/${n}/clink`, 0);
    // Nothing left of the old show on any strip: not muted, in no DCA or mute group, gate off.
    await stage(`/ch/${n}/mute`, 0);
    await stage(`/ch/${n}/tags`, "");
    await stage(`/ch/${n}/gate/on`, 0);
    await stage(`/ch/${n}/pan`, 0);
    if (strip) continue;
    await stage(`/ch/${n}/name`, "");
    await stage(`/ch/${n}/col`, 17);
    if (n !== 7 && n !== 12) await stage(`/ch/${n}/fdr`, -144); // an empty strip rests with its fader down (7 and 12 are filled by the HF and the violin)
    await stage(`/ch/${n}/icon`, 0);
    await stage(`/ch/${n}/in/conn/grp`, "OFF");
  }
  for (let n = 1; n <= 8; n++) await stage(`/io/out/A/${n}/grp`, "OFF");

  // Karina's monitor mix already has the show in it: her own strip a little above the other singers, the band
  // and the drums lower (the simulated console leaves every send at minimum).
  const listed = (await client.callTool({ name: "wing_list_names", arguments: {} })).content as { text?: string }[];
  const karinaBus = busNumber(listed.map((c) => c.text ?? "").join("\n"), "Karina");
  for (const strip of show) {
    const levelDb = strip.channel === 1 ? -8 : SINGERS.includes(strip) ? -12 : BAND.includes(strip) ? -14 : -20;
    const r = await client.callTool({ name: "wing_set_send", arguments: { source: "channel", sourceIndex: strip.channel, destination: "bus", destinationIndex: karinaBus, on: true, levelDb } });
    if (r.isError) throw new Error(`Staging the send of strip ${strip.channel} failed: ${JSON.stringify(r.content)}`);
  }

  // --- 1: the patch
  const names = await call("wing_list_names", {});
  // Every strip in use is patched on the AES50-B stage box, in order (strip n on B n).
  for (const strip of [...SINGERS, ...BAND, ...DRUMS]) await call("wing_set_input_connection", { type: "channel", index: strip.channel, slot: "main", grp: "B", in: strip.channel });
  for (const strip of [...SINGERS, ...BAND, ...DRUMS]) {
    await style(strip);
    await labelInput("B", strip.channel, strip);
  }
  for (const { channel } of DRUMS) {
    await call("wing_set_send", { source: "channel", sourceIndex: channel, destination: "main", destinationIndex: 1, on: false });
    await call("wing_set_send", { source: "channel", sourceIndex: channel, destination: "bus", destinationIndex: DRUM_BUS, on: true, mode: "POST", levelDb: 0 });
  }
  await call("wing_set", { path: `/bus/${DRUM_BUS}/name`, value: "Drums" });
  await call("wing_set_scribble", { type: "bus", index: DRUM_BUS, col: COLOUR.yellow, icon: await icon("batterie") });
  await call("wing_set_send", { source: "bus", sourceIndex: DRUM_BUS, destination: "main", destinationIndex: 1, on: true });
  // The input patch, read again: every strip of the show is on its own input of AES50-B.
  await patchUntil((table) => [...SINGERS, ...BAND, ...DRUMS].every((x) => new RegExp(`ch${x.channel} "${x.name}" <- B${x.channel}(?!\\d)`).test(table)), "A strip of the show is not on its own AES50-B input");
  const patchTools = takeTools();

  // --- 2: the auto gain, on the six singers
  let karinaGain: number | undefined;
  const gain: string[] = [];
  for (const s of SINGERS) {
    const text = await call("wing_auto_gain", { type: "channel", index: s.channel });
    const g = /Gain \([^)]*\): (\S+) -> (\S+) dB/.exec(text);
    const t = /Trim \([^)]*\): (\S+) -> (\S+) dB/.exec(text);
    const peak = /peak was (\S+) dB/.exec(text)?.[1];
    const parts = [g ? `preamp ${signed(g[2])} dB` : "", t ? `trim ${signed(t[2])} dB` : ""].filter(Boolean);
    if (parts.length === 0) throw new Error(`Auto gain on ${s.name} changed nothing readable: ${text}`);
    if (s.channel === 1 && g) karinaGain = Number(g[2]);
    gain.push(`${String(s.channel).padStart(2)}  ${s.name.padEnd(9)} ${parts.join(", ").padEnd(26)}${peak ? `   (peak was ${peak} dB)` : ""}`);
  }
  const gainTools = takeTools();

  // --- 3: a low cut on the singers
  const lowcut: string[] = [];
  for (const s of SINGERS) {
    const text = await call("wing_bulk_set", { baseNode: `/ch/${s.channel}/flt`, assignments: { on: 1, lc: 1, lcf: 120 } });
    if (!/lcf[^\n]*120/.test(text)) throw new Error(`Low cut not stored on ${s.channel}: ${text}`);
    lowcut.push(s.name);
  }
  const lowcutTools = takeTools();

  // --- 4: Karina's input and in-ear mix. Her strip starts patched on AES50-B 1, and her bus in mono.
  const karina = SINGERS[0] as Strip;
  const bus = busNumber(names, "Karina");
  await call("wing_set_input_connection", { type: "channel", index: karina.channel, slot: "main", grp: "A", in: 1 });
  // Her auto gain was set on the input she used to read, so it goes with her to the new one.
  await labelInput("A", 1, karina, karinaGain);
  await labelInput("B", karina.channel, null, karinaGain === undefined ? undefined : 0);
  const summary = await call("wing_bus_get_summary", { type: "bus", index: bus });
  const wasMono = /,\s*mono\b/i.test(summary);
  if (!wasMono) throw new Error(`The scenario expects Karina's bus to start in mono: ${summary}`);
  await call("wing_bus_set_mono", { type: "bus", index: bus, mono: false });
  if (/,\s*mono\b/i.test(await call("wing_bus_get_summary", { type: "bus", index: bus }))) throw new Error("Karina's bus is still in mono");
  // The bus's left and right taps (odd and even) on the stage box's first two outputs.
  await call("wing_bulk_set", { baseNode: "/io/out/A/1", assignments: { grp: "BUS", in: bus * 2 - 1 } });
  await call("wing_bulk_set", { baseNode: "/io/out/A/2", assignments: { grp: "BUS", in: bus * 2 } });
  const outputs = await call("wing_output_patch", { group: "A", from: 1, to: 2 });
  if (!new RegExp(`bus ${bus} L`, "i").test(outputs) || !new RegExp(`bus ${bus} R`, "i").test(outputs)) throw new Error(`Outputs not as expected: ${outputs}`);
  await patchUntil((table) => /ch1 "Karina" <- A ?1(?!\d)/.test(table), "Karina is not on AES50-A 1");
  const routeTools = takeTools();

  // --- 4b: two level changes in Karina's monitor mix: the sends of her strip and Morgane's to her bus
  const sendDb = async (strip: Strip): Promise<number> => {
    const text = await call("wing_get_send", { source: "channel", sourceIndex: strip.channel, destination: "bus", destinationIndex: bus });
    const level = /, (-?\d+(?:\.\d+)?) dB,/.exec(text)?.[1];
    if (!/: on,/.test(text) || level === undefined) throw new Error(`${strip.name} is not sent to bus ${bus}: ${text}`);
    return Number(level);
  };
  const morgane = SINGERS[2] as Strip;
  const mix: string[] = [];
  for (const [strip, delta] of [[karina, 3], [morgane, -3]] as const) {
    const was = await sendDb(strip);
    const target = Math.round((was + delta) * 10) / 10;
    await call("wing_set_send", { source: "channel", sourceIndex: strip.channel, destination: "bus", destinationIndex: bus, levelDb: target });
    const now = await sendDb(strip);
    if (Math.abs(now - target) > 0.15) throw new Error(`${strip.name}'s send to bus ${bus} is ${now} dB, not ${target}`);
    mix.push(`- **${strip.name}** (strip ${strip.channel}): ${was} dB to ${now} dB (${delta > 0 ? "+" : "-"}${Math.abs(delta)} dB)`);
  }
  const mixTools = takeTools();

  // --- 5: the patch checked against the message received. Only reads; nothing is changed.
  const after = await call("wing_list_names", {});
  const named = (n: Strip): boolean => new RegExp(`^\\s*${n.channel}: ${n.name.replace(/\./g, "\\.")}$`, "m").test(after);
  for (const s of [...SINGERS, ...BAND, ...DRUMS]) if (!named(s)) throw new Error(`${s.name} is not on strip ${s.channel} in:\n${after}`);
  if (/host|presenter|présentateur|violin/i.test(after)) throw new Error("The console already has a host or violin strip: the check would be wrong.");
  // The whole input patch in one call, as the tool advises for audits; the rows are "  ch10 "GTR.E" <- A 10 ...".
  const checkTable = await call("wing_input_patch", { strips: "ch" });
  const inputOf = (n: number): string => /<- (\S+(?: \d+)?)/.exec(new RegExp(`^\\s*ch${n} .*$`, "m").exec(checkTable)?.[0] ?? "")?.[1] ?? "";
  const patchOf = BAND.map((b) => inputOf(b.channel).replace(/^([A-Z]+)(\d+)$/, "$1 $2"));
  if (patchOf.some((label) => !label || /\d-\d/.test(label))) throw new Error(`Unexpected input patch for the band: ${patchOf.join(" | ")}\n${checkTable}`);
  const checkTools = takeTools();

  // --- 6: the HF mic and the violin, then the patch sheet
  const strips = await call("wing_list_names", {});
  const emptyAfter = (n: number): number => {
    const taken0 = new Set([...(/Channels:\n((?:  .*\n?)+)/.exec(strips)?.[1] ?? "").matchAll(/^\s*(\d+): (?!\(unnamed\))\S/gm)].map((m) => Number(m[1])));
    for (let i = n + 1; i <= 40; i++) if (!taken0.has(i)) return i;
    throw new Error(`No empty strip in:\n${strips}`);
  };
  const hfStrip = emptyAfter(SINGERS.at(-1)?.channel ?? 6);
  const violinStrip = emptyAfter(BAND.at(-1)?.channel ?? 11);
  const free = await call("wing_input_patch", { strips: "ch" });
  // Stereo is a property of the input, not of the strip: both members of an odd/even pair get mode ST, and one
  // strip reads the pair. The pairs are the first ones wholly free after the instruments' inputs.
  const usedB = new Set<number>();
  for (const m of free.matchAll(/<- B(\d+)(?:-(\d+))?/g)) {
    usedB.add(Number(m[1]));
    if (m[2]) usedB.add(Number(m[2]));
  }
  const firstFreePair = (start: number): number => {
    for (let p = start % 2 === 0 ? start + 1 : start + 2; p < 48; p += 2) {
      if (!usedB.has(p) && !usedB.has(p + 1)) {
        usedB.add(p).add(p + 1);
        return p;
      }
    }
    throw new Error("No free pair");
  };
  const lastInstrumentInput = BAND.at(-1)?.channel ?? 11;
  const guitar = BAND[1] as Strip;
  const keys = BAND[2] as Strip;
  const guitarPair = firstFreePair(lastInstrumentInput);
  const keysPair = firstFreePair(lastInstrumentInput);
  for (const [strip, pair] of [[guitar, guitarPair], [keys, keysPair]] as const) {
    for (const port of [pair, pair + 1]) await call("wing_bulk_set", { baseNode: `/io/in/B/${port}`, assignments: { mode: "ST" } });
    await call("wing_set_input_connection", { type: "channel", index: strip.channel, slot: "main", grp: "B", in: pair });
    for (const port of [pair, pair + 1]) await labelInput("B", port, strip);
    await labelInput("B", strip.channel, null);
  }
  const taken = (label: string): boolean => new RegExp(`<- ${label}(?!\\d)`, "m").test(free);
  if (taken("LCL ?1") || taken("A ?8")) throw new Error(`LCL 1 or A 8 is not free:\n${free}`);
  const extra: Strip[] = [
    { channel: hfStrip, name: "HF", col: COLOUR.white, icon: "sans fil" },
    { channel: violinStrip, name: "Violin", col: COLOUR.orange, icon: "violon" },
  ];
  for (const e of extra) await style(e);
  await call("wing_set_input_connection", { type: "channel", index: hfStrip, slot: "main", grp: "LCL", in: 1 });
  await call("wing_set_input_connection", { type: "channel", index: violinStrip, slot: "main", grp: "A", in: 8 });
  await labelInput("LCL", 1, extra[0] as Strip);
  await labelInput("A", 8, extra[1] as Strip);
  const after2 = await patchUntil((table) => new RegExp(`ch${violinStrip} "Violin" <- A ?8(?!\\d)`).test(table), "The violin is not on AES50-A 8");
  if (/<- B(?:10|11)(?![\d-])/.test(after2)) throw new Error(`B 10 or 11 is still read by a strip:\n${after2}`);
  for (const [strip, pair] of [[guitar, guitarPair], [keys, keysPair]] as const) {
    if (!new RegExp(`ch${strip.channel} "${strip.name}" <- B${pair}-${pair + 1}(?!\\d)`).test(after2)) throw new Error(`${strip.name} is not stereo on B ${pair}-${pair + 1}:\n${after2}`);
  }
  if (!new RegExp(`ch${hfStrip} "HF" <- LCL ?1(?!\\d)`).test(after2) || !new RegExp(`ch${violinStrip} "Violin" <- A ?8(?!\\d)`).test(after2)) throw new Error(`Patch not as sent:\n${after2}`);
  const sheet = await client.callTool({ name: "wing_patch_pdf", arguments: { lang: "en", title: "Christmas show" } });
  const sheetText = (sheet.content as { type: string; text?: string }[]).map((c) => c.text ?? "").join("\n");
  const pdf = (sheet.content as { type: string; resource?: { mimeType?: string; blob?: string } }[]).find((c) => c.type === "resource")?.resource;
  const pages = /(\d+) pages/.exec(sheetText)?.[1];
  if (sheet.isError || !pdf?.blob || pdf.mimeType !== "application/pdf" || !pages) throw new Error(`No patch sheet: ${sheetText}`);
  groups.set("wing_patch_pdf", 1);
  const pdfBytes = Buffer.from(pdf.blob, "base64");
  const kb = Math.round(pdfBytes.length / 1024);
  const finishTools = takeTools();
  await client.close();

  const dim = (list: Strip[]): string => `${list[0]?.channel}–${list.at(-1)?.channel}`;
  const setup: Turn[] = [
    { role: "user", text: USER_PATCH },
    {
      role: "assistant",
      tools: patchTools,
      text: [
        "Done. I read the names, the sends and the input patch back from the console.",
        `- **Inputs**: strips ${dim(SINGERS)}, ${dim(BAND)} and ${dim(DRUMS)} now read AES50-B, each on the input with its own number, and I named and coloured those inputs like their strips, which is what the patch sheet draws. Nothing else is patched.`,
        `- **Singers**, strips ${dim(SINGERS)}: Karina in purple, the other five in pink, with a woman's or a man's voice icon. I did not touch strips 7 and 8, since you gave no names for them.`,
        "- **Instruments**: GTR.A (light green) on 9, GTR.E (dark green) on 10, Piano (blue) on 11, each with its instrument icon.",
        `- **Drums**, strips ${dim(DRUMS)}: Kick, Snare, Hi-Hat, Tom 1, Tom 2, Floor Tom, OH L and OH R, all yellow, taken off the main and sent POST-fader to bus ${DRUM_BUS}.`,
        `- **Bus ${DRUM_BUS}** is now "Drums", yellow, and feeds the main.`,
        "I picked eight drum strips from 17 on; tell me if your kit is different.",
      ].join("\n"),
    },
  ];
  const followups: Turn[] = [
    { role: "user", text: USER_GAIN },
    {
      role: "assistant",
      tools: gainTools,
      text: ["Done. I listened to each singer's live peak for a second and set the preamp for a -18 dBFS target:", "```", ...gain, "```"].join("\n"),
    },
    { role: "user", text: USER_LOWCUT },
    {
      role: "assistant",
      tools: lowcutTools,
      text: `Low cut on at 120 Hz on strips ${dim(SINGERS)} (${lowcut.join(", ")}). The write was read back on each strip.`,
    },
    { role: "user", text: USER_ROUTE },
    {
      role: "assistant",
      tools: routeTools,
      text: [
        "Done.",
        `- **Karina** (strip 1) now reads AES50-A 1, which I named and coloured like her strip${karinaGain === undefined ? "" : `, with her gain (${signed(String(karinaGain))} dB) carried over`}; it was on AES50-B 1, now blank.`,
        `- **Bus ${bus}, "Karina"**: ${wasMono ? "it was in mono, so I switched it to stereo" : "it is in stereo already"}.`,
        `- **AES50-A outputs 1 and 2** now carry bus ${bus} left and right. I read the output patch back to check it.`,
      ].join("\n"),
    },
    { role: "user", text: USER_MIX },
    {
      role: "assistant",
      tools: mixTools,
      text: [`Done, in bus ${bus} ("Karina"). Only their sends to that bus changed, and I read them back:`, ...mix].join("\n"),
    },
  ];
  const [acoustic, electric, piano] = patchOf;
  const check: Turn[] = [
    { role: "user", text: USER_CHECK },
    {
      role: "assistant",
      tools: checkTools,
      text: [
        "I read the names and the input patch back from the console. I changed nothing. Here is how it compares:",
        `- **6 singers, 1 lead**: OK. Strips ${dim(SINGERS)}. Karina looks like the lead (her own colour and monitor bus), tell me if not.`,
        `- **Acoustic drum kit**: OK. Strips ${dim(DRUMS)}, eight inputs.`,
        `- **Acoustic guitar**: OK. GTR.A on strip 9, one input (${acoustic}).`,
        `- **Electric guitar in stereo**: **to fix.** GTR.E on strip 10 reads a mono input (${electric}). The strip stays single; it is its routing that must become a stereo pair of inputs.`,
        `- **Stereo piano**: **to fix.** Piano on strip 11 reads a mono input too (${piano}). Same fix: one strip on a stereo pair, and it must not overlap the guitar's pair.`,
        "- **Wireless mic for the host**: **missing.** No strip is named for it.",
        "- **Violin**: nothing to do until it is confirmed. A spare strip would be enough.",
        "Want me to put the guitar and the piano on stereo input pairs, and add a strip for the host's mic and one for the violin?",
      ].join("\n"),
    },
  ];
  const finish: Turn[] = [
    { role: "user", text: USER_FINISH },
    {
      role: "assistant",
      tools: finishTools,
      file: { name: "christmas-show-patch.pdf", detail: `PDF, ${pages} pages, ${kb} kB` },
      text: [
        "Done. I read the patch back after writing it.",
        `- **GTR.E** (strip ${guitar.channel}) is now stereo, patched on **AES50-B ${guitarPair}-${guitarPair + 1}**, and **Piano** (strip ${keys.channel}) on **AES50-B ${keysPair}-${keysPair + 1}**. These are the first pairs that were entirely free after the instruments; their old inputs, B ${guitar.channel} and ${keys.channel}, are free again.`,
        `- **HF**: strip ${hfStrip}, the first empty one after the singers. White, with a wireless mic icon, patched on local input 1, which was free.`,
        `- **Violin**: strip ${violinStrip}, the first empty one after the instruments. Orange, with a violin icon, patched on AES50-A 8, which was free too.`,
        "The patch sheet is ready: an overview, what is plugged into each console port, the console's own inputs and outputs, then one page per stage box, with the channel names and colours, so the team can plug it in on the day.",
      ].join("\n"),
    },
  ];
  return { setup, followups, check, finish };
}

/** The number of the bus called `name`, in the text of wing_list_names ("Buses:" then "  6: Karina" lines). */
function busNumber(names: string, name: string): number {
  const section = /Buses:\n((?:  .*\n?)+)/.exec(names)?.[1] ?? "";
  const m = new RegExp(`^\\s*(\\d+): ${name}$`, "m").exec(section);
  if (!m?.[1]) throw new Error(`No bus called ${name} in:\n${names}`);
  return Number(m[1]);
}

/** A value with its sign and one decimal, so that a column of them lines up. */
const signed = (v: string): string => {
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`not a number: ${v}`);
  return n > 0 ? `+${n.toFixed(1)}` : n.toFixed(1);
};

const escapeHtml = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function body(text: string): string {
  const html: string[] = [];
  let code: string[] | null = null;
  let list: string[] | null = null;
  const flushList = (): void => {
    if (list) html.push(`<ul>${list.map((i) => `<li>${i}</li>`).join("")}</ul>`);
    list = null;
  };
  const inline = (s: string): string => escapeHtml(s).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>");
  for (const line of text.split("\n")) {
    if (line.startsWith("```")) {
      if (code) {
        html.push(`<pre>${code.map(escapeHtml).join("\n")}</pre>`);
        code = null;
      } else {
        flushList();
        code = [];
      }
    } else if (code) code.push(line);
    else if (line.startsWith("- ")) (list ??= []).push(inline(line.slice(2)));
    else {
      flushList();
      html.push(line === "" ? "<br>" : `<p>${inline(line)}</p>`);
    }
  }
  flushList();
  return html.join("");
}

const NOTE = `<div class="note">Example conversation on the simulated console. The tool calls and their results are real, made over MCP; the assistant's wording was written for this picture.</div>`;

/** The conversation as a page: a neutral chat, in the reader's light or dark scheme. It imitates no product. */
export function conversationHtml(turns: Turn[], withNote = true): string {
  const rows = turns
    .map((t) => {
      const tools = t.tools?.length
        ? `<div class="tools">${t.tools.map((g) => `<span class="chip"><i></i>${escapeHtml(g.tool)}${g.calls > 1 ? ` <b>× ${g.calls}</b>` : ""}</span>`).join("")}</div>`
        : "";
      return `<div class="row ${t.role}"><div class="who">${t.role === "user" ? "You" : "Assistant"}</div><div class="bubble">${tools}${body(t.text)}${t.file ? `<div class="file"><span>PDF</span><div><b>${escapeHtml(t.file.name)}</b><br>${escapeHtml(t.file.detail)}</div></div>` : ""}</div></div>`;
    })
    .join("");
  return `<!doctype html><meta charset="utf-8"><style>
:root{color-scheme:light dark;--bg:#f2f4f8;--card:#fff;--ink:#1c2230;--mute:#5c6577;--line:#dfe3ea;--you:#e3ecff;--chip:#eef1f6;--accent:#2f6fed;--code:#f4f6fa}
@media (prefers-color-scheme:dark){:root{--bg:#0e1117;--card:#161b24;--ink:#e8ecf3;--mute:#9aa4b5;--line:#262d3a;--you:#1c2a47;--chip:#1e2531;--accent:#6c9bff;--code:#0f131b}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);font:15px/1.5 -apple-system,"Segoe UI",Inter,system-ui,sans-serif;color:var(--ink)}
#chat{width:940px;padding:20px 24px 24px;background:var(--bg)}
.note{font-size:12.5px;color:var(--mute);border:1px dashed var(--line);border-radius:8px;padding:7px 12px;margin-bottom:18px}
.row{display:flex;flex-direction:column;margin:0 0 16px}.row.user{align-items:flex-end}.who{font-size:12px;color:var(--mute);margin:0 6px 4px;font-weight:600}
.bubble{max-width:760px;padding:12px 16px;border-radius:14px;border:1px solid var(--line);background:var(--card)}
.user .bubble{background:var(--you);border-color:transparent;border-bottom-right-radius:4px}.assistant .bubble{border-bottom-left-radius:4px;width:100%;max-width:none}
p{margin:0 0 2px}br{display:block;content:"";margin:5px 0}ul{margin:6px 0 4px 0;padding-left:20px}li{margin:3px 0}b{font-weight:650}
.tools{display:flex;flex-wrap:wrap;gap:6px;margin:0 0 10px}.chip{font:12px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;background:var(--chip);border:1px solid var(--line);border-radius:999px;padding:3px 10px;color:var(--mute)}
.chip i{display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--accent);margin-right:7px}.chip b{color:var(--ink)}
.file{display:flex;align-items:center;gap:12px;margin:12px 0 2px;padding:10px 14px;border:1px solid var(--line);border-radius:10px;background:var(--code);width:max-content;font-size:13.5px;line-height:1.4}.file span{font:700 11px ui-monospace,Menlo,monospace;background:var(--accent);color:#fff;border-radius:6px;padding:7px 8px}
pre{margin:8px 0 2px;padding:10px 12px;background:var(--code);border:1px solid var(--line);border-radius:8px;font:12.5px/1.55 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;overflow:hidden}
</style><div id="chat">${withNote ? NOTE : ""}${rows}</div>`;
}
