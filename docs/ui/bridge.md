# Bridge

**Wing › Bridge** lets tablets (WING-Q, Co-Pilot, WING Edit) and OSC apps connect to this server instead
of the console. The console then sees a single connection, and the strips marked **safe** cannot be changed
from those apps, whatever they send.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../screenshots/bridge-dark.png">
  <img alt="The Bridge tab: switches, ports and the list of strips that can be marked safe, with each strip in its colour" src="../screenshots/bridge-light.png">
</picture>

- **Turn bridge on**, set the OSC port, and optionally serve the native protocol so WING-Q and WING Edit
  list the bridge as a console (with its own discovery name).
- **Safe strips**: click strips to protect them, grouped as channels, aux, buses, mains, matrices and
  DCAs. Choose whether the marked strips are protected (everything else writable) or the only ones allowed.
- A checkbox also locks scene recall and console configuration while anything is marked safe, since those
  would bypass the protection.
- **Connected apps** lists who talked to the bridge recently, **Device profiles** gives a given device its
  own set of safe strips, and **Recently blocked writes** shows what was refused, which is the quickest way
  to see that a protection works.

Safes only hold if the apps cannot reach the console directly: keep it on its own network, VLAN or behind a
firewall. The full explanation is in [bridge.md](../bridge.md).
