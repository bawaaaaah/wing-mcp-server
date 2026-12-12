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
  strip out of `syncAll`). Only one strip of A may feed a given strip of B: a listed strip that syncs
  to B's strip *n* takes it away from `syncAll`'s own *n* -> *n* (a disabled entry does not).
- **Validation.** `peerHost` must not be console A's own `host` (compared trimmed, case-insensitively)
  while sync is on, and a scope list (global or per strip) may not be empty: use `direction: "off"` or
  `enabled: false` to stop a strip instead.

## Using it

1. Set `peerHost` (and `peerOscPort`, default 2223), `master`, `direction`, `scopes`, then `enabled`.
2. Check with `wing_sync_status` (`compare: true` lists the keys that differ per strip), or the
   dashboard.
3. Bring the consoles level once with `wing_sync_now`. Try `dryRun: true` first: it returns the
   key-by-key diff and writes nothing. A real run needs `confirm: true` while show mode is on.
   `edge: "A->B"` / `"B->A"` forces one way; `strips` limits it to strips that sync (any other is
   reported `SKIPPED`, "not synced"). Values are compared exactly (strings as is, numbers within float
   noise, the console's "1k50" / "-oo" shorthand read as numbers).
4. From then on, changes are carried live. While a strip is being initially synced, its live writes
   wait and are sent right after; a key moved by an operator after the initial sync read it is left
   out of the initial write and carried live instead.
5. If console B drops out and comes back, `status.peer.needsResync` turns true: changes made on either
   side meanwhile were not carried. Run `wing_sync_now` again (a complete, successful, real run clears
   it).

| Tool | Route | |
| --- | --- | --- |
| `wing_sync_status` | `GET /api/plugins/wing/sync` (`?compare=1`) | settings + status |
| `wing_sync_configure` | `PUT /api/plugins/wing/sync/config` (whole config) | global settings |
| `wing_sync_strip_set` | via `PUT .../sync/config` | per-strip override |
| `wing_sync_now` | `POST /api/plugins/wing/sync/now` | initial sync / diff |

### Show mode

A sync setting is not a console write by itself, but from the moment it is saved live changes follow.
While show mode is on, `wing_sync_configure`, `wing_sync_strip_set` and `PUT .../sync/config` need
`confirm: true` when the change makes **more** follow live:

- sync turned on, or `master` or the global `direction` changed;
- a strip that starts syncing (or now feeds another strip of B), or gains a direction;
- a strip gaining an audible scope: `fader`, `mute`, `sends`, `mains`, `pan`, `preamp`, `inserts`.

Narrowing (removing strips or scopes, turning sync off) and processing scopes need none. The route
answers `403 { error, reasons: string[] }` without it; `confirm` is sent in the config body itself
(`{ ...syncConfig, confirm: true }`) and is never stored. A real `POST .../sync/now` asks for
`confirm: true` too. Other dashboard writes bypass show mode (see [bridge.md](bridge.md)).

## Loop guard

A console pushes every change, including the ones this server just wrote to it. In `both` mode that
echo would bounce back and forth forever. Each written value is remembered for a short window
(800 ms); the first push that matches it (within the console's own quantization) is recognised as ours
and dropped, and that remembered write (with any older one for the same key) is used up: an operator
setting the same value again a moment later is carried. A write the console refused is forgotten, so
the same value is tried again next time. Before writing, a value the other console is known to hold
already (compared exactly) is skipped.

Fader and mute changes also arrive on their `$` shadow (the value after DCAs and mute groups); sync
ignores shadows and copies only the strip's own setting, so two consoles with different DCA levels do
not chase each other.

Changes to one strip are gathered for a few milliseconds and sent as one write per section (a plugin
model, `mdl`, first), so dragging a knob does not flood the other console. Saving unrelated settings
does not drop changes waiting to be sent. Live sync writes are never added to the undo journal
(`wing_history` / `wing_undo`); an initial sync run by `wing_sync_now` is, as that tool's call.

## Limits

- In `both` mode the **last write wins**: two people touching the same control at once will end up
  with whichever value arrived last, on both consoles.
- Gain and preamp are not synced unless you add `preamp` to the scopes.
- **Sidechain sources** (`gatesc.src`, `dynsc.src`, e.g. `CH.5`) name a channel of the same console.
  They follow only when the strip has the same index on both consoles (`b` = `a`); with `a != b` they
  are left out, live and in the initial sync.
- **Inserts**: the `inserts` scope copies a strip's insert settings, including which FX slot it uses.
  An FX slot is a console-wide resource whose model and parameters are not part of the strip: make
  sure both consoles carry the same FX in the same slots, or leave `inserts` out.
- Not yet tested on two real consoles, only against simulated ones.
- Put both consoles on the **same network** as the server, with a low-latency link.
- The sync connection to B is separate from A's: if B is unreachable, A keeps working and the status
  says so.
