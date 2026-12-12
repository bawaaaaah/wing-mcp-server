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
  `enabled: false` to stop a strip instead. These rules apply when saving. Turning sync off always
  works: a body with `enabled: false` that fails validation turns the current settings off, the
  rest of them unchanged.
- **Settings saved before stricter rules.** A stored `sync` section that no longer passes does not
  stop the server from starting nor cost any other setting. At boot it is repaired, in memory, and
  turned off: each global field that parses is kept (unknown scopes left out, an empty list back to
  the defaults), each strip that parses is kept, one that does not is disabled (`enabled: false`,
  so it still keeps its strip out of `syncAll`) or, when even that fails (index out of range,
  listed twice), dropped alone. The reason is shown in the sync status's `configIssue`, which stays
  (counter resets and later errors do not clear it) until the sync settings are saved again, and in
  the log. The section as stored is kept: every save that leaves sync untouched (any other setting,
  from the dashboard or a tool, or a plugin config body without `sync`) writes it back as it was,
  so an unrelated save never makes the repair permanent. Saving sync settings (Sync tab,
  `PUT .../sync/config`, `wing_sync_configure`, `wing_sync_strip_set`) replaces it and clears
  `configIssue`, even when the repaired settings are saved exactly as shown, and so does turning
  sync off with the panic switch. Through the generic plugin config route, a `sync` section that
  differs from the repaired one replaces it too.
- **Other fields invalid too.** If other stored fields fail as well, the server no longer falls back
  to the environment defaults wholesale (and no longer writes them over the stored file): each
  field that still parses is kept, each refused one reset to its default, a loud error logged
  (`PERSISTED CONFIG PARTLY INVALID`), and nothing written until the next save, which stores what
  was kept. Losing a couple of fields beats losing a whole rig's settings.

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
   out of the initial write and carried live instead. Settings saved while an initial sync runs apply
   to it: each strip is resolved when its turn comes (one no longer synced is `SKIPPED`), and a strip
   whose mapping or direction changed mid-way stops with an `ERROR`.
5. `status.needsResync` turns true when the consoles may have drifted apart: sync was just turned on
   or pointed at another peer (nothing says they match yet), console A was replaced (its `host`
   changed, or another endpoint took its place) while sync is on, either console came back after being
   unreachable (two heartbeats missed in a row; a single miss only makes sync forget what that
   console was thought to hold), a live write failed, timed out or was dropped (console not attached,
   key paused by the loop breaker), or a move was dropped as a conflict. `status.peer.needsResync` is
   the same for console B. It is cleared only by a check that verified something: a complete, real
   `wing_sync_now` over every synced strip in which at least one strip is `OK` and every strip is
   `OK` (a forced `edge` that leaves strips `SKIPPED` does not clear it), or a status compare
   (`compare: true`) of at least one strip finding no difference. A check during which the settings
   changed, or a new reason to resync came up, does not clear it.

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

### The generic plugin config route

`PUT /api/plugins/wing/config` saves the whole plugin config. For sync:

- a body **without** `sync` keeps the current sync settings (and an invalid stored section as it
  was): a client that does not know about sync cannot delete them;
- while show mode is on (before or after the save), a `sync` section that would need `confirm` on
  the sync route (above) is refused with `400` and a message pointing to `PUT .../sync/config`:
  this route has no `confirm`. Narrowing still works here;
- changing console A's `host` while sync is on is a show-mode reason too (`console A host changed`):
  refused here in show mode; turn sync off (or show mode off) first. Outside show mode the change
  is applied and `needsResync` set on both sides.

## Loop guard

A console pushes every change, including the ones this server just wrote to it. In `both` mode that
echo would bounce back and forth forever. Each written value is remembered while the write waits in
the console's queue and for a short window (800 ms) after the console acknowledged it. A sync write
or dump is waited for at most 13 s (`SYNC_IN_FLIGHT_MAX_MS`: the OSC client's worst case of 10 s in
its queue plus 1 s of timeout, and 2 s of slack); one still unanswered then is given up on and
treated like a write that timed out (below), so a console that never answers cannot block a strip's
lane, or an initial sync waiting for that lane, for longer. Turning sync off frees every lane at
once; a write still out then settles into nothing.

The first push that matches a remembered write (exactly, or within strictly less than half a step
of what the console stores: under 0.02 dB near 0 dB on a fader or send level, 0.07 dB around -45,
0.21 dB below -60; 0.06 dB or 0.5% for other numbers; integers and text exactly) is recognised as
ours and dropped, and that remembered write (with any older one for the same key) is used up, the
newer ones left with 150 ms: an operator setting the same value again a moment later is carried. A
push matching no remembered write drops the acknowledged ones whose echo never came, so they cannot
swallow a later move.

