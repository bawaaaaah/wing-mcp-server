// A fake WING console for working on the dashboard without the real desk: a named, coloured
// 40-channel show with EQ/gate/dynamics, scenes, a USB player, and live metering + RTA that follow
// the faders and mutes you move. Built on the tests' WingMockServer (OSC control plane) plus a
// small metering server speaking the binary protocol of wing-meter-protocol.ts (TCP + UDP), whose TCP
// port also answers the native control channel (ChID 1) from the tests' WingNativeMock — a small node
// subset with made-up ids, enough to try the tablet bridge, not a full console for WING Edit.
//
// Run via `npm run fake-wing`, then point the server at it (WING_HOST=127.0.0.1, default ports):
//
//   npm run fake-wing            # one terminal
//   WING_HOST=127.0.0.1 npm run dev   # another
//
// Ports follow the server's own env vars: WING_OSC_PORT (2223), WING_DISCOVERY_PORT (2222, UDP) and
// WING_METER_TCP_PORT (2222, TCP). Nothing here is used by the server or the tests themselves.
//
// Every socket listens on 127.0.0.1 only, so tablets and WING Edit on the LAN never see the fake
// as a console. FAKE_WING_HOST widens the metering/native TCP port (e.g. FAKE_WING_HOST=0.0.0.0);
// the OSC and discovery sockets come from WingMockServer, which always binds loopback.

import dgram from "node:dgram";
import net from "node:net";
import readline from "node:readline";
import { WingMockServer } from "../test/plugins/wing/wing-mock-server.js";
import { WingNativeMock } from "../test/plugins/wing/wing-native-mock.js";
import { encodeMeterPacket, meterGroupWordCount, MeterRequestParser, WingChannelDemuxer } from "../src/plugins/wing/wing-meter-protocol.js";
import type { MeterGroupType } from "../src/plugins/wing/wing-meter-types.js";
import {
  sendBusToBusPath,
  sendBusToMainPath,
  sendBusToMatrixPath,
  sendMainToMatrixPath,
  sendToAuxBusPath,
  sendToAuxMainPath,
  sendToAuxMatrixPath,
  sendToBusPath,
  sendToMainPath,
  sendToMatrixPath,
} from "../src/plugins/wing/wing-node-paths.js";

const OSC_PORT = Number(process.env.WING_OSC_PORT ?? 2223);
const DISCOVERY_PORT = Number(process.env.WING_DISCOVERY_PORT ?? 2222);
const METER_TCP_PORT = Number(process.env.WING_METER_TCP_PORT ?? 2222);
const LISTEN_HOST = process.env.FAKE_WING_HOST || "127.0.0.1";
const METER_CHANNEL_ID = 3;
const METER_INTERVAL_MS = 50;

// --- the show -----------------------------------------------------------------------------------

const CHANNELS: [name: string, color: number, levelDb: number][] = [
  ["Kick In", 9, -12], ["Kick Out", 9, -14], ["Snare Top", 15, -16], ["Snare Bot", 15, -22], ["Hi-Hat", 13, -26],
  ["Tom 1", 8, -30], ["Tom 2", 8, -30], ["Floor Tom", 8, -28], ["OH L", 7, -24], ["OH R", 7, -24],
  ["Bass DI", 3, -14], ["Bass Amp", 3, -16], ["Gtr Elec", 5, -18], ["Gtr Acou", 6, -20], ["Keys L", 12, -20],
  ["Keys R", 12, -20], ["Synth", 11, -22], ["Pad", 11, -26], ["Vox Lead", 2, -12], ["Vox BV1", 14, -18],
  ["Vox BV2", 14, -18], ["Vox BV3", 14, -20], ["Pastor", 1, -14], ["Choir L", 4, -22], ["Choir R", 4, -22],
  ["Click", 17, -10], ["Track L", 10, -16], ["Track R", 10, -16], ["Ambient L", 16, -32], ["Ambient R", 16, -32],
];
// The console icon of each named channel, from the WING icon grid (see ICON_CATEGORIES in the web app).
const CHANNEL_ICONS = [
  200, 201, 202, 203, 205, 206, 207, 209, 211, 212, 300, 501, 300, 304, 401, 401, 405, 402, 100, 113, 113, 114, 105, 112, 112,
  602, 606, 606, 109, 109,
];
const CHANNEL_COUNT = 40;
// The bass comes from the AES50-A stage box and follows its names (`clink`), as a desk patched from
// a stage box often does: the strips' own names (blank, or stale) are kept but never shown.
const AES50_LINKED: Record<number, string> = { 11: "", 12: "Bass cab" };
const AUXES = ["USB 1/2", "USB 3/4", "Playback", "Talkback", "", "", "", ""];
/** Channels 1..N are patched from the AES50-A stage box (a DL32), the others from the local inputs. */
const STAGE_BOX_PORTS = 24;
const AUX_ICONS = [608, 608, 606, 603];
const BUSES = ["Mon Drums", "Mon Bass", "Mon Gtr", "Mon Keys", "Mon Vox", "Karina", "IEM 2", "IEM 3", "Drum Bus", "Vox Bus", "Rev Hall", "Rev Plate", "Delay", "", "Stream L", "Stream R"];
const MAINS = ["Main LR", "Sub", "Fill", "Lobby"];
const BUS_ICONS = [520, 522, 521, 522, 520, 602, 602, 602, 210, 112, 6, 6, 6, 0, 605, 605];
const MAIN_ICONS = [519, 506, 503, 524];
const MATRIX_ICONS = [609, 104];
const MATRICES = ["Record", "Broadcast", "", "", "", "", "", ""];
const DCAS = ["Drums", "Bass", "Guitars", "Keys", "Vocals", "FX", "Band", "Speech", "", "", "", "", "", "", "", ""];
const MUTEGROUPS = ["All Mics", "Band", "Vocals", "FX", "", "", "", ""];
const SCENES = ["Welcome", "Worship Set 1", "Sermon", "Worship Set 2", "Closing"];
const SONGS = ["01 Intro.wav", "02 Walk-in loop.wav", "03 Countdown.wav", "04 Offering.wav", "05 Outro.wav"];

