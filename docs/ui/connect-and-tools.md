# Overview, Connect and Tools

## Overview

The first page: server version and uptime, the health of the console connection, the current scene with
Prev / Next, the USB player (Play/Pause, Stop) and a link to the recorder, then the two access cards: **Passkeys** (sign in with Touch ID,
Face ID, Windows Hello or a security key) and **OAuth clients** (the remote assistants, such as claude.ai,
that connected through the OAuth flow, each revocable on its own).

## Connect

Setup for an MCP client, with your endpoint filled in, and your token too when you signed in with it: Claude Code, Claude Desktop,
claude.ai, Local (stdio), Witsy, Hermes, MCP Inspector and raw HTTP.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../screenshots/connect-dark.png">
  <img alt="The Connect page: endpoint URL, masked access token and the Claude Code command to paste" src="../screenshots/connect-light.png">
</picture>

The token stays masked until you press **Reveal**; **Copy** copies the real value.

## Tools

All 140 tools are sent to a client on each connection, which costs tens of thousands of tokens (the page shows the live estimate for what is enabled). **Tools** turns whole families or single tools
off, or applies a profile (*Everything*, *Core mixing*, *Nothing*, *Read-only*), and connected clients are
told at once.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../screenshots/tools-dark.png">
  <img alt="The Tools page: 140 tools enabled, profile buttons and the families of tools with sizes" src="../screenshots/tools-light.png">
</picture>
