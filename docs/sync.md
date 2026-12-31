# Two-console sync

Keeps a second WING (console **B**) in step with the one this server talks to (console **A**, the
top-level `host`), strip by strip and section by section. Typical use: a FOH console and a monitor
console that must share the same EQ, gate and dynamics on the input channels.

Off by default. Everything lives under `plugins.wing.sync` (see [configuration.md](configuration.md)),
edited from the dashboard's Sync tab or the `wing_sync_*` tools.

Not yet tried on two real consoles. [bench-test.md](bench-test.md) is the printable checklist for the first
hardware test (this page's "First hardware test" and the bridge's bench plan, in one safe order).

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
- **Validation.** `peerHost:peerOscPort` must not be console A's own `host:oscPort` while sync is on (hosts compared trimmed,
  case-insensitively, ignoring a trailing dot, with every address of this machine — `localhost` (and
  `localhost6`, `ip6-localhost`, `ip6-loopback`, any `*.localhost`), any address of 127/8 such as
  `127.0.0.2`, `::1`, `0.0.0.0`, `::` and their `::ffff:a.b.c.d` spellings, this machine's own interface
  addresses (its LAN address) and host name as the OS gives it (`wing.studio.lan`, not `wing`) — as one machine (no name is resolved: one that only
  resolves to this machine through DNS or `/etc/hosts` is not recognised), so two simulators on this machine need different ports: two sockets on
  `127.0.0.1:p` and `127.0.0.2:p` can coexist on Linux, but a simulator or relay bound to every
  interface answers on both, so the same port is refused. macOS has only `127.0.0.1` until aliased:
  `sudo ifconfig lo0 alias 127.0.0.2`). With the bridge on, a console B on this machine may not use a
  port the bridge listens on: `peerOscPort` (UDP) against `bridgeOscPort`, and against `bridgeNativePort`
  where the WING? responder listens on UDP (`bridgeNative` and `bridgeDiscovery`); B's native port
  `meterTcpPort` (TCP) against `bridgeNativePort` only while the native bridge routes devices to B. A scope list (global or per strip) may not be empty: use `direction: "off"` or
  `enabled: false` to stop a strip instead. These rules apply when saving, while sync is off too (an
  invalid edit is refused, never answered as saved). Turning sync off always works and is never
  validated: `{ "enabled": false }` alone, or `wing_sync_configure` with `enabled: false`, turns
  the saved settings off, the rest of them unchanged (see `PUT .../sync/config` below).