// A channel EQ as the node tree documents it (docs/wing-protocol/05-node-tree/channel.md).
const EQ_DESCRIBE = [
  "on int [0 .. 1]", "mdl list [STD, SOUL, E88, E84, F110, PULSAR, MACH4]", "mix lin [0.0 .. 125.0 %], 126 steps",
  "lg lin [-15.0 .. +15.0 dB], 301 steps", "lf log [20.0 .. 20k00 Hz], 961 steps", "lq log [0.44 .. 10.0], 100 steps", "leq list [PEQ, SHV]",
  ...[1, 2, 3, 4].flatMap((n) => [`${n}g lin [-15.0 .. +15.0 dB], 301 steps`, `${n}f log [20.0 .. 20k00 Hz], 961 steps`, `${n}q log [0.44 .. 10.0], 100 steps`]),
  "hg lin [-15.0 .. +15.0 dB], 301 steps", "hf log [20.0 .. 20k00 Hz], 961 steps", "hq log [0.44 .. 10.0], 100 steps", "heq list [PEQ, SHV]",
];
const EQ_VALUES: Record<string, number | string> = {
  on: 1, mdl: "STD", mix: 100, lg: 3, lf: 90, lq: 0.7, leq: "SHV",
  "1g": -4, "1f": 320, "1q": 1.6, "2g": 0, "2f": 900, "2q": 1, "3g": 2.5, "3f": 3200, "3q": 1.2, "4g": -2, "4f": 7500, "4q": 3,
  hg: 2, hf: 11000, hq: 0.7, heq: "SHV",
};
const GATE_DESCRIBE = [
  "on int [0 .. 1]", "mdl list [GATE, DUCK, E88, 9000G, D241, DS902, WAVE, DEQ, WARM, 76LA, LA, RIDE, PSE, CMB]",
  "thr lin [-80.0 .. 0.0 dB], 161 steps", "range lin [3.0 .. 60.0 dB], 115 steps", "att lin [0.0 .. 120.0 ms], 121 steps",
  "hld log [1.0 .. 2k000 ms], 100 steps", "rel log [4.0 .. 4k000 ms], 100 steps",
];
const GATE_VALUES: Record<string, number | string> = { on: 1, mdl: "GATE", thr: -42, range: 30, att: 5, hld: 40, rel: 180 };
const DYN_DESCRIBE = [
  "on int [0 .. 1]", "mdl list [COMP, EXP, B160, B560, D241, ECL33, 9000C, SBUS, RED3, 76LA, LA, F670, BLISS, NSTR, WAVE, RIDE, 2250, L100, CMB]",
  "mix lin [0.0 .. 100.0 %], 101 steps", "gain lin [-6.0 .. 12.0 dB], 37 steps", "thr lin [-60.0 .. 0.0 dB], 121 steps",
  "ratio list [1.1, 1.2, 1.3, 1.5, 1.7, 2.0, 2.5, 3.0, 3.5, 4.0, 5.0, 6.0, 8.0, 10, 20, 50, 100]",
  "knee int [0 .. 5]", "att lin [0.0 .. 120.0 ms], 121 steps", "rel log [4.0 .. 4k000 ms], 100 steps",
];
const DYN_VALUES: Record<string, number | string> = { on: 1, mdl: "COMP", mix: 100, gain: 3, thr: -18, ratio: "4.0", knee: 2, att: 10, rel: 120 };

