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
  `enabled: false` to stop a strip instead. These rules apply when saving. A `sync` section saved
  before them that no longer passes does not stop the server from starting nor cost any other
  setting: at boot only that section is repaired and turned off (an empty scope list back to the
  defaults, a strip with an empty one disabled; dropped if even that fails), with a warning in the
  log and in the sync status's `lastError`. Nothing is written back until the next save.

## Using it

1. Set `peerHost` (and `peerOscPort`, default 2223), `master`, `direction`, `scopes`, then `enabled`.
2. Check with `wing_sync_status` (`compare: true` lists the keys that differ per strip), or the
   dashboard.
3. Bring the consoles level once with `wing_sync_now`. Try `dryRun: true` first: it returns the
   key-by-key diff and writes nothing. A real run needs `confirm: true` while show mode is on.
   `edge: "A->B"` / `"B->A"` forces one way; `strips` limits it to strips that sync (any other is
   reported `SKIPPED`, "not synced"). Values are compared almost exactly (strings as is, numbers
   within 0.01% (0.0001 absolute below 1), the console's "1k50" / "-oo" shorthand read as numbers), so a
   console storing 0.3 as 0.3001 is not reported as differing forever.
4. From then on, changes are carried live. While a strip is being initially synced, its live writes
   wait and are sent right after; a key moved by an operator after the initial sync read it is left
   out of the initial write and carried live instead.
5. `status.needsResync` turns true when the consoles may have drifted apart: either console came
   back after being unreachable (two heartbeats missed in a row; a single miss is ignored), a live
   write failed or was dropped (console not attached, strip paused by the loop breaker). Changes made
   meanwhile were not carried. `status.peer.needsResync` is the same for console B alone. Run
   `wing_sync_now` again: a complete, successful, real run clears it (strips reported `SKIPPED` do not
   count against it), and so does a status compare (`compare: true`) that finds no difference.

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

- sync turned on, or, while on, `master`, the global `direction` or the peer console (`peerHost` /
  `peerOscPort`: reason `peer changed (old -> new)`) changed;
- a strip that starts syncing (or now feeds another strip of B), or gains a direction;
- a syncing strip gaining any scope (processing and cosmetic ones too: the next move rewrites that
  section of the other console).

Narrowing (removing strips or scopes, turning sync off) needs none. The route
answers `403 { error, reasons: string[] }` without it; `confirm` is sent in the config body itself
(`{ ...syncConfig, confirm: true }`) and is never stored. A real `POST .../sync/now` asks for
`confirm: true` too. Other dashboard writes bypass show mode (see [bridge.md](bridge.md)).

## Loop guard

A console pushes every change, including the ones this server just wrote to it. In `both` mode that
echo would bounce back and forth forever. Each written value is remembered while the write waits in
the console's queue, however long, and for a short window (800 ms) after the console acknowledged it;
the first push that matches it (within half a step of what the console stores: 0.06 dB or 0.5% for
most values, a fader step low on the fader, integers and text exactly) is recognised as ours and
dropped, and that remembered write (with any older one for the same key) is used up: an operator
setting the same value again a moment later is carried. A push matching no remembered write drops
the acknowledged ones whose echo never came (the console lost or merged it), so they cannot swallow a
later move. A write the console refused is forgotten, so the same value is tried again next time.
Before writing, a value the other console is known to hold already (from its own pushes or an
acknowledged write, never one still in flight) is skipped.

If a key still bounces between the consoles (more than 6 reversals within a second, e.g. two
consoles that store a value differently), sync of that strip pauses for 3 seconds, a sync error is
raised and `needsResync` is set.

Fader and mute changes also arrive on their `$` shadow (the value after DCAs and mute groups); sync
ignores shadows and copies only the strip's own setting, so two consoles with different DCA levels do
not chase each other.

Changes to one strip are gathered for a few milliseconds and sent as one write per section (a plugin
model, `mdl`, first), so dragging a knob does not flood the other console. Saving unrelated settings
does not drop changes waiting to be sent. Live sync writes are never added to the undo journal
(`wing_history` / `wing_undo`); an initial sync run by `wing_sync_now` is, as that tool's call.

## Limits

- In `both` mode, a control moved on one console is carried to the other. When the same control is
  moved on both consoles within the same instant (one debounce window, or while the write to the
  other is still on its way), the **master wins**: its value ends up on both consoles and the slave's
  move is dropped (counted in `counters.conflicts`). Moves a moment apart are carried in order. A
  move pushed by a console while sync's write of that control to it is not acknowledged yet was
  applied before that write, which overrode it: it is not carried either (also counted).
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
