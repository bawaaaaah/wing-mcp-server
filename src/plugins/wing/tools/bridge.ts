import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  BRIDGE_CONFIGURE_SHAPE,
  BRIDGE_PROFILES_SHAPE,
  BRIDGE_SAFES_SHAPE,
  configureBridge,
  setBridgeProfiles,
  setBridgeSafes,
  type BridgeStatus,
} from "../wing-bridge.js";
import { SAFE_KINDS } from "../wing-bridge-safes.js";
import type { WingPluginContext } from "../wing-plugin.js";
import { textResult, wrapWingTool } from "./generic.js";

function formatSafes(status: BridgeStatus): string {
  const parts = SAFE_KINDS.filter((kind) => status.safes[kind].length > 0).map((kind) => `${kind} ${status.safes[kind].join(",")}`);
  const profiles = status.profiles.length ? `; ${status.profiles.length} device profile(s): ${status.profiles.map((p) => p.name).join(", ")}` : "";
  return (parts.length === 0 ? "no safe strips" : `safe: ${parts.join("; ")} (${status.safesState})`) + profiles;
}

/** "; console A 192.168.1.20 (default): 2 client(s), native connected; console B ..." — only once B is in use. */
function formatConsoles(status: BridgeStatus): string {
  const used = (["A", "B"] as const).filter((id) => id === "A" || status.consoles.B.isDefault || status.consoles.B.profiles.length > 0 || status.consoles.B.clients > 0);
  if (used.length < 2) {
    return "";
  }
  return used
    .map((id) => {
      const c = status.consoles[id];
      const where = c.configured ? c.host : "NOT CONFIGURED (no sync peer host): its devices are refused";
      const native = c.native ? `, native ${c.native.upstream}` : "";
      const osc = c.oscReachable === "unreachable" ? ", not answering OSC" : "";
      return `; console ${id} ${where}${c.isDefault ? " (default)" : ""}: ${c.clients} client(s)${native}${osc}`;
    })
    .join("");
}

function formatStatus(status: BridgeStatus): string {
  if (!status.enabled) {
    return `Bridge is OFF (${formatSafes(status)})`;
  }
  const osc = status.osc;
  const oscText = osc?.listening ? `OSC on port ${osc.port}` : `OSC not listening${status.listenErrors.osc ? ` (${status.listenErrors.osc})` : ""}`;
  // Every listener that should listen and does not says why (the native one too), then any other failure.
  const problems = [status.listenError, status.lastError].filter((e): e is string => e !== null);
  return `Bridge ON: ${oscText}, ${status.clients.length} client(s), ${osc?.blocked ?? 0} write(s) blocked; ${formatSafes(status)}${formatConsoles(status)}${problems.length > 0 ? `. ${problems.join(" ")}` : ""}`;
}

function result(status: BridgeStatus) {
  return { content: [textResult(formatStatus(status))], structuredContent: { ...status } };
}