// FX slots: a few reverbs and a delay loaded, the rest empty. One describe serves every slot here;
// on the console the parameter list follows the loaded model.
const FX_DESCRIBE = [
  "mdl list [NONE, HALL, ROOM, PLATE, CHAMBER, DELAY, CHORUS, FLANGER, PCORR, GEQ]",
  "fxmix lin [0.0 .. 100.0 %], 101 steps",
  // The Hall reverb's parameters, as the protocol reference lists them.
  "pdel int [0 .. 200]",
  "size int [0 .. 100]",
  "dcy log [0.2 .. 5.0 s], 101 steps",
  "mult log [0.5 .. 2.0], 101 steps",
  "damp log [1k000 .. 20k000 Hz], 51 steps",
  "lc log [20.0 .. 400.0 Hz], 51 steps",
  "hc log [200.0 .. 20k000 Hz], 51 steps",
];
const FX_SLOTS: Record<number, string> = { 1: "HALL", 2: "PLATE", 3: "DELAY", 4: "ROOM" };

// DCA (#Dn) and mute group (#Mn) membership lives in each strip's tags, as on the console.
// DCAs: 1 Drums, 2 Bass, 3 Guitars, 4 Keys, 5 Vocals, 8 Speech. Mute groups: 1 All Mics, 2 Band, 3 Vocals.
const CHANNEL_TAGS: Record<number, string> = {
  ...Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => [n, "#D1,#M1,#M2"])),
  11: "#D2,#M2", 12: "#D2,#M2", 13: "#D3,#M2", 14: "#D3,#M2",
  15: "#D4,#M2", 16: "#D4,#M2", 17: "#D4,#M2", 18: "#D4,#M2",
  19: "#D5,#M1,#M3", 20: "#D5,#M1,#M3", 21: "#D5,#M1,#M3", 22: "#D5,#M1,#M3",
  23: "#D8,#M1", 24: "#M1", 25: "#M1",
};

const mock = new WingMockServer({ port: OSC_PORT, discoveryPort: DISCOVERY_PORT, applyPlainSets: true, answerUnknownAddresses: true });
// A write from a native client shows up on the OSC side too, so the dashboard follows a tablet.
const nativeMock = new WingNativeMock({ onWrite: (path, value) => mock.setParam(`/${path}`, value) });

/** Switches, enums and indices are ints on the console; levels, frequencies and times are floats. */
const INT_KEY = /\/(on|mute|col|icon|clink|knee|repeat|usbstate|in|altin|altsrc|solosafe|inv|rtasrc|lc|hc|busmono|\$act\w*|\$activeid|\$dim|\$mono|\$flip|\$srcsolo|\$srcsgrp|\$srcsin)$/;

function leaf(path: string, value: number | string): void {
  mock.defineLeaf(path, typeof value === "string" ? "s" : INT_KEY.test(path) ? "i" : "f", value);
}

function strip(base: string, name: string, color: number, fader: number, muted = false, icon = 0): void {
  leaf(`${base}/name`, name);
  leaf(`${base}/col`, color);
  leaf(`${base}/icon`, icon);
  leaf(`${base}/fdr`, fader);
  leaf(`${base}/mute`, muted ? 1 : 0);
}

function block(base: string, values: Record<string, number | string>): void {
  for (const [key, value] of Object.entries(values)) leaf(`${base}/${key}`, value);
}

/** The stereo pairs ("OH L" / "OH R") sit hard left and right. */
function channelPan(name: string): number {
  return name.endsWith(" L") ? -60 : name.endsWith(" R") ? 60 : 0;
}

