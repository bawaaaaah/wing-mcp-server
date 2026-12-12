# Two-console sync

Keeps a second WING (console **B**) in step with the one this server talks to (console **A**, the
top-level `host`), strip by strip and section by section. Typical use: a FOH console and a monitor
console that must share the same EQ, gate and dynamics on the input channels.

Off by default. Everything lives under `plugins.wing.sync` (see [configuration.md](configuration.md)),
edited from the dashboard's Sync tab or the `wing_sync_*` tools.

## Concept

- **Master / slave.** `master` ("A" or "B") is the console whose settings win. The other is the slave.
- **Direction**, relative to the master:
  - `toSlave`: master -> slave (default). Changes on the slave are not sent back.
  - `toMaster`: slave -> master.
  - `both`: either way, live.
  - `off` (per strip only): the strip is listed but does not sync.
- **Scopes**: which sections of a strip follow. `eq`, `dyn`, `gate`, `filters` by default. Others:
  `preamp`, `name`, `color`, `icon`, `inserts`, `fader`, `pan`, `mute`, `sends`, `mains`.
  `preamp` (gain, 48V, trim) is **off by default**: gain follows the physical source plugged into each
  console, so copying it is rarely what you want. Input patching (`source`) is never synced.
- **Global vs per-strip.** The global `direction` and `scopes` apply to every strip that syncs.
  `syncAll: true` makes every channel (1-40) and aux (1-8) sync, same index on both consoles. A
  **per-strip override** (`strips`) lists one strip (`kind` ch/aux/bus/main/mtx, `a` = index on A, optional
  `b` = index on B if it differs) with its own `direction` and `scopes` (or `inherit` for either).
  A listed strip syncs even without `syncAll`; `enabled: false` excludes it (also how to leave one
  strip out of `syncAll`). Only one strip of A may feed a given strip of B.

## Using it

1. Set `peerHost` (and `peerOscPort`, default 2223), `master`, `direction`, `scopes`, then `enabled`.
2. Check with `wing_sync_status` (`compare: true` lists the keys that differ per strip), or the
   dashboard.
3. Bring the consoles level once with `wing_sync_now`. Try `dryRun: true` first: it returns the
   key-by-key diff and writes nothing. A real run needs `confirm: true` while show mode is on.
   `edge: "A->B"` / `"B->A"` forces one way; `strips` limits it.
4. From then on, changes are carried live.

| Tool | Route | |
| --- | --- | --- |
| `wing_sync_status` | `GET /api/plugins/wing/sync` (`?compare=1`) | settings + status |
| `wing_sync_configure` | `PUT /api/plugins/wing/sync/config` (whole config) | global settings |
| `wing_sync_strip_set` | via `PUT .../sync/config` | per-strip override |
| `wing_sync_now` | `POST /api/plugins/wing/sync/now` | initial sync / diff |

Like the dashboard's other writes, the routes bypass show mode (see [bridge.md](bridge.md)); only a
real `POST .../sync/now` asks for `confirm: true` in the body when show mode is on.

## Loop guard

A console pushes every change, including the ones this server just wrote to it. In `both` mode that
echo would bounce back and forth forever. Each written value is remembered for a short window; a push
that matches it (within the console's own quantization) is recognised as ours and dropped. Changes to
one strip are also gathered for a few milliseconds and sent as one write, so dragging a knob does not
flood the other console.

## Limits

- In `both` mode the **last write wins**: two people touching the same control at once will end up
  with whichever value arrived last, on both consoles.
- Gain and preamp are not synced unless you add `preamp` to the scopes.
- Not yet tested on two real consoles, only against simulated ones.
- Put both consoles on the **same network** as the server, with a low-latency link.
- The sync connection to B is separate from A's: if B is unreachable, A keeps working and the status
  says so.
