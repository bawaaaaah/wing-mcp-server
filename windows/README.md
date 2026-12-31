# WING MCP tray app (Windows)

A small app in the notification area, next to the clock, that runs this checkout's server and keeps it
running: the Windows counterpart of the [macOS menu bar app](../macos/README.md). It opens no window.
Its menu (either mouse button) can:

- **Start / Stop** the server (`node dist/index.js` in the checkout, with its state in `data\`),
- **Restart** it (Start and Restart build first when there is no usable build: none yet, or one left by an
  earlier version after a `git pull`),
- **Rebuild & Restart**: runs `npm run build`. The running server keeps serving during the build
  and only restarts if the build succeeds. If it fails, a message shows the end of the output.
- **Open Dashboard** (`http://localhost:<port>`) and **Open Public URL** (`server.publicUrl` from
  `data\config.json`, only shown when it is set),
- **Show Logs**: opens `data\prod.log` with the program Windows uses for `.log` files. The server's
  output, the build output and the app's own `[tray]` lines all go there.
- **Start Server When App Opens** (on by default) and **Open at Login**.

The icon is green when the server runs, grey when it is stopped, blue with dots while something is under
way, and orange with an exclamation mark when it crashed or its health is not `HEALTHY`.

**Quitting the app stops the server**, and so does the end of the Windows session. If node exits on its
own, the app restarts it after 1, 2, 5, then 10 s. After 5 exits within a minute it gives up and shows
*Crashed*.

If something else already answers `/health` on the port (for example a server you started by hand),
the menu shows *Running (external)* and disables Start, Restart and Rebuild. The app never signals a
process it did not start.

To stop the server, the app first presses Ctrl+C in node's hidden console, so that the server closes its
connections. After 5 s without success it ends the whole process tree (`taskkill /T /F`).

## Build and install

The server needs [Node](https://nodejs.org/) 24 or later on your `PATH`, and its dependencies: run
`npm install` once in the checkout. The app itself needs [Go](https://go.dev/dl/) 1.24 or later to be
built, and nothing to run.

On Windows, in the checkout:

```powershell
powershell -ExecutionPolicy Bypass -File windows\build-exe.ps1 -Install
```

The script builds `windows\build\WingMCPTray.exe` with the checkout's path in it. With `-Install`, it also
copies it to `%LOCALAPPDATA%\WingMCP\WingMCPTray.exe`. If the app was already running, the script
relaunches it, and the new copy takes over the server that is already running (through
`data\menubar.pid`) instead of restarting it.

From Linux or macOS:

```bash
windows/build-exe.sh                       # or: --arch arm64, --repo 'C:/path/to/wing-mcp-server'
```

Copy the result to `windows\build\` in the checkout on the Windows machine: an `.exe` inside a checkout
finds it by itself. Kept elsewhere, it needs `--repo` or `repoPath` (see below).

The `.exe` is not signed. When it came from another machine, SmartScreen may stop it at first: choose
*More info*, then *Run anyway*.

The first time the server starts, Windows asks whether **Node.js** may be reached through the firewall.
Allow it on the kind of network the console is on, or tablets and other computers cannot open the
dashboard, and the discovery of the console may fail. If you missed the prompt, the setting is in Windows
Security › Firewall & network protection › Allow an app through firewall.

Windows hides new icons behind the **^** next to the clock. Drag it out of there to keep it in sight.

Turn on **Open at Login** to start the app (and so the server) with your session. It adds a value to
`HKCU\Software\Microsoft\Windows\CurrentVersion\Run`, for you only and for this copy of the `.exe`: turn
it on again if you move it. If you turn the app off in Task Manager › Startup apps, the menu shows it
off as well.

To remove the app, turn off **Open at Login**, quit, and delete the `.exe`.

## Settings

`%APPDATA%\wing-mcp-tray\settings.json`, or a `settings.json` next to the `.exe`, which then is the only
one read. Every key is optional. Quit and reopen the app after a change:

```json
{
  "repoPath": "C:/Users/you/wing-mcp-server",
  "nodePath": "C:/Program Files/nodejs/node.exe",
  "port": 8787
}
```

| Key | Without it |
| --- | --- |
| `repoPath` | The path given to the build, else the checkout the `.exe` is in |
| `nodePath` | `node` on `PATH`, else `%ProgramFiles%\nodejs\node.exe` |
| `port` | `8787` |
| `startServerOnLaunch` | `true`; the menu writes it |

In JSON a backslash is written twice (`C:\\Users`); `/` works too. The server itself is configured as
usual, through `data\config.json` and an optional `.env` in the checkout (see
[docs/configuration.md](../docs/configuration.md)).

## Working on it

`internal/tray` holds all the decisions (when to restart, what the menu shows) and calls no Windows API,
`internal/winos` what is asked of Windows, `internal/icon` draws the icons. The tests run on Linux and
macOS, from this folder:

```bash
go vet ./... && GOOS=windows go vet ./... && go test ./...
```

They are not part of `npm test` nor of the CI.

## Verified / not verified

Written on Linux, without a Windows machine.

**Verified**

- The amd64 and arm64 `.exe` compile, as programs without a console. `go vet` passes for Linux and Windows.
- On Linux, by the tests: restarts and giving up, health, build, settings, pid file, menu contents.
- Under Wine 9 (amd64), by hand, with a stand-in for node: the icon and the menu, Start, Stop, Restart,
  Rebuild & Restart (success and failure), a crash, Ctrl+C and the 5 s before `taskkill`, the takeover of
  a running server, *Running (external)*, the single instance, the registry value of Open at Login, Quit
  and the end of the session.
- Under Wine 9 with the Windows build of Node 24: this server starts, answers `/health`, restarts and stops.
- `build-exe.ps1`, with PowerShell 7 on Linux, when the app is not running.

**Not verified**

- Anything on a real Windows: the look of the icon and menu (dark taskbar, scaled screens), the start at
  login itself, Task Manager's switch, SmartScreen, antivirus programs, the firewall prompt.
- `npm run build` run by the app on Windows (under Wine, `npm.cmd` was a stand-in too).
- Opening the dashboard and the public URL. The log opens, but Wine's Notepad refuses a file the server is
  writing to ("Sharing violation"); the one of Windows is expected to take it.
- Ctrl+C sent to a server that was *taken over*: under Wine it did not arrive, and the server was killed
  after the 5 s. Windows documents that it should.
- `build-exe.ps1` in Windows PowerShell 5.1, and its replacing of an app that runs.
- The arm64 `.exe` was never run.