**Consoles that store a value differently.** Two consoles may not keep a value on the same grid
(one stores -5 dB as -5.0, the other as -4.975). The push answering our write then matches it only
roughly. A push that matches no write but arrives while our write of that key is on its way, or at
most 500 ms after the console acknowledged it, with a value near it (within 4 fader steps, or
max(0.5, 2%) for other numbers; never for integers or text), is taken as **how that console stored
our write**: it becomes what the console is known to hold, is never carried back, and never wins a
conflict. An ordinary move therefore costs one write, no conflict and no `needsResync`, and an
operator dragging a fader on the slave is not pulled back by the master's rounding. The status
compare still lists such a key as differing (the values are not equal): that is how to tell that
two consoles round differently (see the hardware test below). Counted in `counters.echoesIgnored`.

Whether a WING echoes a write back to the client that sent it, and whether before or after the
acknowledgement, has not been verified on hardware, so the guard is built to be right either way. A
push matching only an older write that a newer acknowledged write of the same key superseded is
either that write's late echo or the operator going back to that value: it is held for 150 ms, and
carried unless the newer write's echo (or the console's own take on it) follows.

A write the console refused (an error acknowledgement), or one the OSC client refused before
sending it (queue full, or waited past 10 s in its queue), is forgotten: it changed nothing, the same
value is tried again next time. A write that **threw** otherwise (timeout, socket error, the 13 s
limit) may have been applied all the same: its value stays recognised as an echo for 3 s, or until
the console pushes a move of that key that is not it (the console has moved on), the console's
value for that key is no longer assumed, and `needsResync` is set. Before writing, a value the other
console is known to hold already (from its own pushes or an acknowledged write, never one in flight
or one that threw) is skipped. A scene recall on either console, or a first missed heartbeat,
forgets what that console was thought to hold.

