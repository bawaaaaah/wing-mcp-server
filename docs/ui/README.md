# Dashboard guide

The dashboard is served by the same process as the MCP endpoint (`http://<server>:8787/`, see the
[README](../../README.md#install)). It drives the same functions as the 140 MCP tools, by hand, and
follows the console live: a fader moved on the desk or by an assistant moves on screen.

It switches between a light and a dark theme with your system setting, and every picture in this guide
does the same on GitHub. The screens below are the simulated console of `npm run fake-wing`; see
[screenshots.md](../screenshots.md) to retake them.

## The pages

The top bar has four pages; **Wing** holds ten tabs.

| Page / tab | What it is for | Guide |
| --- | --- | --- |
| **Overview** | Server version and uptime, console health, current scene, USB player and recorder, passkeys and OAuth clients | [connect-and-tools.md](connect-and-tools.md#overview) |
| **Wing › Mixer** | Faders, mute, solo, pan, sends, DCAs, mute groups, EQ/gate/dynamics, FX, fades, I/O, monitoring | [mixer.md](mixer.md) |
| **Wing › Identity** | Name, colour and icon of a strip or of its source; linking them | [identity.md](identity.md) |
| **Wing › Meters** | Live RTA and level bars | [meters.md](meters.md) |
| **Wing › Auto EQ** | Pink-noise system EQ with a measurement mic | [meters.md](meters.md#auto-eq) |
| **Wing › Scenes / Media / Presets** | Recall scenes, drive the USB player and recorder, save parts of the console | [scenes-media-presets.md](scenes-media-presets.md) |
| **Wing › Bridge** | Let tablets and OSC apps connect through the server, with strips they cannot change | [bridge.md](bridge.md) |
| **Wing › Patch** | Stage-box map and the printable patch sheet (PDF) | [patch.md](patch.md) |
| **Wing › Config** | Console address (with Discover), the OSC, discovery and meter ports, show mode, OSC mirror; the same settings as [configuration.md](../configuration.md) | — |
| **Tools** | Which of the 140 MCP tools are offered to clients | [connect-and-tools.md](connect-and-tools.md#tools) |
| **Connect** | Ready-to-paste setup for each MCP client | [connect-and-tools.md](connect-and-tools.md#connect) |

## Words used here

- **RTA**: real-time analyser, the live spectrum. **DCA**: a fader that controls a group of strips.
- **AES50, StageConnect**: the digital links from the console to stage boxes. **Stage box**: a unit with
  mic preamps (a DL32, say) that sits on stage and is cabled to the console over one of them.
- **Tap point**: where in a strip a send or the RTA takes its signal (pre or post fader, and so on).
- **Strip**: a channel, aux, bus, main, matrix or DCA.

## Signing in

The dashboard asks for the access token (`wing-mcp-server --print-token`) or a passkey. A link of the
form `http://<server>:8787/#token=<token>` signs in directly; the token is read from the fragment, which
is never sent to a server.

## Offline console

When the console cannot be reached, a banner says so; the pages come back on their own once it answers again.
