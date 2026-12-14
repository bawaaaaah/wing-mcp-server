# Identity

**Wing › Identity** edits what a strip, or the input feeding it, looks like on every screen of the
console: its **name**, **colour** (the console's palette) and **icon** (the console's icon grid, by category).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../screenshots/identity-dark.png">
  <img alt="Identity of channel 1 (Karina): name, colour swatches, the vocals & mics icons, and the attached AES50-A 1 source" src="../screenshots/identity-light.png">
</picture>

- Pick the strip type and number at the top. **Source** is a type of its own and edits the physical input
  directly (a stage-box or local port). For a channel or aux, the lower card is its **attached source**,
  which has its own name, colour and icon. A name is limited to 16 characters.
- **Link to source** (channels and aux only) is a Linked / Custom toggle: while linked, the strip follows its
  source's name, colour and icon, as the console's own link does, and those three are read-only on the strip;
  edit the source instead.
- From an assistant, the same data is available by word, in French or English ("colour: red, icon: kick"),
  and a strip can be copied to or swapped with another one: see the identity tools in the
  [README](../../README.md#what-it-does).

Names are read back after a write; if the console stored something other than what was sent, the dashboard
says so instead of showing success.