- **Settings saved before stricter rules.** A stored `sync` section that no longer passes does not
  stop the server from starting nor cost any other setting. At boot it is repaired, in memory, and
  turned off: each global field that parses is kept (unknown scopes left out, an empty list back to
  the defaults), each strip that parses is kept, one that does not is disabled (`enabled: false`,
  so it still keeps its strip out of `syncAll`) or, when even that fails (index out of range,
  listed twice), dropped alone. If the repaired section still clashes with the rest (console B is
  console A itself while the bridge routes devices to B), `peerHost` is cleared too: devices routed
  to B are then refused (fail closed) and the reason says so. The reason is shown in the sync status's `configIssue`, which stays
  (counter resets and later errors do not clear it) until the sync settings are saved again, and in
  the log. The section as stored is kept, turned off (`enabled: false`, every other field as
  stored): every save that leaves sync untouched (any other setting, from the dashboard or a tool,
  or a plugin config body without `sync`) writes it back that way, so an unrelated save never makes
  the repair permanent, and a save that makes it valid again (console A's host changed) cannot have
  sync come back on at the next restart toward a console nobody confirmed. Saving sync settings (Sync tab,
  `PUT .../sync/config`, `wing_sync_configure`, `wing_sync_strip_set`) replaces it and clears
  `configIssue`, even when the repaired settings are saved exactly as shown, and so does turning
  sync off with the panic switch. Through the generic plugin config route, a `sync` section that
  differs from the repaired one replaces it too.
- **Other fields invalid too.** If other stored fields fail as well, the server no longer falls back
  to the environment defaults wholesale (and no longer writes them over the stored file): each
  field that still parses is kept, each refused one reset to its default, a loud error logged
  (`PERSISTED CONFIG PARTLY INVALID`), and nothing written until the next save, which stores what
  was kept. Losing a couple of fields beats losing a whole rig's settings. A refused console `host`
  goes back to `""` (not configured), never to `WING_HOST` (stored settings with no `host` at all
  take `WING_HOST`, as any missing field takes its default; a field refused only against a default
  that another stored field replaces is kept), and sync is turned off (shown in
  `configIssue`: "sync was turned off; turn it back on from the Sync tab once the host is set"). The
  off is durable: the section is written back with `enabled: false` by the next save, so setting a
  host does not turn sync back on, at once or at the next restart; it must not start syncing with a
  console nobody chose.

## Using it

1. Set `peerHost` (and `peerOscPort`, default 2223), `master`, `direction`, `scopes`, then `enabled`.
2. Check with `wing_sync_status` (`compare: true` lists the keys that differ per strip), or the
   dashboard.
3. Bring the consoles level once with `wing_sync_now`. Try `dryRun: true` first: it returns the
   key-by-key diff and writes nothing. A real run needs `confirm: true` while show mode is on.
   `edge: "A->B"` / `"B->A"` forces one way; `strips` limits it to strips that sync (any other is
   reported `SKIPPED`, "not synced"; so is one that only syncs the other way). A write the console refuses
   leaves its answer as the strip's `status` (`VALUE ERROR`, `NODE NOT FOUND`...) and the keys of that write in
   `refused`: the console stops at the one it refuses, so those before it may be written all the same. Values are compared almost exactly (strings as is, numbers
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
   key paused by the loop breaker), the loop breaker paused a key, or a move was dropped as a conflict. `status.peer.needsResync` is
   the same for console B. It is cleared only by a check that verified something: a complete, real
   `wing_sync_now` over every synced strip in which at least one strip is `OK` and every strip is
   `OK` (a forced `edge` that leaves strips `SKIPPED` does not clear it), or a status compare
   (`compare: true`) of at least one strip finding no difference. A check during which the settings
   changed, or a new reason to resync came up, does not clear it. Stopping sync and starting it
   again with the same settings (the plugin restarting) sets it too, on both sides.
   `status.resyncReason` says why it is set (null when it is not): the most severe reason since it
   was last cleared, the most recent among equals. From most to least severe:

   | `resyncReason` | meaning |
   |---|---|
   | `"console-replaced"` | another console (or a new connection to it) took one side's place: console A's `host` changed, or console B was re-attached |
   | `"peer-outage"` | a console came back after being unreachable (heartbeats, peer error), or was not attached when a write to it was due |
   | `"not-compared"` | sync was just turned on, pointed at another peer, or restarted: nothing compared yet |
   | `"write-failed"` | a sync write threw, timed out, was refused, or never got an answer |
   | `"paused-key"` | the loop breaker paused a key (moves of it are dropped while paused) |
   | `"conflict"` | a move was dropped: both consoles moved a key at once, or sync overwrote it first |

| Tool | Route | |
| --- | --- | --- |
| `wing_sync_status` | `GET /api/plugins/wing/sync` (`?compare=1`) | settings + status |
| `wing_sync_configure` | `PUT /api/plugins/wing/sync/config` (whole config) | global settings |
| `wing_sync_strip_set` | via `PUT .../sync/config` | per-strip override |
| `wing_sync_now` | `POST /api/plugins/wing/sync/now` | initial sync / diff |

Route statuses (the same rules as every route, see [configuration.md](configuration.md#http-status-codes)):
`GET .../sync` answers `{ config, status }` (`502` if it cannot be read). `400` for a body that does
not fit (not a JSON object, a setting missing); `422` for a value refused (an invalid setting, console
B being console A, the whole settings turning sync off with other changes); `403` when show mode needs
`confirm: true` (see below; `PUT .../sync/config` adds `reasons: string[]`); `500` for any other
failure of `PUT .../sync/config`, `502` for any other failure of `POST .../sync/now` (the console); an
unexpected error is `500` with a generic message.

The tools and the route do not take the same shape:

- **`PUT .../sync/config` replaces the whole sync settings.** The body is a JSON object
  (`Content-Type: application/json`; without it, or with an array or any other non-object body,
  the answer is `400`) and must name every setting: `peerHost`, `peerOscPort`, `master`,
  `direction`, `scopes`, `syncAll` and `strips`, and `enabled` unless sync is to stay as it is. A
  body missing any of the others is refused with `400` naming the missing fields, so a partial body
  can never silently reset the saved ones (for example master B, `both` and custom scopes) to the
  defaults. Without `enabled` (what the Sync tab's Save sends), sync stays on or off as it is when
  the body arrives. The exception is the OFF: `{ "enabled": false }` alone (`confirm` aside) turns
  off the settings in force when it applies, as they are, the peer, the scopes and the strips kept,
  an ON saved after it was sent included (the answer is the settings saved, off). The whole
  settings with `"enabled": false` while sync is on are the same OFF when that is all they change;
  when they change anything else they are refused with `422`, nothing saved, sync left on (see
  [Show mode](#show-mode) for why): send `{ "enabled": false }` alone to turn sync off, and the
  settings without `enabled` to change them. With `confirm: true` (what an older Sync tab's OFF
  button sends: the whole settings it last read, turned off), `"enabled": false` is the OFF while
  sync is on, whole settings or not (the others may then be left out): nothing else is saved, and
  the answer adds `ignored` (the settings the body changed that were not saved) and a `note` saying
  so, as `wing_sync_configure` does. While sync is off, `"enabled": false` is as it was and the
  body an edit like any other; with `confirm: true`, though, settings left out make it the OFF
  (which then changes nothing), and an ON sent before it that lands first makes it the OFF, over
  that ON. `confirm: true` goes in the same body (it is never stored). `peerOscPort` must be an
  integer from 1 to 65535.
- **`wing_sync_configure` merges.** Only the fields given change; the strips are kept. Calling it
  with no setting at all is an error (`Nothing to change: pass at least one of ...`), not a silent
  no-op. `enabled: false` is the OFF whatever the state when it is sent, like
  `{ "enabled": false }` above: the other fields of that call are not saved (the answer names
  them; leave `enabled` out to change settings while sync stays off). `enabled: true` sent while
  sync is on is as it was: when an OFF made before it lands first, sync stays off and the answer
  says `enabled: true` was not applied (call again to turn sync on).
- **`wing_sync_strip_set` merges too.** A field left out keeps its value; `b: null` goes back to
  the same index as `a` and `enabled: null` clears the flag (the strip is synced again). Both are
  `null`-able in the tool's JSON schema (`anyOf` integer/null, `type: ["boolean", "null"]`):
  nothing else in this server needs a "clear" value, so there is no other convention to follow, and
  a plain optional field could not tell "leave as is" from "clear".
- **Saves made at the same time** (two clients, a tool and the Sync tab) are applied one after the
  other, each over the settings the one before left, not over the ones it was made from:
  `PUT .../sync/config` and `wing_sync_configure` change the fields that differ from the settings
  in force when they arrived (a field sent as it was, or `enabled` left out, changes nothing, so a
  copy made before an OFF does not turn sync back on). The strips are one field: a body that
  changes them replaces the whole list, so a strip saved meanwhile (by `wing_sync_strip_set`,
  another tab) is dropped; to keep it, send a list read after it was saved. `wing_sync_strip_set`
  changes its one strip (a strip another call saved meanwhile is kept), and turning sync off turns
  off whatever is in force then (an ON saved after the OFF was sent included). Which copy a body
  was built from is not known, though: one built before an OFF and arriving after it lands (the
  whole settings with `"enabled": true`, or a plugin config with sync on, see below) turns sync
  back on outside show mode (in show mode, only with `confirm: true`, which only this route takes).
  A revision check (an ETag sent back with `If-Match`) is the real fix; it is not done.

### Show mode

A sync setting is not a console write by itself, but from the moment it is saved live changes follow.
While show mode is on, `wing_sync_configure`, `wing_sync_strip_set` and `PUT .../sync/config` need
`confirm: true` when the change makes **more** follow live:

- sync turned on, or, while on, `master`, the global `direction` or the peer console (`peerHost` /
  `peerOscPort`: reason `peer changed (old -> new)`) changed (while the bridge routes devices to it, the refusal
  counts those it cuts off, `devices`: send it as `confirmedDevices`, so that more by then are asked about);
- a strip that starts syncing (or now feeds another strip of B), or gains a direction;
- a syncing strip gaining any scope (processing and cosmetic ones too: the next move rewrites that
  section of the other console).

Narrowing (removing strips or scopes, turning sync off) needs none. The route
answers `403 { error, reasons: string[] }` without it; `confirm` is sent in the config body itself
(`{ ...syncConfig, confirm: true }`) and is never stored. `dryRun: true` in that body (a boolean: any
other value, a misspelled key (`dry_run`, `isDryRun`, `x-dry-run`, full-width letters...) or one named beside the body (`?dryRun=` in the query, an `X-Dry-Run` header) is a `400`, nothing saved;
not seen: a key in look-alike letters of another alphabet, and of a key given twice in the JSON the last one alone counts) saves nothing and turns nothing off. The change is read as sent
without `confirm`, one beside it or not: what a save would refuse then is refused alike (the whole settings
turning sync off with other changes included, which `confirm: true` would make the OFF), and any other
answers the settings in force as `config`, with `asks: { showMode, reasons, devices?, moving?, told }`, what the `403` would list (the bridge's
reasons included), show mode on or off. The Sync tab asks this first of every Save, and of the ON, that it asks about, so
its one question says all it does, over the settings in force then; that yes is sent with `asks.told` as `confirmedAsks`, and a change that does
more by then is asked about again ([bridge.md](bridge.md)). A real `POST .../sync/now` asks for
`confirm: true` too, with the same `403` (`reasons`: what is rewritten, and where). Other dashboard writes bypass show mode (see [bridge.md](bridge.md)).

A change is checked against the settings in force when it arrives, then applied in turn with every
other save (another client, the Bridge tab, a tool): if one lands first, the change is checked again on
what is then in force. What it then makes more follow needs `confirm: true` as above. After
`confirm: true`, a save landing first that changed anything the checks read (console A's address, the
sync settings, console B, the bridge's routing, show mode) makes it answer `403` too, with every
reason it has now, even when they read as before (the same words can stand for another effect:
another console B, more devices routed to it): review it against the current settings, then send it
again. A save that changed nothing they read (the box map, the safes, a name) does not. The Sync tab
shows the reasons of show mode's `403` and asks: it never sends a change again with `confirm: true`
before the operator has answered them, after a `confirm: true` of its own included. A `403` without
a `reasons` list (a token without the right, a proxy) is an error, shown as one, never a question.

Turning sync off is never refused, in show mode or not, confirmed or not: it turns off the sync
settings in force when it applies (saved after it was sent included), everything else kept, and
`PUT .../sync/config` answers the settings saved, off. Sync stops when the OFF arrives, not when it
is saved: the saves queued before it (a reconnect to a console that does not answer, say) do not
keep sync running meanwhile, and one of them landing first with sync on does not start it again (nor
does an ON still connecting console B when the OFF arrives). If saving the OFF fails, it is tried
again once. Failing twice (`500` with `code: "sync_off_not_saved"`, the tool's error: "Sync is off,
but the OFF could not be saved ..."), the OFF stays in force without being saved: sync stays off,
every check reads it off (turning it back on needs `confirm: true` in show mode, like any ON), and
the next save of any setting, made over the settings in force, saves it. The server also tries to
save it in the background: 1 s after the OFF failed, then after each of those tries that fails, 2 s,
5 s, then every 30 s (the OFF sent again and failing meanwhile neither adds a try nor puts the next
one off), until a write succeeds or a save of any setting lands. Stopping the server tries once more
(waiting up to 2 s), so that a restart after the disk recovered reads sync off; nothing is tried or
saved after that (a save sent while the server stops is refused). Until then the sync status's
`offNotSaved` says why (the last failure), and the Sync tab shows it, saying that the server keeps
trying, with a button that sends the OFF again; its alert reads that code (any other failure of the
OFF may have left sync on, and says so), and an ON tapped after a failed OFF reads the settings
again first, so that it asks "Turn live sync on?" when sync is off. A restart while it is still not
saved (that last try failing too, a crash) reads the saved settings, still on, and starts sync
again: send the OFF again, or save any setting, before restarting.

An OFF carries nothing else. `{ "enabled": false }` alone (what the Sync tab's OFF button sends,
with `confirm: true`) and `wing_sync_configure` with `enabled: false` are an OFF whatever the state
when they arrive: an ON saved meanwhile (another client, a tool, the plugin config) is turned off
too, and the other fields given to the tool are not saved. The whole settings with `enabled: false`
are an OFF only while sync is on as they arrive, and only when that is all they change. With other
changes they are refused (`422`), nothing saved: they may be a copy of the settings made before sync
was turned on, a page's Save made while sync was off arriving after an ON was confirmed and saved
elsewhere, and turning sync off would cancel that ON and answer "saved"; saving the rest would move
console B back where it was, under the devices routed to it, or drop a strip saved meanwhile.
Nothing tells such a copy from a deliberate OFF with changes; each half sent alone is clear. With
sync already off, `enabled: false` is as it was: the body is an edit, checked and saved like any
other, which never cancels an ON queued before it. `confirm: true` is the exception, as an older
Sync tab sent its OFF button's body with it (the whole settings it last read, turned off): with it,
`enabled: false` is the OFF while sync is on (whole settings or not), and, sync off, when an ON
queued before it lands first. Like any OFF it stops sync at once, is never refused and saves nothing
else; the answer names the changes it did not save (`ignored`, `note`). That tab's own confirmed
Save made while sync was off is then an OFF too (its edits not saved, named) if an ON lands first.
Sync still off when its turn comes, such a body is an edit, checked as if sent without `confirm`:
the `confirm: true` was the OFF's, and the settings may be a copy that tab made before others were
saved (its OFF pressed with sync already off would move console B back under the devices routed to
it). What the checks find in it is asked again (`403` with the reasons, nothing saved, the message
saying how to confirm it: the same body again would be refused again); a change in which they find
nothing is saved. To confirm such a change, send it without `enabled` (as the Sync tab's Save does)
with `confirm: true`: an older tab cannot, reload it. (`wing_sync_configure` lays
only the fields given over the settings, `enabled` included only when given: its `confirm: true`
confirms its change, sync on or off.)
The Sync tab's Save leaves `enabled` out: it never turns sync on or off. A setting the operator left
as it was when they started editing is sent as the server has it at Save, not as the page read it
then: a change made elsewhere meanwhile (another tab, a tool) is not reverted. One they changed that
was also changed elsewhere meanwhile is saved as theirs, and the tab names it ("yours replaced it")
rather than saying "Saved." alone. Answered with other settings than it sent (another change landed
first), the tab keeps the edits on screen and says so rather than "Saved."; sync turned on or off
meanwhile is said too. Its OFF button sends the OFF at
once, even while the tab's own Save is in flight (the server applies the two in the order they
arrive, the OFF over what that Save saved); an ON answered with sync off (an OFF sent elsewhere
landed first) says so.

### The generic plugin config route

`PUT /api/plugins/wing/config` saves the whole plugin config. For sync:

- a body **without** `sync` keeps the current sync settings (and an invalid stored section as it
  was): a client that does not know about sync cannot delete them;
- while show mode is on (before or after the save), a `sync` section that would need `confirm` on
  the sync route (above) is refused with `403` (no `reasons`) and a message pointing to `PUT .../sync/config`:
  this route has no `confirm`. Narrowing still works here;
- changing console A's `host` or `oscPort` while sync is on is a show-mode reason too (`console A host
  changed`, `console A OSC port changed (2223 -> 2224)`):
  refused here in show mode; turn sync off (or show mode off) first. Outside show mode the change
  is applied and `needsResync` set on both sides;
- turning sync off here is a save like any other, not the panic OFF: sync stops when it lands,
  after the saves queued before it, and a failed write leaves it running. To stop it at once, send
  `{ "enabled": false }` to `PUT .../sync/config` (above);
- a body that sends `sync` as it was when it arrived does not put it back over a save that lands
  while it waits (an OFF from the Sync tab, say), and one that changes some sync settings changes
  only those: each sync setting it sends as it was (`enabled` among them) is taken from the
  settings then in force. The strips are one setting: a body that changes them replaces the whole
  list, a strip saved meanwhile included. Fields are compared as the config reads them, defaults
  filled in, so a strip sent without its defaults is as it was. A body built from an older copy
  of the config puts back what was saved since, an OFF included (sync back on, outside show mode):
  see the note in [configuration.md](configuration.md#pluginswing); there is no revision check
  (`If-Match`) yet.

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
0.21 dB below -60; 0.06 dB or 0.5% for other numbers, the 0.06 scaled down to 0.2% of the
parameter's range when that range is under 30, 0.019 for a Q; integers and text exactly, a name
"02" never matching "2") is recognised as ours and dropped. Off the fader taper, a match that is
not exact counts only while the write is on its way or at most 150 ms after its acknowledgement:
later, it may be an operator's one-step nudge. That remembered write (with any older one for the
same key) is used up, the newer ones left with 150 ms: an operator setting the same value again a moment later is carried. A
push matching no remembered write drops the acknowledged ones whose echo never came, so they cannot
swallow a later move.

**Consoles that store a value differently.** Two consoles may not keep a value on the same grid
(one stores -5 dB as -5.0, the other as -4.975). The push answering our write then matches it only
roughly, or not at all, and on its own it looks exactly like an operator's small nudge. Sync tells
them apart **per console, by what it has seen that console do** (learned again whenever a console is
attached):

- A console is **seen to push our writes back** once it echoes one of them promptly (exactly, or
  within the echo tolerance above, while the write is on its way or at most 150 ms after its
  acknowledgement), or once it answers two different writes in a row with a near value (below), or
  once the loop breaker tripped (each of those reversals was a console answering our write). A
  console already seen to leave a write unanswered (weighed 400 ms after its acknowledgement) needs
  **two** exact prompt echoes, of two different writes: one may be its operator setting the value
  just written, by chance.
- On such a console, a push that matches no write but arrives while our write of that key is on its
  way, or at most **150 ms** after the console acknowledged it, with a value **near** it, is taken as
  **how that console stored our write**: never carried back, never a conflict. Near means within 2
  fader steps for fader-taper levels (faders, send and main levels); for other numbers within half
  the parameter's step when the catalog knows it, else within 0.001 relative (a 3 -> 3.5 dB gain,
  2 -> 2.5 Q or 1000 -> 1020 Hz move is never near); never for integers or text. Pushed while our
  write was on its way, it does not become what the console is known to hold (our write may still
  land over it): the next write of that key is never skipped as matching.
- On a console not (yet) seen to push back, such a push, and one only within the echo tolerance of a
  write, is **held for 250 ms**: a second one answering a later write proves the console reacts (both
  are then taken as stored); otherwise it is the operator's move and is carried, 250 ms late, or, if
  it was pushed while our write to that console was on its way (our write then landed over it), it
  is counted as a conflict with `needsResync` set. A console that does not echo is seen to push back
  only by coincidence: its operator setting exactly the value just written, within 150 ms, before
  any write was left unanswered (or twice, for two different writes, after one was). Until one of
  our writes then goes unanswered, its operator's near nudges right after a write are taken as its
  own take on them and dropped; once one does, `needsResync` is set (unless a verified check came in
  between). So a nudge there is rarely swallowed, and never silently for long.

An ordinary move or drag therefore costs one write per step, no conflict and no `needsResync`, and an
operator dragging a fader on the slave is not pulled back by the master's rounding, once the console
has shown that it pushes back (the first answer is held until a second write proves it). The status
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

Near reactions on a console seen to push back (above) never start a loop. If a key still bounces between the consoles (a console
answering our write within 100 ms with a value far from it, e.g. an enum or a level stored very
differently), sync of **that key** (not the strip) pauses for 3 seconds, a sync error is raised,
`needsResync` is set and the key is listed in `status.pausedKeys`. A bounce is counted when a write
reverses the previous one's direction and the push causing it came within 100 ms of the console
acknowledging our write (or within 500 ms with a value within 4 fader steps, or max(0.5, 2%), of
it: a wider idea of "near" that only counts bounces, never decides what is carried): the console
reacting to our write, not a person. More than 6 such reversals in a row within 8 seconds trip it, so slow loops (150-200 ms a
hop) are caught, while two people riding the same fader on both consoles are not (their moves are
not immediate reactions to each sync write; a move that is not starts the count again).

While a key is paused, nothing of it is synced either way: a move made on the slave during those
3 s is dropped (`counters.dropped`), and when the pause ends the master's current value of the key
is written to the slave once (if the settings still carry that key in that direction; a key whose
scope was removed meanwhile is left alone), overwriting it. The key is then remembered for 60 s
after its last trip (and until sync is turned off or stopped): on a console seen to push back, its
reaction within 100 ms to our write of that key is accepted as how it stored the value whatever that
value, so the catch-up write, and the next single move, do not start the loop (or trip the breaker)
again. On a console just attached (not seen to push back yet) the rule does not apply.

Fader and mute changes also arrive on their `$` shadow (the value after DCAs and mute groups); sync
ignores shadows and copies only the strip's own setting, so two consoles with different DCA levels do
not chase each other.

### Status fields

Where an error is that a console could not be asked, a `failure` says why as a code, beside the words:
`{ code: "osc_timeout" }` (no answer in the OSC client's own time) or a socket error's code (`ECONNREFUSED`,
`EHOSTUNREACH`...), with the `host` not found for `ENOTFOUND` and `EAI_AGAIN`.

`GET /api/plugins/wing/sync` / `wing_sync_status` return, besides the settings and counters:
`needsResync`, `peer.needsResync` and `resyncReason` (above), `configIssue` (string or null, sticky, see
Validation), `offNotSaved` (string or null: why a panic OFF in force could not be saved, the last
failure, the server's own tries included, see [Show mode](#show-mode); null once a save succeeds), `configWarning` (string or null: a saved `peerHost` that is not a well-formed hostname or IPv4 address, or is IPv6; a remark, nothing is repaired or turned off), `pausedKeys` (`[{ strip: "ch 1", key: "eq.1g", until: ISO time }]`), `lastError`
(`{ at, message, failure?, edge?, strip?, repeated? }`, cleared by a counter reset), `counters` (`changesSeen`,
`writes`, `keysWritten`, `echoesIgnored`, `skippedMatching`, `dropped`, `conflicts`, `errors`), `peer`
(`host`, `port`, `state`, `lastActivityAt`, `error`, `failure`, `needsResync`), `consoleAttached` / `peerAttached`,
`strips` (one entry per synced strip, with `inSync` / `outOfSync` / `differing` after a compare, or `error` and `failure?`), and `consoles`, what sync
has seen each console do with its writes (learned again when it is attached): `{ A: { pushesBack,
silent, lastEchoLagMs, lastEchoBeforeAck }, B: { ... } }`. `pushesBack`: seen to push our writes
back; `silent`: seen to leave one unanswered; `lastEchoLagMs`: how long after its acknowledgement the
last echo came, or, when it came before it (`lastEchoBeforeAck` true), how long after the write was
sent (null: no echo yet). `wing_sync_status` prints them on its `Echo:` line; the dashboard does not
show them yet. A strip is always named
the same way, by its kind and index on console A, `"ch 1"`, whichever console a write went to (in
`lastError.strip`, `pausedKeys[].strip` and the loop breaker's message); the message itself names
the address written (`/ch/5: VALUE ERROR` for console B's ch 5). The bridge's own `notice` and
`warnings` fields are in the bridge status, not here: see [bridge.md](bridge.md#two-consoles-one-bridge-routed-per-tablet).

## Limits

- In `both` mode, a control moved on one console is carried to the other. When the same control is
  moved on both consoles within the same instant (one debounce window, or while the write to the
  other is still on its way), the **master wins**: its value ends up on both consoles and the slave's
  move is dropped (counted in `counters.conflicts`, and `needsResync` set). Moves a moment apart are
  carried in order. A move pushed by a console while sync's write of that control to it is not
  acknowledged yet was applied before that write, which overrode it: it is not carried either (also
  counted, `needsResync` set), unless the console was seen to push our writes back and its value is
  near the one written, which is then taken as the console's own storage of it (no conflict, no
  resync). A move that sync itself overwrote on its own
  console before it could be carried (an initial sync run right after it, forced `edge` or not) is
  dropped, whoever the master is.
- **Near reactions** are a heuristic, learned per console:
  - On a console seen to push our writes back but that stores values on its own grid (so its echo is
    not exact), an operator's nudge of at most 2 fader steps (or a hair, for other parameters) within
    150 ms of a sync write landing there, before the console's own answer, is taken for that answer
    and not carried, and nothing flags it (a compare shows the difference). On a console whose echo
    is exact, the echo uses that slot up and the nudge is carried.
  - On a console not yet seen to push back, the first near answer to a sync write is held 250 ms. If
    no second write follows within that time (one isolated move), it is carried back as a move: a
    console that merely rounds then gets its rounding written back once to the other console (a
    write, no conflict, no flag); if it came while the write was on its way, it is counted as a
    conflict and `needsResync` is set instead.
  - An operator who, on a console that does not echo, sets a control to exactly the value sync just
    wrote to it within 150 ms makes sync take that console for one that echoes (on a console already
    seen to leave a write unanswered, only after a second such coincidence, for another write). The
    values are equal, but the near-reaction rule then applies there as above: the operator's nudges
    right after a sync write are dropped until a write goes unanswered, which then sets
    `needsResync` (unless a verified check came in between).
- After a write that timed out, an operator setting the very value of that write on the target
  console within 3 s, before any other move of that control there, is taken for its late echo and
  not carried (`needsResync` is set anyway). Without an echo from the console, an operator going
  back to the value of a superseded write within 800 ms is carried 150 ms late.
- A console reacting to our write later than 150 ms, or further off than "near", is no longer taken
  as storing our write: if it keeps doing so, the key bounces until the loop breaker trips (pause,
  `needsResync`, then the master's value written once and the key remembered).
- The loop breaker's reaction window is a heuristic: a console reacting to our write later than
  500 ms, or more than a few steps off and later than 100 ms, is not recognised as looping (such a
  slow, far loop would go on: stop it by turning sync off); two people alternating on one control
  (a mute toggled on each console), each within 100 ms of the other's move landing, six times in a
  row, would be taken for a loop and the key paused 3 s.
- **Rounding creep** (`both`): two consoles that store a level on grids offset from each other (both
  in 0.05 dB steps, one on x.x00, the other on x.x25) each land a carried move up to 0.025 dB off.
  A control moved back and forth between the consoles can creep by that much a hop, and the
  difference left at the end (under half a step) is taken for the consoles' own storage: not
  flagged, only a compare lists it. Seen on simulated consoles; whether two WINGs differ that way is
  step e of the hardware test.
- **Assumptions about the console's pushes** (`both`, unverified on hardware): the guard assumes a
  console pushes its changes in the order they happen, pushes each of them (a value sync wrote and
  an operator's move right after are two pushes, not one coalesced into the latest), and echoes a
  write within 150 ms of acknowledging it. A console that reorders or coalesces its pushes, or
  echoes later than 150 ms after the acknowledgement (late echoes of a superseded write are held
  only 150 ms), can make an echo look like a move (a hop back, at worst a loop-breaker pause) or a
  move look like an echo (the move lost, flagged only if a later check finds it). Steps b, g and h
  of the hardware test measure this.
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

| Direction | Scopes | Verdict |
| --- | --- | --- |
| `toSlave` | processing (`eq`, `dyn`, `gate`, `filters`) | Ship, after the bench check (the echo checklist below, echo lag under 30 ms) |
| `both` | processing | Rehearsal only |
| `both` | `fader`, `mute` | Do not use in a show |

## First hardware test (no audience)

[bench-test.md](bench-test.md) puts these steps and the echo checklist below in one printable sequence
(read-only checks first, the fader and mute scopes last), together with the bridge's bench plan, and ends
with a table turning what you write down into the verdicts above.

1. Snapshot both consoles (save a scene on each). Turn show mode ON. Configure sync: `direction:
   "toSlave"`, `master` = the console you mix on, `scopes: ["eq"]`, one strip (`ch 1`), no `syncAll`.
2. Compare (`wing_sync_status` with `compare: true`, or the Sync tab) and run `wing_sync_now` with
   `dryRun: true`; then the real sync (with show mode on it needs `confirm: true`), then compare again: 0 differing keys,
   `needsResync` false.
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

### Echo checklist (bench, before step 9)

The echo guard was built without knowing how a WING answers a client's writes. Read
`wing_sync_status` (its `Echo:` line, or `status.consoles`) after each item and write the answers
down; any surprise in b, g or h rules out `both` (see Limits).

a. **Echo per key**: let sync write one key of each kind to the slave (a fader, a mute, an EQ gain,
   frequency and Q, a name). Does the slave push each back to the server (`consoles.B.pushesBack`,
   `counters.echoesIgnored` rising by one per key)?
b. **Echo lag after the ack**: `consoles.B.lastEchoLagMs` over a dozen writes. Under 30 ms: fine.
   Over 150 ms: late echoes may be carried back as moves in `both`.
c. **Before or after the ack**: `consoles.B.lastEchoBeforeAck`. Either works; note which.
d. **Echo for an unchanged write**: with an OSC monitor subscribed to the slave, send it a value it
   already holds. Is it pushed anyway?
e. **Rounding sweep**: sweep a fader, a send level, an EQ gain, frequency and Q across their range on
   the master, then compare. Each differing key is a grid the two consoles do not share: note the
   step and the offset (see "Rounding creep" in Limits).
f. **Multi-key recall echo**: recall a scene on the master that changes many keys of a synced
   strip. Does the slave echo every key sync writes (`echoesIgnored` rising by that many), with no
   conflict and no `needsResync`?
g. **Push order**: move two controls of one strip in quick succession on the slave (a script, or two
   hands). Do the pushes reach the server in the order made?
h. **Coalescing**: drag a fader fast on the slave. Is every intermediate value pushed, or only some?
   And does a sync write followed at once by an operator's move push twice?
i. **Motor fader**: after sync moves a fader on the slave, does the motor settling push a slightly
   different value, and how long after the write? (Within 150 ms and 2 fader steps it is taken for
   the console's own storage.)
j. **DCA shadow**: with a DCA on the strip, move the DCA and the strip's fader on each console. The
   `$` shadows must be ignored: no bounce, no write of the DCA's effect into the other fader.
k. **Ack time during a recall**: recall a scene on the slave while sync writes to it. How long do the
   acknowledgements take (no `write-failed`, `lastEchoLagMs` still sensible)?