for (let n = 1; n <= CHANNEL_COUNT; n++) {
  const [name, color] = CHANNELS[n - 1] ?? ["", 17];
  const linked = n in AES50_LINKED;
  strip(`/ch/${n}`, linked ? AES50_LINKED[n] : name, linked ? 17 : color, name ? -5 - ((n * 7) % 11) : -144, n === 7 || n === 14, linked ? 0 : (CHANNEL_ICONS[n - 1] ?? 0));
  leaf(`/ch/${n}/pan`, channelPan(name));
  leaf(`/ch/${n}/clink`, linked ? 1 : 0);
  leaf(`/ch/${n}/proc`, "GEDI");
  leaf(`/ch/${n}/tags`, CHANNEL_TAGS[n] ?? "");
  // Click and the pastor's mic stay audible through a solo in place.
  leaf(`/ch/${n}/solosafe`, n === 23 || n === 26 ? 1 : 0);
  // The band is on the AES50-A stage box (channels 1-24), the rest on the local inputs; either way
  // the input carries the same name as the channel — except the bass, whose name follows the box.
  const group = n <= STAGE_BOX_PORTS || linked ? "A" : "LCL";
  const port = group === "A" ? n : n - STAGE_BOX_PORTS;
  block(`/ch/${n}/in/conn`, { grp: group, in: port, altgrp: "OFF", altin: 1 });
  leaf(`/ch/${n}/in/set/altsrc`, 0);
  if (group === "LCL") block(`/io/in/LCL/${port}`, { name, col: color, icon: 0, mute: 0, g: 0 });
  else block(`/io/in/A/${n}`, { name, col: color, icon: linked ? CHANNEL_ICONS[n - 1] ?? 0 : 0, mute: 0, g: 0 });
  block(`/ch/${n}/flt`, { on: 1, lc: 0, lcf: 20, hc: 0, hcf: 20000 });
  block(`/ch/${n}/eq`, EQ_VALUES);
  block(`/ch/${n}/gate`, { ...GATE_VALUES, on: n <= 8 ? 1 : 0 });
  block(`/ch/${n}/dyn`, { ...DYN_VALUES, on: name ? 1 : 0 });
}
AUXES.forEach((name, i) => {
  strip(`/aux/${i + 1}`, name, 10, name ? -10 : -144, false, AUX_ICONS[i] ?? 0);
  leaf(`/aux/${i + 1}/pan`, 0);
  block(`/aux/${i + 1}/eq`, EQ_VALUES);
  block(`/aux/${i + 1}/dyn`, DYN_VALUES);
});
for (const [prefix, names, color, fader, icons] of [
  ["/bus", BUSES, 13, -4, BUS_ICONS],
  ["/main", MAINS, 18, -2, MAIN_ICONS],
  ["/mtx", MATRICES, 4, -6, MATRIX_ICONS],
] as const) {
  names.forEach((name, i) => {
    strip(`${prefix}/${i + 1}`, name, color, name ? fader : -144, false, (icons as readonly number[])[i] ?? 0);
    block(`${prefix}/${i + 1}/eq`, EQ_VALUES);
    block(`${prefix}/${i + 1}/dyn`, DYN_VALUES);
  });
}
// A channel or aux send as an unused channel holds it on a WING Rack (read on two untouched channels,
// firmware 3.1.2): buses 1-10 on and tapped pre-fader (TAP), buses 11-16 off, post-fader, pan linked
// to the channel's; matrices off and tapped. Levels start at -oo.
function tapSend(base: string, bus: number | null, sourcePan: number): void {
  const post = bus !== null && bus > 10;
  block(base, {
    on: bus !== null && !post ? 1 : 0,
    lvl: -144,
    pon: 0,
    mode: post ? "POST" : "PRE",
    plink: post ? 1 : 0,
    pan: post ? sourcePan : 0,
  });
}
/** Sends to a main, and every bus or main send, have a pre/post switch only. */
function preSend(base: string, on: boolean, lvl: number): void {
  block(base, { on: on ? 1 : 0, lvl, pre: 0 });
}
for (let src = 1; src <= CHANNEL_COUNT; src++) {
  const pan = channelPan(CHANNELS[src - 1]?.[0] ?? "");
  for (let bus = 1; bus <= 16; bus++) tapSend(sendToBusPath(src, bus), bus, pan);
  for (let mtx = 1; mtx <= 8; mtx++) tapSend(sendToMatrixPath(src, mtx), null, pan);
  // Main 1 on at 0 dB, the others off at 0 dB.
  for (let main = 1; main <= 4; main++) preSend(sendToMainPath(src, main), main === 1, 0);
}
for (let src = 1; src <= 8; src++) {
  for (let bus = 1; bus <= 16; bus++) tapSend(sendToAuxBusPath(src, bus), bus, 0);
  for (let mtx = 1; mtx <= 8; mtx++) tapSend(sendToAuxMatrixPath(src, mtx), null, 0);
  for (let main = 1; main <= 4; main++) preSend(sendToAuxMainPath(src, main), main === 1, 0);
}
for (let src = 1; src <= 16; src++) {
  for (let bus = 1; bus <= 16; bus++) if (bus !== src) preSend(sendBusToBusPath(src, bus), false, -144);
  for (let mtx = 1; mtx <= 8; mtx++) preSend(sendBusToMatrixPath(src, mtx), false, -144);
  for (let main = 1; main <= 4; main++) preSend(sendBusToMainPath(src, main), false, 0);
}
for (let src = 1; src <= 4; src++) for (let mtx = 1; mtx <= 8; mtx++) preSend(sendMainToMatrixPath(src, mtx), true, 0);
// FAKE_WING_MODEL: ngc-full (default), wing-rack, or wing-compact.
leaf("/$syscfg/$cnsmdl", process.env.FAKE_WING_MODEL ?? "ngc-full");

DCAS.forEach((name, i) => strip(`/dca/${i + 1}`, name, 2, name ? 0 : -144));
MUTEGROUPS.forEach((name, i) => {
  leaf(`/mgrp/${i + 1}/name`, name);
  leaf(`/mgrp/${i + 1}/mute`, 0);
});

