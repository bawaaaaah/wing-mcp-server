# Mixer

**Wing › Mixer** is the live desk. One row per strip: a colour bar, number, icon, name, a meter, **Mute**,
**S**olo, a **⋯** menu, the fader and the pan. Values are applied to the console as you drag, and the page
follows changes made elsewhere (on the desk, by a tablet, by an assistant).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../screenshots/mixer-dark.png">
  <img alt="The channel list: coloured strips with icons, meters, faders and pan, strip 8 left empty between the HF mic and the guitars" src="../screenshots/mixer-light.png">
</picture>

## Sections

| Section | What is in it |
| --- | --- |
| **Channels**, **Aux** | The strips, with a name filter and a *Hide unnamed* switch |
| **Bus / Main / Matrix** | The same rows for buses, mains and matrices |
| **DCA**, **Mute Groups** | Fader and mute of the group, and which strips belong to it |
| **Routing** | The sends of one strip to every bus, main and matrix: on/off, tap point, level, pan |
| **EQ / Gate / Dyn** | Input gain with auto-gain, DCA/mute-group assignment, input source (main/alt), processing order, inserts, delay, then the EQ curve, gate and dynamics of the strip |
| **FX** | The effect slots, each with its model and parameters |
| **Fade** | Timed fader ramps with a choice of easing curves, and a Stop button |
| **I/O** | The channel and aux input mapping, the physical inputs (gain, 48 V, name, colour) and the physical output patch |
| **Monitor / Solo** | The two monitor buses, how solo behaves, and which strips are solo-safe (they keep playing while another is soloed) |

Pick the strip type and number in the drop-downs at the top of *Routing* and *EQ / Gate / Dyn*.

## Strip menu and keyboard

Click a strip to select it, then use the keyboard. **Right-click**, **⋯** or **Shift+F10** opens the menu
with the strip's actions, and the **Shortcuts** button (or **?**) lists the keys.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../screenshots/mixer-menu-dark.png">
  <img alt="The strip menu on channel 3: mute, solo, fader, pan, rename, colour, link name and colour to source, EQ, sends and identity, each with its key" src="../screenshots/mixer-menu-light.png">
</picture>

| Key | Action |
| --- | --- |
| ↑ ↓ · Home End | Move between strips |
| M · S | Mute · solo |
| 0 | Fader to 0 dB |
| + / − | Fader up / down a step |
| C | Pan to centre |
| Enter · F2 · double-click the name | Rename |
| Shift+F2 | Rename the source a linked strip follows |
| L | Link name, colour and icon to the source |
| E · R · I | Open its EQ / Gate / Dyn, Sends (the Routing section), Identity |

The strip shortcuts work in *Channels*, *Aux*, *Bus / Main / Matrix* and *DCA*. Some actions exist only where the strip has the function: pan on strips that have a pan, *Link* on channels and aux, E / R / I where the matching section exists.

A strip whose name follows its source cannot be renamed on its own: the menu says so and offers to rename
the source instead (see [Identity](identity.md)).
