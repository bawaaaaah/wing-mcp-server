# Running the server from npm

The package publishes to **GitHub Packages** as `@bawaaaaah/wing-mcp-server`. It ships the compiled
server, the compiled dashboard and a `wing-mcp-server` binary — nothing is built on your machine at
install time.

Prefer a container? See [install-docker.md](./install-docker.md).

- [Requirements](#requirements)
- [Authenticating to GitHub Packages](#authenticating-to-github-packages)
- [Installing](#installing)
- [First run](#first-run)
- [Configuration](#configuration)
- [Example configurations](#example-configurations)
- [Connecting an MCP client](#connecting-an-mcp-client)
- [Updating and removing](#updating-and-removing)
- [Troubleshooting](#troubleshooting)

## Requirements

- Node.js **22.6 or newer** (`node --version`).
- A WING, WING Rack or WING Compact reachable over the network.

## Authenticating to GitHub Packages

Unlike npmjs.com, the GitHub Packages npm registry requires a token for **reads as well as
writes** — that is true even for a package whose visibility is public, so there is no way around
this step. Create a [personal access token](https://github.com/settings/tokens) (classic) with the
`read:packages` scope, then tell npm to use it for this scope only:

```ini
# ~/.npmrc
@bawaaaaah:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=ghp_your_token_here
```

Scoping the registry line to `@bawaaaaah:` matters — a bare `registry=` would send *every* package
you install to GitHub Packages, where most of them do not exist.

To keep the token out of the file, npm expands environment variables in `.npmrc`:

```ini
# ~/.npmrc
@bawaaaaah:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${GITHUB_TOKEN}
```

Verify it works:

```bash
npm view @bawaaaaah/wing-mcp-server version
```

## Installing

Globally, which puts `wing-mcp-server` on your `PATH`:

```bash
npm install -g @bawaaaaah/wing-mcp-server
```

Or without installing anything permanently:

```bash
npx @bawaaaaah/wing-mcp-server --help
```

Or pinned inside a directory of your own, which is the tidiest option for a machine that runs it as
a service — the version is then recorded in a lockfile you control:

```bash
mkdir -p ~/wing-mcp && cd ~/wing-mcp
npm init -y
npm install @bawaaaaah/wing-mcp-server
npx wing-mcp-server
```

## First run

```bash
wing-mcp-server
```

```
wing-mcp-server listening on port 8787
Dashboard: http://localhost:8787/
Auth token: not logged — print it with `wing-mcp-server --print-token`, or read server.authToken in ./data/config.json
MCP endpoint: http://localhost:8787/mcp (send the auth token as a Bearer header, or let an
OAuth-capable client discover the flow automatically)
```

If you did not set `MCP_AUTH_TOKEN`, the server generates one on first boot and saves it, so it
keeps working across restarts. It is deliberately **never printed in the logs** — a log file is the
wrong home for the one secret that drives the console. Read it when you need it:

```bash
wing-mcp-server --print-token          # same --config/--env as the server, if you pass any
```

Open the dashboard, sign in with that token, go to **Wing → Config** and set the console's IP
address — or set `WING_HOST` up front, as below. (Set `server.security.quietToken` to `false` if
you really want the old banner with the token in the URL back.)

The server starts even with no console configured and reports `status: ERROR` on `/health` until it
has one. That is deliberate: the dashboard is how you configure it.

## Configuration

Everything is configured through environment variables. A few have shorthand flags.

> The variables below seed `data/config.json`, which then becomes the source of truth — so most of
> them are ignored after the first boot. [configuration.md](configuration.md) is the reference for
> that file, which setting follows which rule, and how to change one afterwards. Exposing the
> server to the internet is covered separately in [remote-access.md](remote-access.md).

```
wing-mcp-server [options]

  -h, --help              Show help and exit.
  -v, --version           Print the version and exit.
      --env <path>        Read variables from <path> (repeatable). Defaults to ./.env if present.
      --port <port>       PORT
      --wing-host <host>  WING_HOST
      --config <path>     MCP_CONFIG_PATH
      --public-url <url>  PUBLIC_URL
      --stdio             Also serve MCP over stdin/stdout (MCP_STDIO_ENABLED). Off by default.
      --no-http           Turn HTTP off (MCP_HTTP_ENABLED=0). On by default, including with --stdio.
```

**Precedence**, highest first: command-line flag → real environment variable → `--env` file. A
variable already set in the environment is never overwritten by an env file.

There is no `--token` flag on purpose: a secret passed on the command line shows up in `ps` output
for every user on the machine. Use `MCP_AUTH_TOKEN` in the environment or an env file.

> The flag is `--env`, not `--env-file`. Node reserves `--env-file` for itself and consumes it
> before the process starts, so it never reaches the CLI's own parser.

### Variables

| Variable | Default | What it does |
| --- | --- | --- |
| `PORT` | `8787` | Port for the dashboard, the REST API and `/mcp`. |
| `MCP_AUTH_TOKEN` | generated | Bearer token for every authenticated route. Persisted on first use. |
| `MCP_CONFIG_PATH` | `./data/config.json` | Where server state is persisted (token, public URL, console settings, passkeys). |
| `MCP_DASHBOARD_DIST` | *(auto)* | Where the compiled dashboard lives. Leave unset — it is found relative to the installed package. |
| `PUBLIC_URL` | `http://localhost:$PORT` | Externally-reachable base URL. Also the OAuth issuer. Persisted on first use. |
| `MCP_HTTP_ENABLED` | `true` | Serve the dashboard, the REST API and `/mcp`. Re-read on every boot, like the hardening variables — never persisted. |
| `MCP_STDIO_ENABLED` | `false` | Also serve MCP over stdin/stdout, for a client that spawns this process itself. Re-read on every boot. |
| `WING_HOST` | *(empty)* | Console IP or hostname. |
| `WING_OSC_PORT` | `2223` | OSC control port on the console. |
| `WING_DISCOVERY_PORT` | `2222` | UDP port used to broadcast for consoles. |
| `WING_METER_TCP_PORT` | `2222` | Console port the metering stream is requested on. |
| `WING_METER_UDP_PORT` | `14135` | **Local** port the console pushes meter frames to. |
| `WING_PRESETS_DIR` | `presets/` next to the config file | Saved node-tree presets. |
| `WING_JOURNAL_FILE` | `journal.json` next to the config file | The undo journal (last 200 write batches, 4 MB at most), kept across restarts: a batch from another session can still be undone by its id (see `wing_history`). |
| `WING_MIC_CALIBRATIONS_DIR` | `mic-calibrations/` next to the config file | Measurement-mic calibration curves used by auto-EQ. |
| `WING_OSC_MIRROR_ENABLED` | `false` | Mirror raw OSC traffic to a second host. |
| `WING_OSC_MIRROR_HOST` | *(empty)* | Mirror target host. Required when the mirror is on. |
| `WING_OSC_MIRROR_PORT` | *(empty)* | Mirror target port. Required when the mirror is on. |

### Where the console settings actually come from

The `WING_*` variables **seed `config.json` on the very first boot only**. After that the config
file is the source of truth and the dashboard's *Wing → Config* tab is how you change things —
editing the environment will appear to do nothing. Delete `config.json` (or point
`MCP_CONFIG_PATH` somewhere new) to start over.

`MCP_AUTH_TOKEN` and `PUBLIC_URL` behave the same way: whatever was persisted first wins.

### Paths are relative to the working directory

`./data/...` means "relative to wherever you ran the command from", not to the installed package.
Run the server from a stable directory, or set absolute paths. This is the single most common
surprise with a global install.

## Example configurations

### Minimal — a laptop on the same LAN as the console

```ini
# ~/wing-mcp/.env
WING_HOST=192.168.1.50
MCP_AUTH_TOKEN=pick-a-long-random-string
```

```bash
cd ~/wing-mcp && wing-mcp-server
```

### A fixed install with absolute paths

```ini
# /etc/wing-mcp/wing-mcp.env
PORT=8787
MCP_AUTH_TOKEN=pick-a-long-random-string
MCP_CONFIG_PATH=/var/lib/wing-mcp/config.json
WING_PRESETS_DIR=/var/lib/wing-mcp/presets
WING_MIC_CALIBRATIONS_DIR=/var/lib/wing-mcp/mic-calibrations

WING_HOST=192.168.1.50
WING_METER_UDP_PORT=14135
```

```bash
wing-mcp-server --env /etc/wing-mcp/wing-mcp.env
```

### Reachable from the internet, for a remote MCP client

Put a reverse proxy in front with a real certificate and tell the server its public name, otherwise
the OAuth metadata it advertises will point at `localhost` and no remote client can finish the flow.

```ini
# /etc/wing-mcp/wing-mcp.env
PORT=8787
PUBLIC_URL=https://wing.example.com
MCP_CONFIG_PATH=/var/lib/wing-mcp/config.json
WING_HOST=192.168.1.50
```

`PUBLIC_URL` is persisted on first use, so changing the hostname later means editing
`config.json` (or removing it), not just the environment.

### With the OSC mirror on, for a second control system

```ini
WING_HOST=192.168.1.50
WING_OSC_MIRROR_ENABLED=true
WING_OSC_MIRROR_HOST=192.168.1.77
WING_OSC_MIRROR_PORT=9000
```

### systemd unit

```ini
# /etc/systemd/system/wing-mcp.service
[Unit]
Description=wing-mcp-server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=wing
Group=wing
WorkingDirectory=/var/lib/wing-mcp
EnvironmentFile=/etc/wing-mcp/wing-mcp.env
ExecStart=/usr/bin/wing-mcp-server
Restart=on-failure
RestartSec=5

# The server only ever writes under its data directory.
StateDirectory=wing-mcp
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
NoNewPrivileges=true
ReadWritePaths=/var/lib/wing-mcp

[Install]
WantedBy=multi-user.target
```

```bash
sudo useradd --system --home /var/lib/wing-mcp wing
sudo install -d -o wing -g wing /var/lib/wing-mcp
sudo chmod 640 /etc/wing-mcp/wing-mcp.env && sudo chown root:wing /etc/wing-mcp/wing-mcp.env
sudo systemctl enable --now wing-mcp
journalctl -u wing-mcp -f
```

`ExecStart` needs the real path — `command -v wing-mcp-server`. With a directory-local install it is
`/var/lib/wing-mcp/node_modules/.bin/wing-mcp-server`.

### launchd (macOS)

```xml
<!-- ~/Library/LaunchAgents/com.example.wing-mcp.plist -->
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.example.wing-mcp</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/local/bin/wing-mcp-server</string>
    <string>--env</string>
    <string>/Users/you/wing-mcp/.env</string>
  </array>
  <key>WorkingDirectory</key><string>/Users/you/wing-mcp</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>/Users/you/wing-mcp/server.log</string>
  <key>StandardErrorPath</key><string>/Users/you/wing-mcp/server.log</string>
</dict>
</plist>
```

```bash
launchctl load ~/Library/LaunchAgents/com.example.wing-mcp.plist
```

## Connecting an MCP client

There are two ways to reach this server over MCP, and which one applies depends on where the
console — and so this process — actually runs.

- **Streamable HTTP at `/mcp`** — the server is already running somewhere (your desk, a rack, a
  server on the venue network) and a client elsewhere connects to it over the network. This is the
  right choice whenever the console is not on the same machine as your MCP client, which is the
  common case. Authenticate either by presenting the bearer token directly, or by letting an
  OAuth-capable client discover the authorization flow.
- **stdio** — the client spawns `wing-mcp-server` itself and talks to it over stdin/stdout, the way
  most local MCP servers work. This only makes sense when the console is reachable from the same
  machine the client runs on. HTTP stays on by default even in this mode (so the dashboard is still
  available for as long as that session runs) — add `--no-http` for a stdio-only process. See
  [Configuration](#configuration) above for both flags.

### Claude Code, over HTTP

```bash
claude mcp add --transport http wing http://192.168.1.10:8787/mcp \
  --header "Authorization: Bearer YOUR_TOKEN"
```

### VS Code (GitHub Copilot chat), over HTTP

VS Code supports remote HTTP MCP servers. This section exists thanks to
[ANGR77](https://github.com/ANGR77), who ran the server this way and shared it in
[issue #17](https://github.com/bawaaaaah/wing-mcp-server/issues/17). Create `.vscode/mcp.json` in your workspace (or run
**MCP: Add Server** from the command palette). Use `inputs` so the token is prompted for rather than
committed:

```json
{
  "inputs": [
    { "type": "promptString", "id": "wing-token", "description": "Wing MCP token", "password": true }
  ],
  "servers": {
    "wing": {
      "type": "http",
      "url": "http://192.168.1.10:8787/mcp",
      "headers": { "Authorization": "Bearer ${input:wing-token}" }
    }
  }
}
```

Then switch Copilot chat to **Agent** mode and enable the `wing` tools. This also works when the
server runs on another machine, such as a Raspberry Pi on the venue network.

### A client that spawns the server itself (stdio)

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

Two things worth setting explicitly here, both different from running the server standing alone:

- **An absolute `--config`.** The working directory is the client's, not yours, so the default
  `./data/config.json` can land somewhere unexpected — or unwritable, which fails the whole launch.
- **`GITHUB_TOKEN`** (or a matching `~/.npmrc`) still has to be visible to this `npx`, the same as
  any other install from this package's GitHub Packages registry — see
  [Authenticating to GitHub Packages](#authenticating-to-github-packages) above. A client that
  spawns processes with a trimmed environment may need the token passed through an `env` block here.

Drop `--no-http` to keep the dashboard available for the life of that client session too — see
[First run](#first-run) for the URL it prints. Either way, closing the client ends the process: a
stdio server's lifetime is its client's session, by design (see
[configuration.md](configuration.md#servertransports)).

### A client that only speaks stdio, for a server running elsewhere

The two above cover a server and its client on the same machine. When the console is on its own
network and your client cannot use the native stdio config above — either because the server has to
keep running independently of any one client, or because the client insists on `command`/`args` for
a server that in this case lives elsewhere — bridge it with `mcp-remote` instead:

```json
{
  "mcpServers": {
    "wing": {
      "command": "npx",
      "args": [
        "-y", "mcp-remote",
        "http://192.168.1.10:8787/mcp",
        "--header", "Authorization: Bearer ${WING_MCP_TOKEN}"
      ],
      "env": { "WING_MCP_TOKEN": "YOUR_TOKEN" }
    }
  }
}
```

### A remote connector over the internet

Point the client at `https://wing.example.com/mcp` and let it run the OAuth flow. This needs
`PUBLIC_URL` set to that same HTTPS origin — see the reverse-proxy example above.

## Updating and removing

```bash
npm update -g @bawaaaaah/wing-mcp-server     # or: npm install -g @bawaaaaah/wing-mcp-server@0.2.0
npm uninstall -g @bawaaaaah/wing-mcp-server
```

Your data directory is untouched by either. Removing it (`config.json`, `presets/`,
`mic-calibrations/`) is what resets the server, including its auth token and registered passkeys.

## Troubleshooting

**`npm ERR! 401 Unauthorized` on install** — the `read:packages` token is missing, expired, or the
`@bawaaaaah:registry` line is not in the `.npmrc` npm is reading. `npm config get @bawaaaaah:registry`
tells you which value is in effect.

**`npm ERR! 404 Not Found`, with a valid token** — a GitHub Packages package is private when it is
first published. Either the token belongs to someone without access, or the package's visibility
has not been opened up yet in
[its settings](https://github.com/users/bawaaaaah/packages/npm/wing-mcp-server/settings).

**`Unsupported engine`** — Node is older than 22.

**`EADDRINUSE`** — something else holds `PORT`, or a previous instance is still running.

**401 on `/mcp` or the dashboard** — the token you are using is stale. `wing-mcp-server
--print-token` (with the same `--config`) prints the live one.

**The console never connects** — check `WING_HOST` in the dashboard rather than in your environment
(it only seeds the first boot), and confirm the desk answers on `WING_OSC_PORT`. A log line
`ignoring UDP from <address>: not the console (<host>)` means replies are arriving from another
address than the configured host (a console with two network ports, a NAT in between): OSC traffic
is only accepted from the console itself, so set `WING_HOST` to the address it answers from.

**Meters stay flat but control works** — meter frames arrive as UDP on `WING_METER_UDP_PORT`
(14135). A host firewall blocking inbound UDP on that port is the usual cause.

**No consoles found by discovery** — discovery is a UDP broadcast to `255.255.255.255:2222`. It
does not cross subnets or VPNs, and many Wi-Fi networks drop it. Set the IP by hand instead.