mock.defineDescribe(/^\/(ch|aux|bus|main|mtx)\/\d+\/eq$/, EQ_DESCRIBE);
mock.defineDescribe(/^\/(ch|aux)\/\d+\/gate$/, GATE_DESCRIBE);
mock.defineDescribe(/^\/(ch|aux|bus|main|mtx)\/\d+\/dyn$/, DYN_DESCRIBE);
mock.defineDescribe(/^\/fx\/\d+$/, FX_DESCRIBE);
// A physical input's identity, which the Identity tab edits (and a linked strip shows).
mock.defineDescribe(/^\/io\/in\/[A-Z]+\/\d+$/, ["name string [16]", "col int [1 .. 18]", "icon int [0 .. 999]", "mute int [0 .. 1]"]);
for (let n = 1; n <= 16; n++) {
  block(`/fx/${n}`, { mdl: FX_SLOTS[n] ?? "NONE", fxmix: 100, pdel: 20, size: 60, dcy: n === 2 ? 1.4 : 2.2, mult: 1, damp: 8000, lc: 100, hc: 8000 });
}
// Solo behaviour and the two control-room monitor buses (wing-solo-monitor.ts). The "$" fields are
// read one by one on the console, never in a dump.
block("/cfg/solo", { mode: "LIVE", mon: "PH", mute: 0, chtap: "PFL", bustap: "AFL", maintap: "AFL", mtxtap: "AFL", srcsolo: "OFF" });
block("/cfg/solo", { $dim: 0, $mono: 0, $flip: 0, $srcsolo: 0, $srcsgrp: 1, $srcsin: 1 });
for (const bus of [1, 2]) {
  block(`/cfg/mon/${bus}`, {
    inv: 0, pan: 0, wid: 100, lim: 0, dim: 20, pfldim: 10, eqbdtrim: 6,
    srclvl: 0, srcmix: -144, src: bus === 1 ? "MAIN.1" : "BUS.6", dirin: "OFF", tags: "",
  });
  block(`/cfg/mon/${bus}/dly`, { on: 0, m: 10 });
  leaf(`/cfg/mon/${bus}/$lvlact`, -10);
}
leaf("/cfg/mon/1/$lvl", -12); // Monitor A follows its knob; B's level is plain and settable.
leaf("/cfg/mon/2/lvl", -6);
// Every strip's solo switch, off; the dashboard reads them all, then follows the pushes.
for (const [prefix, count] of [["/ch", CHANNEL_COUNT], ["/aux", 8], ["/bus", 16], ["/main", 4], ["/mtx", 8], ["/dca", 16]] as const) {
  for (let n = 1; n <= count; n++) mock.defineLeaf(`${prefix}/${n}/$solo`, "i", 0);
}
// The effect returns (buses 11–13) sit in DCA 6 "FX" and mute group 4 "FX".
for (const n of [11, 12, 13]) leaf(`/bus/${n}/tags`, "#D6,#M4");
// A strip's input patch: the source group is an enum on the console (the I/O tab's Source picker).
const SOURCE_GROUP_LIST = "OFF, LCL, AUX, A, B, C, SC, USB, CRD, MOD, PLAY, AES, USR, OSC, BUS, MAIN, MTX";
mock.defineDescribe(/^\/(ch|aux)\/\d+\/in\/conn$/, [
  `grp list [${SOURCE_GROUP_LIST}]`,
  "in int [1 .. 64]",
  `altgrp list [${SOURCE_GROUP_LIST}]`,
  "altin int [1 .. 64]",
]);

// The analyser listens to the kick (channel 1), whose pumping the fake RTA draws in the lows.
leaf("/cfg/rta/rtasrc", 1);
leaf("/cfg/rta/rtatap", "IN");

// I/O groups (wing-patch.ts, the patch sheet): a group is a branch listing its ports. LCL are the
// console's own ports, A the AES50-A stage box (the bass comes from it, above). The outputs feed the
// bus/main taps, so the patch sheet can say "DL32 out 1 = Mon Drums".
const range = (n: number): string[] => Array.from({ length: n }, (_, i) => String(i + 1));
// The local inputs the channels do not use are free, but they exist and can be named.
for (let port = CHANNEL_COUNT - STAGE_BOX_PORTS + 1; port <= 24; port++) block(`/io/in/LCL/${port}`, { name: "", col: 1, icon: 0, mute: 0 });
// The AES50-B inputs exist and are free: a request can patch strips on them.
for (let port = 1; port <= 48; port++) block(`/io/in/B/${port}`, { name: "", col: 1, icon: 0, mute: 0, mode: "M", g: 0 });
mock.defineBranch("/io/in", ["LCL", "A", "B", "C"]);
mock.defineBranch("/io/in/LCL", range(24));
mock.defineBranch("/io/in/A", range(48));
mock.defineBranch("/io/in/B", range(48));
mock.defineBranch("/io/in/C", range(48));
mock.defineBranch("/io/out", ["LCL", "A"]);
mock.defineBranch("/io/out/LCL", range(8));
mock.defineBranch("/io/out/A", range(48));
// Monitor wedges and IEMs leave on the stage box (outputs 1-8 = buses 1-8), the PA on the local outputs.
for (let n = 1; n <= 8; n++) block(`/io/out/A/${n}`, { grp: "BUS", in: n * 2 - 1, mode: "M", lock: 0, name: "", col: 1, icon: 0 });
block("/io/out/LCL/1", { grp: "MAIN", in: 1, name: "PA L", col: 1, icon: 0 });
block("/io/out/LCL/2", { grp: "MAIN", in: 2, name: "PA R", col: 1, icon: 0 });
block("/io/out/LCL/3", { grp: "MAIN", in: 3, name: "Subs", col: 1, icon: 0 });
block("/io/out/LCL/4", { grp: "MAIN", in: 5, name: "Fills", col: 1, icon: 0 });
// The tapped strips' names ("$BUS/7" and "/8" are bus 4's left and right).
BUSES.forEach((name, i) => {
  for (const side of [1, 2]) leaf(`/io/in/$BUS/${i * 2 + side}/name`, name);
});
// The buses are stereo, except Karina's in-ear mix, which was left in mono.
BUSES.forEach((_, i) => leaf(`/bus/${i + 1}/busmono`, i === 5 ? 1 : 0));
MAINS.forEach((name, i) => {
  for (const side of [1, 2]) leaf(`/io/in/$MAIN/${i * 2 + side}/name`, name);
});

