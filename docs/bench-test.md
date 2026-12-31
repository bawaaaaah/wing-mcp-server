# First hardware test: two WING consoles

A single printable checklist for the first time sync and the bridge meet two real consoles. It puts
[sync.md](sync.md#first-hardware-test-no-audience) (steps 1-10 and the echo checklist a-k) and the
bridge's bench plan ([bridge.md](bridge.md), steps 1-9) in one order that is safe to run:

1. **Part 0**: preparation. Nothing is written to a console, except a scene saved on each.
2. **Part 1**: read-only checks.
3. **Part 2**: sync `toSlave`, processing scopes only (the configuration meant for a show).
4. **Part 3**: sync `both`, processing scopes.
5. **Part 4**: sync `both` with `fader` and `mute`, last, because it is the riskiest.
6. **Part 5**: the bridge (sync off): an OSC app on A, an OSC app on B, WING-Q and WING Edit on each,
   B unplugged, a MAC-keyed profile, show-mode confirmations.
7. **Part 6**: the decision table and the numbers to send back.

Allow about 4 hours, plus the 30-minute soak in Part 2. Nothing here is to be run with an audience.
Write in the blanks (`____`) as you go: the last part turns them into verdicts.

Conventions used below:

- **A** is the console this server talks to (`host`) and the one you mix on; **B** is the second console
  (`sync.peerHost`). In sync terms, **master = A, slave = B** throughout. If you mix on B, set
  `master` to B and read `consoles.A` wherever this page says `consoles.B`.
- The test strip is **ch 1 on both consoles** (same index, no `b`), listed one by one, no `syncAll`.
- "Status" means `wing_sync_status` with `compare: true`, or the Sync tab, or
  `curl -H "Authorization: Bearer $TOKEN" "http://<server>:8787/api/plugins/wing/sync?compare=1"`
  (the numbers are under `.status`: `counters`, `consoles.B`, `needsResync`, `resyncReason`, `pausedKeys`,
  `lastError`, `strips[].differing`). The `Echo:` line of the tool's text shows `consoles` at a glance.
- "Bridge status" means `wing_bridge_status`, the Bridge tab, or `GET /api/plugins/wing/bridge`.
- Every step has four lines: **Do**, **Expect**, **Write down**, **If it fails**. "Off" switches are
  named, so a failed step can be stopped at once.
- **Panic switch:** Sync tab, Live sync OFF (or `wing_sync_configure` with `enabled: false`). Turning
  sync off needs no confirmation and frees every write at once. Bridge: `wing_bridge_configure` with
  `enabled: false`.

## Part 0: before you start

### 0.1 Equipment and notes

- [ ] Two WINGs on the same network as the server, low-latency link (no Wi-Fi between server and consoles).
  A: model ______ firmware ______ IP ______. B: model ______ firmware ______ IP ______.
- [ ] Server version (`wing-mcp-server --version`) ______, run on ______ (Node 24 or newer, Docker or not).
- [ ] For Part 5: two tablets with WING-Q (tablet 1: IP ______ MAC ______ model ______; tablet 2: IP ______
  MAC ______ model ______), one OSC app (TouchOSC, Companion...), WING Edit on a laptop, and a shell on the
  server with `ss`, `nc`, `ping` and `ip neigh`.
- [ ] A phone with slow-motion video (or a stopwatch) to judge "follows in under 100 ms" by eye, and a
  second person for the two-hands steps.
- [ ] Auth token read (`wing-mcp-server --print-token`) so the status can also be read with `curl`.

### 0.2 Safety net

- [ ] **Save a scene on A and on B** now ("BENCH-BEFORE"). Note their numbers: A ______ B ______.
- [ ] Take **no audio live** through either console for the whole test (outputs muted, or no speakers).
  Sync writes real EQ, dynamics and (Part 4) faders.
- [ ] **Show mode ON** (Config tab, or `showMode: true`): sync changes and a real `wing_sync_now` then need
  `confirm: true`, exactly as in a show. Pass `confirm: true` (or confirm the dashboard's dialog) whenever
  a step below changes the sync settings.
- [ ] Sync is **off**, the bridge is **off** (defaults). Status shows `enabled: false`.

If anything goes wrong at any point: Panic switch, then recall "BENCH-BEFORE" on the console that was
written to, then read [sync.md, Limits](sync.md#limits).

## Part 1: read-only checks

Nothing below writes to a console. Sync is turned on with one strip, but it only writes when a synced
control moves or you run a real sync: **do not touch ch 1 EQ on A until step 2.1.**

### 1.1 Reach the second console

- [ ] **Do:** set `peerHost` to B (and `peerOscPort` 2223 unless B uses another), `master` A, `direction`
  `toSlave`, `scopes` `["eq"]`, strip `ch 1` listed, `syncAll` false, then `enabled` true (with `confirm`).
- [ ] **Expect:** status `peer.state` becomes `connected`, `consoleAttached` and `peerAttached` both true,
  `needsResync` true with `resyncReason` `"not-compared"` (nothing compared yet), `counters` all 0.
- [ ] **Write down:** peer state ______; time to `connected` ______ s.
- [ ] **If it fails:** `peer.error` says why (wrong host, B's OSC port, firewall). `peerHost` equal to A's
  `host` is refused when saving. Panic switch, then [sync.md, Using it](sync.md#using-it).

### 1.2 Compare and dry run

- [ ] **Do:** status with `compare: true`; then `wing_sync_now` with `dryRun: true`. Neither writes anything.
- [ ] **Expect:** `strips[0].inSync` / `outOfSync` / `differing` listed; the dry run lists the same keys
  and writes nothing (`counters.writes` 0). `needsResync` stays true while any key differs.
- [ ] **Write down:** differing keys of ch 1 eq before any sync ______ (count); keys the dry run would
  change ______.
- [ ] **If it fails:** an `ERROR` on the strip: read `strips[0].error` (a dump that timed out means B or A
  is slow to answer; note it). Panic switch if a counter other than `changesSeen` moves.

### 1.3 Two consoles that are already identical

Only if A and B ch 1 eq already match (0 differing keys above).

- [ ] **Do:** nothing: status again.
- [ ] **Expect:** `needsResync` goes false after a compare of at least one strip with no difference.
- [ ] **Write down:** cleared by the compare yes / no ______.
- [ ] **If it fails:** keep going; step 2.1 clears it with a real sync.

## Part 2: sync `toSlave`, processing scopes

The configuration the docs recommend for a show. Do the steps in order. Steps 2.1 to 2.3 correspond to
sync.md steps 1-3, and so on (see the tags).

### 2.1 Bring the consoles level (sync.md step 2)

- [ ] **Do:** `wing_sync_now` with `dryRun: true`, then for real with `confirm: true`, then status with
  `compare: true`.
- [ ] **Expect:** the real run reports `OK` for ch 1 and writes the keys the dry run listed; afterwards
  0 differing keys and `needsResync` false.
- [ ] **Write down:** keys written ______; differing after ______ (must be 0).
- [ ] **If it fails:** keys that still differ right after a write are a grid the two consoles do not
  share: note the key, its value on A ______ and on B ______ (see step 2.5). Anything `ERROR`: Panic
  switch; [sync.md, Using it, item 3-5](sync.md#using-it).

### 2.2 Follow time, conflicts and echo (sync.md step 3; echo a, b, c)

- [ ] **Do:** note `counters` now (`writes` ______, `echoesIgnored` ______, `conflicts` ______). On A, move
  one EQ band gain on ch 1 a dozen times, with a pause of about a second between moves. Film the two
  consoles together, or watch B's screen.
- [ ] **Expect:** B follows each move in under 100 ms (by eye or from the video). `counters.conflicts`
  stays 0. `echoesIgnored` may rise (it counts pushes taken for our own writes: it tells whether a WING
  echoes a write back to the client that sent it).
- [ ] **Write down:** follow time ______ ms (worst of the dozen); `conflicts` after ______; `echoesIgnored`
  rose by ______ for ______ writes; `consoles.B.pushesBack` ______; `consoles.B.silent` ______;
  `consoles.B.lastEchoLagMs` (read after each of the dozen, list them) ______ ______ ______ ______
  ______ ______; `consoles.B.lastEchoBeforeAck` ______.
- [ ] **If it fails:** a conflict or no follow: Panic switch. Echo lag over 150 ms or a missing echo
  does not break `toSlave`, but write it down: it decides whether `both` is possible
  ([sync.md, Loop guard](sync.md#loop-guard)).

### 2.3 Echo per key kind: EQ (echo a, EQ part)

- [ ] **Do:** on A, change one EQ gain, one frequency and one Q of ch 1, one at a time.
- [ ] **Expect:** each is followed on B; `echoesIgnored` rises by one per key if B pushes each write back.
- [ ] **Write down:** gain echoed yes / no ______; frequency ______; Q ______.
- [ ] **If it fails:** a key that is followed but never echoed is fine for `toSlave`.

### 2.4 Rounding sweep: EQ (sync.md step 4; echo e, EQ part)

- [ ] **Do:** on A, sweep EQ gain, then frequency, then Q slowly across their full range. Then status with
  `compare: true`.
- [ ] **Expect:** 0 differing keys and `conflicts` still 0.
- [ ] **Write down:** differing keys ______ (name each, with value on A and B); grid step ______ and offset
  ______ of each; `conflicts` ______.
- [ ] **If it fails:** any differing key or any conflict means the two consoles round values differently.
  **Stop here, do not ship, and send the numbers** ([sync.md, Rounding creep](sync.md#limits)). You may
  continue the other steps, but the verdict for Part 2 is already "not yet".

### 2.5 Nothing goes back (sync.md step 5)

- [ ] **Do:** move the same EQ on B.
- [ ] **Expect:** A does not change. B and A now differ on that key (a compare lists it).
- [ ] **Write down:** A changed yes / no ______; `counters.dropped` ______; `needsResync` ______ reason ______.
- [ ] **If it fails:** A moved: `direction` is not `toSlave`, or the strip's own direction overrides it.
  Panic switch and read the strip's `direction` in the status.

Then run `wing_sync_now` (real, `confirm: true`) to put B back.

### 2.6 Scene recall (sync.md step 6; echo f, k)

- [ ] **Do:** (a) recall a scene on **A** that changes ch 1 EQ in many keys. (b) then recall a scene on
  **B**. Note `echoesIgnored` and `writes` before and after (a).
- [ ] **Expect:** (a) B follows fully (compare: 0 differing), `echoesIgnored` rises by the number of keys
  sync wrote, no `conflicts`, no new `needsResync`. (b) A is left untouched; B now differs from A
  (a compare lists it) until the next real sync. Note whether `needsResync` is set and its reason.
- [ ] **Write down:** (a) keys changed ______; `echoesIgnored` rose by ______; `conflicts` ______;
  `needsResync` ______; time for B to finish ______ s. (b) A untouched yes / no ______.
- [ ] **If it fails:** keys that never reach B: `lastError`, `counters.errors`; Panic switch; then
  `wing_sync_now`. Echoes fewer than keys written: note it, it is not a failure for `toSlave`.

### 2.7 Widen to all processing scopes

- [ ] **Do:** add `dyn`, `gate` and `filters` to the scopes (with `confirm`). Run `wing_sync_now` real, then
  on A move one control of each section (a compressor threshold, a gate threshold, a high-pass frequency).
- [ ] **Expect:** B follows each, 0 differing keys afterwards, `conflicts` 0.
- [ ] **Write down:** each section followed yes / no: dyn ______ gate ______ filters ______; differing
  after ______.
- [ ] **If it fails:** remove the section from the scopes, write down which one, and read the key in
  `strips[0].differing`.

### 2.8 Slave unplugged (sync.md step 7)

- [ ] **Do:** unplug B's network cable for 20 s while moving an EQ on A every few seconds. Replug.
- [ ] **Expect:** `peer.state` goes to `error` after about 14 s (two missed 7 s heartbeats); A stays
  responsive, nothing is written to A. After replugging: `needsResync` true, reason `peer-outage`; a real
  `wing_sync_now` clears it.
- [ ] **Write down:** time to `error` ______ s; A responsive yes / no ______; reason after replug ______;
  cleared by a real sync yes / no ______.
- [ ] **If it fails:** a peer that never reconnects: Panic switch, off/on of sync, then
  [sync.md, Limits](sync.md#limits).

### 2.9 Panic (sync.md step 8)

- [ ] **Do:** start dragging an EQ gain on A, and turn Live sync OFF in the middle of the move.
- [ ] **Expect:** writes stop at once; `counters.writes` freezes.
- [ ] **Write down:** `writes` before ______ and 5 s after ______.
- [ ] **If it fails:** `counters.writes` still rising 1 s after the switch: stop the server and write it down.

Turn sync back on (with `confirm`) and run a real `wing_sync_now`.

### 2.10 Soak, 30 minutes (sync.md step 10)

- [ ] **Do:** with the strips you really intend to sync (list them one by one, `toSlave`, processing
  scopes), run a 30-minute soundcheck-like session: move EQ, dynamics and filters on A, recall a scene
  twice. Then status with `compare: true`.
- [ ] **Expect:** `counters.errors` 0; a clean compare at the end; `pausedKeys` empty.
- [ ] **Write down:** strips ______; `errors` ______; `conflicts` ______; `dropped` ______; differing keys at
  the end ______; `lastError` ______.
- [ ] **If it fails:** `errors` above 0: `lastError` has the message and strip; Panic switch, send it.

## Part 3: sync `both`, processing scopes

Rehearsal-grade. Only now are changes on B carried back to A. Keep the scopes `eq`, `dyn`, `gate`,
`filters` on ch 1.

### 3.1 Switch to `both`

- [ ] **Do:** set `direction` `both` (with `confirm`), run a real `wing_sync_now`, reset the counters
  (Sync tab) so the numbers below start at 0.
- [ ] **Expect:** 0 differing keys, `needsResync` false, `pausedKeys` empty.
- [ ] **Write down:** `consoles.B.pushesBack` ______; `consoles.A.pushesBack` ______ (each console is
  now written to, so each is "learned" separately).
- [ ] **If it fails:** back to `toSlave`; read [sync.md, Loop guard](sync.md#loop-guard).

### 3.2 Each way

- [ ] **Do:** move an EQ gain on A three times, then on B three times, a second apart.
- [ ] **Expect:** the other console follows each time; `conflicts` 0; no `pausedKeys`; no error.
- [ ] **Write down:** follow time A to B ______ ms, B to A ______ ms; `conflicts` ______; `lastError` ______.
- [ ] **If it fails:** a key that bounces: the loop breaker pauses it for 3 s and sets `needsResync`.
  Write down `pausedKeys` (strip, key) and `lastError`, then go back to `toSlave`.

### 3.3 Push order and coalescing (echo g, h)

- [ ] **Do:** (g) on B, move two controls of ch 1 in quick succession (a script, or two hands: for example
  a gain then a frequency within about 50 ms), ten times. (h) on B, drag one EQ gain fast across its range
  once, noting `counters.changesSeen` before and after.
- [ ] **Expect:** (g) both values end up on A each time, with no `conflicts` and no `pausedKeys`. (h) the
  intermediate values are pushed one by one, not only the last: `changesSeen` rises by about the number
  of steps travelled (this is the doc's open question: write down what you see).
- [ ] **Write down:** (g) both values arrived in the order made yes / no ______ (how you judged ______).
  (h) `changesSeen` rose by ______ for a drag of about ______ steps; every intermediate value pushed
  yes / no / partly ______; a sync write followed at once by your move pushed twice yes / no ______.
- [ ] **If it fails:** any surprise in g or h rules `both` out ([sync.md, Limits](sync.md#limits),
  "Assumptions about the console's pushes"): return to `toSlave` and send the numbers.

### 3.4 Two people, one control

- [ ] **Do:** two people move the **same** EQ gain at the same time, one on each console, for about
  10 seconds.
- [ ] **Expect:** no jump to a strange value; the master (A) wins a simultaneous move; `counters.conflicts`
  rises; `needsResync` true with reason `conflict`; both consoles end on the same value.
- [ ] **Write down:** `conflicts` rose by ______; final value A ______ B ______; `pausedKeys` ______;
  "bounced" error yes / no ______.
- [ ] **If it fails:** a pause or a jump: back to `toSlave`; Panic switch if it keeps moving.

Run a real `wing_sync_now` afterwards (it clears `needsResync` when every strip is `OK`).

### 3.5 Rounding creep (echo e, `both` part)

- [ ] **Do:** set one EQ gain to a round value on A (for example -5.0 dB). Then alternate: move it by hand
  to the same round value on B, then on A, 10 times each way. Compare at the end.
- [ ] **Expect:** the value ends within the consoles' own step, with no `conflicts` and no `needsResync`.
- [ ] **Write down:** start ______ end ______ on A and on B; creep per hop ______ dB; `conflicts` ______.
- [ ] **If it fails:** a value drifting step by step: `both` is not usable for that key; note the grid
  (step ______ offset ______).

### 3.6 Scene recall in `both`

- [ ] **Do:** recall a scene on A that changes ch 1 EQ; then one on B that changes the same section.
- [ ] **Expect:** the master (A) wins; after the B recall the consoles may differ until a real sync, with
  `needsResync` set; no loop (`pausedKeys` empty).
- [ ] **Write down:** after A's recall: differing keys ______; after B's recall: differing keys ______;
  `pausedKeys` ______; `lastError` ______.
- [ ] **If it fails:** pauses or errors: back to `toSlave`, send the numbers.

## Part 4: sync `both` with fader and mute (last)

Only if Part 3 was clean. This is the riskiest configuration: a fader that jumps is audible. Keep every
output muted. Put ch 1 on a DCA on both consoles.

### 4.1 Add the scopes

- [ ] **Do:** scopes `eq`, `dyn`, `gate`, `filters`, `name`, `fader`, `mute`, `sends` on ch 1, `direction`
  `both` (with `confirm`). Real `wing_sync_now`.
- [ ] **Expect:** 0 differing keys, `needsResync` false.
- [ ] **Write down:** differing after ______.
- [ ] **If it fails:** remove `sends`, then `name`, and note which one differs.

### 4.2 Echo per key kind: fader, mute, name (echo a, remainder)

- [ ] **Do:** on A, change the fader, the mute and the name of ch 1 once each.
- [ ] **Expect:** B follows; `echoesIgnored` rises by one per key if B pushes it back.
- [ ] **Write down:** fader echoed ______; mute ______; name ______; `consoles.B.lastEchoLagMs` after each
  ______ ______ ______.
- [ ] **If it fails:** a key that only moves one way: write it down.

### 4.3 Drag, toggle, two people (sync.md step 9)

- [ ] **Do:** drag the fader on each console; toggle the mute on each; then two people move the same
  fader at once for about 10 seconds.
- [ ] **Expect (pass):** no `pausedKeys`, no "bounced" error, no jumping fader, identical final values.
- [ ] **Write down:** `pausedKeys` ______; "bounced" error yes / no ______; any jump yes / no ______; final
  fader A ______ B ______; mute A ______ B ______; `conflicts` ______.
- [ ] **If it fails:** any pause or jump: stay on `toSlave` (Panic switch, then re-set `toSlave`).

### 4.4 Motor fader (echo i)

- [ ] **Do:** move the fader on A to a new value; watch B's motor fader and `consoles.B.lastEchoLagMs`
  after it settles. Repeat the other way.
- [ ] **Expect:** the motor settling does not push a different value, or only within 150 ms and 2 fader
  steps (taken for the console's own storage).
- [ ] **Write down:** a settling push seen yes / no ______; its delta ______ dB, its delay after the write
  ______ ms.
- [ ] **If it fails:** a push later than 150 ms or further than 2 steps: the fader can bounce; stay on
  `toSlave`.

### 4.5 DCA shadow (echo j)

- [ ] **Do:** with ch 1 on a DCA, move the DCA and then ch 1's fader on each console.
- [ ] **Expect:** the `$` shadow values are ignored: no bounce, no write of the DCA's effect into the
  other console's fader.
- [ ] **Write down:** the other fader changed when only the DCA moved yes / no ______; `pausedKeys` ______.
- [ ] **If it fails:** remove `fader` from the scopes.

### 4.6 Rounding sweep: fader and send level (echo e)

- [ ] **Do:** on A, sweep the fader and one send level of ch 1 across their range; compare.
- [ ] **Expect:** 0 differing keys (or only rounding inside one step, which the compare still lists).
- [ ] **Write down:** differing keys ______ with the step and offset ______.
- [ ] **If it fails:** differences are the consoles' grids: note them for the analysis.

### 4.7 Recall on the slave while sync writes (echo k)

- [ ] **Do:** recall a scene on B at the same moment A moves a synced fader.
- [ ] **Expect:** acknowledgements stay sensible; no `write-failed`; `lastEchoLagMs` still sensible.
- [ ] **Write down:** `resyncReason` afterwards ______; `lastEchoLagMs` ______; `lastError` ______.
- [ ] **If it fails:** a `write-failed`: send `lastError`.

### 4.8 Put everything back

- [ ] **Do:** Panic switch (sync off). Recall "BENCH-BEFORE" on A and B (or leave the test setup if you go
  on). Optional echo d (see the box below).
- [ ] **Expect:** both consoles are as they were.

> **Echo d (optional, last of the sync tests):** does B push a value it already holds when it is written
> again? The WING accepts only one OSC subscriber, so a second client on B can displace the server's own
> subscription. Do it with sync **off**, from a scratch OSC client, on a key of B that is not in use, then
> turn sync off and on again before going on. Write down: pushed anyway yes / no / not tested ______.

## Part 5: the bridge

Sync stays **off**; only B's address is needed (`sync.peerHost`). Show mode stays on. Ports: the bridge
takes the console's own port numbers on the server's address (2222 TCP and UDP, 2223 UDP): nothing else
may hold them. Under Docker, read [bridge.md, Deployment notes](bridge.md#deployment-notes) first.

### 5.0 Set up

- [ ] **Do:** `sync.peerHost` = B (sync off). Bridge on, OSC on, native on, discovery on (Wing > Bridge, or
  `wing_bridge_configure`; changing it never reconnects the console). Add two profiles by IP **and** MAC:
  tablet 1 on A, tablet 2 on B (`console` "B"). Default table A.
- [ ] **Expect:** Bridge status: `enabled` true, `osc.listening` true, `native` and `discovery` available,
  `consoles.A.configured` and `consoles.B.configured` true, `warnings` empty.
- [ ] **Write down:** `warnings` ______; `lastError` ______.
- [ ] **If it fails:** a port held by something else: bridge `lastError`. Bridge off.

### 5.1 OSC app on A (bridge bench 1 and 2, OSC part)

- [ ] **Do:** point the OSC app at the server's `bridgeOscPort` (2223 by default) with its device on the
  default table (A, no profile or a profile on A). Read a fader, move it, then move it on A's surface.
- [ ] **Expect:** A moves; B does not; the app follows A's surface; the console sees one OSC connection.
- [ ] **Write down:** the app works yes / no ______; B untouched yes / no ______.
- [ ] **If it fails:** Bridge off; app must use the server's address, not the console's.

### 5.1b OSC bulk-set edge cases (A16, scratch strip only)

- [ ] **Do:** with the bridge off (straight to the console) and a scratch channel (say 40, nothing
  patched, nothing routed), send these to `/ch/40` from an OSC tool, reading the channel back with
  `/ch/40` `*` after each: `zz.q=1,name=X`; `zz.a=1,mute=1`; `name= 'x,mute=1'` (a space before the
  quote); `name='L\'x',mute=1`. Then to `/ch`: `40.send.99.on=1,.41.send=1,mute=1` (a send that does
  not exist, then a branch written as a leaf); and to the root: `ch.40.name='a\\',tags=',.41.mute=1,x='`
  (an escaped backslash right before a quote). Then, to `/ch/40` with its fader at 0 dB:
  `send.2.zz=0,lvl=0,fdr=-90` (an unknown key, a known one, then the fader); `Send.2.lvl=0,fdr=-80`;
  `send.02.lvl=0,fdr=-70` (spellings the catalog does not use); to `/ch` with channel 40's fader at 0 dB
  again: `39.send.1.lvl=0,.zz=0,40.fdr=-60` (after the unknown key, back at `/ch`?); and to `/aux/8`:
  `tags=#x,solosafe=1` (top-level leaves the catalog lists for channels only). Then, channel 40's fader
  at 0 dB each time, to `/ch/40`: `send.2.lvl=abc,fdr=-50` (a value the console should refuse);
  `zz=0,ch.40.fdr=-45` (after the unknown key, back at the root?); with channel 40's `dyn` holding a
  76LA (`dyn.mdl=76LA`, no `thr`): `dyn.thr=0,fdr=-40` (a leaf of another model); and to `/aux`:
  `8.mute=0,.7.mute=0` with both unmuted first (a pop back up from a strip).
- [ ] **Do (dumps):** capture the console's own dump (`*` read, saved as text) of one aux, bus, main,
  matrix, DCA, FX slot, an input (`/io/in/LCL/1`), a mute group and `/cfg`. Only a channel's is in the
  repo (`wing-channel-dump.fixture.ts`); until the others are, the bridge is sure of no leaf the catalog
  does not list for that kind (an aux's `fdr`, a DCA's `pan`), and refuses bulk-sets through nodes they
  would show while anything is restricted: `/aux/1 "fdr=0,in.set.trim=3"`, `/bus/1 "dly.on=1"`,
  `/main/1 "dly.on=1,dly=3"`, `/fx/1 "mdl=HALL,fxmix=50"`, `/cfg "solo.mute=1"`,
  `/io/in/LCL/1 "name='x',g=20"`, `/mutegrp/1 "mute=1"`.
- [ ] **Do (values):** on a scratch bus, main and matrix, set `dyn.mdl` (and on the bus `gate.mdl`, if
  it has one) to a few of the 32 models the repo lists for a channel (`wing-plugin-catalog.ts`), reading
  the slot back each time; and on channel 40, `col=18`, `icon=999`, then out-of-range and in-range
  values of the dump's numbers the catalog lacks: `in.set.trim`, `bal`, `dly` (`999999`), `tapwid`
  (`999999`), `in.conn.in` (`64` with `grp=LCL` and `grp=OFF`), `peq.1g`/`1f`/`1q` (`1f=20k1`, `19k9`),
  `gatesc.f`/`q`, `dynxo.depth`/`f`/`q`, `postins.w`, reading each back (does the console take, clamp
  or refuse it?); and names past the catalog's length or not ASCII, each followed by `,mute=1`: channel
  40 `name=` 20 characters, `name=Ab` and an emoji, DCA 8 `name=ABCDEFGHIJ`, mute group 8 the same, and
  channel 40 `tags=#x`, `fdr=-2.9000000000000004` (truncated, refused, or taken, and the mute set?).
- [ ] **Expect / write down:** for each, which pairs the console applied and to which node: name X
  ______; mute set by the second ______; one name `x,mute=1` or mute set ______; name `L'x` and mute set
  ______; channel 41 muted by the `/ch` one ______ (and which channel's mute changed) ______; channel 41
  muted by the root one ______, channel 40's name and tags ______; channel 40's fader after each of the
  next three (-90 means the console kept or left its context after the unknown key, a send's level
  moved means it descended; -80 / -70 mean it reads that spelling as `send.2`) ______ ______ ______;
  channel 40's fader after the `/ch` one (-60 means it went back to the node the bulk-set was sent to)
  ______; aux 8's tags and solosafe set ______; channel 40's fader after `lvl=abc` (-50: the refused
  value left the context where it was) ______, send 2 changed ______; after `zz=0,ch.40.fdr=-45` (-45:
  back at the root) ______; after `dyn.thr` on a 76LA (-40: the key was skipped, the console still at
  `/ch/40`; unchanged: it went into `dyn`) ______; aux 7 muted ______; dumps captured (aux, bus, main, mtx, dca, fx, input,
  mute group, cfg) ______; models the bus / main / matrix `dyn` (and `gate`) took, of those tried
  ______; `col=18`, `icon=999` taken on this firmware (the catalog's 1..18 and 0..999 may be narrower
  on some) ______; ranges of `trim`, `bal`, `dly`, `tapwid`, `in.conn.in` (per group), the PEQ, sidechain and
  crossover leaves, `postins.w` (taken / clamped / refused past them) ______.
- [ ] **Then:** put channels 39, 40, 41 and auxes 7, 8 back. The bridge refuses the first six while anything is
  restricted, and judges the next four as if the console read them either way (so it refuses them
  while channel 40 is safe); if the console reads them harmlessly, [bridge.md](bridge.md) A16 can say so
  and the rule can be relaxed. Each captured dump can be added as a fixture next to the channel's, its
  leaves then listed for its kind in `wing-bridge-osc.ts` (KNOWN_LEAVES, KNOWN_BRANCHES) with a test
  that the two agree, as DUMP_LEAVES is for the channel. If a bus, main or matrix slot does not take
  every one of the 32 models, the bridge's value rules (VALUE_RULES) must say so per kind. The ranges
  found for `col`/`icon` can make them sure (catalogValueRule takes no integer but a switch's until then). The ranges found for the dump's numbers can make them sure (DUMP_NUMBER_RULES
  takes none but the switches until then: a bulk-set with one of them reads every key after it from
  every context the console may be in). If the console truncates an over-long name and keeps its
  context, on every strip kind, the name rule (nameRule: printable ASCII within the catalog's 16, 8 on
  a DCA or a mute group) can take longer ones; `tags` stays unsure until its form is known.

### 5.1c Assumptions the code makes and no console has confirmed yet

Each is coded to fail safe; the answers decide whether a default can change.

- [ ] **Do (source port):** on the server, `sudo tcpdump -ni any udp and host <A>` while the dashboard's
  Mixer tab loads (requests and replies) and while you move a fader on A's surface (pushes). Again with
  `host <B>` during 5.2, the OSC app reading B and B's surface moving.
- [ ] **Write down:** source port of A's replies ______ and pushes ______; of B's replies ______ and pushes
  ______. If every one is the OSC port (2223), `oscStrictSourcePort` can be turned on (Config tab: "Only
  accept replies from the OSC port"); if any is not, it must stay off.
- [ ] **Do (WING-Q Origin on iOS):** on the server, `sudo tcpdump -A -ni any tcp port 2222 | grep -i origin`
  while WING-Q on an iPad or iPhone connects to the bridge (5.3); same with WING-Q on Android.
- [ ] **Write down:** iOS `Origin` ______ (none, `http://localhost`, an app scheme...); Android ______. If
  the bridge refused it, the Bridge tab's refusals show it too; listing it in `bridgeAllowedOrigins`
  lets it in, and the built-in list can take it.
- [ ] **Do (index leniency):** bridge off, scratch channel 40 unmuted each time, send `mute 1` from an OSC
  tool straight to the console as `/CH/40/mute`, `/ch/040/mute`, `/ch//40/mute` and `/ch/40/$mute`,
  reading `/ch/40/mute` back after each.
- [ ] **Write down:** which of the four muted channel 40 ______. The bridge treats them all as `/ch/40/mute`
  (normalizeBridgePath, the safe side); any the console refuses could be refused by the bridge too.
- [ ] **`\'` in a bulk-set:** answered by 5.1b (`name='L\'x',mute=1`): copy that line's answer here
  ______. Until then a bulk-set with a backslash passes only when it splits the same either way
  ([bridge.md](bridge.md), A16).

### 5.1d Names on the layers (docs/wing-protocol/10-displayed-names.md)

To verify: nothing below was seen by this server yet. On console A, bridge off; before changing them, note
what to put back: the name of the slot used ______, channel 40's name ______, the custom control's label ______.

- [ ] **Do (`|`):** on the console, name a slot of a user layer `|BUBBLE SMOKE`, then `BUBBLE |SMOKE`, then
  `|BUBBLE |SMOKE`. After each, read it back: `wing_dump` of `/$ctl/layer` (or of the branch of that bank and
  slot), and look for the name.
- [ ] **Expect (to verify):** the name is stored as typed, `|` included; the word after each `|` alone is
  highlighted, up to the next space, and no `|` is drawn.
- [ ] **Write down:** path the name is at ______ (none found ______); read back ______ / ______ / ______;
  highlighted ______ / ______ / ______.
- [ ] **Do (width):** name the slot 16 times the same character, for each of `i`, `K`, `M`, `W`, then `n`, and
  count those drawn whole.
- [ ] **Expect (to verify):** about 11 or 12 for ordinary text, more with `i`, fewer with `M` and `W`.
- [ ] **Write down:** drawn: `i` ______ `K` ______ `M` ______ `W` ______ `n` ______; cut or shrunk ______.
- [ ] **Do (length):** on the console, type as many `i` as the slot takes, then as many `é`; read each back.
- [ ] **Expect (to verify):** 16 `i` and 8 `é`, if the 16 bytes of a strip's name hold for a layer's.
- [ ] **Write down:** stored: `i` ______ `é` ______; does a `|` count as one of them ______.
- [ ] **Do (elsewhere):** set channel 40's name to `|Ab Cd` with `wing_channel_set_name`, then a custom
  control's label to the same on the console (both noted first).
- [ ] **Write down:** channel 40 reads back ______, its scribble strip highlights ______; the label highlights
  ______.
- [ ] **If it fails:** a name not found in the node tree can only be judged on the screen: say so.
- [ ] **Afterwards:** put back the slot's name, channel 40's and the custom control's label, as noted.

### 5.2 OSC app on B

- [ ] **Do:** give the OSC app's device a profile on `console: "B"`. Move a fader in the app, then on B's
  surface and on A's surface.
- [ ] **Expect:** the app moves B only; it follows B's surface; it never sees A's changes; A never
  receives its writes.
- [ ] **Write down:** B moved ______; A moved when the app wrote ______ (must be no); app followed A's
  changes ______ (must be no).
- [ ] **If it fails:** the app reaching A: wrong profile match (see `clients[].identity.profile` in the
  Bridge status). Fix the profile, [bridge.md, Per-device profiles](bridge.md#per-device-profiles).

### 5.3 WING-Q on each table (bridge bench 2)

- [ ] **Do:** connect WING-Q on tablet 1 and tablet 2 to the bridge (it lists as `<console name>-BR`, or by
  address). Move a fader on each tablet, then on each console's surface, with meters on.
- [ ] **Expect:** each tablet moves only its table, follows only its table's surface, meters follow its own
  table.
- [ ] **Write down:** tablet 1 on A ______ tablet 2 on B ______; meters follow their own table ______.
- [ ] **If it fails:** a tablet on the wrong table: `clients[].console` in Bridge status; check its profile
  keys (IP, MAC, model).

### 5.4 Sockets WING-Q opens (bridge bench 8, second half)

- [ ] **Do:** on the server run `ss -tn sport = :2222` with one tablet connected; then leave the app and
  reopen it, and run it again.
- [ ] **Expect:** the per-address cap (16) stays well above what WING-Q uses; old sockets do not pile up.
- [ ] **Write down:** sockets WING-Q opens per app instance ______; left open after leaving the app ______;
  after reopening ______.
- [ ] **If it fails:** several sockets or old ones kept: send the count; the cap
  ([bridge.md, Limits](bridge.md#two-consoles-one-bridge-routed-per-tablet): 16 per address, 32 per
  console, 64 in all) must stay above it.

### 5.5 WING Edit on each table

- [ ] **Do:** on the laptop, connect WING Edit to the bridge (raw native protocol on port 2222), first with
  a profile on A, then on B. Move a fader in WING Edit and on the surface.
- [ ] **Expect:** same as 5.3. WING Edit sends no device model: a profile that keys on model only does not
  match it, and the Bridge status `warnings` says so for a model-only profile.
- [ ] **Write down:** on A ______; on B ______; `warnings` with a model-only profile ______.
- [ ] **If it fails:** key the profile on IP and MAC instead.

### 5.6 Safes with different patches (bridge bench 3)

- [ ] **Do:** make ch 1 safe, patched differently on each console. On each tablet, write to ch 1 and change
  its input patch.
- [ ] **Expect:** both writes are refused on each tablet; the blocked list names the right table.
- [ ] **Write down:** refused on A ______ and on B ______; `safesState` of each table ______.
- [ ] **If it fails:** safes only hold if the tablets cannot reach a console directly
  ([bridge.md, What a safe protects](bridge.md#what-a-safe-protects)).

### 5.7 Connection limits (bridge bench 8, first half)

- [ ] **Do:** from one laptop, `nc <server> 2222` seventeen times (keep them open).
- [ ] **Expect:** the first, idlest one is closed, the seventeenth is served, the tablets keep working.
- [ ] **Write down:** first closed at connection number ______; tablets unaffected ______.
- [ ] **If it fails:** close the `nc` sessions; bridge off.

### 5.8 B unplugged (bridge bench 4 and 7)

- [ ] **Do:** (a) unplug B (the cable, not just the app). (b) reconnect tablet 2. (c) move a fader on tablet
  2 meanwhile, then plug B back. (d) power B off, restart the server, make a channel safe, power B on.
- [ ] **Expect:** (a) tablet 2 is disconnected and refused; tablet 1 keeps working. (b) refused within
  about 3 s (connect timeout 2.5 s) with "cannot reach console B" in the blocked list. (c) that move never
  appears on B; tablet 2 reconnects on B. (d) within 30 s B's safes state goes from `resolving` to `ready`
  (at once when a native app connects to B).
- [ ] **Write down:** time to refusal ______ s; stray move reached B yes / no ______; time to `ready`
  ______ s.
- [ ] **If it fails:** a tablet served by A in place of B: never expected; Bridge off, send the status.

### 5.9 MAC-keyed profile (bridge bench 6 and 9)

- [ ] **Do:** key tablet 2's profile on its MAC only, then make ARP fail for it (server and tablet on
  different subnets, or the server in Docker NAT). Then, with an OSC-only app on a device whose ARP entry
  is gone (`ip neigh flush dev <if>`), connect it; later `ping` the device from the server.
- [ ] **Expect:** tablet 2 is held about 5 s, then refused with "MAC address unknown": it never shows
  table A. The OSC app is held, then refused, while the MAC is unknown; after the `ping` it is served by B
  within about a second.
- [ ] **Write down:** hold time ______ s; MAC appeared without a ping after ______ s; with the ping ______
  s; ARP `warnings` present on a server that cannot read the table ______.
- [ ] **If it fails:** a tablet shown table A while unidentified is a bug: send the status.

### 5.10 Show-mode confirmations (bridge bench 5)

- [ ] **Do:** with show mode on: (a) move tablet 2's profile to A. (b) change tablet 2's profile IP.
  (c) turn the bridge off (the tablets are connected), move the profile back to B, turn it on. (d) with a tablet connected, untick
  "Serve native apps", then Cancel; close every native app, wait 30 s and untick it again. (e) turn "Also
  lock scene recall…" off, then on. (f) edit tablet 2's profile: "Only these strips", with one bus.
  (g) give tablet 2's profile the IP of another connected tablet, then Cancel. (h) mark one more strip safe.
- [ ] **Expect:** (a) asked for confirmation, listing tablet 2; confirmed, tablet 2 reconnects and shows A.
  (b) asked too. (c) both are asked, the first with the number of devices that will be disconnected. (d) asked with the number of tablets that will be
  disconnected; nobody connected, not asked. (e) off not asked, on asked. (f) asked: its devices will change less.
  (g) asked, for 1 connected app. (h) not asked. Every route answers `403` with `reasons` until `confirm:
  true`. Moving `host` (console A) is refused with "turn show mode off or the bridge off to move console
  A".
- [ ] **Write down:** (a) asked ______ lists tablet 2 ______; (b) asked ______; (c) asked ______; (d) asked ______ then not ______; (e) asked on ______ off ______; (f) asked ______; (g) asked ______; (h) asked ______.
- [ ] **If it fails:** not asked: show mode off, or the edit made while it was off.

### 5.11 Clean up

- [ ] Bridge off (`wing_bridge_configure`, `enabled: false`), sync off, profiles removed if not wanted,
  show mode as you want it for the next real use. Recall "BENCH-BEFORE" on A and on B if needed.

## Part 6: decisions and numbers to send back

### 6.1 Decision table

The three rows are the ones in [sync.md, Recommended safe configuration](sync.md#recommended-safe-configuration-for-a-show).
Fill the right-hand column from the blanks above.

| Configuration | Verdict, as sync.md states it | The observations that decide it |
| --- | --- | --- |
| `toSlave` + processing scopes | **Ship**, after the bench check (the echo checklist, echo lag under 30 ms) | **Ship** only if all of: 2.1 differing after the real sync is 0; 2.2 follow under 100 ms, `conflicts` 0, `consoles.B.lastEchoLagMs` under 30 ms; 2.4 no differing key and no conflict (rounding); 2.5 A unchanged; 2.6 B follows a recall, A untouched by a recall on B; 2.8 peer `error` after about 14 s, nothing written to A; 2.9 `writes` frozen; 2.10 `errors` 0 and clean compare. **Not yet** if any one fails, or if the echo lag is not under 30 ms (sync.md gives no rule for 30-150 ms: send the numbers). |
| `both` + processing scopes | **Rehearsal only** | Rehearsal only always, per sync.md. **Do not use `both` at all (stay on `toSlave`)** if there is any surprise in echo b (lag over 150 ms), g (push order) or h (coalescing), any `pausedKeys` or "bounced" error in 3.2 to 3.6, or a creeping value in 3.5. |
| `both` + `fader`, `mute` | **Do not use in a show** | Stays "do not use in a show" whatever the result. It is rehearsal-grade only if step 4.3 (sync.md step 9) passes: no `pausedKeys`, no "bounced" error, no jumping fader, identical final values, and 4.4 and 4.5 are clean. Any pause or jump: stay on `toSlave`. |

Echo checklist cross-reference (sync.md, a to k) for the sheet you send back: a = 2.3, 4.2; b, c = 2.2;
d = the box in 4.8; e = 2.4, 3.5, 4.6; f = 2.6; g, h = 3.3; i = 4.4; j = 4.5; k = 2.6 and 4.7.

The bridge has no verdict table of its own: it is "beta" until 5.1 to 5.10 pass on your devices. Write
down every step that did not match the **Expect** line and send it.

### 6.2 Send me these numbers

Copy this block, fill it in and paste it back:

```text
Date / site:
A: model, firmware:            B: model, firmware:
Server version / Node / Docker:

[sync, master=A slave=B]
1.2  differing keys before sync (ch 1 eq):            dry-run keys:
2.1  keys written by first real sync:                 differing after:
2.2  follow time ms (worst):  conflicts:  echoesIgnored rise / writes:
     consoles.B pushesBack / silent / lastEchoBeforeAck:
     consoles.B lastEchoLagMs (list of ~12 values):
2.3  echo per key: gain / freq / Q (yes/no):
2.4  rounding sweep: differing keys (key, value A, value B, step, offset):
2.5  A changed when B moved (yes/no):  needsResync / reason:
2.6  recall on A: keys / echoesIgnored rise / conflicts / seconds:
     recall on B: A untouched (yes/no):
2.7  dyn / gate / filters followed (yes/no each):
2.8  peer error after s:  A responsive:  reason after replug:  cleared by real sync:
2.9  writes before / after panic:
2.10 soak: strips, errors, conflicts, dropped, differing at end, lastError:
3.2  follow A->B ms / B->A ms:  conflicts:  pausedKeys:
3.3  push order OK (yes/no, how judged):  changesSeen rise / drag steps:
     every intermediate pushed (yes/no/partly):  double push after sync write (yes/no):
3.4  conflicts rise:  final A / B:  pausedKeys / bounced error:
3.5  start / end A and B:  creep per hop dB:  step / offset:
3.6  differing after recall A / B:  pausedKeys:
4.2  echo fader / mute / name:  lastEchoLagMs each:
4.3  pausedKeys / bounced / jump (yes/no):  final fader A / B:  mute A / B:
4.4  motor fader settling push (yes/no), delta dB, delay ms:
4.5  DCA shadow: other fader changed when only DCA moved (yes/no):
4.6  fader / send differing keys, step, offset:
4.7  resyncReason / lastEchoLagMs / lastError:
echo d (optional): pushed anyway (yes/no/not tested):

[bridge]
5.0  warnings / lastError:
5.1  OSC app on A ok (yes/no):   5.2 OSC app on B: A moved / app saw A (must be no/no):
5.1c source port A replies / pushes, B replies / pushes:  WING-Q Origin iOS / Android:
     index forms the console took (/CH, 040, //, $mute):  \' honoured (from 5.1b):
5.1d layer name path, | stored / highlighted:  drawn i / K / M / W / n:  stored i / é:
5.3  WING-Q on A / on B ok (yes/no), meters follow own table (yes/no):
5.4  sockets per WING-Q instance:  left open after leaving:  after reopening:
5.5  WING Edit on A / on B ok (yes/no):  warnings with model-only profile:
5.6  safes refused on A / B (yes/no), safesState:
5.7  first close at connection number:  tablets unaffected (yes/no):
5.8  time to refusal s:  stray move reached B (yes/no):  time to ready s:
5.9  hold s:  MAC appeared without ping s / with ping s:  ARP warning (yes/no):
5.10 asked for (a) / (b) / (c) (yes/no each), tablet 2 listed (yes/no):

Anything that did not match an "Expect" line (step, what you saw):
Verdicts you reached from 6.1 (toSlave+processing / both+processing / both+fader+mute):
```

Also attach, if you can: the `GET /api/plugins/wing/sync?compare=1` JSON taken at the end of 2.10 and of 4.3,
the `GET /api/plugins/wing/bridge` JSON taken at the end of 5.8, and the server log from the day.
