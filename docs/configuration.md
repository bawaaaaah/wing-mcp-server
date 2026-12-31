# Configuration

There are two places settings live, and the relationship between them is the one thing worth
reading before anything else.

- **`data/config.json`** — the server's own state file. It is the source of truth.
- **Environment variables** — mostly *seeds* for that file, used once and then ignored.

## The trap: environment variables are not overrides

For the console settings and for the auth token, an environment variable is read **only when the
config file has nothing to say**. Once a value is in `data/config.json`, that value wins forever
and the environment variable is ignored.

```
WING_HOST=192.168.1.50  →  first boot  →  written to data/config.json
WING_HOST=192.168.1.99  →  every boot after that  →  ignored
```

This is deliberate: the dashboard's Config tab has to be able to change the console's address, and
a restart must not silently undo what you set there. But it does mean that **editing `.env` after
the first run appears to do nothing**, which is worth an hour of anyone's time the first time it
happens.

Which rule applies where:

| Setting | Behaviour |
| --- | --- |
| `WING_*` (console address, ports, OSC mirror, bridge) | Seeds `plugins.wing` on first boot only. `defaultWingConfigFromEnv()` runs only when the store is empty. |
| `MCP_AUTH_TOKEN`, `PUBLIC_URL` | Persisted the first time they are used; ignored once a value is stored. |
| `MCP_*` hardening (`MCP_ALLOWED_ORIGINS`, `MCP_RATE_LIMIT_MAX`, …) | **Re-read on every boot.** Never persisted. A stored `server.security` block wins if present. |
| `MCP_HTTP_ENABLED`, `MCP_STDIO_ENABLED` | **Re-read on every boot, and the reverse of the row above: the environment/flag wins over a stored `server.transports` block**, not the other way round. See [`server.transports`](#servertransports). |
| `PORT`, `MCP_CONFIG_PATH`, `MCP_DASHBOARD_DIST`, `WING_PRESETS_DIR`, `WING_JOURNAL_FILE`, `WING_MIC_CALIBRATIONS_DIR` | Read from the environment every boot; never stored. |

The hardening block and the transports block are both deliberate exceptions to the "file wins"
rule at the top of this page, in opposite directions. Hardening describes where the server is
*deployed*, not a preference someone picked once — honouring a stale origin allowlist because an
older value had reached disk is precisely the failure worth avoiding, so the environment is
re-read every boot but a stored block still wins over it. Transports are the other way round:
which ones a given launch serves is a property of *that invocation* — `wing-mcp-server --stdio` on
the command line is a client asking for stdio right now, and a line in a config file must not
silently override that.

The startup banner tells you what is actually in force:

```
wing-mcp-server listening on port 8787
Hardening: origin checks, rate limit 30/60s
```

## What `data/config.json` looks like

`data/config.json` is never committed (`data/*` is git-ignored) and never copied into the Docker
image: it holds the master token, the OAuth clients and the passkeys. The repository tracks
[`data/config.sample.json`](../data/config.sample.json) instead — a secret-free starting point that
a test keeps valid against the current schemas. Copying it is optional (the first boot writes the
file on its own); when you do, `cp data/config.sample.json data/config.json` and edit `host`.

A fully populated file, for reference:

```json
{
  "version": 1,
  "server": {
    "authToken": "…",
    "publicUrl": "https://wing.example.com",
    "transports": { "http": true, "stdio": false },
    "security": {
      "allowedOrigins": ["https://wing.example.com"],
      "allowedHosts": ["wing.example.com"],
      "bindHost": "127.0.0.1",
      "rateLimit": { "max": 30, "windowMs": 60000 },
      "trustProxy": 1
    },
    "tools": {
      "profile": "core",
      "enable": ["wing_meter_stats"],
      "disable": ["lighting"]
    },
    "oauthClients": { "…": {} },
    "oauthTokens": [],
    "passkeys": {}
  },
  "plugins": {
    "wing": {
      "host": "192.168.1.50",
      "oscPort": 2223,
      "discoveryPort": 2222,
      "meterTcpPort": 2222,
      "meterUdpPort": 14135,
      "warmCacheOnConnect": true,
      "oscMirrorEnabled": false,
      "oscMirrorHost": "",
      "oscMirrorPort": 0,
      "showMode": false,
      "boxMap": {},
      "bridgeEnabled": false,
      "bridgeOsc": true,
      "bridgeNative": false,
      "bridgeOscPort": 2223,
      "bridgeNativePort": 2222,
      "bridgeDiscovery": false,
      "bridgeBindAddress": "",
      "bridgeName": "",
      "bridgeAdvertiseHost": "",
      "bridgeSerialMode": "derived",
      "bridgeProtectGlobal": true,
      "bridgeSafes": { "ch": [], "aux": [], "bus": [], "main": [], "mtx": [], "dca": [] },
      "bridgeSafesMode": "blacklist",
      "bridgeSafesScope": "mix",
      "bridgeProfiles": [],
      "bridgeDefaultConsole": "A"
    }
  }
}
```

### `server`

| Key | Default | Notes |
| --- | --- | --- |
| `authToken` | generated | 192 bits of randomness on first boot if you do not supply one. This is the master credential; it is never logged — `wing-mcp-server --print-token` prints it. |
| `publicUrl` | `http://localhost:<PORT>` | The OAuth issuer **and** the WebAuthn relying-party origin. See [remote-access.md](remote-access.md). |
| `oauthClients` | `{}` | Dynamically-registered MCP clients, kept so a restart does not disconnect them. Contains client secrets. |
| `oauthTokens` | absent | Access and refresh tokens issued to those clients — stored as SHA-256 hashes, never in the clear. An access token lasts 24 hours and is good for `/mcp` only; a refresh token lasts 90 days from its last use and is replaced on every refresh. Revoke a client from the dashboard's Overview page (or `DELETE /api/auth/oauth-clients/<id>`). |
| `passkeys` | absent | Registered passkeys and the web sessions they opened. Session tokens are stored hashed, not in the clear. |
| `security` | absent | See below. Absent means none of it is applied. |
| `transports` | absent | See [`server.transports`](#servertransports) below. Nothing in this server writes it — absent, or editing it by hand, is the only way it is ever set. |
| `tools` | absent | See below. Absent means every tool is advertised — today's behaviour. |

### `server.security`

Every field is optional, and **absent means the server behaves exactly as it did before this block
existed**. Nothing here is imposed on a LAN install, because a wrong origin allowlist locks you out
of your own console.

| Key | Env | Effect when absent |
| --- | --- | --- |
| `allowedOrigins` | `MCP_ALLOWED_ORIGINS` (comma-separated) | No `Origin` check on `/mcp`. Also accepted as `Origin` by the dashboard's WebSocket (`/api/ws`), on top of the request's own host and `publicUrl`. |
| `allowedHosts` | `MCP_ALLOWED_HOSTS` | No `Host` check on `/mcp`. |
| `bindHost` | `MCP_BIND_HOST` | Listens on every interface. **Leave it unset under Docker** — binding `127.0.0.1` inside a container makes the server unreachable from the host. |
| `rateLimit` | `MCP_RATE_LIMIT_MAX`, `MCP_RATE_LIMIT_WINDOW_MS` | No limit on failed authentication. Only failures are counted, so a working dashboard is never throttled. |
| `trustProxy` | `MCP_TRUST_PROXY` | `req.ip` is the socket address. Required with `rateLimit` behind a proxy — see [remote-access.md](remote-access.md). |
| `quietToken` | `MCP_QUIET_TOKEN` | The token stays out of the startup banner — absent means `true`. Only an explicit `false` prints the dashboard URL with the token in it (and says so on the `Hardening:` line). |

Three hardening measures are **not** configurable, because none can lock anyone out: the server
always refuses to be framed (`X-Frame-Options: DENY`, `frame-ancestors 'none'`), it always
writes `data/config.json` as `0600` inside a `0700` directory, and its WebSocket endpoint always
refuses a browser `Origin` that is neither its own host, `publicUrl`, nor in `allowedOrigins`
(see [websocket-protocol.md](websocket-protocol.md)).

### `server.transports`

Which transports this server answers MCP on. Both fields are plain booleans, and each is resolved
on its own — a stored `{"stdio": true}` does not also decide `http`, so it can never silently
override a `--no-http` given alongside it on the command line.

| Key | Env | Default |
| --- | --- | --- |
| `http` | `MCP_HTTP_ENABLED` | `true` — the dashboard, the REST API and `/mcp`. |
| `stdio` | `MCP_STDIO_ENABLED` | `false` — MCP over stdin/stdout, for a client that spawns this process itself. |

Unlike every other block on this page, **the environment wins over this one**, not the reverse —
see the table in [The trap](#the-trap-environment-variables-are-not-overrides) above. Nothing in
this server ever writes `server.transports`: there is no dashboard control and no first-boot seed
for it, only the `--stdio`/`--no-http` flags (or their env vars) for a single launch, and hand-
editing this file for a standing default. Both transports resolving to `false` — env, file, and
defaults all agreeing on nothing — refuses to start, with a message naming both flags.

### `server.tools`

Every tool the server registers is sent to any connected MCP client on every `tools/list` —
descriptions, parameter schemas and all. On a full install (144 tools) that is **~163 KiB, roughly 42,000
tokens**, before a client has called anything. This block lets you cut that down to what a given
deployment actually needs, without touching what's registered — nothing here changes what a tool
*does*, only whether it's advertised and callable at all. **Absent means every tool is exposed**,
exactly as before this block existed.

The easiest way to change it is the dashboard's **Tools** page, which shows the same numbers this
section describes and writes this block for you. To edit by hand:

```json
"tools": {
  "profile": "core",
  "enable": ["wing_meter_stats"],
  "disable": ["lighting"]
}
```

- `profile` picks a named, plugin-declared starting point. The WING plugin ships four: `all`
  (every group — the default), `core` (the families a live show actually touches day to day —
  channels, buses, DCAs, scenes, sends, fades, names, history/undo/status, the generic escape hatch —
  48 tools instead of 144, about 40 KiB / 10,000 tokens instead of 163 KiB / 42,000), `safe` (every tool that only reads — no fader move, scene recall or any other write is
  possible — for a client you don't want touching the console at all), and `none` (nothing, as a
  blank slate for `enable`). `safe` is computed from each tool's own read/write nature rather than
  picking whole groups, since almost every group mixes a read tool with the write it pairs with.
  An unrecognized profile id — a typo such as `readonly` for `safe`, or a profile an upgrade
  removed — is reported (see `unknown` below, and a warning at boot) and **falls back to read-only
  tools only**: a slip on a restrictive profile must never expose every write tool. The dashboard
  and `PUT /api/tools` refuse an unknown profile outright.
- `enable` / `disable` are lists where **each entry is either a group id or an exact tool name** —
  the two never collide, since every tool name starts with `wing_` and no group id does. They
  override the profile, group-level entries first, then tool-level ones override those; `disable`
  wins over `enable` at the same level. There is **no wildcard** — a group or tool added later is
  unaffected by an existing `enable`/`disable` list, on purpose, so upgrading never silently hides
  (or exposes) something new.
- A name that matches neither a known group nor a known tool is never an error: it's ignored and
  reported back under `unknown` in the dashboard and in `GET`/`PUT /api/tools`'s response, in case
  it's a typo or a tool renamed by an upgrade.
- The group ids and tool names themselves aren't hand-documented here, because that list would
  drift the moment a tool is added or renamed — the dashboard's Tools page and `GET /api/tools`
  are the authoritative, always-current list, each with its measured byte and token cost.

| Env | Effect when absent |
| --- | --- |
| `MCP_TOOL_PROFILE` | No profile override — `all` unless a persisted block says otherwise. |
| `MCP_TOOLS_ENABLE`, `MCP_TOOLS_DISABLE` (comma-separated) | No overrides. |

Same rule as the hardening block above: these are **re-read on every boot, never persisted**, and
a stored `server.tools` block wins over them outright rather than merging with them.

Hiding a tool hides it from `tools/list` **and** refuses `tools/call` for it — a client that still
tries gets a clear "disabled" result, not a silent failure. This applies to **every transport**: an
HTTP session and a stdio session (a desktop client that spawns the server) see exactly the same
set. It has no effect whatsoever on the dashboard or the `/api/plugins/*` routes, so there is no
way to lock yourself out of your own console by hiding too much. Changes reach every connected MCP
client immediately — the stdio session included — via a single `notifications/tools/list_changed`
per session; a client that ignores that notification picks up the change the next time it
connects, since every new session is built from the same persisted choice.

### `plugins.wing`

Seeded from `WING_*` on first boot, editable from the dashboard's Config tab afterwards.

| Key | Env | Default | Notes |
| --- | --- | --- | --- |
| `host` | `WING_HOST` | `""` | Empty is valid: the server boots and simply does not connect until you set it. Trimmed (brackets around an IPv6 address and an address's trailing dot dropped); a value that cannot be a host (a scheme, a path, `host:port`, spaces) is refused when saved: give the port in `oscPort`. Like `sync.peerHost`, a new value must also be a well-formed hostname or IPv4 address (no IPv6: the OSC socket is IPv4 only; no legacy spelling such as `127.1`); one already saved is kept. Such a `WING_HOST` is ignored (logged, treated as not set) rather than stopping the server; any other `WING_*` variable the schema refuses (a port out of range) likewise falls back to its default. |
| `oscPort` | `WING_OSC_PORT` | `2223` | OSC control, UDP. |
| `oscStrictSourcePort` | `WING_OSC_STRICT_SOURCE_PORT` | `false` | Also drop OSC datagrams whose source port is not `oscPort` (the console's address is always checked). Off by default: that the console answers from its OSC port is assumed, not yet confirmed on real hardware. Turn it on to ignore another process on the console's address; if the console, a relay or a NAT answers from another port, every request times out and the log names the expected port. Applies to console B too; changing it reopens both consoles' OSC clients. Absent from a config saved before it existed, the environment variable's value applies (and the Config tab shows that value); saving it at the value already in force reopens nothing. To check a console: [bench-test.md](bench-test.md) 5.1c. |
| `discoveryPort` | `WING_DISCOVERY_PORT` | `2222` | `WING?` broadcast, UDP. |
| `meterTcpPort` | `WING_METER_TCP_PORT` | `2222` | Metering subscription, TCP. |
| `meterUdpPort` | `WING_METER_UDP_PORT` | `14135` | Where the console pushes meter frames. Announced to the console by number, so under Docker the host and container sides must match. Refused on a UDP port the bridge listens on, or a console on this machine uses; one this server cannot listen on is said in the health (`meterListenError`). |
| `warmCacheOnConnect` | — | `true` | Pre-reads console state on connect. |
| `oscMirrorEnabled` / `oscMirrorHost` / `oscMirrorPort` | `WING_OSC_MIRROR_*` | off | Forwards every OSC message and meter packet verbatim to another host. `oscMirrorPort` is 0 (none) or 1–65535, checked while the mirror is off too. |
| `showMode` | `WING_SHOW_MODE` | `false` | Refuses any audible write — from any MCP tool: faders, mutes, sends, patch, processing, scene recall... anything but name, color, icon, LED, tags, `clink` — unless the call passes `confirm: true`. For running a show. **MCP tools only:** the dashboard's REST writes (`POST /api/plugins/wing/set`, `/bulk-set` and the other write routes, also when sent over the WebSocket) are not gated by it — see the note below the table. |
| `boxPresets` | — | absent | Named stage-box setups (one per venue or rig, name 1-60 characters, each a `boxMap`), saved from the dashboard's Patch tab. |
| `boxMap` | — | `{}` | Which stage box sits on which port range, e.g. `{"A": [{"range": [9, 16], "device": "DL8-2", "model": "Midas DL8"}]}`. Labels patch listings and exports ("AES50-A 11 = DL8-2 port 3"). Set it with the `wing_set_box_map` tool; not shown in the Config tab form (use the Patch tab). A personal mixer hung off another box (a P16-M on an Ultranet OUT) carries `"via": "<host device>"` and owns no console port; `"feed": {"group": "A", "range": [33, 48]}` says which console output ports (16 at most, numbered 1.. on the P16) it plays — default: tracks 33-48 on a DL16/DL32/S16/S32/X32/HUB4, the first 16 ports on a DN4816U. One entry per P16, each with its own `feed`. A box plugged into a HUB4 (DL8s on its ports 1-4 = A 1-8, 9-16, 17-24, 25-32) keeps its own range and adds `"hub": "<hub device>"`; the hub itself is an entry over the ports it serves (`"range": [33, 48]`). A DL16 or S16 has output modes (its front buttons): `"outOffset": 8` (or `16`) makes its eight XLR outputs follow AES50 ch 9-16 (or 17-24) of the box instead of ch 1-8, and `"splitter": true` makes its Ultranet carry the box's own inputs 1-16 instead of ch 33-48, so a P16-M plugged into it shows those inputs. Give `model` so the patch sheet recognises the hardware (Midas DL8, Klark Teknik DN4816U, Behringer X32 Rack, Behringer WING Rack, Behringer WING Compact, Behringer WING Full, Behringer S16, Behringer S32, Behringer P16-M, Midas DL16/DL32 and HUB4). Key `LCL` describes the console's own local ports (e.g. `"LCL": [{"range": [1, 24], "device": "Local", "model": "Behringer WING Rack"}]`); anything else gets a generic page). |
| `bridgeEnabled` | `WING_BRIDGE_ENABLED` | `false` | Tablets and OSC apps connect to this server instead of the console: the console sees one connection, and strips marked safe cannot be changed from them. Never reconnects the console when changed. With show mode on, turning it off while apps are connected asks for confirmation, as does turning it back on with another routing than it last ran with. |
| `bridgeOsc` / `bridgeOscPort` | `WING_BRIDGE_OSC` / `WING_BRIDGE_OSC_PORT` | on / `2223` | The OSC listener (TouchOSC, Companion...). Apps' subscriptions (`/*s`, `/*S`) are served by the server, which holds the console's one subscription. With show mode and the bridge on, turning it off while an OSC app is connected (heard in the last 30 s), or changing its port, asks for confirmation. |
| `bridgeBindAddress` | `WING_BRIDGE_BIND_ADDRESS` | `""` | Interface to listen on, e.g. the tablet-side NIC of a two-NIC server. Empty: every interface, as `0.0.0.0` (one retyped as the other changes nothing). An address or a machine's name, saved without the spaces around it; one with a space or an invisible character inside (told by its code, U+200B say) is refused, but for the joiners (U+200C, U+200D) between two letters of a Persian or Indic name. |
| `bridgeAllowedOrigins` | — | `[]` | Web origins whose pages may open the native bridge's WebSocket, besides WING-Q's own (`["https://ipad.local"]`, `["null"]`). Set in the plugin config (`PUT /api/plugins/wing/config`), no tab shows it. With show mode and the native bridge on, emptying it, or removing the origin a connected app came from, is refused until show mode is off. See [bridge.md](bridge.md). |
| `bridgeProtectGlobal` | `WING_BRIDGE_PROTECT_GLOBAL` | `true` | While any strip is safe, bridged clients may not recall scenes (`/$ctl/lib`) or write `/cfg` (solo included), except `/cfg/rta` (the RTA's source). With show mode and the bridge on, turning it on asks for confirmation (not while the marked strips are the only ones writable: scenes and `/cfg` are read-only already); turning it off does not. |
| `bridgeSafes` | `WING_BRIDGE_SAFE_CH`, `_AUX`, `_BUS`, `_MAIN`, `_MTX`, `_DCA` | none | Strips bridged clients may not change, 1-based (`{"ch": [1, 2], "bus": [16]}`; env: `1,2`). A channel/aux safe covers the strip and its patched input (and its stereo partner and alt source), not its sends or main assigns. A bus/main/matrix safe covers the strip and every send coming into it, not its own outgoing sends. Set from the dashboard's Bridge tab or `wing_bridge_set_safes`; MCP tools and the dashboard are not restricted. With show mode and the bridge on, unmarking a strip while the marked ones are the only ones writable asks for confirmation; marking one never does. |
| `bridgeSafesMode` / `bridgeSafesScope` | — | `blacklist` / `mix` | How `bridgeSafes` reads for devices no profile matches: `blacklist`, the strips listed are protected; `whitelist`, only they are writable (with `bridgeSafesScope` "mix" or "full", as for a profile) and everything else is read-only. With show mode and the bridge on, a change that makes more read-only asks for confirmation, see [bridge.md](bridge.md#two-consoles-one-bridge-routed-per-tablet). |
| `bridgeProfiles` | — | `[]` | Per-device rights: `[{"id": "drums", "name": "Drums", "match": {"mac": "d2:e2:2d:b9:f4:86"}, "mode": "allow", "scope": "mix", "allow": {"bus": [6]}}]`. A profile matches on every one of `match.ip`, `match.mac` (six pairs of hexadecimal digits, looked up in the server's ARP table) and `match.model` (WING-Q's device model) it gives — none given, every device — and the most specific match wins. `mode: "allow"` makes everything read-only for that device except the listed strips — with `scope: "mix"`, an allowed bus/main/matrix entirely but only the mixing controls of the sends into it (level, on, pan, pre/post, pan links), and only fader/mute/pan of an allowed channel/aux/DCA; `mode: "safes"` adds `safes` to the global ones. Global safes apply on top, unless an `allow` profile sets `applyGlobal: false`: its list then wins. A profile can also set `console: "A"` (this server's console, the default) or `"B"` (the second console, `sync.peerHost`): that device is then served by that table only. Set from the Bridge tab or `wing_bridge_set_profiles`. With show mode and the bridge on, a change that moves devices to another console or leaves them (a profile's devices, or an app connected now) able to change less asks for confirmation. See [bridge.md](bridge.md#two-consoles-one-bridge-routed-per-tablet). |
| `bridgeDefaultConsole` | — | `A` | The table (`A` or `B`) serving devices no profile matches. `B` needs `sync.peerHost` while the bridge is on; with show mode on, changing it asks for confirmation. See [bridge.md](bridge.md#two-consoles-one-bridge-routed-per-tablet). |
| `bridgeNative` / `bridgeNativePort`, `bridgeDiscovery`, `bridgeName`, `bridgeAdvertiseHost`, `bridgeSerialMode` | `WING_BRIDGE_NATIVE`, `_NATIVE_PORT`, `_DISCOVERY`, `_NAME`, `_ADVERTISE_HOST`, `_SERIAL_MODE` | off / `2222` / off / `""` / `""` / `derived` | The native listener for WING-Q, Co-Pilot and WING Edit (TCP), all multiplexed onto one console connection with meters from the server's own stream, and `WING?` discovery on the same port number (UDP) so they list the bridge as `bridgeName` (default `<console name>-BR`), advertising `bridgeAdvertiseHost` (default: the interface facing each app) and the serial `<serial>-BR` (`derived`) or the console's own (`real`). With show mode and the bridge on, turning the native apps or discovery off while a tablet is connected, or changing what they announce or listen on, asks for confirmation. Beta, off by default — see [bridge.md](bridge.md). |
| `sync` | — | absent (off) | Keeps a second console in step with this one: `{enabled, peerHost, peerOscPort, master, direction, scopes, syncAll, strips}`, defaulting to `false`, `""`, `2223`, `"A"`, `"toSlave"`, `["eq", "dyn", "gate", "filters"]`, `false`, `[]`; enabling needs `peerHost`, which must not be the same console as `host` (same host: every address of this machine — `localhost` and its aliases (`localhost6`, `ip6-localhost`, `ip6-loopback`, `*.localhost`), any address of 127/8 such as `127.0.0.2`, `::1`, `0.0.0.0`, `::`, this machine's interface addresses and host name as the OS gives it (not the first label of a dotted one; never resolved through DNS) — is one host, as a simulator bound to every interface answers on all of them, even though two sockets on `127.0.0.1:p` and `127.0.0.2:p` can coexist on Linux; macOS has no `127.0.0.2` until `sudo ifconfig lo0 alias 127.0.0.2`; IPv6 forms and legacy IPv4 spellings such as `127.1`, `0x7f.1` or `0177.0.0.1` with any number of leading zeros included, and same port: `peerOscPort` against `oscPort`), with sync on or while the bridge routes devices to console B. With the bridge on, console B on this machine may not use a port the bridge listens on (`peerOscPort` against `bridgeOscPort`, and against `bridgeNativePort` with discovery on; `meterTcpPort` against `bridgeNativePort` while the native bridge routes devices to B). `peerHost` is a hostname or IPv4 address; one that is only malformed is refused when new and kept, with a warning in the sync status, when already saved. Set from the dashboard's Sync tab or the `wing_sync_*` tools; changing it never reconnects the main console. See [sync.md](sync.md). |

> **Show mode and the dashboard (current behaviour):** the dashboard's own write routes (`POST /api/plugins/wing/set`, `/bulk-set` and the other `/api/plugins/wing/...` write routes, over HTTP or over REST-over-WebSocket) do **not** go through show mode: they write without `confirm`, even while show mode is on. They are not opened as a journal batch either, so `wing_history` / `wing_undo` cannot see or revert them (they only count towards the unsaved-changes total), and only text keys (names) are read back — a fader or mute value is not verified the way `wing_set` / `wing_bulk_set` verify it. Show mode, the undo journal and full read-back verification apply to MCP tool calls.

> **Saving only what was edited (the Config and Patch tabs, `PATCH /api/plugins/wing/config`):** the body lists the
> settings to set, `{ "edits": [{ "path": ["showMode"], "value": true, "expect": false }, ...] }`: each a
> path from the config's root (the Config tab's own settings: the top-level strings, numbers and
> booleans; the Patch tab's `["boxMap"]`, whole, and `["boxPresets", "<name>"]`, one preset, `null`
> deleting it; not `sync`, which has its own route, nor the lists and maps other tabs and tools own), a
> value (`null`: back to the schema's default, as listed in the table above — not the environment
> variable that seeded the first config; `host` has none and refuses `null`) and optionally
> `expect`, the value the client read (`null`: absent). The settings are laid over the config in force
> when the save's turn comes, in the order saves arrive; nothing else is touched. An edit whose setting
> is no longer its `expect` then refuses the whole save with 409 (`code: "config_conflict"`,
> `conflicts: [{path, expected, actual}]`): it was changed elsewhere since it was read; one whose
> setting already holds the value asked for (a save sent again after its answer was lost) is not a
> conflict (a reset to `null` sent again finds the default). A value refused for itself, whatever the
> others are (a port over 65535, a malformed host, two boxes of one name), is told first, as the 422 it is. Values are compared as JSON carries
> them (`-0` is `0`); box maps as the schema reads them, whatever order a box's keys come in. A box
> map or preset sent is checked as the box-map tools check one (a device name of 60 characters at
> most, 64 boxes a group; a group or preset named `__proto__` is refused). A preset's name, by this
> route or the PUT alike: a new or replaced preset needs a name of 1 to 60 characters with no
> whitespace around it, not the same once trimmed as another preset's (`"A"` next to `" A "`); a
> preset stored under a name from before that rule is kept as it is, or deleted, never replaced;
> an `expect` that is no box map is a conflict. At most 64 presets, and a save that would grow the
> config past 90 KB is refused with 413 (the PUT below takes 100 KB at most). Deleting the last
> preset removes `boxPresets`. Same checks as the PUT below; in
> show mode a change a gate finds something in (console A moved while sync is on, the bridge's
> routing) is refused with 403 and its `reasons`, as the Sync and Bridge routes answer it: send it
> again with `"confirm": true` once the operator has agreed (the Config tab asks), and with
> `"confirmedDevices"`, the refusal's `devices`, when the change cuts connected devices off, and
> `"confirmedAsks"`, its `told`: a change that does more by then (sync turned on by another client meanwhile,
> more devices connected) is asked again (see [bridge.md](bridge.md)). With `"dryRun": true` nothing is saved: the
> same refusals but show mode's question, a bridge port another program holds added, else `asks` beside the
> config, what the change would do live, show mode on or off (the Config tab reads it before any edit of the bridge or of the
> console's address or ports, and asks while an app that would be cut off is connected). A change that would be refused is refused before that
> question (devices routed to a console B with no `sync.peerHost`, among others). Other refusals:
> 400 a body that is not a list of edits or a path this route does not edit (`sync`, a list, an
> unknown setting), 422 the values refused, every one of them in one answer (`errors`), 503 the plugin is stopping, 500 the
> config could not be written (the generic message below; the reason is in the server's log). The answer is the config in force, as the server reads it (normalised). In the Config
> tab each edited field is marked "edited" until saved (an edit made while a save is under way is
> kept); a setting changed elsewhere since you edited it holds Save behind a note naming it, with
> "Keep my edits" or "Use the new values". The sync settings are edited on the Sync tab only.
>
> **Saving the whole plugin config (`PUT /api/plugins/wing/config`, kept for compatibility):** the body
> is the whole config. Two saves made at the same time are applied one after the other, and a field
> the body sends as it was when it arrived is taken from the config in force when it is applied, so a
> save that lands in between (sync turned off, show mode turned on, safes set) is kept. Fields are
> compared as the config reads them, defaults filled in (`{}` for empty safes is as it was), and
> `sync` setting by setting (see [sync.md](sync.md#the-generic-plugin-config-route)). Which copy a
> body was built from is not known, though: a body built from an older copy (read before another
> client's save) puts that save's fields back, and a body without `showMode` turns show mode off (its
> default). Prefer the PATCH above, or the narrower routes and tools (Sync, Bridge, `wing_*`), which
> change only what they name. Its refusals have the PATCH's statuses (below): a body that is not a
> JSON object (an array, a string) is 400; a change show mode would ask about is refused with 403
> and no `reasons`, since this route has no `confirm`.

All port fields (`sync.peerOscPort` included) are validated as integers in 1–65535; enabling the
mirror requires a host and a valid port. With the bridge on, `bridgeOscPort` and `bridgeNativePort` must
differ when both listeners are on. With the bridge on and the console on this machine (`localhost`, any address of 127/8, `0.0.0.0`, this machine's own address or host name, e.g.
fake-wing), the bridge may not take the console's own ports, compared as each side binds them: the
OSC bridge (UDP `bridgeOscPort`) against the console's UDP `oscPort` and `discoveryPort`; the native
bridge (TCP `bridgeNativePort`) against its TCP `meterTcpPort`, and, with `bridgeDiscovery` on too (the
WING? responder: UDP on `bridgeNativePort`), against its UDP ports; discovery without the native bridge
listens on nothing. Use 3223 (and 3222) instead.

**How console addresses are compared.** A host name is case-insensitive, so wherever the server
compares or keys a console's address (`host` with `oscPort`, `sync.peerHost` with `sync.peerOscPort`,
the bridge's listeners, native lanes and discovery responder) it reads the host trimmed and
lower-cased, without a trailing dot, an IPv6 address in its one compressed form and a legacy IPv4
spelling (`10.1`) as its dotted quad: `WING.local`, `wing.local.` and `wing.local` are the same
console. Retyping a host so therefore does not reconnect console A or B, restart the bridge (its
tablets stay connected), close console B's meters, reset a native lane, or ask show mode for a
confirmation. The saved config keeps the host as you typed it (only the normalisation listed for
`host` above applies: brackets and a trailing dot dropped, punycode for a non-ASCII name), and the
bridge status shows it as typed. The check that console B is not console A goes further: every
spelling of this machine (`localhost`, `127.0.0.1`, `::1`...) is one host there, while for the keys
above they stay apart, `localhost` possibly resolving to `::1` where `127.0.0.1` is IPv4.

Safes are only enforced if the apps cannot reach the console directly. Put the console on its own
network or VLAN, give the server a second interface and set `bridgeBindAddress` to the tablet
side, or firewall the console; otherwise the bridge is a convenience, not a guarantee.

### Patch sheet (PDF)

`wing_patch_pdf` (tool) and the dashboard's "Patch PDF" button (`GET /api/plugins/wing/io/patch.pdf?naming=`) render the stage patch from the live console and `boxMap`: an overview page, then one page per box listing its inputs and outputs (stereo pairs and L/R bus outputs are merged). `naming` picks the labels: `io` the input's/output's own name, `channel` (default) the channel's name first then the input's then the output's, `full` input + channel(s) + output. Only table rendering exists so far.

## HTTP status codes

Every route of the HTTP API (`/api/...`: the gateway's own and the plugin's dashboard routes)
answers an error with the same status for the same kind of failure (a config save's refusal included:
one reading of the error for both), the body being
`{ "error": "..." }` plus what the status lists:

| Status | When | Body adds |
| --- | --- | --- |
| 400 | The request cannot be read as what the route takes: not JSON, a body or path parameter of the wrong shape (a config that is not an object, a setting PATCH does not edit), a required field missing. A write takes a JSON object or no body at all (an empty one is none): a text, a form or a list is refused, as is a `dryRun` asked of a route that takes none. | |
| 401 | No valid token or session. | |
| 403 | Show mode asks the operator first: send the same request again with `"confirm": true` once agreed. On a route that has no `confirm` (the whole-config PUT, a real `POST .../sync/now` aside), show mode's refusal, without `reasons`. | `reasons: string[]` (confirmable only); `devices`, how many connected devices the change cuts off, for `confirmedDevices` (those it sends to the other console included); `moving`, `{ A, B }`, how many go to each console (when some change console); `told`, the reasons for the server to recognise, for `confirmedAsks` (`POST .../bridge`, the bridge's profiles and safe strips, `PUT .../sync/config`, `PATCH .../config`); `code` when the change was already confirmed: `changed_meanwhile` (the settings it depends on changed while it waited to be saved) or `more_than_confirmed` (it does what the confirmation did not cover, or to more connected devices) or `other_state` (it does what was told, to no more devices, but the settings it starts from are others: another console B address, a profile matching other devices); `showMode: false` with show mode off, where only more devices cut off than `confirmedDevices` said are asked about |
| 404 | The thing named does not exist (a plugin, a preset, a device profile, a passkey). | |
| 409 | A conflict: a setting changed since it was read (`PATCH .../config`). | `code: "config_conflict"`, `conflicts` |
| 413 | Too large: a body over the limit, a config that would grow past what a save takes. | |
| 422 | The request is well-formed but a value is refused (out of range, not a host, an unknown profile, console B the same as console A, a listen port another listener or a console on this machine holds...), every issue named in one answer. | `errors: {field, message}[]` (a config's settings refused; `error` lists them too) |
| 502 | The console could not be reached (a socket error towards it included), or did not answer in time. | `code`: `osc_timeout`, or the socket error's (`ECONNREFUSED`, ...; `ENOTFOUND` and `EAI_AGAIN` with the `host` not found). None for the other cases |
| 503 | The plugin is stopping (every route, `PUT .../sync/config` included). | |
| 500 | The server's own failure (a file it could not write, a bug, any other error): always the same message, `Internal error: the server could not complete the request (see the server's log).`, the error itself in the server's log. A plugin's config save that throws an error the plugin does not map (no `configRefusal`, or one that returns nothing) is a 500 too. | `code` when the route names the case (`sync_off_not_saved`) |

The dashboard reads them so: a 422 on the Config tab's Save is shown under the settings it names; a
403 with `reasons` is asked as a question; a 409 opens the conflict note; anything else is said as it is.

## Secrets

`data/config.json` holds the master auth token, the client secret of every registered OAuth client,
the (hashed) tokens those clients hold, and the passkey state. Anyone who can read it can drive the
console.

The server creates it `0600` in a `0700` directory, with the mode applied at creation rather than
afterwards, so the contents are never briefly world-readable. A file written by an older version is
tightened on load. Check it:

```bash
stat -c %a data/config.json    # 600
```

Presets and mic calibrations (`data/presets/`, `data/mic-calibrations/`) contain no credentials and
are left at the usual permissions.

### A revocation whose write fails

Removing a passkey, signing a passkey session out, and revoking an OAuth client or grant take effect
at once, in memory; the file is written after. If that write fails (a full disk, a read-only mount),
the request answers with the error, and the server writes the state again in the background — after
1 s, 5 s, 30 s, then every minute — until a write lands. It logs `still not saved` on stderr (with the
error's message) when the first of these tries fails, then at most once an hour while they keep
failing, and `saved now` once one lands. When it stops, it waits for the writes still on their way
and, if the state is still not saved, tries once more: 2 s at most in all. **Until one lands, the file
still holds the revoked credential, and a restart brings it back**: fix the disk before restarting, or
revoke it again after the restart.

An addition whose write fails — an OAuth client's registration, a grant, a refresh, a passkey, a
passkey session — is taken back instead, since the request answers with the error and nobody holds
what it made: no later write saves it. What it pushed out comes back (the grant a refresh replaces,
so the client can refresh again; the client's oldest grant beyond the ten it may hold; the least
recently used registration or the oldest session beyond the cap), unless a revocation or a sign-out
came meanwhile, or it was itself an addition taken back. An authorization code stays spent: the client
starts the flow again. A passkey taken back takes with it any session opened with it meanwhile, and a
grant still being written neither counts toward the client's ten nor is pushed out to make room (a
burst of grants at once can go over for a moment).

A passkey sign-in writes twice: the passkey's counter and last use, then the session. Only the first
may fail without refusing the sign-in (it is kept in memory and saved again in the background). The
session must be saved: while the file cannot be written, a sign-in is refused (HTTP 500, with a
message saying the passkey was verified but the sign-in could not be saved).

A passkey session is valid only while its passkey is registered: removing the passkey closes it, and
a sign-in whose passkey is removed while the sign-in is being saved is refused.

A sign-in's own bookkeeping (the passkey's signature counter and last use) is neither: if its write
fails, the sign-in still goes on (logged on stderr) and the write is tried again in the background as
above. The session it opens is an addition: with the disk still failing then, the sign-in fails there.
A passkey approval of an OAuth client opens no session, so it goes through.

**Unsaved dashboard edits on a shared workstation.** The Config and Patch tabs' unsaved edits live in
the open page, not on the server. They survive a session that expires (or is signed out from another
browser tab): the sign-in form takes the page's place, and the edits are there again after the next
sign-in by the same operator, with the same token or the same passkey. Someone else signing in there
(another token, another passkey) does not get them: they are dropped first. "Sign out" drops them too
(after asking, when there are any), and so does closing or reloading the page (which asks first).

### How the file is written

Each write goes to a temp file next to the config, `config.json.tmp-<16 hex digits>` (created
`0600`), which is synced to disk, then renamed over `config.json`; the directory is synced last, so
that a write reported done survives a power cut. Where a directory cannot be synced (Windows, some
network or FUSE filesystems), that last step is skipped: the write is made, but a power cut right
after it can bring back the file it replaced.

A process killed between creating its temp file and the rename leaves that file behind: a whole copy
of the config, secrets included. The server (HTTP on) removes them as it starts — this config file's,
in its directory, last changed over a minute before it started (a newer one may be another process's
write still on its way). A stdio-only run (`--stdio --no-http`) and `--print-token` leave them alone:
they run beside the server, whose write on its way could be one. By hand, with the server stopped:
`rm data/config.json.tmp-*`.

## Changing a persisted value

Because the file wins over the environment, changing `WING_HOST`, `MCP_AUTH_TOKEN` or `PUBLIC_URL`
after the first run means changing the file — or, for the console settings, using the dashboard,
which is the intended route.

To edit by hand:

```bash
# stop the server first: it writes the whole file atomically, so a concurrent edit is lost
systemctl --user stop wing-mcp-server     # or: docker compose stop
$EDITOR data/config.json
systemctl --user start wing-mcp-server
```

To rotate the auth token, delete `server.authToken` and restart: a new one is generated (read it
with `wing-mcp-server --print-token`). Every client you gave the old token directly needs the new one.
OAuth clients are unaffected — they hold tokens of their own; to cut one off, revoke it from the
dashboard's Overview page instead. (A client that completed the flow *before* per-client tokens
existed was handed the master token itself: rotating it is what ends that access.)

To start over completely, stop the server and delete `data/config.json`. You lose the token, the
registered OAuth clients and any passkeys; presets and calibrations are separate files and survive.

## If the file is corrupt

On startup, a `data/config.json` that is not valid JSON, or whose shape is wrong, is **renamed to
`config.json.corrupt-<timestamp>` and replaced with defaults**.

The server keeps running, which is the point — but note what that costs you: a new auth token is
generated, so **every client's stored credential stops working**, registered OAuth clients are
forgotten, and passkeys are gone. If clients suddenly cannot authenticate after a restart, look for
a `.corrupt-` file next to the config before looking anywhere else.

A file that exists but **cannot be read** — wrong permissions, a directory in its place, an I/O
error — is different: the server refuses to start and says why, rather than carrying on with
defaults and then writing a fresh token over a file it merely failed to read.

A malformed `server.security` or `server.tools` block is handled more gently: it is reported on
stderr and skipped, falling back to the environment, rather than taking the whole file down with
it.

## Where the files live

| | Default | Env |
| --- | --- | --- |
| Config | `./data/config.json` | `MCP_CONFIG_PATH` |
| Presets | `presets/` next to the config file | `WING_PRESETS_DIR` |
| Undo journal | `journal.json` next to the config file | `WING_JOURNAL_FILE` |
| Mic calibrations | `mic-calibrations/` next to the config file | `WING_MIC_CALIBRATIONS_DIR` |

The config path is **relative to the working directory**, not to the install location, and the
other three follow it. Running the server from a different directory gives you a different, empty
config — under systemd, set `WorkingDirectory=` or use an absolute `--config` / `MCP_CONFIG_PATH`. The Docker image uses `/app/data` throughout, which is
the declared volume.

Before presets and mic calibrations followed the config file, they lived in `./data/` under the
working directory. If that folder still holds some and the new one is empty, the server says so on
startup; move the files, or point `WING_PRESETS_DIR` / `WING_MIC_CALIBRATIONS_DIR` at the old place.

The undo journal keeps the last 200 write batches (and at most 4 MB, oldest dropped first) across
restarts. `wing_undo` with no batch id only undoes a batch this server process made: one from
another session (an earlier run, or another process) may be days old or from another show, so it
takes its id from `wing_history`, which marks it. Several server processes may share the journal
(two stdio client sessions, say): each save folds in what the others wrote. A file that cannot be
read is renamed `journal.json.corrupt-<time>` and a fresh journal starts.