// Scenes: the list is only reachable by describing the parent branch, as on hardware (wing-scenes.ts).
mock.defineDescribe("/$ctl/lib", [`$scenes list [${SCENES.join(", ")}]`, "$actidx int [0 .. 999]"]);
block("/$ctl/lib", { $actidx: 2, $active: SCENES[2], $actshow: "Sunday Service", $activeid: 3, $action: "", $actionidx: 0, $actionid: 0 });

// USB player / recorder (wing-usb-player.ts).
mock.defineDescribe("/play", [`$songs list [${SONGS.join(", ")}]`]);
block("/$stat", { usbstate: "MOUNTED", usbvolname: "SUNDAY" });
block("/play", {
  $actstate: "STOP", $actidx: 1, $actfile: SONGS[0], $song: "Intro", $album: "Sunday Service", $artist: "Worship Team",
  $pos: 0, $total: 214, $resolution: "24", $channels: "2", $rate: "48", $format: "WAV", repeat: 0, $action: "", $actionidx: 0, $playfile: "",
});
block("/rec", { $actstate: "STOP", $actfile: "", $path: "/REC", $time: 0, resolution: "24", channels: "2", $action: "" });

// The bulk-set "actions" (scene GO/NEXT/PREV, player PLAY/STOP…) only store a value here; this
// loop turns them into the state change the console would make.
setInterval(() => {
  const sceneAction = mock.getParam("/$ctl/lib/$action");
  if (sceneAction) {
    const current = Number(mock.getParam("/$ctl/lib/$actidx") ?? 0);
    const target =
      sceneAction === "NEXT" ? current + 1 : sceneAction === "PREV" ? current - 1 : Number(mock.getParam("/$ctl/lib/$actionidx") ?? current);
    const index = Math.max(0, Math.min(SCENES.length - 1, target));
    mock.setParam("/$ctl/lib/$actidx", index);
    mock.setParam("/$ctl/lib/$active", SCENES[index]);
    mock.setParam("/$ctl/lib/$action", "");
  }
  const playAction = mock.getParam("/play/$action");
  if (playAction) {
    const state = playAction === "PAUSE" ? "PAUSE" : playAction === "STOP" ? "STOP" : "PLAY";
    const idx = Number(mock.getParam("/play/$actionidx") || mock.getParam("/play/$actidx") || 1);
    const next = playAction === "NEXT" ? idx + 1 : playAction === "PREV" ? idx - 1 : idx;
    const track = Math.max(1, Math.min(SONGS.length, next));
    mock.setParam("/play/$actidx", track);
    mock.setParam("/play/$actfile", SONGS[track - 1]);
    mock.setParam("/play/$song", SONGS[track - 1].replace(/^\d+ |\.wav$/g, ""));
    mock.setParam("/play/$actstate", state);
    if (playAction === "STOP") mock.setParam("/play/$pos", 0);
    mock.setParam("/play/$action", "");
    mock.setParam("/play/$actionidx", 0);
  }
  if (mock.getParam("/play/$actstate") === "PLAY") {
    mock.setParam("/play/$pos", (Number(mock.getParam("/play/$pos")) + 0.25) % 214);
  }
  const recAction = mock.getParam("/rec/$action");
  if (recAction) {
    mock.setParam("/rec/$actstate", recAction === "REC" ? "REC" : recAction === "PAUSE" ? "PAUSE" : "STOP");
    if (recAction === "NEWFILE" || recAction === "REC") mock.setParam("/rec/$actfile", `REC_${new Date().toISOString().slice(11, 19).replace(/:/g, "")}.wav`);
    mock.setParam("/rec/$action", "");
  }
  if (mock.getParam("/rec/$actstate") === "REC") mock.setParam("/rec/$time", Number(mock.getParam("/rec/$time")) + 0.25);
}, 250).unref();

