# Names as the surface displays them

What the console **stores** for a name and what its screen **shows** are two different limits. This page keeps
them apart and says, for each statement, where it comes from. The display behaviour below has not been tested
through this server on a real console (step 5.1d of `docs/bench-test.md`): it was reported by an operator who edited layer
names on the console itself.

| Source | Meaning |
| --- | --- |
| **Verified** | Read back from a console through this server (see `05-node-tree/io-patch.md`). |
| **Reported** | Observed by an operator on the console's own screen, not by this server. To confirm on the bench. |
| **Inferred** | Deduced here from what was reported, not observed. |
| **Third party** | Written in a public guide that is not Behringer documentation. Not verified here. |

## Stored length: 16 UTF-8 bytes (verified)

A strip, bus or patch `name` holds **16 UTF-8 bytes**, not 16 characters (sixteen `é` are stored as eight).
The console truncates a longer value silently and acknowledges `OK`, so the server refuses it instead. Details and the quoting rules: [`05-node-tree/io-patch.md`](05-node-tree/io-patch.md).

The limit of a **custom layer** name is not known: the sixteen bytes were read back on the names above only. It is
not documented in the node tree this repository mirrors, whose `$ctl/layer/<L|C|R>/<bank>/<slot>` branch only maps
physical banks and slots. This server has no tool that renames a layer; the notes below matter when a layer or
a custom control is renamed on the console or in WING Edit.

## Displayed length: fewer than 16 (reported)

A layer name is shown in a narrow field. The operator's observation is that **about 11 to 12 characters fit**,
under the 16 bytes stored if the strips' limit also holds for layers. Do not read 11-12 as a hard limit: it is
what fits for ordinary text.

## The font is proportional, not monospace (reported)

The number of characters that fit depends on which characters they are:

- Reported: a lower case `i` takes much less room than a capital `K`; a name of lower case `i` alone goes past 12
  characters. How many fit depends on whether the name is in capitals.
- Inferred, from other proportional fonts: `l`, `1` and punctuation are narrow too, `M` and `W` wide, and a name in
  capitals fits fewer characters than the same one in lower case.
- Plan for the widest letters of the name, not for an average count, and check the result on the console's
  own screen.

Nothing in the stored value tells how the text will be cut; the server cannot check the display width.

## `|` before a word: highlighted text (reported, third party)

When a name is edited on the console, a **`|` placed in front of a word is not displayed** and that word is
shown **highlighted**: the background goes from black to white and the text from white to black (inverse video).

| Typed | Shown |
| --- | --- |
| `\|BUBBLE SMOKE` | `BUBBLE` highlighted, `SMOKE` in normal text |

Points to know:

- The `|` marks the word that follows it. That this ends at the next space, and that a later word needs a `|` of
  its own, is **inferred** from that one example and the guide's (`|RF Check`).
- The `|` is **not drawn**. It is presumably stored (not checked), and would then take one byte of the name's; it
  should not be counted in the displayed width.
- This was observed on **layer names**. A public guide,
  [Behringer WING custom controls reference](https://drewbrashler.com/2026/behringer-wing-custom-controls-reference/),
  describes the same `|` prefix for the labels of **custom controls** ("add the `|` character before it" to show a
  word as a badge). It was seen through search results only (the page could not be read from the environment this was
  written in), is not Behringer documentation, and nothing of it seen mentions layer names or a length. A
  [short video](https://www.youtube.com/shorts/beqhjmElRB8) seems to go in the same direction (not checked). No
  Behringer manual passage was found for either.
- Whether every text field of the console (strip names, scribble strips, user layers, custom control labels)
  treats `|` the same way is **not known**: test each one before relying on it.
- Writing such a name through this server: a value that is not a bare token is quoted automatically
  (`name='|BUBBLE SMOKE'`, see the quoting rules in `05-node-tree/io-patch.md`), so the `|` and the space
  should be stored. That round trip has not been checked on hardware.

## What to remember when naming

1. Stored: 16 UTF-8 bytes at most for a strip, a bus or a patch; a layer's limit is not known. A `|` presumably
   counts as one (not checked).
2. Displayed: about 11 to 12 ordinary characters on a layer name, more or fewer with the letters' widths.
3. `|word` on a layer name shows `word` highlighted and hides the `|` (reported): useful to make one word stand out.
4. A name read back through this server should show the raw text, `|` included, if it is stored as presumed (not
   checked): the highlight is only on the console's screen.