Changes to one strip are gathered for a few milliseconds and sent as one write per section (a plugin
model, `mdl`, first). Each strip of each console has one lane: its next write leaves only once the
previous one is answered, changes arriving meanwhile merging into it (latest value per key). A slow
console therefore never receives an older value after a newer one, and holds at most one sync
request per strip (a scene recall of 48 strips cannot overflow the client's 100-request queue).
When a write spans several sections, every key of it counts as on its way from the start, not only
the section being sent, and each section is checked against the conflict rule again right before
it goes: a move of a later section's key on either console during the write is settled for the
master like any other conflict, never swapped. Saving unrelated settings does not drop changes
waiting to be sent. Live sync writes are never added to the undo journal (`wing_history` /
`wing_undo`); an initial sync run by `wing_sync_now` is, as that tool's call. Sync errors are
counted one by one (`counters.errors`) but published at most once a second: the first at once, the
rest of a burst as one event (the latest, with `repeated`).

### Loop breaker

Near reactions (above) never start a loop. If a key still bounces between the consoles (a console
answering our write within 100 ms with a value far from it, e.g. an enum or a level stored very
differently), sync of **that key** (not the strip) pauses for 3 seconds, a sync error is raised,
`needsResync` is set and the key is listed in `status.pausedKeys`. A bounce is counted when a write
reverses the previous one's direction and the push causing it came within 100 ms of the console
acknowledging our write (or within 500 ms with a near value): the console reacting to our write, not
a person. More than 6 such reversals in a row within 8 seconds trip it, so slow loops (150-200 ms a
hop) are caught, while two people riding the same fader on both consoles are not (their moves are
not immediate reactions to each sync write; a move that is not starts the count again).

While a key is paused, nothing of it is synced either way: a move made on the slave during those
3 s is dropped (`counters.dropped`), and when the pause ends the master's current value of the key
is written to the slave once (if the settings still carry that key in that direction; a key whose
scope was removed meanwhile is left alone), overwriting it. The key is then remembered for as long
as sync stays on: a console's reaction within 100 ms to our write of it is accepted as how it
stored the value whatever that value, so the catch-up write, and the next single move, do not
start the loop (or trip the breaker) again.

Fader and mute changes also arrive on their `$` shadow (the value after DCAs and mute groups); sync
ignores shadows and copies only the strip's own setting, so two consoles with different DCA levels do
not chase each other.

### Status fields

`GET /api/plugins/wing/sync` / `wing_sync_status` return, besides the settings and counters:
`needsResync` and `peer.needsResync` (above), `configIssue` (string or null, sticky, see
Validation), `pausedKeys` (`[{ strip: "ch 1", key: "eq.1g", until: ISO time }]`), `lastError`
(`{ at, message, edge?, strip?, repeated? }`, cleared by a counter reset). A strip is always named
the same way, by its kind and index on console A, `"ch 1"`, whichever console a write went to (in
`lastError.strip`, `pausedKeys[].strip` and the loop breaker's message); the message itself names
the address written (`/ch/5: VALUE ERROR` for console B's ch 5).

## Limits

- In `both` mode, a control moved on one console is carried to the other. When the same control is
  moved on both consoles within the same instant (one debounce window, or while the write to the
  other is still on its way), the **master wins**: its value ends up on both consoles and the slave's
  move is dropped (counted in `counters.conflicts`, and `needsResync` set). Moves a moment apart are
  carried in order. A move pushed by a console while sync's write of that control to it is not
  acknowledged yet was applied before that write, which overrode it: it is not carried either (also
  counted, `needsResync` set), unless its value is near the one written, which is then taken as the
  console's own storage of it (no conflict, no resync). A move that sync itself overwrote on its own
  console before it could be carried (an initial sync run right after it, forced `edge` or not) is
  dropped, whoever the master is.
- **Near reactions** are a heuristic: on a console that does not echo writes to the sender, an
  operator's nudge of a few steps on a control within 500 ms after a sync write of it landed there
  is taken as the console's own storage of that write and not carried (the consoles then differ by
  that nudge until the next move; a compare shows it). On a console that echoes, the echo uses that
  slot up and the nudge is carried.
- After a write that timed out, an operator setting the very value of that write on the target
  console within 3 s, before any other move of that control there, is taken for its late echo and
  not carried (`needsResync` is set anyway). Without an echo from the console, an operator going
  back to the value of a superseded write within 800 ms is carried 150 ms late.
- The loop breaker's reaction window is a heuristic: a console reacting to our write later than
  500 ms, or more than a few steps off and later than 100 ms, is not recognised as looping (such a
  slow, far loop would go on: stop it by turning sync off); two people alternating on one control
  (a mute toggled on each console), each within 100 ms of the other's move landing, six times in a
  row, would be taken for a loop and the key paused 3 s.
- Gain and preamp are not synced unless you add `preamp` to the scopes.
- **Sidechain sources** (`gatesc.src`, `dynsc.src`, e.g. `CH.5`) name a channel of the same console.
  They follow only when the strip has the same index on both consoles (`b` = `a`); with `a != b` they
  are left out, live and in the initial sync.
- **Inserts**: the `inserts` scope copies a strip's insert settings, including which FX slot it uses.
  An FX slot is a console-wide resource whose model and parameters are not part of the strip: make
  sure both consoles carry the same FX in the same slots, or leave `inserts` out.
- Not yet tested on two real consoles, only against simulated ones: run the hardware test below
  before trusting it in front of an audience.
- Put both consoles on the **same network** as the server, with a low-latency link.
- The sync connection to B is separate from A's: if B is unreachable, A keeps working and the status
  says so.

## Recommended safe configuration for a show

`direction: "toSlave"`, `master` = the console the operator mixes on, processing scopes only (`eq`,
`dyn`, `gate`, `filters`: the defaults), the strips you need listed one by one rather than
`syncAll`, and show mode on. Bidirectional sync (`direction: "both"`) and the `fader` and `mute`
scopes are rehearsal-grade until step 9 of the hardware test below has passed on your own two
consoles.

## First hardware test (no audience)

1. Snapshot both consoles (save a scene on each). Turn show mode ON. Configure sync: `direction:
   "toSlave"`, `master` = the console you mix on, `scopes: ["eq"]`, one strip (`ch 1`), no `syncAll`.
2. Compare (`wing_sync_status` with `compare: true`, or the Sync tab) and run `wing_sync_now` with
   `dryRun: true`; then the real sync, then compare again: 0 differing keys, `needsResync` false.
3. Move one EQ gain on the master: the slave follows in under 100 ms, `counters.conflicts` stays 0.
   Watch whether `counters.echoesIgnored` rises: that tells whether a WING echoes a write back to the
   client that sent it.
4. Sweep EQ gain, frequency and Q slowly across their range, then compare: any differing key, or
   any conflict, means the two consoles round values differently. Stop and report it.
5. Move the same EQ on the slave: the master must not change.
6. Recall a scene on the master that changes ch 1's EQ: the slave follows fully (compare). Recall a
   scene on the slave: the master is left untouched.
7. Unplug the slave's network for 20 s while moving the master: the peer goes to `error` after about
   14 s, the master stays responsive; after replugging, `needsResync` is true, a real sync clears
   it, and nothing was written to the master.
8. Panic: turn Live sync OFF in the middle of a move: writes stop at once (the `writes` counter
   freezes).
9. Rehearsal only: `direction: "both"`, `scopes: ["eq", "fader", "mute"]` on ch 1. Drag the fader on
   each console, toggle the mute on each, then have two people move the same fader at once. Pass:
   no `pausedKeys`, no "bounced" error, no jumping fader, identical final values. Any pause or jump:
   stay on `toSlave`.
10. A 30-minute soundcheck on `toSlave` with the strips you intend to sync: `counters.errors` 0, and a
    clean compare at the end.