// What a channel or aux shows — `$name`/`$col`/`$icon` — is its source's while `clink` is on, its own
// otherwise (wing-identity.ts). The console works it out and pushes it on any change of the link, the
// patch, the source or the strip; here a look every quarter second does the same.
const IDENTITY_LEAVES = ["name", "col", "icon"] as const;
const shownIdentity = new Map<string, string>();
function syncShownIdentity(base: string): void {
  const group = String(mock.getParam(`${base}/in/conn/grp`) ?? "OFF");
  const source = `/io/in/${group}/${mock.getParam(`${base}/in/conn/in`)}`;
  const linked = Number(mock.getParam(`${base}/clink`)) === 1 && mock.getParam(`${source}/name`) !== undefined;
  const value = (path: string, leafName: string) => mock.getParam(`${path}/${leafName}`) ?? (leafName === "name" ? "" : leafName === "col" ? 1 : 0);
  const shown = IDENTITY_LEAVES.map((leafName) => value(linked ? source : base, leafName));
  // The strip's own values too: writing one pushes it as the shadow, which a linked strip must undo.
  const signature = JSON.stringify([shown, IDENTITY_LEAVES.map((leafName) => value(base, leafName))]);
  if (shownIdentity.get(base) === signature) return;
  const first = !shownIdentity.has(base);
  shownIdentity.set(base, signature);
  IDENTITY_LEAVES.forEach((leafName, i) => {
    if (first) mock.defineLeaf(`${base}/$${leafName}`, leafName === "name" ? "s" : "i", shown[i]);
    else mock.setParam(`${base}/$${leafName}`, shown[i]);
  });
}
const identityStrips = [...Array.from({ length: CHANNEL_COUNT }, (_, i) => `/ch/${i + 1}`), ...AUXES.map((_, i) => `/aux/${i + 1}`)];
identityStrips.forEach(syncShownIdentity);
setInterval(() => identityStrips.forEach(syncShownIdentity), 250).unref();

// --- metering -----------------------------------------------------------------------------------

/** What a channel's source is playing right now, in dBFS: drums hit on the beat, the rest breathe. */
function sourceLevelDb(index: number, t: number): number {
  // The level is the input's: it follows the name the stage box (or local input) carries, so a strip that
  // is re-patched to a renamed input plays that input. An input the old show did not know is a voice or
  // an instrument at an ordinary level; an unpatched or unnamed one is silent.
  const group = String(mock.getParam(`/ch/${index}/in/conn/grp`) ?? "OFF");
  const inputName = group === "OFF" ? "" : String(mock.getParam(`/io/in/${group}/${mock.getParam(`/ch/${index}/in/conn/in`)}/name`) ?? "");
  const known = CHANNELS.find(([n]) => n === inputName);
  const [name, , level] = known ?? [inputName, 0, -16 - ((index * 5) % 9)];
  if (!name) return -90 + Math.random() * 4;
  const beat = (t * 2) % 1; // 120 BPM
  if (/Kick|Snare|Tom/.test(name)) {
    const onBeat = name.startsWith("Snare") ? Math.abs(beat - 0.5) : beat;
    return level - Math.min(40, onBeat * 60) + Math.random() * 2;
  }
  if (name === "Click") return beat < 0.05 ? level : -90;
  const phrase = Math.sin(t * 0.7 + index) * 0.5 + 0.5;
  return level - 12 * (1 - phrase) + Math.sin(t * 9 + index * 3) * 2 + Math.random() * 1.5;
}

function stripOutputDb(path: string, inputDb: number): number {
  if (Number(mock.getParam(`${path}/mute`)) === 1) return -144;
  const fader = Number(mock.getParam(`${path}/fdr`) ?? -144);
  return fader <= -144 ? -144 : Math.min(10, inputDb + fader);
}

/** The level words (1/256 dB) a strip-like group reports, gate/dyn reduction included. */
function stripWords(type: MeterGroupType, index: number, t: number): number[] {
  const prefix = { channel: "/ch", aux: "/aux", bus: "/bus", main: "/main", matrix: "/mtx" }[type.replace("V2", "")] ?? "/ch";
  const path = `${prefix}/${index}`;
  const input =
    type.startsWith("channel") ? sourceLevelDb(index, t) : type.startsWith("aux") ? -24 + Math.sin(t + index) * 6 : -18 + Math.sin(t * 0.8 + index) * 5;
  const output = stripOutputDb(path, input);
  const gateThr = Number(mock.getParam(`${path}/gate/thr`) ?? -80);
  const gateOn = Number(mock.getParam(`${path}/gate/on`) ?? 0) === 1;
  const gateRatio = gateOn && input < gateThr ? 1 : 0;
  const dynThr = Number(mock.getParam(`${path}/dyn/thr`) ?? 0);
  const dynOn = Number(mock.getParam(`${path}/dyn/on`) ?? 0) === 1;
  const reductionDb = dynOn && input > dynThr ? (input - dynThr) * 0.75 : 0;
  const db = (value: number) => Math.round(value * 256);
  const levels = [db(input), db(input - 0.5), db(output), db(output - 0.5), db(input)];
  if (type.endsWith("V2")) {
    return [...levels, Math.round(gateRatio * 256), gateRatio ? 1 : 0, db(input), Math.round((reductionDb / 20) * 256), reductionDb > 0 ? 1 : 0, 0];
  }
  return [...levels, Math.round(gateRatio * 256), db(input), Math.round((reductionDb / 20) * 256)];
}

