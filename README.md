[![M8ven Score](https://m8ven.ai/badge/mcp/bawaaaaah-wing-mcp-server-1gvqqb)](https://m8ven.ai/mcp/bawaaaaah-wing-mcp-server-1gvqqb)
# wing-mcp-server

An MCP server and web dashboard for the **Behringer WING** digital mixing console.

It speaks the WING's own OSC control protocol and its binary metering stream, and exposes the desk
to an MCP client (Claude Desktop, claude.ai, any MCP-capable assistant) as 140 typed tools — plus a
React dashboard for driving the same functionality by hand.

## Ask your assistant

Connect any MCP assistant and describe the job in your own words, shorthand included. This picture
is a staged conversation, but the tool calls in it were really made, over MCP, against the simulated console
(`npm run fake-wing`), and the results shown are what the console answered; only the assistant's wording was
written by hand.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/conversation-dark.png">
    <img alt="A request to patch a Christmas show: names, colours and icons for singers, instruments and drums, and the drums rerouted to a bus; the assistant answers with the tool calls it made and a summary" src="docs/screenshots/conversation-light.png" width="760">
  </picture>
</p>

Four more steps follow the same show: auto gain and routing, a check of the patch against a message received for the
concert, stereo pairs, and the patch sheet for the team. They are in the
[full example conversation](docs/examples/conversation.md).

## The dashboard at a glance

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/mixer-dark.png">
    <img alt="The dashboard's mixer: strips with names, colours, icons, live meters, faders and pan" src="docs/screenshots/mixer-light.png" width="860">
  </picture>
</p>

The dashboard follows your system's light or dark theme. A page-by-page tour is in the
[dashboard guide](docs/ui/README.md). Pictures are taken on the simulated console of `npm run fake-wing`, after the example conversation has set up
its Christmas show.

<table>
  <tr>
    <td width="50%">
      <a href="docs/ui/meters.md"><picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/meters-dark.png">
        <img alt="Live RTA and level bars" src="docs/screenshots/meters-light.png">
      </picture></a>
      <br><b>Live metering</b> — RTA and a bar per strip, straight from the console's meter stream.
    </td>
    <td width="50%">
      <a href="docs/ui/mixer.md"><picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/mixer-menu-dark.png">
        <img alt="The strip menu: mute, solo, fader, colour, link to source" src="docs/screenshots/mixer-menu-light.png">
      </picture></a>
      <br><b>Right-click a strip</b> — its actions in one menu, with keyboard shortcuts for most of them.
    </td>
  </tr>
  <tr>
    <td width="50%">
      <a href="docs/ui/identity.md"><picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/identity-dark.png">
        <img alt="Name, colour and icon of a strip" src="docs/screenshots/identity-light.png">
      </picture></a>
      <br><b>Names, colours, icons</b> — the console's own icon grid, and linking a strip to its source.
    </td>
    <td width="50%">
      <a href="docs/ui/patch.md"><img alt="A page of the generated patch sheet: a DL32 with coloured connectors" src="docs/screenshots/patch-pdf-stagebox.png"></a>
      <br><b>Patch sheet PDF</b> — the stage drawn from the live patch.
      <a href="docs/examples/patch-demo.pdf">Open a demo PDF</a>.
    </td>
  </tr>
</table>

## What it does

- **Mixing** — faders, mutes, pan, sends, main assigns, DCAs and mute groups across channels, auxes,
  buses, mains and matrices.
- **Processing** — EQ, gate and dynamics, including the per-model controls of the console's
  compressor and gate emulations.
- **Automatic setup** — auto-gain, auto-compress and auto-gate that drive the desk's real controls
  from live meter readings, and a pink-noise **auto-EQ** for matrix/bus/main strips with
  measurement-mic calibration files.
- **Presets and scenes** — save, load and delete presets over any part of the node tree; scene and
  library access.
- **Console features** — input patching, inserts, processing order, solo/monitor, talkback, scribble
  strips, bus lighting, GPIO, USB player, RTA and metering, OSC mirroring.
- **Patch and identity** — whole-table reads of the input/output patch (stereo pairs and internal
  bus/main taps decoded), user signals and sources; copy or clear name/color/icon (colors and icons by
  word, in French or English); copy or swap whole channels; a stage-box map, a full patch export
  (JSON/CSV) and a printable PDF patch sheet.
- **Safe writes** — writes through `wing_set` and `wing_bulk_set`, sends and identity copy/clear are read
  back (`MISMATCH`, not `OK`, when the console stored something else) and can be dry-run; names written by
  any tool are read back too. Every write is journaled with its previous value for `wing_undo`, and says
  whether it is audible; an optional show mode refuses audible writes without
  explicit confirmation.
- **Auth** — a static bearer token, an OAuth authorization-code flow for remote MCP clients, and
  WebAuthn passkeys for the dashboard.

## Requirements

Node >= 22.6, and a WING (or WING Rack / WING Compact) reachable on the network.

## Install

Two ready-made ways to run it, both published from this repository:

| | |
| --- | --- |
| **Docker** — `ghcr.io/bawaaaaah/wing-mcp-server`, amd64 and arm64 | [docs/install-docker.md](docs/install-docker.md) |
| **npm** — `@bawaaaaah/wing-mcp-server` on GitHub Packages, ships a `wing-mcp-server` binary | [docs/install-npm.md](docs/install-npm.md) |

On a Mac running a checkout, a menu bar app can start, stop, rebuild and restart the server and
launch it at login: see [macos/README.md](macos/README.md).

The shortest version of each:

```bash
docker run -d -p 8787:8787 -p 14135:14135/udp -v wing-mcp-data:/app/data \
  -e WING_HOST=192.168.1.50 ghcr.io/bawaaaaah/wing-mcp-server:latest
```

```bash
npm install -g @bawaaaaah/wing-mcp-server   # needs a GitHub Packages token, see the guide
wing-mcp-server --wing-host 192.168.1.50
```

Either way the dashboard is served on `PORT` (8787 by default) and the MCP endpoint is at `/mcp`.
The auth token is generated on first boot and **never printed in the logs**: read it with
`wing-mcp-server --print-token` (under Docker, `docker exec <container> node dist/cli.js
--print-token`). HTTP is on by default; add `--stdio`
to also serve MCP over stdin/stdout for a client that spawns the process itself, or `--no-http` to
turn the dashboard off entirely. Both guides cover configuration, persistence, reverse proxies and
connecting an MCP client, with worked examples.

[docs/configuration.md](docs/configuration.md) is the reference for `data/config.json` and how it
relates to the environment variables — including the one thing that catches everyone, which is that
`WING_HOST` and friends only seed that file on the **first** boot and are ignored afterwards.

[docs/bridge.md](docs/bridge.md) covers the bridge: tablets (WING-Q, Co-Pilot, WING Edit) and OSC apps
connecting through this server instead of the console, with strips marked safe that they cannot change.

## Connecting an MCP client

Two ways in, depending on where this server runs relative to your client — pick one and skip the
other.

### Remote, over HTTP

The usual case: the console stays on its own network, your assistant usually is not on it. The
server speaks MCP over **Streamable HTTP** at `/mcp`, authenticated either with the bearer token
(`wing-mcp-server --print-token`) or, for clients that only support OAuth (most "web AI" connectors), a full
OAuth 2.1 authorization-code flow it runs automatically. Works with Claude, OpenAI, Mistral, Grok,
Qwen or anything else that speaks remote MCP.

```bash
claude mcp add --transport http wing http://192.168.1.10:8787/mcp \
  --header "Authorization: Bearer YOUR_TOKEN"
```

Every other client's exact steps differ — the dashboard's own **Connect** page (`/connect`, once
the server is running) generates a ready-to-paste snippet (with your token filled in when you signed in with it) for
Claude Code, Claude Desktop, claude.ai, Local (stdio), Witsy, Hermes, MCP Inspector and raw HTTP.

Using **VS Code with GitHub Copilot**? The [install guide](docs/install-npm.md#vs-code-github-copilot-chat-over-http)
has a ready-made `.vscode/mcp.json` example.

### Local, over stdio

When the client and the console are reachable from the same machine, skip the network entirely:
the client spawns `wing-mcp-server` itself and talks to it over stdin/stdout, the way most local
MCP servers work — no endpoint URL or token to copy. HTTP stays on by default even here, so the
dashboard is still reachable for as long as that session runs; add `--no-http` for a stdio-only
process.

```json
{
  "mcpServers": {
    "wing": {
      "command": "npx",
      "args": ["-y", "@bawaaaaah/wing-mcp-server", "--stdio", "--no-http", "--config", "/abs/path/to/config.json"]
    }
  }
}
```

Two things worth doing up front: pass an **absolute `--config`** (the working directory is the
client's, not yours, so the default `./data/config.json` can land somewhere unexpected or
unwritable), and know that closing the client ends the process — a stdio server's lifetime is its
client's session, by design. See [Connecting an MCP client](docs/install-npm.md#connecting-an-mcp-client)
in the npm guide for the full picture, GitHub Packages auth for the `npx`, and bridging a server
running elsewhere for a client that only speaks stdio.

### Exposing it to the internet

For the remote/HTTP case above, when the client isn't even on your LAN: a reverse proxy on your own
domain, or a tunnel:

```bash
npx tunnelmole 8787          # prints an HTTPS URL; ngrok and Cloudflare Tunnel work the same way
```

[docs/remote-access.md](docs/remote-access.md) covers the options and, more importantly, the two
things that bite: a tunnel URL that changes on every restart permanently invalidates registered
passkeys (a passkey is bound to its origin by the authenticator, not by this server), and public
exposure needs the hardening block switched on — the token is guessable from anywhere otherwise,
and what it grants is the whole console.

The full tool surface is ~40,000 tokens on every `tools/list`, some of it on clients that reconnect
often. The dashboard's **Tools** page (and [docs/configuration.md](docs/configuration.md#servertools))
lets you turn off whole families — the `core` profile alone cuts that to ~10,000.

## From source

```bash
npm install
cp .env.sample .env      # set WING_HOST to your console's IP
npm run dev              # server + dashboard, with hot reload
```

No console at hand? `npm run fake-wing` starts a simulated one on this machine: a named, coloured
40-channel show with EQ, gate and dynamics, scenes, a USB player, and live meters and RTA that follow
the faders and mutes you move. Run it next to `npm run dev` with `WING_HOST=127.0.0.1`. Typing
`set /ch/3/mute 1` (any path, any value) into it acts as if from the desk, so the dashboard's live
updates can be tried. It is for working on the dashboard, not a model of the console's behaviour.
It listens on `127.0.0.1` only, so tablets on the LAN never list it as a console;
`FAKE_WING_HOST=0.0.0.0` opens its metering/native TCP port to the network.

The screenshots of this README and of the [dashboard guide](docs/ui/README.md) are taken on that simulated
console by `npm run docs:screenshots`; [docs/screenshots.md](docs/screenshots.md) explains how to retake them.

Or a production build:

```bash
npm run build
npm start
```

## Tests

```bash
npm test
```

Mocha, run against an in-process mock console — no hardware needed.

```bash
npm run lint             # add -- --fix to apply the autofixable rules
```

ESLint with typescript-eslint's type-aware rules; the configuration is in
[`tools/eslint/eslint.config.js`](tools/eslint/eslint.config.js). That directory is a separate
install with its own lockfile, which `npm run lint` sets up on first use: the type-aware rules need
TypeScript's JavaScript API, which the TypeScript 7 compiler this project builds with does not ship,
so the lint toolchain carries TypeScript 6 on its own.

CI runs the typecheck, the lint, the suite and a build on Node 22 and 24 on pushes to `main` and to feature branches, and on pull requests, and
builds the Docker image (without publishing it) on feature branches and pull requests, so a broken
Dockerfile is caught before it reaches `main`.

## Releasing

Merging to `main` releases itself: once CI is green for that commit, `auto-tag.yml` tags it
`vX.Y.Z` (bumping the patch of the highest release tag; only pushes to this repository's `main`
count, never a pull request from a fork), and that tag runs the full suite
again, publishes the npm package to GitHub Packages, and pushes a multi-architecture image to
GHCR tagged `<version>`, `<major>.<minor>`, `<major>` and `latest`. Every merge is a release; there
is no separate step.

For a deliberate minor or major bump, do it before merging — the auto-tag only ever adds a patch,
never a minor or major, and never republishes a version that's already tagged:

```bash
npm version minor        # or major — writes package.json's version; commit it, then merge
```

Pushes to `main` also publish a moving `edge` image tag immediately, ahead of the versioned one.

## Protocol notes

[docs/websocket-protocol.md](docs/websocket-protocol.md) documents the dashboard's live channel —
the `/api/ws` subprotocols, the message envelope, REST over WebSocket and the WING topics (meters,
RTA, parameter changes) — for anyone writing another client against it.

`docs/wing-protocol/` holds notes on the WING's OSC node tree, metering, value encoding and error
codes, written while building this. Much of it was verified directly against a real console, and the
node-tree pages under `05-node-tree/` are generated from the parameter catalog
(`npm run docs:gen:wing`) — edit the catalog, not those files.

`npm run probe:rta` asks a running server for the console's `/cfg/rta` branch and its live values
over MCP. Nothing is defaulted, so it can never reach the production server by accident: `MCP_URL`
is required, and the token comes from `MCP_AUTH_TOKEN` or from that server's config file
(`MCP_CONFIG_PATH`), which is only read and never printed.

Some source comments cite `docs/WING_Remote-Protocols-3.1-03.pdf` by page. That is Music Tribe's own
protocol manual and is **not** redistributed here; download it from Behringer's WING product page if
you want those references to resolve locally.

## Status

A personal project, built and tested against a single WING. Expect rough edges on any model or
firmware it has never met.

## Licence

MIT — see [LICENSE](LICENSE). Use it, fork it, ship it; just keep the copyright notice.

The one thing that licence does not cover is `docs/WING_Remote-Protocols-3.1-03.pdf`, Music Tribe's
own protocol manual. It is not redistributed here and is not mine to license — get it from
Behringer's WING product page.

The dashboard's strip icons are original drawings made for this project, MIT like the rest; see
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md), which ships with the npm package and the Docker
image.
