# Bridge: tablets and apps through the server

The bridge lets apps connect to this server instead of the console:

- **OSC apps** (TouchOSC, Companion, ...) on UDP `bridgeOscPort` (2223 by default).
- **The console's own apps**, WING-Q, Co-Pilot and WING Edit, on TCP `bridgeNativePort` (2222 by default,
  the native protocol). WING Edit speaks it raw; WING-Q (a WebView app) sends the same stream as binary
  messages of a WebSocket opened on that port — the bridge, like the console, accepts both. With `bridgeDiscovery` on, the server also answers their `WING?` search, so they
  list it next to the console (as `<console name>-BR` unless `bridgeName` is set).

Two reasons to do this:

1. **Fewer connections on the console.** The WING accepts only one OSC subscriber, and 16 TCP clients (24
   from firmware 3.1.1). Through the bridge, every OSC app shares the server's own subscription, and every
   native app shares one TCP connection. Their meters come from the server's own meter stream.
2. **Safe strips.** Strips marked safe cannot be changed by a bridged app. MCP tools and the dashboard are
   not restricted by safes. Show mode guards MCP tool calls only: the dashboard's REST writes
   (`POST /api/plugins/wing/set`, `/bulk-set` and the other write routes) currently bypass show mode, the
   undo journal and read-back verification, so during a show neither safes nor show mode stop a change
   made from the dashboard.

Turn it on from the dashboard (Wing > Bridge), with `wing_bridge_configure`, or in the config
([configuration.md](configuration.md)). Changing it never reconnects the console.

## What a safe protects

The global list reads one of two ways (`bridgeSafesMode`): as a **blacklist** (default), the strips marked are
protected and everything else is writable; as a **whitelist**, only the strips marked are writable — with the
same reach as a profile, `bridgeSafesScope` "mix" or "full" (see below) — and everything else is read-only
for a device no profile matches. The rest of this section describes the blacklist.

Sends belong to their destination:

| Safe | Protects | Does not protect |
|---|---|---|
| Channel / aux N | the strip, and the input it is patched from (main and alt source, both halves of a stereo pair) | its sends and main assigns |
| Bus N | the bus, and every send into it from channels, auxes and buses | its own sends to matrices and mains |
| Main N | the main, and every assign into it | its own sends to matrices |
| Matrix N | the matrix, and every send into it | — |
| DCA N | the DCA | the strips assigned to it |

With `bridgeProtectGlobal` (on by default), as soon as anything is safe, bridged apps also cannot recall
scenes (`/$ctl/lib`) or change `/cfg` — solo included, since it changes what the engineer hears — except
`/cfg/rta`: WING-Q picks the RTA's source there, which changes no sound.

### Per-device profiles

A profile gives one device its own rights. It is recognised by every criterion it gives: IP, MAC address
(read from the server's ARP table, so only for devices on the same network; Android and iOS use a random
MAC per network, stable on a given network) and model (WING-Q sends it, e.g. `SM-X700`; WING Edit does
not). An IP alone matches that IP, a model alone every device of that model, and a profile with no criterion
every device: it is the default. When several match, the most specific (most criteria) wins. Two kinds:

- **Only these strips** (`mode: "allow"`): everything is read-only for the device except the strips listed
  — and, for a bus, main or matrix, every send into it. With `scope: "mix"` (default): the allowed bus,
  main or matrix itself entirely (EQ, compression, inserts, fader...: it is the device's own mix); on every
  send into it, the mixing controls only (level, on, pan, pre/post, pan link); on an allowed channel, aux
  or DCA, only its fader, mute and pan, since its processing reaches every mix. Its inserts can be switched
  on and off and the FX loaded in them adjusted, but which FX is loaded, and that FX's model, stay the
  engineer's (see below). Its own
  outgoing sends — to matrices, other buses and mains — stay read-only: they feed other people's mixes. A channel's `tapwid` stays
  read-only for the same reason. With `scope: "full"`, everything about them: all that
  "mix" gives, the rest of the strip (a channel's or aux's processing, a bus's own sends), and the
  settings of the FX inserted in any of them, channels and auxes included. Which FX is inserted, and
  its model, stay the engineer's there too. Typical: a musician's tablet
  that may only mix its in-ear bus.
- **Extra safes** (`mode: "safes"`): more safe strips for that device only.

**Inserted FX, under a list of the only strips writable** (a profile's, or the global one with `bridgeSafesMode:
"whitelist"`). The rights follow the allowed strip: the settings of the FX (`/fx/N`) inserted in it are
writable, its model (`mdl`) aside, and those of no other FX. Which FX is inserted (`preins/ins`, `postins/ins`)
is the engineer's under both scopes: a device that could choose it would get any FX of the console by inserting
it in its own strip, one another strip uses included. A plain write on the insert node itself, `preins` or
`postins`, is refused too. The bridge reads the inserts from the console: once it answers, then each time any
strip's insert changes there. The right leaves with an FX the engineer moves to another strip as soon as the
console says where it went; what a change gives waits for the inserts to be read again. A push may be lost, or
the console forget the server's subscription, with nothing to show it: at every heartbeat the console answers
(one every 7 s), each listed strip that holds an FX is read again (a few of the others too, in turn, for an FX
moved in unheard, once each listed strip was asked for). So **an FX moved unheard loses its right at the next
heartbeat, once that check comes to its strip (the time such a check takes is below), as long as that strip
answers; if it answers no more, at the second check in a row it leaves unanswered**, up to the third heartbeat;
its device keeps its right meanwhile when nothing moved. The check asks for one insert at a time: a fraction of
a second when the console answers promptly; a slow console (more than 50 ms an answer, the wait in the server's
own queue aside) is given as long a rest after each, for the server's other requests, two seconds in all. The
first read of all the listed strips, no FX being writable until it ends, takes no rest: as long as the console
takes to answer for each insert, one at a time with the server's other requests. The reads a change calls for
take the strips just pushed first, then those that hold an FX, and stand for a check due before them. When more than
two strips were just pushed, they then begin with those that give an FX; one or two are still read first, so that an
FX just inserted does not wait for that check, which starts later by as much (measured: 0.4 s a strip on a console
that answers in 90 ms, 1.6 s in 400 ms, 2 s when others ask for nearly all it can answer; each of their two requests
waits a second at most for the queue). A check that comes due during such a read, while an FX is given, has it
give way: after a second, the request already sent (a second at most) and the rest under way (a second at most),
so within three seconds (three more at most, once, when an FX was just inserted in a strip whose answer was lost: that
strip is asked again first). During a read of strips asked again it waits for the strip being read and no more; during another check,
for that one to end, and as long again (5 s at most); during a read while no FX is given, for that read. What a
read had left is read in the pauses after the checks, what is known of it standing until then: where a check lasts more
than a heartbeat, the next one comes after that pause, which leaves time for a few strips. Measured with fourteen FX
given and twenty-four other strips, nobody else asking: some 13 s for all it had left when the console answers in 90 ms,
26 to 39 s in 200 ms, one and a quarter to two minutes in 400 ms. The strips nothing is known of come first: an FX just
inserted whose answer was lost is given 2 to 11 s after its insert in 90 ms, 3 to 16 s in 200 ms, 3 to 24 s in 400 ms.
What a check had left of the strips that hold no FX is read in that pause too, after those. How long an FX moved in
unheard then takes to be found grows with the listed strips that hold none. Measured with fifteen FX given and 90 ms an answer: others asking for eight things a second, 5 to 18 s with nine such
strips, 4 to 47 s with twenty-four; ten a second, half a minute to two minutes with nine, one to three with fifteen, one to six
with twenty-four, and not at all as long as the queue fills, as when half of those ten are writes. In 400 ms, nobody
else asking, ten FX and twenty such strips: 18 s to two minutes; not before they stop when inserts are pushed every few
seconds there. While some of the listed strips were never read (just added to a
profile, say), a check asks for no insert known to give nothing, which leaves them the time between two checks:
with fourteen FX given and a console that answers in 90 ms, twenty-four strips added are all read in some fifteen
seconds, nine without the checks (20 to 25 s in 200 ms an answer, a minute in 400 ms); in under a minute when others ask for eight things a second, twenty-five seconds
without.

A check waits its turn in the server's own request queue as any other request, unless the queue hinders it: a
request for a strip that gives an FX not sent within a second, or refused because the queue is full, and the
rest of that check goes ahead of the queue. It then asks only for the inserts that give an FX, sixteen at most
since there are sixteen FX, and lets two of the others' requests through between two of its own (one when the
console answers within 50 ms). That is all a check takes from the others when the queue is full: sixteen
requests at most, one in three. They wait longer for it: a request the queue accepted may then not be sent within
ten seconds, and fails with `WING OSC request waited more than 10000ms in the queue without being sent` (one in ten
of those accepted, asked for thirty a second at 90 ms), beside those refused at once as without a check, `WING OSC
request queue is full (max 100)`. Both mean the same: more is asked of the console than it can answer. The other
strips wait for the next check, what is known of them standing meanwhile. Those a change called to read are asked for
again one second, then three, after each answered heartbeat whose check finds the queue still full: an FX just
inserted may give nothing before the queue empties.

A check whose requests each wait less than a second never goes ahead. When it still goes on at the next heartbeat
for that, it asks for no more insert known to give nothing, and that is all: going ahead there, on a console asked
for nearly all it can answer, had the others wait eight seconds instead of one.

How long after the heartbeat's answer the rights leave, measured with sixteen strips that hold an FX and eight
that do not, the sixteen FX all moved unheard just before it. A few draws each, not a bound: the strip a check
begins with, and whether another one was under way, change them by as much as the ranges say, or a little more.

| The console answers in | The server's other requests | First right gone | Half of them | The last |
|---|---|---|---|---|
| 90 ms | none | 0.3 s | 3.2 s | 4.9 s |
| 90 ms | 8 a second (three quarters of what the console can answer) | 0.1 to 1.1 s | 6.5 to 9 s | 9 to 14 s |
| 90 ms | 9.5 a second | 0.1 to 1.2 s | 5 to 15 s | 14 to 21 s |
| 90 ms | 10 a second | 0.7 to 2.6 s | 8 to 11 s | 19 to 22 s |
| 90 ms | 10.5 a second (the queue fills little by little) | 0.9 to 8 s | 3 to 10 s | 5 to 12 s |
| 90 ms | more than it can answer, the queue full | 1.2 s | 3.4 s | 5.3 s |
| 400 ms | none | 0.4 to 1 s | 7 to 8 s | 20 to 22 s |
| 400 ms | more than it can answer, the queue full | 0.4 to 1.6 s | 5 to 13 s | 18 to 21 s |

An FX moved just after its strip was asked for waits for the next check: a heartbeat more (7 s), or the end of a
check that lasts longer and its pause.

The heartbeats go ahead of the queue too, so a busy server is not taken for a silent console. A strip that
does not answer keeps its right at the first check, and loses it at the second in a row that counts (two less
than 5 s apart count as one), so at the second or the third heartbeat; a check stops after two such strips,
and those left are the first read at the next heartbeat. A strip whose inserts are not known gives no FX, and
is asked again apart from the heartbeats. Those that do not answer take turns, the one asked the longest ago first,
whether or not they ever answered: one of them a second after one has just lost its right, or answered again, then
later and later, up to every 24 s for one, 12 s for two and 8 s for three or more. A turn that comes due during a check
follows it at once, and two are asked for when it comes that late; the time this server's requests wait for its queue
does not count, so the busier the console, the fewer turns. So a strip that answers again, or for the first time, gives
its FX once its turn comes, measured with fourteen FX given (seventy draws or more a row; the longest, not a bound):

| The console answers in | Others ask for | Silent strips (that one included) | Its FX is given within |
|---|---|---|---|
| 90 to 600 ms | nothing | one or two | 50 s, 42 s up to 400 ms |
| 90 to 600 ms (four FX in 600 ms) | nothing | three or four | 60 s |
| 90 to 400 ms | nothing | five (six FX in 400 ms) | 75 s |
| 90 to 400 ms | nothing | ten | a minute and three quarters |
| 90 ms | nothing | twenty (two FX) | three minutes and a half |
| 90 ms | eight things a second | one or two | 65 s, 40 s four times in five |
| 90 ms | eight things a second | three | a minute and a half |
| 90 ms | eight things a second | four | two minutes |
| 90 ms | eight things a second | ten | five minutes |

When others ask for nearly all the console can answer, a silent strip may be asked for once in several minutes. Each one
asked for keeps everyone else's requests waiting for up to a second, then for the queue to empty: with four that never
answer and others asking for eight things a second of a console that answers in 90 ms, two to five are asked for a
minute, half of those requests are answered within 0.3 s, and one in twenty takes more than 0.8 to 1.8 s, where all but
one in twenty take less than 0.4 s with none silent. Inserts pushed without end leave no time between two reads: a
silent strip whose turn it is is then asked for at the end of the read those pushes call for or, when that read makes a
check too, right after the strips that hold an FX, even if another check is due by then (it waits up to two seconds for
each); alone, it then gives its FX within three quarters of a minute of answering, in 100 to 400 ms an answer. One
whose insert the console says changed is read first, or after the strips that give an FX as said above, once the
read under way ends: a check of fourteen FX lasts up to six seconds on a console that answers in 90 ms, twenty in
400 ms. It comes after those that hold an FX when its last read went unanswered, so that one pushed without end
and never answering keeps none of them from being read. When changes may have gone unheard (the console silent for one heartbeat,
then back; the server's subscription interrupted, or just opened; a scene loaded), what was read is forgotten
first: no FX is writable, and all of `/io/in` is protected where a channel or aux is safe, until both are read
again, a fraction of a second when the console answers. After a scene, the inserts are read once more 1.5 s
after its last push: the console may announce it before it has applied it. An FX read in two listed strips at
once is writable in neither (its move was missed), until a later read finds it in one: a second later, two
more after that, then at the heartbeats only.

**The safes do not protect `/fx`.** Marking a strip safe protects its inserts (which FX, on or off), not
the settings of the FX inserted in it, in the global list as in a profile's extra safes: a device those
alone apply to can still turn any FX's settings, and change its model. To keep the FX from a device, give
it a list of the only strips it may change.

A device no profile matches gets the global list. Global safes apply to a profile too, except an "only these
strips" profile with **Also apply the global safe strips** unticked (`applyGlobal: false`): its list then wins,
even on strips safe for everyone else — the setup where every bus is safe for unknown devices and each
musician's tablet is given its own bus. Outside its list it stays read-only either way. The Bridge tab lists
connected apps with their MAC, model and profile, and creates a profile from one in a click. While a
device is first identified (a few milliseconds, when a profile keys on MAC), its writes are refused, never
let through.

How identities are kept: a device's MAC is read from the server's ARP table when it is first seen and
refreshed every minute (every second while a profile needs it and it is not known), for every connected
client in turn, the longest unanswered first, even one that sends nothing meanwhile. On Linux the table is read from `/proc/net/arp`, with no
process started; elsewhere, or where that file cannot be read, from `arp -n`. A MAC once known is
kept when a refresh finds nothing (the ARP entry aged out while the tablet was idle), for 5 minutes
after the ARP table last showed it there, no longer: datagrams forged from the IP of a device that left
are not taken for it beyond that. A client whose MAC so aged (a tablet quiet for minutes, which
nothing looked up meanwhile) is identified again as a new one: held (writes refused) from then and
looked up at once, never judged as a device with no MAC before ARP has answered. Only if ARP then
answers none is it served as unknown (the global safes on one console; refused when a profile keyed
on MAC routes to B), and the status warns that profile's MAC is no longer in the ARP table at that IP,
for as long as ARP keeps answering none there and 5 minutes after (a lookup that started before the
MAC aged and answers none after warns too). Another MAC answering at that IP replaces it at once, as when DHCP
hands the IP to another device (and a profile's MAC pinned there, see below, is unpinned). These ages
(and the 5 s hold, and a native tablet's wait to be identified) run on a clock that counts what the
monotonic clock counts, so a wall clock set back (NTP) keeps no MAC or pin young, plus how far the wall
clock ran ahead of it, once that lead is over a second past its lowest (a suspend, which the monotonic
clock does not count; a step ahead): a MAC found before a laptop slept is looked up again, not kept
pinned to an IP DHCP may have handed on. Two corners: a suspend while the wall clock is set back
counts only what is left of the lead (a 10-minute sleep and a 1-hour step back: none of it, as with the
monotonic clock alone), and a step back then forward again (-1 h, +1 h) counts an hour that did not
pass (a MAC looked up again sooner). Lookups are paced and budgeted on the monotonic clock alone. Identities are cached per
IP and user agent: 8 user agents per IP and 256 IPs at most, so many user agents from one IP push out
only that IP's own entries. A client whose entry was pushed out (or a new one at a known IP) is routed by
the MAC the ARP table showed at its IP in the last minute, if any, while it is looked up again; one
older than that is not trusted for routing (the IP may be another device's by now): it is being
identified, as a new client. The client caps (below) still count it as that MAC's for 5 minutes. At most 4 ARP lookups run
at once, one per IP at a time (an IP is looked up once a second at most), and 10 a second for IPs not
seen before, so datagrams from many forged addresses cannot make the server read its ARP table without
end. 2 more are kept for tablets holding a native (TCP) session and IPs a profile names, which the
per-second budget does not hold back, so a crowd of forged addresses cannot lock those out. Newcomers
at a full OSC house (see below) have a lane of their own: the whole neighbour table is read
(`/proc/net/arp` on Linux, one `arp -an` elsewhere, `arp -a` on Windows, `arp` run from its system
path, never from PATH), one read at a time, each starting at least 200 ms after the one before (5 a
second, evenly), and given up after 2.5 s. Each read answers every newcomer waiting (up to 1024), and
for 400 ms its MACs answer any newcomer at once, without waiting nor needing a place among those
waiting. A flood of forged newcomers thus neither reads the table more than 5 times a second nor
takes the others' lookups, and a tablet a profile names by MAC among them, which the table holds (it
asked for this server's address before sending), is answered within about 200 ms however many forged
addresses wait (tested at 20 000 new ones a second). One that is not in the table yet waits for the
next read if there is room among those waiting, else its datagram is dropped and it is asked for again
at its next one. Only a MAC found is kept in the shared cache: forged addresses answered none leave nothing
there (they are answered none again for a second from a small map of their own). One whose profile
names its IP (with a MAC too) is looked up in the 2 reserved ones, and one named by IP only is known
at once. A client
past those caps is still being identified, and is looked up at its next datagram or the next second's
turn; the 5 s hold counts from when it was first seen, so it is refused once that is over, like a client
whose MAC ARP does not know. A resolved identity re-routes the clients at its IP only.

**Profiles are not authentication.** IP, MAC and model are all chosen by the device: anyone on the tablet
network can set a static IP, clone a MAC or send another model in its user agent, and get that device's
rights and table. Use profiles to keep honest devices apart, and the network (a separate tablet VLAN or
SSID, see below) to keep others out. Prefer profiles giving both IP and MAC for anything routed to table
B: a model alone matches every tablet of that model, and only WING-Q sends one (see "Two consoles").

**On the OSC port, a profile is no boundary at all.** UDP is not authenticated: a datagram claims its
source IP, and the MAC the bridge matches is the one the ARP table holds for that IP. So a profile's
rights (an allow list, a whitelist, `applyGlobal: false`, its table) belong to whoever sends from its
IP, the forged datagram of any host on the network included. On OSC, the global safe strips apply to
every source no profile names by IP or MAC; a profile that relaxes them for an OSC app relaxes them
for anyone who can send as that app's IP. Only the network (filtering forged source addresses, a
separate VLAN) keeps that out. The native port is TCP: a connection's address cannot be forged without
taking the IP over, which a MAC-keyed profile does not prevent either.

**An "allow" profile restricts only the devices it recognises.** With no global safe strips (blacklist
mode, empty list), every other device may change everything, scene recall included: a guest, but also
the musician's own tablet through an OSC app or WING Edit (no model sent), or sending another model. The
bridge status shows a warning in that case. Make the global list a whitelist (`bridgeSafesMode`
"whitelist", so unrecognised devices may change only what it lists) or mark strips safe, and key the
profiles on IP and MAC.

A refused write never reaches the console. The app is sent the real value right after, so its control
snaps back. While anything is restricted for an OSC app, its writes must name plain nodes: every address
segment a name or index (`$` allowed in front), never a pattern (`*`, `?`, `[...]`, `{...}`), `.`, `..`,
a sign, a decimal point or a space; every index, at the strip or deeper, 1 to 3 digits (`5`, `05`, not
`5a`, `-5`, `0x5`, `3-` or `4294967299`; only the console's own EQ bands under `eq` or `peq` (`1g`,
`3f`), dynamics band leaves under `dyn` or `gate` (`1-thr`) and `MX1`..`MX8` besides); a strip's index
(after `ch`, `aux`, `bus`, `main`, `mtx`, `dca`, `$`-prefixed or not) within the strip's range
(`/ch/1`..`/ch/40`, not `/ch/41` or `/ch/261`); and a bulk-set written as this server's encoder or the
console's own dump writes it: quoted values whole (`name='a,b c'`, not `a'b`), backslashes only to
escape a quote or a backslash inside quotes (`name='L\'orgue'`), no double quote, outside quotes only
printable ASCII without space, `;` or `=` (no control character or line break), no whitespace around a
pair or its `=` (`name= 'x'`: the console might not take that quote as one), and no empty pair (a
dump's last comma is fine) — the console could read those as other nodes or other pairs than the safes
judged. Whether the console honours `\'` is not known: a bulk-set with a backslash must split into the
same pairs whether it does or not, so an escaped value passes alone or last (`fdr=0,name='L\'orgue'`),
not before other pairs. A bulk-set's keys are placed the way the console reads them: each from
the context the keys before it built (after `ch.1.mute=0`, `send.3.lvl` is `/ch/1/send/3/lvl`; a key
with N leading dots first pops N segments), so every node it really writes is judged; a key popping
past the node the bulk-set was sent to cannot be placed. While anything is restricted, a bulk-set must
be sent to the root or a branch node the parameter catalog or a real dump shows (not a leaf such as
`/ch/1/fdr`, nor an unknown node), and its keys may only descend through such branch nodes: a key
through an unknown one (`zz.a=1`, `mute.x=1`) cannot be placed, as the console might skip it and read
the next keys from elsewhere. Nor can a key writing a branch as a leaf (`.5.send=1`), nor one through a
send, main assign or EQ band that does not exist (`send.99`, `send.0`, `main.9`, `eq.99g`: sends
1-16 and MX1-MX8, mains 1-4, bands 1-6). A pair is **surely there** only with evidence, a leaf that
does not follow a model, and a value the console takes. Evidence: a leaf shown for its own strip kind,
by the parameter catalog or a captured dump (only a channel's so far): nothing is inferred from one
kind for another, so an aux's `fdr`, a DCA's `pan` or a bus's inserts are not sure, nor a channel's
`busmono`. Model: a processing slot holding a `mdl` (`dyn`, `gate`, `eq`, `flt`) has the leaves of the
model loaded in it (a 76LA in `dyn` has `in`/`out` and no `thr`, a DEQ2 `1-thr`, an LA-2A no `gain`),
so only its `on` and `mdl` are sure, whatever the catalog or a dump lists. Value: a number written as
the console or `String(number)` writes one (a minus but no plus, no leading zero, not `-0`, no exponent,
at most 6 digits before the point, 22 decimals and 17 significant digits, and past 6 decimals only the
shortest text of its value, as `String(number)` writes it: `-2.9000000000000004` yes; not `+5`, `007`,
`1e-7`, `0.0000001` or 50 zeros, nor `-144.00000000000001`, which a parser may round past the range's
edge, nor the `k` form `1k50`), in the catalog's range, `-oo` (lower case) for a level only; an
integer only for a switch (`mute`, `on`, a send's `plink` 0..2): no other integer range is on record
(`col` 1..18 and `icon` 0..999 are the catalog's, unmeasured: bench-test 5.1b), nor any without one; for a
dump's leaves the catalog lacks, only `0`/`1` for a switch (`solosafe`, `inv`, `peq.on`, an insert's
`on`): no other number there has a range on record (`trim`, `bal`, `dly`, `tapwid`, a PEQ band, a
sidechain, the input index, which depends on the group), so none is sure until bench-test 5.1b
measures them; a listed name (an enum's, a dynamics model of the 32, an I/O group, a value a
captured dump holds); a `name` within the catalog's length once unquoted and unescaped (16
characters, 8 on a DCA or a mute group: a longer one, or UTF-8 counted in bytes, the console may
truncate or refuse), bare only of the characters the encoder sends bare (letters, digits, `_ . + - /`:
the console strips whitespace from a bare value), else single-quoted printable ASCII (`'Acoustic Gtr
12'`; `\'` and `\\` one character each); no other text, `tags` included. Anything else may be
refused by the console (`send.3.lvl=x`, `solosafe=9`, `in.set.dly=999999`). It must
also have its index in range, and every segment of its key spelt as the console writes it (not
`Send`, `send.02`, `$send` nor `send.mx1`: whether the console reads those as `send.2` is not known).
After any other pair (`ch.1.zz=0`, `dca.2.pan=0`, `ch.1.dyn.thr=0`, `send.3.lvl=x`), the console may
have skipped it and kept its context, gone back to the node the bulk-set was sent to or to the root,
or stopped wherever it was descending. From then on, for the rest of the bulk-set, every key is also
read from each context the console may be in, and the node it names there is judged too, unless the
console has no such node at all (a root name `GET /` does not list, `/lg`; a strip index out of range
or no index, `/ch/lg`), read as the safes read a path (`$`, case and an index's leading zeros do not
count: `/$CH/05` is `/ch/5`, so `zz=0,$main.1.fdr=-90` sent to `/ch/2` is judged as `/main/1/fdr`
too, and `2.send.1.lvl=0,.zz=0,5.fdr=-90` sent to `/$ch` as `/$ch/5/fdr`): `ch.1.zz=0,main.1.fdr=-90` sent to the root is judged as `/main/1/fdr` too, so
is `zz=0,main.1.fdr=-90` sent to `/ch/2` (from the root), `send.2.zz=0,lvl=0,fdr=-90` sent to `/ch/5`
as `/ch/5/fdr`, the known `lvl` between them notwithstanding, `2.send.1.lvl=0,.zz=0,5.fdr=-90` sent to
`/ch` as `/ch/5/fdr` (read from `/ch` again), and `main.2.eq.on=1,...ch.1.dyn.thr=0,..1.fdr=-144` sent
to the root as `/main/1/fdr` (`thr` skipped by a model without it). A key popping past the root from one
of those contexts is read from the root, past the node the bulk-set was sent to also from that node
(`1.fdr=0,.2.fdr=0` sent to `/aux` is `/aux/2/fdr`, judged, not refused); the bridge's own reading of a
key popping past that node still cannot be placed. A bulk-set the console may read from more than 8
contexts, or that may write more than 256 nodes besides its own, cannot be placed. While every pair
names a node the console surely has, nothing else is judged: the console's own dumps rely on its
descending (`in.set.trim=0,inv=0`), and judging other contexts there refused ordinary bulk-sets
(`ch.1.fdr=1,mute=1` at `/ch` whenever a bus was safe). How the console reads a key it has no node for
is not verified (bench-test 5.1b); this judging covers both readings above. Its cost falls on allow
profiles and whitelists, where most nodes are protected: after a pair that is not sure (`tapwid=100`,
`col=12`, a bare `name=Lead?`), a key that hops elsewhere is also judged from the root and the node sent
to, so `/ch/1 "tapwid=100,send.1.on=1,.2.on=1"` is refused for a profile allowing channel 1 alone
(`.2.on` read from `/ch/1`, where the console may still be, is `/ch/2/on`), and so is `col=12,main.1.on=1`
(`/main/1/on` from the root). To send such a set, put the sure pairs that hop (send and main assigns, `fdr`, `mute`) first and
the unsure ones last (`send.1.on=1,.2.on=1,..tapwid=100`, `main.1.on=1,..col=12` pass), or send the unsure pairs as a bulk-set of their own, or as plain writes. A lone `a=b` (no comma, not starting with a
dot) written to a text parameter (`/bus/1/name`) is that parameter's value, judged as a plain write. A bulk-set (one `s` or `S` string with `key=value` pairs)
longer than 16 KB, with more than 512 pairs or keys nested more than 8 below its node, sent to an address longer than 256
characters, or a message with more than one argument where one of them assigns (`"fdr=-90"`), is not
split up and judged as a write nobody can place (none of its pairs is judged); below that, a bulk-set is
judged pair by pair, up to its first key naming a path longer than 256 characters or holding a segment
longer than 24 (`$` x 13 000 + `send`; the longest real path, `/ch/40/send/MX8/plink`, is 21), which
cannot be placed either. Verdicts on paths are remembered (4096 at most, then all forgotten), never on
a longer one. An address with a trailing or doubled slash (`/ch/2/`, `/ch//2`) is the node it names. A whole strip pasted (a channel's dump is about 263 pairs, 2.1 KB) is refused while
anything is restricted: its `dyn`, `gate`, `eq` and `flt` leaves follow their models, so after them the
console may be in more contexts than can be judged (and from some, a later `.5.on` lands on another
channel); send it in a few bulk-sets of one section each, or write it with nothing restricted. A
section cut from a dump starts with a key popping out of the section before it (`..gate.on=1`), which
pops past the node sent to and cannot be placed: drop the leading dots of each section's first key
(`gate.on=1,mdl=...` sent to `/ch/1`), or send the section to its own node with its keys bare
(`on=1,mdl=...` sent to `/ch/1/gate`). Judging stops at the first pair nobody can place
(the whole write is refused then), and text the bridge cannot split as the encoder writes it is
refused before any pair is judged. Such writes are refused; a refused bulk-set logs its first 8 paths and how
many more, and reads back at most 16. Refusals are listed in the Bridge tab and in `wing_bridge_status`.

**Safes only hold if the apps cannot reach the console directly.** Otherwise a tablet can pick the console
itself in its list, or type its address. Put the console on a network the tablets cannot reach (a second
network interface on the server, with `bridgeBindAddress` set to the tablet side, a VLAN, or a firewall).

**Web pages cannot drive the bridge.** A browser lets any web page open a WebSocket to the native
port, so the bridge refuses, with 403, a WebSocket whose `Origin` is a web page (`http://` or
`https://`) other than WING-Q's own (`http://localhost`, or `https://localhost` as newer Android app
shells send), and one whose `Origin` is `null`: that is what a sandboxed iframe on any web page sends.
An `Origin` longer than 200 characters, or that is not an origin at all, is refused too. Native
clients sending no `Origin`, and pages of a non-web scheme (`file://`, an app's own scheme), are
served. An app that sends another web origin, or `null`, can be let in by listing it in
`bridgeAllowedOrigins` (plugin config, e.g. `["https://ipad.local"]` or `["null"]`; read on every
connection). Entries are origins only, `scheme://host[:port]`: a path, query or wildcard is refused
when the config is saved; case, a trailing slash and the default port (80, 443) do not count. A
refused page shows in the Bridge tab's refusals. In show mode, emptying the list, or taking away the
origin of a connected app, is refused.

**What the client caps guarantee.** The native port holds 64 tablets (32 per table, 16 per address).
When a cap is reached:

- A device a profile names by IP or MAC (by MAC: at the IP the ARP table last showed it, for 5 minutes
  after it last did, which it does every minute for a connected device even while idle, as long as
  it is still in the table) is never let go for one no such profile names; the newcomer is refused
  instead. An IP a profile names counts while its MAC is not known yet.
- A tablet no profile names is protected against a crowd from fewer addresses: the tablet let go is the
  least recently active one of the address holding more connections than the newcomer's (the newcomer
  counted), or of the newcomer's own address. Connections flooding in from a few addresses make room
  from their own.
- When every address holds as many as the newcomer's (one each, say), nobody is let go: the newcomer is
  refused. A crowd from as many addresses as there are slots (about 30 on one table) therefore locks new
  unprofiled tablets out, but never pushes a connected one out.
- A newcomer a profile names by IP or MAC gets in even then: the least recently active unprofiled
  connection of the most crowded address makes room. When every connection is a profiled device's, it
  takes the place of one only from an address holding more than its own; at a tie it is refused.
  That is for its first connection only: once its address holds one, its further connections make room
  from its own (the least recently active), never from unprofiled tablets at a tie.
- Native connections have no notion of "in use": past a per-address cap, the least recently active
  connection of that address is closed for the new one, whatever it is doing.
- No tablet is let go before the newcomer is served (routed, and its table's connection open): one that
  is then refused, never identified, or whose table cannot be reached costs no one their slot. While
  being identified, tablets are capped apart (64, by the same rule).

These rules count source addresses. On a shared Wi-Fi, one machine can take dozens of addresses, so the
only real protection is a profile naming each tablet by IP and MAC (and a network the public cannot
join). Known limits, by design:

- Native: a crowd from about 40 distinct addresses or more (32 on one table, 64 for both) holds every
  slot and locks new unprofiled tablets out until it leaves; profiled ones are let in by closing a
  crowd member.
- Native: a silent raw-TCP client (WING Edit) still being recognised can be kept out by a churn of
  half-open connections from about 100 addresses (the handshake cap is 64).
- OSC: forged UDP from an app's own IP can still disturb that app (take its address's free slots, write
  or subscribe as it, with its rights); only network filtering stops that.

A connection must become a tablet (raw TCP recognised, or its WebSocket upgrade done) within 2 s, and
at most 64 may be on their way at once (16 per address, the oldest closed first; past 64, the oldest
from the address holding the most, and with 64 addresses holding one each, the new one is closed).
On the OSC port, 64 apps are held (8 per address) and, when all are taken, the same rule applies:
the least recently seen app of an address holding more, a profiled device never for an unprofiled one,
and with every address holding one, the new app is ignored (a profiled one still gets in, for an
unprofiled app, when its address holds nothing yet; its further clients make room from its own). A new
app whose address is not known yet is first identified: while a profile keys on MAC, its datagram is
held until its address's ARP lookup answers, then handled once more, so a tablet a profile names by
MAC gets in on its first datagram. With 16 addresses held already (a flood), it is not held but
identified all the same, so its next datagram is decided knowing it. At most 16 addresses are held, each with 3 datagrams kept in order:
the first (an app's subscription, often) and the latest 2. That is 3 per address, not per app: the
apps of one device share them, each datagram replayed for its own client. Those in between are
replaced and counted dropped. A write held for an app that was served meanwhile (a slot freed) is
stale: it is dropped, not replayed over the newer value (its subscription and reads are replayed).
Two new apps of one device replayed together at a full house take one place between them where every
address holds as many apps: the second makes room from its own device (the cap's rule above), so the
first is let go; the device's apps get in together only where another address holds more. An address
whose lookup has not answered within 5.3 s is released and its datagrams are dropped: more than an ARP
lookup (2 s) or two reads of the neighbour table one after the other take (each given up after 2.5 s).
A newcomer coming just after a slow read started waits for that read, which answers it at once if it
found its MAC, else for the next read, started 200 ms after the last at the earliest: behind a read
that takes 2.5 s, up to about 5 s. An IP a profile names counts as known at once when that
profile names no MAC. When it also names a MAC, the IP counts as known only once ARP finds that MAC
there, so a forger at an absent device's IP is not taken for it (the address is held and looked up
like any newcomer's, in the reserved lane). A `/%port/` reply-port prefix may open at most 2 reply ports per address and 4 new ones per
address in 10 s, so it cannot aim the bridge's pushes at many ports. A held newcomer is charged its
reply port once, when admitted. Only distinct new ports count against those 4: a port the address was served on in the
last minute (the 8 it used last) is not new, so forged datagrams from an app's address cannot use up
the app's own window. At the per-address caps (8 clients, 2 reply ports, remembered ports included),
the least recently seen client of that address makes room for a new one, unless it is an app in use:
subscribed, answered by the console, past its first 2 datagrams and seen in the last 10 s. When every
one is in use, the newcomer is ignored, profiled address or not, unless it is a profiled address's
arriving on a reply port that address was served on in the last minute (its app restarted): then the
least recently seen one goes. Every such let-go is in the listener's last error. So one-shot senders (a
fresh socket per message) all get through, forged subscribers that are never answered cannot hold an
app's address, and forged datagrams (even from a profiled IP) never push an app in use out; at the
global cap either, an app in use is never let go for a newcomer from its own address. "In use" is
gameable: a forger that sends 3 datagrams (a subscription and a read the console answers), then
renews its subscription every 10 s, holds a slot as an app does, so 8 forged ports at an unprofiled IP doing that lock out an app that starts there later
(2 reply ports do the same for `/%port/` clients). An app that only polls (never subscribes) is never
in use, and any newcomer from its address may take its place.
A tablet with more than 256 requests waiting for replies (`MAX_PENDING_PER_SESSION` in
`wing-bridge-native.ts`) is let go rather than paused: each `0xdc` byte is a request, so past that it is
flooding. WING-Q and WING Edit read the root once at start-up, then single nodes (A5, A9), far below it;
a third-party client that pipelines more requests than that before reading the replies would be let go
on every connection. While 2048 requests wait on one table's connection, the tablets asking are not read
until it drains.

## How native apps share one connection

The native protocol keeps a "current node" per connection, moved by navigation tokens (to an id, to the
root, up, to a child by index or name), then reads or writes it (see
[wing-protocol/03-native-binary-protocol.md](wing-protocol/03-native-binary-protocol.md)).

- Each tablet keeps its own position. Each request or write goes upstream as one self-contained unit:
  the position (`0xd7 id`, or the tablet's exact steps), then the action.
- Replies come back in request order. Definition listings and the closing `0xde` go to the tablet that
  asked. Values go to every tablet: they are state, as the console's own change pushes are.
- An accepted write is passed on to the other tablets at once, then read back so everyone settles on
  what the console stored.
- Safes are written as paths, but native apps address nodes by id. The bridge maps ids to paths by
  listing node definitions: the protected subtrees and every node above them. While that map is being
  built (when the first tablet connects, and again when the safes, a safe strip's patch, or a processing
  model under it change), native writes wait. A write the bridge cannot place (unmapped relative steps)
  is refused while anything is safe.
- Meters: each tablet's meter request is added to the server's own subscription, and every frame is
  re-cut into each tablet's packet (its report id, its groups, its order).
- If the console connection drops, the tablets are disconnected so they reconnect and resync.

## What captures confirmed, and what is still open: the beta label

Captured 2026-10-31 on a WING Rack (fw 3.1.1) with WING Edit (macOS) and WING-Q (Android, Galaxy Tab
S8), writes blocked (`npm run wing:capture`, see the capture section of the protocol doc):

| | Finding |
|---|---|
| A1 | **WING Edit: raw native protocol on TCP 2222. WING-Q: a WebSocket on `ws://<console>:2222/`** (origin `http://localhost`, no compression accepted by the console), whose binary messages carry the same native stream, channel selects and escapes included. Both use discovery on UDP 2222. |
| A2 | WING-Q lists the relay's entry (own name, derived serial) next to the console and connects to it. |
| A3 | Token table and definition records as documented: no unknown token, no unparsed record in ~180,000 tokens. |
| A4 | The console pushes changes to every connection without a request. |
| A5 | One read on the root answers the whole tree (~30,000 values, `0xd7 id value` pairs) then `0xde`; a read on one node answers `0xd7 id value 0xde`; a definition request on a leaf answers its own record then `0xde`. |
| A9 | Both apps navigate by id only (one root read at start-up). WING-Q re-selects channel 1 before every message. |
| A10 | Meter report ids are renewed every ~4–5 s; WING Edit does not re-select channel 1 as a keepalive. |
| A11 | Both apps announce a UDP port on channel 3 (WING-Q too, despite the WebView) and ask for V2 strip groups (`channelV2`, `busV2`, ...) and `source`. The console sends meters from UDP 2222; the bridge does the same when discovery is on. |

Still open (need writes, so a scratch parameter and your go-ahead): **A6**, whether the console echoes a
write to the connection that made it (if it does, tablets just get the value twice); **A7**, whether OSC
`/#<hash>` addresses are native ids (until then `/#` writes are refused while anything is safe); **A15**,
whether changing a processing model renumbers the nodes under it (re-mapped in any case); **A16**, how
the console reads an OSC bulk-set through a node it does not have (`zz.q=1,name=X`, `zz.a=1,mute=1` sent
to a scratch strip: are the later pairs applied, and where?), with whitespace before a quote
(`name= 'x,mute=1'`: one value or two pairs?), whether it honours `\'` in a bulk-set it is sent (and
how it reads `\\` right before a quote), and what it does with a send that does not exist or a branch
written as a leaf (`40.send.99.on=1,.41.send=1,mute=1` sent to `/ch`: which channel is muted?), where
it is after a key it has no node for (`send.2.zz=0,lvl=0,fdr=-90`: kept, left part way down, back at
the node the bulk-set was sent to, or descended?), whether it reads `Send`, `send.02` or `send.mx1` as
`send.2` / `send.MX1`, and which leaves the strips other than a channel have (only a channel's dump is
captured: `tags`, `solosafe` on an aux, `pan` on a DCA), which leaves each processing model has, and
whether a pair with a value it refuses (`send.3.lvl=x`) moves its context. Until then the bridge refuses the first ones
while anything is restricted, and judges the others under every reading (see the strict rules above).
Bulk-sets to nodes no captured dump or catalog entry shows (`/aux/1 "fdr=0,in.set.trim=3"`, `/bus/1
"dly.on=1"`, `/fx/1 "mdl=HALL,…"`, `/cfg "solo.mute=1"`, `/io/in/LCL/1 "name='x',g=20"`, `/mutegrp/1
"mute=1"`) are refused while anything is restricted: capturing those dumps (bench-test 5.1b) is what
lets them through.

## Deployment notes

- **Ports.** The bridge takes the console's port numbers on the server's address (2222 TCP and UDP, 2223
  UDP). Nothing else on the server may hold them. When the console is on the same machine (fake-wing),
  use other ports, e.g. 3222 and 3223, and leave discovery off.
- **Docker.** On Linux, use host networking: discovery needs broadcasts, and meters go back to each
  tablet's address. In NAT mode, publish `2222/tcp`, `2222/udp` and `2223/udp`, set `bridgeAdvertiseHost`
  to the host's address, and have tablets enter it by hand (broadcasts do not reach the container).
  Docker Desktop rewrites client addresses: not suitable.
- **Console connections used.** The server's own OSC client and meter connection, plus one TCP connection
  while at least one native app is connected (closed 30 s after the last one leaves).
  With a table B in use (see below), add for B: an OSC client (the same one sync uses, opened while sync
  is on or any profile is routed to B), one TCP connection while a native app is on B (same 30 s
  linger), and a meter connection while a native app on B streams meters.

## Two consoles: one bridge, routed per tablet

With two consoles on the network (table A, the server's own console `host`; table B, the second console
set in the Sync tab as `sync.peerHost`), one bridge can serve both. Each device profile says which table
it uses (`console: "A"` or `"B"`, set with the "Table" selector in the profile editor or
`wing_bridge_set_profiles`), and `bridgeDefaultConsole` (`A` by default) serves devices no profile
matches. Sync itself may stay off: the bridge only needs B's address.

- **Everything goes to one table.** A device routed to B is served by B only: OSC reads, writes and
  pushes, native tokens, the node map, readbacks, meters. It never sees a value from A, and A never
  receives one of its writes. Pushes and native fan-out reach only the devices on the table they came
  from.
- **Safes are checked on the device's table.** Strip numbers are the same, but the input patch (used to
  protect a safe channel's source) is read from that table: a safe channel patched to A3 on A and A7 on B
  protects A3 on A and A7 on B. The strip names in the profile editor are A's.
- **Native apps.** The bridge opens one console connection per table, when a native app on that table
  connects, and keeps one node map per table (for the table's address it was built at: if B's address
  changes, even while no tablet is on B, the map is dropped and rebuilt; a map learned from the tablets'
  own listings while nothing was safe is tied to the address the same way). A native session is tied to a
  table once the device is identified (MAC, model); until then its traffic is held (up to 5 s), then it
  is refused. This hold only happens while some device is routed to B: with everything on A, a tablet is
  served at once and only its writes wait for its profile, as with a single console.
- **Identification decides the table.** While a profile keys on MAC and the device's MAC is unknown
  (ARP not answering: another subnet, a router or Docker NAT in between, no `arp` tool), a device whose
  table depends on it is held for 5 s, then refused (as is one the ARP lookup caps did not reach in
  that time) — never sent to the default table, which could be the
  wrong one. OSC apps are held the same way: nothing of theirs goes to any table meanwhile, and they hear
  no table's pushes. When an identity changes (the MAC appears, another device takes the IP), the
  clients connected from that IP are re-routed at once. The bridge sends nothing to a device to make its MAC appear:
  an OSC app that only listens (or sends rarely) is looked up again every second on its own, and served
  as soon as the server's ARP table has learned its MAC (from whatever traffic the system exchanges with
  it). If no lookup ever finds a MAC while a profile keys on one, `warnings` says so.
- **Fail closed.** If B is not set (no `sync.peerHost`) or cannot be reached, devices routed to B are
  refused (OSC writes are blocked with the reason, native sessions are closed): never served by A
  instead. A table that does not answer a connection within 2.5 s (unplugged, powered off) is given up
  on: its tablets are closed with "cannot reach console B" in the blocked list, and they reconnect and
  are routed afresh. A native write made while its table's connection is still opening is sent only if
  that takes under 2 s, otherwise dropped and counted as refused: a write never lands late on a table
  that comes back. A write dropped that way is read back once the connection opens, so the tablet's
  control snaps back to the table's value. The same applies to table A. Saving a profile on B, or `bridgeDefaultConsole: "B"`,
  without `sync.peerHost` is rejected while the bridge is on — from the bridge tools and routes and the
  plugin config alike — and allowed while it is off, so it can be prepared (turning the bridge on is then
  rejected until B has a host). Clearing `sync.peerHost` from the Sync settings later turns those devices
  away at once.
- **B's input patches.** If B does not answer when the bridge first reads the input patch of a safe
  strip (B booted after the server), all of B's `/io/in` stays refused and the bridge reads again — after
  1 s, then backing off to every 30 s — and as soon as a native app's connection to B opens.
- **Changing a table mid-session.** Changing a profile's table, the default table, or B's address
  re-points the devices concerned: OSC clients get a fresh connection to the new table, native sessions
  are closed so the app reconnects and resyncs on the new table.
- **Show mode.** With `showMode` on and the bridge on, anything that can move a device to the other
  table asks for confirmation (`confirm: true` in the tools and routes, a dialog in the dashboard; the
  plugin config route has no `confirm` and refuses it): while a device is routed to B before or after,
  any change to the default table or to a profile's table, criteria (IP, MAC, model) or place in the
  list, and a profile added or removed (a more specific one takes devices from another); moving table A
  (`host`, or, while the OSC bridge is on, its OSC port `oscPort`, which native apps do not use) or B (`sync.peerHost`, `sync.peerOscPort`) while devices use it,
  and, while native apps are on before and after, the consoles' native port (`meterTcpPort`, A's and
  B's) while devices use that table (native apps turned back on at another port than the one they last
  ran with counts too: that port is kept in `bridgeLastActiveRouting.lastNativePort`), and table A's
  discovery port (`discoveryPort`) while the bridge answers discovery (it asks table A there who it is,
  so moved, tablets no longer find the bridge; turned back on at another port counts too, kept in
  `lastDiscoveryPort`), as its `host` then does even with every device on B (the bridge answers in A's
  name). The same for whatever restarts one of the bridge's listeners while it runs, or changes what
  discovery announces, since every device connected to that listener is cut off, whichever table it is
  on: table A's `host` or `oscPort` even with every device on B, the bridge's own ports
  (`bridgeOscPort`, `bridgeNativePort`) and interface (`bridgeBindAddress`), and, while discovery is
  answered, `bridgeName`, `bridgeAdvertiseHost` and `bridgeSerialMode`. Also when that listener is on but
  not listening (its port taken, or this server's own: `listenErrors`): its port may have been taken for a
  moment only, and its devices keep trying the address they know (nobody is on it: the reason then says that
  apps set to the old address no longer reach it, not that they are cut off). A part of the bridge (OSC, native apps, discovery), or the whole
  bridge, turned off, then on again after table A moved or any of these settings changed asks as changing
  them while it runs does: table A's address and the settings each part last ran with are kept in
  `bridgeLastActiveRouting.lastConsoleA` and `.lastListeners`. The interface, one setting for two parts, is
  asked once: confirmed while one runs, it is not asked again when the other is turned back on. Changed
  with show mode off, nobody was asked: the part that is off keeps the interface it last ran on in the record,
  and turning it back on in show mode asks. A part that never ran asks nothing when it is turned on. With OSC
  and native apps both off, the bridge on, nobody is on either table: moving A or B (`sync.peerHost`), changing
  the default table or a profile's asks nothing, turning a part back on does (what the devices were routed
  to is kept in `bridgeLastActiveRouting.lastRouting`). Giving table A its first address asks only while devices routed to B are on the OSC
  bridge, which restarts: with everyone on A, or the OSC bridge off, it cuts nobody off. Turning the
  bridge off (`bridgeEnabled`), or a part of it (`bridgeOsc`, `bridgeNative`, `bridgeDiscovery`), asks only
  while devices are connected to it, and says how many will be disconnected: OSC apps heard in the last 30 s
  for the OSC bridge (UDP has no connection to look at: an app closed less than 30 s ago still counts, one
  silent for longer does not), native tablets for the native apps, both for the whole bridge, and for
  discovery the tablets (they stay connected, but will not find the bridge in their list again); nobody
  connected, nothing is asked. Who is connected is read again as the change is applied: a tablet that
  connects while it waits for another save is not cut off unasked. A confirmation may say how many devices
  it was given for (`confirmedDevices`, beside `confirm: true` in `POST /bridge`, `wing_bridge_configure`,
  `PUT .../sync/config`, `wing_sync_configure` and `PATCH /api/plugins/wing/config`; the `403` gives the count as `devices`, `0` when nobody is connected
  or, for a change of where devices go, when none of those connected changes console (sent back as it is,
  it has the server ask about one that connects meanwhile), and
  its message, all a tool's caller sees, says which number to send): when more are connected to what is
  turned off or moved by the time it applies, it is asked again, show mode on or off (off, the `403` says
  `showMode: false`, and nothing else is asked: what else the change does by then, or a change sent without
  `confirm`, saves as before). Every device that loses its connection
  counts, once, whether it then comes back or not: those of the OSC or native listener that stops or restarts;
  those a routing or profile change sends to the other console, where they reconnect (all that `moving`
  counts: `devices` is never less); and, when console B moves, those on it (the OSC apps alone when only its OSC
  port does). What the other profiles do changes nothing to it. The tablets that would no longer find the bridge in
  their list are not cut off: a name changed gives no `devices`. The Bridge and Config tabs always
  send it. A confirmation may also say what it was given for: a `403` answers its reasons for the server to
  recognise too (`told`, a list a client keeps as it is), and `confirmedAsks`, that list, beside `confirm: true`
  (`POST /bridge`, the profiles' and safe strips' routes, `PUT .../sync/config`,
  `PATCH /api/plugins/wing/config`), is compared with what the
  change does as it applies: something new is a `403` again, with every reason it has then, and so is what reads
  the same but is not the change that was told (each of `told` holds what it goes from and to, not the words
  alone: another profile of the same name, console B left from another port; and, for what sends devices to
  another console or moves a console, the consoles' native port or the OSC and native listeners' own port or
  interface under them, where every device goes before and after: the default console, or a profile's console, criteria, place in
  the list or presence, or the address of a console they are sent to, changed by another client meanwhile, its
  devices connected or not; the same for sync, which names its strips but not where the two consoles are), or the same done to
  more connected devices:
  cut off, sent to the other console, on the console B that moves, or let change less. Fewer of them is not, nor
  is what only changes how tablets find the bridge, however many are connected. Without `confirmedAsks` (a tool, another client), `confirm: true` covers whatever the change does then.
  The dashboard asks the server first about a connected profile sent to another console, a profile deleted, another
  default console, the bridge turned off or one of its ports moved, "Clear all" of the strips, and what the Sync tab
  asks about: the change is sent with `dryRun: true` (`POST /bridge/profiles`, `PUT /bridge/profiles` with
  `mode: "remove"`, `POST /bridge`, `POST /bridge/safes`, `PUT .../sync/config`), nothing is saved, and the answer's
  `asks` (`{ showMode, reasons, devices?, moving?, told }`; `moving`: how many connected devices go to each
  console) is what the `403` would say, show mode on or off, so that what the
  page last read of show mode, or of who is connected, decides nothing. The page then asks its one question, with
  the server's count and those reasons it does not say already, and its yes is sent as `confirm: true` with
  `asks.told` as `confirmedAsks`: a second question comes only for something new. And
  turning the bridge back on with a routing that
  differs from the one it last ran with (changes saved while it was off). The connected clients that
  would change table are listed in the reasons. With every device
  on A before and after, profile edits move no one to another table and need no confirmation. While the
  bridge is on, what makes more of the console read-only for bridged apps asks too. What each device may
  change before and after the save is compared, the global safes and its profile together: every app
  connected, the devices no profile recognises, and those of a profile that stays theirs (connected or
  not: the next one to connect would find itself locked out). One that loses something is asked about,
  with how many are connected:

  | Setting | Asks | Does not ask |
  | --- | --- | --- |
  | Strips marked (`bridgeSafes`) | one unmarked while the marked strips are the only ones writable (it becomes read-only; the last one, everything), so also a list replaced by another | one more marked, in either mode; one unmarked while the marked strips are protected |
  | The marked strips (`bridgeSafesMode`) | from protected to the only ones writable, strips marked or not (everything else becomes read-only); from the only ones writable to protected while a strip is marked (those strips become read-only) | from the only ones writable to protected with no strip marked (everything becomes writable) |
  | On them (`bridgeSafesScope`) | from everything to mix, while the marked strips are the only ones writable and one is marked | from mix to everything |
  | Also lock scene recall… (`bridgeProtectGlobal`) | turned on, even with no strip safe yet | turned off; turned on while the marked strips are the only ones writable (scenes and `/cfg` are read-only already) |
  | A profile's rights (`bridgeProfiles`) | its devices may change less than before: from extra safe strips to only these strips, from everything to mix, a strip taken off its list, the global safes applied again | they may change more, or the same; one more of its extra safe strips (what that list is for) |
  | A profile added or removed, replaced under another `id`, moved in the list, or with other criteria | an app connected now gets less from the profile it then has (or from the global safes alone); or, for a profile without criteria, the devices no other recognises do | it takes nothing from them; none of its devices is connected |

  The global settings ask nothing when no device follows them: every one has an "Only these strips" profile
  that does not apply the global safes. A profile that names a MAC address asks too while the MAC of a
  connected app is not known yet: it may be that one. Restricted while the bridge was off,
  it is turning the bridge back on that asks: what apps could change when it last ran is kept in
  `bridgeLastActiveRouting.lastRights` (a record saved by an older server lacks part of it: the global
  safes it does not hold are not compared, but a profile without criteria that restricts every device is asked
  about once, the first time the bridge is turned on). `bridgeAllowedOrigins` asks as well while
  native apps are served before and after: emptied, whoever is connected; shortened, or an origin replaced, when a
  connected app came from one no longer listed (it stays connected, and is refused when it reconnects). Only the
  whole plugin config sets it, which has no `confirm`: refused with "turn show mode off to change
  bridgeAllowedOrigins" (so is a config sent without it, which empties it). Not asked: the list changed while the native bridge is
  off, nor turning it on then.
  The same
  check runs from every path: `wing_bridge_*` tools, the Bridge routes, `wing_sync_configure` and the
  Sync routes, and the plugin config. Moving table A (`host`) is only possible from the plugin config:
  there it is refused with "turn show mode off or the bridge off to move console A" (the bridge tools
  cannot change `host`); the native and discovery ports likewise ("turn show mode off or the bridge off to change it"). The bridge's own
  settings are confirmed in the Bridge tab, or in the Config tab for those the Bridge tab does not edit
  (`bridgeBindAddress`, `bridgeAdvertiseHost`, `bridgeSerialMode`, `bridgeOsc`): the refusal names the tab;
  `wing_bridge_configure` with `confirm: true` changes any of them.
  Moved while the bridge was off, it is turning the bridge on that is refused,
  and the Bridge tab or `wing_bridge_*` tools confirm that. When another save (two clients at once) changes the config between a change's
  check and its turn to be applied, the change is checked again on the config then in force: what it
  then moves asks for confirmation as above. After `confirm: true`, a save that changed anything the
  check reads (console A or B, the default console, a profile's criteria or console, the bridge turned
  on or off, the routing it last ran with while it is off, a listener's settings, what bridged apps may change, show mode) answers `403` with every reason it has now, even when they read as before (a
  profile matching other devices, or more devices behind console B, gives the same words); one that
  changed nothing it reads (the bridge's name with discovery off, the box map) does not. One more strip made
  safe meanwhile does ask again: it changes what each device may do. The Bridge tab then shows those reasons and asks
  again: it never sends the change again on the confirmation given for what it did before. It asks
  the same way when a change it sent without `confirm` is refused (show mode turned on since the page
  read the config), even after the tab's own question: a change goes again with `confirm: true` only
  once the operator has answered the server's reasons. Its "Turn bridge on" button asks only then (the
  bridge turned on with another routing than it last ran with). A `403` without a `reasons` list (a
  token without the right, a proxy) is an error, shown as one, never a question.
- **Status.** `wing_bridge_status`, `GET /api/plugins/wing/bridge` and the Bridge tab list each client's
  table (and why it is refused, if it is: `routeError` in words, `routeRefusal` as `{ code }`, `code`
  one of `mac_unknown`, `mac_not_looked_up`, `console_unset` (with its `console`),
  `route_lookup_failed`, `route_invalid`), and per table: its address, profiles, clients, native link,
  node map and safes state. A table's native `lastError` is the last failure of its connection and is
  cleared when it connects again, and sits at `consoles.A.native.lastError` / `consoles.B.native.lastError`,
  with `failure` beside it: the socket error's own code (`{ code: "ECONNREFUSED" }`, with the `host` not found
  for `ENOTFOUND` and `EAI_AGAIN`), null when it has none (no answer in time) or nothing failed;
  `consoles.<A|B>.native.notice` (`{ message, at }`, `at` in milliseconds since the epoch, null when
  there is none) holds informational events kept apart from failures ("console moved to …: its tablets
  were let go", "console no longer configured: its tablets were let go"). `consoles.<A|B>.oscReachable`
  says whether that console answers the server's own OSC client (read every 7 s, for B as long as its
  client is open: sync on or a device routed to B): `reachable` (it answered within 15 s),
  `unreachable` (nothing for 15 s although the client is open), `unknown` (no client, or one opened
  since); `oscLastAnswerAt` is when it last answered (milliseconds since the epoch, null: never). The
  Bridge tab's Consoles table and its routing banner use it. A console silent on OSC refuses nobody: OSC
  apps routed there are let in and get no answer until it answers (the banner says so); only a failing
  native link refuses (the native apps on it). A native `lastError` left from an earlier attempt, with
  no tablet on the link, the link not retrying and the console answering OSC, is shown as a past
  attempt ("last native attempt failed: …"), not as the console being unreachable. In the Bridge tab,
  turning the bridge off, no longer serving native apps or applying a new OSC or native port asks first while an app it would drop is
  connected (so does the Config tab, for these and for whatever else it edits that cuts apps off: the OSC bridge turned off, another interface to listen on, the console's address or ports, the default console, whose apps reconnect to the other one: `PATCH /api/plugins/wing/config` takes `dryRun: true` too), show mode on or not (the server is asked first how many: that dry run; one that connects while the
  question is open is asked about again, show mode on or not); with none connected, only the server asks, in show mode, for a port moved;
  a new port is checked first (`dryRun: true`: the save's refusals, then each listener the change
  moves to a new port or interface tried on a throwaway socket closed at once, so a port another
  program holds, or an interface that is not this machine's, is said too; a listener left as it is is
  not tried, even one failing (its listen error says why already), and the bridge's own live ports
  count as free on the same interface; run after any restart still going; nothing saved), so a port the server refuses or cannot have is said by its field before the question. A
  forecast (whose `asks` says what show mode asks about the change), not a promise: a save never refuses a taken port (it reports the listener's error), and
  is judged later, over the config then in force, show mode included. The native port may not be this server's
  own web and MCP port (`PORT`) on an interface the web server listens on (`MCP_BIND_HOST`; distinct
  interfaces are fine, 127.0.0.1 and ::1 included; `::` is taken as covering IPv4 too): refused with 422, and one already saved is never bound at startup (the bridge
  starts before the web server: it would take its port), its listen error saying why. `listenErrors`
  (`osc`, `native`, `discovery`) says in words why a listener that should listen does not (its port
  taken, say), and `listenError` says them in one line (what the status tool and the health check
  show); each is cleared when its listener starts, is turned off or its settings change, and a listener
  that failed is tried again at the next save, the same settings included (a port freed meanwhile). The
  discovery responder does not announce while the native listener does not listen (refused or
  failing): its error says why, and the responder restarts with it. The
  Bridge tab shows each by its own port. `lastError` holds any other failure (console B's meters),
  cleared when the consoles' addresses change or the bridge is turned off or on. The top-level `warnings`
  (an array of strings, empty when all is well) flags setups that work but
  may not do what was meant: a profile sending devices to the non-default table on their model only
  (WING-Q sends its model, OSC apps and WING Edit do not, so on the same tablet WING-Q goes to that table
  and an OSC app to the default one); and a profile keyed on MAC while none of the server's ARP lookups
  has found a MAC (devices on another subnet or behind NAT, or no readable ARP table).

Limits:

- A tablet sees one table at a time. To work on the other, change its profile (or use a second device).
- Inputs differ per table: what is patched to a channel on A is not what is patched on B.
- Native discovery shows one bridge, answering with A's name and serial; the table is picked by the
  profile, not in the app.
- No merging: buses, scenes and meters of the two tables are never combined. Keeping them in step is
  sync's job, not the bridge's.
- B's native port is the server's `meterTcpPort` (the same as A's); B's OSC port is `sync.peerOscPort`.
- Native connections: 16 at most from one address, 32 per table, 64 in all (tablets still being
  identified included), so one host or a crowd on one table cannot lock the other table out. Several
  devices can share an address (behind NAT, a router or a Docker port mapping), hence the margin; past
  it, that address's least recently active connection is closed for the new one (an app reconnecting
  before its old socket timed out is never locked out). A WebSocket message from a tablet is 1 MiB at
  most. OSC: 8 clients per address (past it, the least recently seen one not in use is let go, else the
  newcomer is ignored), 64 in all.
- A native tablet that sends nothing for 30 s is dropped. Before it is identified, what it sends is
  buffered (256 KiB at most) and replayed in order once it is routed.
- Show mode's "last ran with" (the routing compared with when the bridge is turned back on) is saved
  in the config (`bridgeLastActiveRouting`, kept by the server: a saved body's own value is ignored), so
  it holds across a restart. A config last saved with the bridge on records it on its next save; one that
  was off before this record existed has none, and turning the bridge on is then compared with nothing.
  A record saved by an older server lacks what it did not keep yet. Without `lastListeners`, nothing says
  what a part that is off last ran with: turning it on asks once, whatever changed or not, until a save
  made while it runs records it. Console A's OSC port and the native and discovery ports, missing, are not
  compared. The record now names the optional parts it holds (`version`, `parts`): one of those gone or that
  cannot be read (a config file edited by hand; a profile or a list of strips in it lacking a field, which is then
  not taken for that field's default, nor, from `version` 2, which says `null` for a criterion a profile has not,
  for a profile without that IP, MAC or model) is lost, not missing, the others still read, and turning the
  bridge on, or the part of it that it concerns, asks, saying so, until a save made while that part runs
  records it again. A server of the version before (which writes `version` 1) put back on such a config cannot read a profile's `null` criterion, so
  not the routing either: turning the bridge on asks (never passes unasked), once, until a save made while it runs
  records it its own way. When the routing itself cannot be read (or the record is not an object, which the server's
  log says at startup), turning the bridge on asks.
- Setting B's address for the first time (`sync.peerHost` from empty) while profiles already route to B
  is not gated in show mode, though it brings those devices live on B: until then they were refused, so
  nothing moves from one table to the other. Intentional.

Routes (`/api/plugins/wing`, the same operations as the `wing_bridge_*` tools):

| Route | |
| --- | --- |
| `GET /bridge` | the status above |
| `POST /bridge` | `wing_bridge_configure` |
| `PUT /bridge/safes`, `POST /bridge/safes` | replace the safes, or add / remove (`mode`); `403` in show mode when a strip is unmarked while the marked ones are the only ones writable |
| `PUT /bridge/profiles`, `POST /bridge/profiles`, `DELETE /bridge/profiles/:id` | replace the list (or apply `mode`), add or update one, remove one (`404` for an id no profile has, with `mode: "remove"` too: nothing is removed then). `PUT` and `POST` with `dryRun: true` save nothing: the refusals of a save, or the status with `asks` (`/bridge/safes` too). `DELETE` takes `confirm` alone (`?confirm=1`, or in a JSON body): to look at a removal first, `PUT` it with `mode: "remove"`, `ids` and `dryRun: true` |

`dryRun` is a boolean in the JSON body. Anywhere else it would be a change made instead of looked at, so it is
refused with `400`, nothing saved: in the query string (`?dryRun=true`, `?dry_run=1`, `?dryRun[]=1`, `?a[dryRun]=1`, `?mode=dryRun`)
or in a header (`X-Dry-Run`, `Dry-Run`, `Prefer: dry-run`), on every write route under `/api`; as another type, or misspelled (these routes, `PUT .../sync/config` and
`POST .../sync/now` refuse a key they do not know; the OFF, `{ "enabled": false }` alone or with `confirm: true`,
only one that reads as a dry run misspelled). `PATCH /api/plugins/wing/config` takes it as these routes do. The plugin's other write routes, the whole-config PUT and the
tools' take no dry run: a `dryRun` in their body, however it is spelled, is a `400` too. A body that is not
JSON is refused by the bridge's routes, that PATCH, `PUT .../sync/config` and `POST .../sync/now`. The `wing_bridge_*` and
`wing_sync_*` tools that change something refuse an argument they do not know the same way (`wing_sync_configure` with
`enabled: false` only a dry run).

A body that does not fit is refused with `400`; a change that needs show-mode confirmation (below) with
`403 { error, reasons: string[], devices?: number, moving?: { A, B }, told, code? }` (`devices`: how many connected ones it cuts off; `moving`: how many go to each console; `code`, once confirmed: `changed_meanwhile`, `more_than_confirmed` or `other_state`; `showMode: false` when show mode is off: more devices than `confirmedDevices` said) until `confirm: true` is sent (in the body, or `?confirm=1` for the
`DELETE`); a refused value, such as console B without `sync.peerHost` while the bridge is on, or a new profile whose MAC is
not six pairs of hexadecimal digits, with `422`;
a console that cannot be reached with `502`; anything else with `500` and a generic message (see
[configuration.md](configuration.md#http-status-codes)).

Bench test (two consoles, or two `npm run fake-wing` on other ports). The same steps, reordered into one
safe sequence with blanks to fill in and a decision table, are in the printable checklist
[bench-test.md](bench-test.md):

1. Set `sync.peerHost` to B (sync off), turn the bridge on with native apps, add two profiles: tablet 1
   on A, tablet 2 on B.
2. Connect WING-Q on both tablets to the bridge. Move a fader on each: only its own table moves; the
   other tablet does not see it. Move a fader on each console's surface: only the tablet on that table
   follows. Meters on each tablet follow its own table.
3. Make channel 1 safe, patched differently on each table: on each tablet, a write to channel 1 and a
   change of its input patch are refused, and the blocked list shows the right table.
4. Unplug B (or clear `sync.peerHost`): tablet 2 is disconnected and refused, tablet 1 keeps working.
   With B unplugged (not merely its app closed), reconnecting tablet 2 is refused within about 3 s with
   "cannot reach console B" in the blocked list. Move a fader on tablet 2 meanwhile, plug B back: that
   move never appears on B. Tablet 2 reconnects on B.
5. With show mode on, move tablet 2's profile to A: the dashboard asks for confirmation, listing tablet
   2; once confirmed, tablet 2 reconnects and shows A. Change tablet 2's profile IP instead: asked too.
   Turn the bridge off, move the profile back to B, turn it on: asked.
6. Key tablet 2's profile on its MAC only, then make ARP fail for it (put the server and the tablet on
   different subnets, or run the server in Docker NAT): tablet 2 is held about 5 s, then refused with
   "MAC address unknown" — it never shows table A.
7. Power B off, start the server, make a channel safe, then power B on: within 30 s B's safes state goes
   from "resolving" to "ready" in the Bridge tab (at once when a native app connects to B). Console A
   is read again the same way when a patch read timed out.
8. Open 17 raw connections from one laptop (`nc <server> 2222` seventeen times): the first, idlest one
   is closed, the seventeenth is served, the tablets keep working. Also count how many sockets WING-Q
   opens per app instance (`ss -tn sport = :2222` on the server, one tablet connected, then after
   leaving and reopening the app): if it opens several, or leaves old ones open, the per-address cap
   must stay well above that.
9. MAC-keyed profile on B and an OSC-only app (no WING-Q) on a device whose ARP entry has expired (or
   was flushed: `ip neigh flush dev <if>`): the app is held, then refused, while the MAC is unknown.
   Without touching the app, `ping` the device from the server: within about a second the app is
   served by B. Note how long the MAC takes to appear without the ping (the bridge sends nothing to
   make it appear), and whether `warnings` shows the ARP warning on a server that cannot read the table.