/** 120 RTA bands (1/128 dB) from 20 Hz to 20 kHz: a pinkish mix with the kick pumping the lows. */
function rtaWords(t: number): number[] {
  const kick = Math.max(0, 1 - ((t * 2) % 1) * 4);
  return Array.from({ length: 120 }, (_, band) => {
    const lows = band < 25 ? kick * 18 * (1 - band / 25) : 0;
    const db = -38 - band * 0.12 + lows + Math.sin(t * 3 + band * 0.4) * 3 + Math.random() * 3;
    return Math.round(db * 128);
  });
}

/** The fake console's I/O groups, by size: LCL, AUX, A, B, C (a source/output meter is that many words). */
const IO_SIZES = { source: [24, 8, 48, 48, 48], output: [8, 8, 48, 48, 48] };

function groupWords(type: MeterGroupType, index: number | undefined, t: number): number[] {
  const count = meterGroupWordCount({ type, index }, IO_SIZES) ?? 0;
  if (type === "rta") return rtaWords(t);
  if (type === "dca") {
    const pre = -20 + Math.sin(t + (index ?? 0)) * 4;
    const post = stripOutputDb(`/dca/${index}`, pre);
    return [pre, pre, post, post].map((v) => Math.round(v * 256));
  }
  if (["channel", "aux", "bus", "main", "matrix", "channelV2", "auxV2", "busV2", "mainV2", "matrixV2"].includes(type)) {
    return stripWords(type, index ?? 1, t);
  }
  return Array.from({ length: count }, () => Math.round((-30 + Math.random() * 6) * 256));
}

interface MeterSession {
  udpPort: number | null;
  reportId: number | null;
  groups: { type: MeterGroupType; index?: number }[];
}

const udp = dgram.createSocket("udp4");

const meterServer = net.createServer((socket) => {
  const session: MeterSession = { udpPort: null, reportId: null, groups: [] };
  const demuxer = new WingChannelDemuxer();
  const parser = new MeterRequestParser((event) => {
    if (event.kind === "udpPort") session.udpPort = event.port;
    else if (event.kind === "reportId") session.reportId = event.id;
    else if (event.kind === "collection") session.groups = event.groups;
  });
  const host = (socket.remoteAddress ?? "127.0.0.1").replace(/^::ffff:/, "");
  const started = Date.now();
  const timer = setInterval(() => {
    if (session.udpPort === null || session.reportId === null || session.groups.length === 0) return;
    const t = (Date.now() - started) / 1000;
    const words = session.groups.flatMap((group) => groupWords(group.type, group.index, t));
    udp.send(encodeMeterPacket(session.reportId, words), session.udpPort, host);
  }, METER_INTERVAL_MS);
  const control = nativeMock.attach(socket);
  socket.on("data", (chunk: Buffer) => {
    control(chunk);
    demuxer.feed(chunk, (channel, byte) => channel === METER_CHANNEL_ID && parser.feedByte(byte));
  });
  socket.on("close", () => clearInterval(timer));
  socket.on("error", () => clearInterval(timer));
});

const { oscPort, discoveryPort } = await mock.start();
await new Promise<void>((resolve) => meterServer.listen(METER_TCP_PORT, LISTEN_HOST, resolve));
console.log(
  `Fake WING console up — OSC udp/${oscPort}, discovery udp/${discoveryPort} (127.0.0.1), metering tcp/${METER_TCP_PORT} (${LISTEN_HOST}).`,
);
console.log("Point the server at it with WING_HOST=127.0.0.1. Ctrl+C to stop.");
console.log('Type "set <path> <value>" (e.g. "set /ch/3/mute 1") to act as if from the desk itself.');

// What a press on the desk does: the value changes and every subscriber gets the push, on the "$"
// address as from the real console. Lets the dashboard's live updates be tried without hardware.
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const match = /^set\s+(\S+)\s+(.+)$/.exec(line.trim());
  if (!match) {
    if (line.trim()) console.log('Expected "set <path> <value>".');
    return;
  }
  const raw = match[2].trim();
  const value = /^-?\d+(\.\d+)?$/.test(raw) ? Number(raw) : raw;
  mock.setParam(match[1], value);
  try {
    nativeMock.setFromDesk(match[1], value);
  } catch {
    // Not in the native subset — OSC only.
  }
  console.log(`${match[1]} = ${value}`);
});

process.on("SIGINT", () => {
  meterServer.close();
  udp.close();
  void mock.stop().then(() => process.exit(0));
});