// Strict, as the routes: the SDK drops a key it does not know, and a dryRun misspelled, or that the tool does not take,
// would be the change made.
export function registerBridgeTools(server: McpServer, ctx: WingPluginContext): void {
  server.registerTool(
    "wing_bridge_status",
    {
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      title: "Wing: Bridge status",
      description:
        "Reads the bridge: tablets and OSC apps connect to this server instead of the console, so the console " +
        "sees one connection and strips marked safe cannot be changed from them. Returns whether it is on, the " +
        "OSC and native listeners and their counters, discovery, connected clients (OSC and native), the safe strips " +
        "and the paths they protect, the native node map's state (writes wait while it is mapped), and the " +
        "most recent refused writes. With two consoles, each client's console (A or B). Each console's side " +
        "(`consoles.A`, `consoles.B`): address, clients, native connection and map (its lastError while it fails), whether it answers " +
        "the server's OSC client (`oscReachable`: reachable, unreachable, or unknown with no client or one just opened; " +
        "`oscLastAnswerAt`: when it last did) and its safes (`safesState`: none, ready, or resolving while a safe strip's " +
        "input patch is unknown: all of /io/in is refused meanwhile and the patches are read again, backing off, until the " +
        "console answers). Safes bind bridged clients only, never these MCP tools or the dashboard.",
      inputSchema: {},
    },
    () => wrapWingTool(async () => result(ctx.bridge.getStatus())),
  );

  server.registerTool(
    "wing_bridge_configure",
    {
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      title: "Wing: Configure the bridge",
      description:
        "Turns the bridge on or off and sets its listeners: OSC apps (port), the console's own apps WING-Q/Co-Pilot/" +
        "WING Edit (native port, all multiplexed onto one console connection, meters included), WING? discovery " +
        "(name, advertised address, serial), the interface, and whether safes also lock scene recall and /cfg. Any " +
        "subset of fields, merged onto the saved config; persisted like the dashboard's Config tab. Never reconnects " +
        "the console. Apps then point at this server's address (or pick it in discovery) instead of the console's. " +
        'defaultConsole "B" serves devices no profile matches from the Sync settings\' second console (needs confirm: true in show mode). ' +
        "In show mode, so do turning off the bridge or a part of it (osc, native, discovery) with devices connected to it, and restricting what " +
        "bridged apps may change (safesMode, safesScope mix, protectGlobal on). " +
        "Safes only hold if the apps cannot reach the console directly (separate network, VLAN or firewall).",
      inputSchema: z.strictObject(BRIDGE_CONFIGURE_SHAPE),
    },
    (input) => wrapWingTool(async () => result(await configureBridge(ctx, input))),
  );

  server.registerTool(
    "wing_bridge_set_safes",
    {
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      title: "Wing: Set bridge safe strips",
      description:
        "Marks strips safe: bridged clients may not change them. A channel/aux safe covers the strip and the input " +
        "it is patched from, but not its sends or main assigns (sends belong to their destination). A bus/main/" +
        "matrix safe covers the strip and every send coming into it, not its own outgoing sends. A DCA safe covers " +
        "the DCA. Indexes are 1-based as on the console. mode replace (default) sets the whole list; add/remove " +
        "change only what is given. In show mode, leaving no strip marked while only marked strips are writable " +
        "(safesMode whitelist) needs confirm: true. Persisted.",
      inputSchema: z.strictObject(BRIDGE_SAFES_SHAPE),
    },
    ({ mode, confirm, ...change }) => wrapWingTool(async () => result(await setBridgeSafes(ctx, mode ?? "replace", change, { confirm }))),
  );

  server.registerTool(
    "wing_bridge_set_profiles",
    {
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      title: "Wing: Set bridge device profiles",
      description:
        "Gives a device on the bridge (a musician's tablet, ...) its own rights. A profile matches by every one of " +
        "match.ip, match.mac (from the server's ARP table, same network only) and match.model (WING-Q's device model, " +
        'e.g. "SM-X700") it gives; with none it is the default for every device, and the most specific match wins. mode "allow": only the strips in `allow` may be changed, everything else is read-only; ' +
        'scope "mix" (default): an allowed bus/main/matrix entirely (EQ, compression, fader... it is the device\'s own ' +
        "mix; its inserts switch on/off and the inserted FX's parameters are settable, not which FX is loaded nor " +
        "its model, nor its own sends to matrices/buses/mains), only the mixing controls of every send into it (level, on, pan, pre/post, pan links), and only fader/" +
        'mute/pan of an allowed channel/aux/DCA, whose processing reaches every mix; scope "full": everything about them, the parameters of the FX inserted in them included; which FX is inserted, and its model, stay the engineer\'s. ' +
        'mode "safes": `safes` are added to the global safes for that device. Global safes apply on top, unless an ' +
        '"allow" profile sets applyGlobal: false (its list then wins, even on strips safe for everyone else); a ' +
        "device no profile matches gets the global list only. wing_bridge_status lists connected clients with their " +
        "MAC, model and matched profile, to write a profile from. `console` (\"A\" default, or \"B\": the Sync settings' second " +
        "console, sync.peerHost, required while the bridge is on) is the console ALL of the device's traffic goes to and its rights " +
        "are judged on; never the other one, even when it is down. Changing which console devices reach, or letting them change less, needs confirm: true in show mode. Persisted.",
      inputSchema: z.strictObject(BRIDGE_PROFILES_SHAPE),
    },
    ({ mode, profiles, ids, confirm }) => wrapWingTool(async () => result(await setBridgeProfiles(ctx, mode ?? "replace", profiles, ids, { confirm }))),
  );
}
