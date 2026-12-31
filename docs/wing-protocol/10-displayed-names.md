# Names as the surface displays them

What the console **stores** for a name and what its screen **shows** are two different limits. This page keeps
them apart and says, for each statement, where it comes from. Nothing here has been tested through this server
on a real console (see `docs/bench-test.md`): the display behaviour below was reported by an operator who edited
layer names on the console itself.

| Source | Meaning |
| --- | --- |
| **Verified** | Read back from a console through this server (see `05-node-tree/io-patch.md`). |
| **Reported** | Observed by an operator on the console's own screen, not by this server. To confirm on the bench. |
| **Third party** | Written in a public guide that is not Behringer documentation. Not verified here. |

## Stored length: 16 UTF-8 bytes (verified)

A strip, bus, main, matrix or patch `name` holds **16 UTF-8 bytes**, not 16 characters (sixteen `é` are stored as
eight). The console truncates a longer value silently and acknowledges `OK`, so the server refuses it instead.
Details and the quoting rules: [`05-node-tree/io-patch.md`](05-node-tree/io-patch.md).

The limit of a **custom layer** name is not documented in the node tree this repository mirrors, and the
`$ctl/layer/<L|C|R>/<bank>/<slot>` branch only maps physical banks and slots. This server has no tool that
renames a layer; the notes below matter when a layer or a custom control is renamed on the console or in WING Edit.

## Displayed length: fewer than 16 (reported)

A layer name is shown in a narrow field. The operator's observation is that **about 11 to 12 characters fit**,
well under the 16 stored bytes. Do not read 11-12 as a hard limit: it is what fits for ordinary text.

## The font is proportional, not monospace (reported)

The number of characters that fit depends on which characters they are:

- Upper case letters take more room than lower case ones, so a name in capitals fits fewer characters than the
  same name in lower case.
- Narrow glyphs (a lower case `i`, `l`, `1`, punctuation) take much less room than wide ones (a capital `K`,
  `M`, `W`). A name made only of lower case `i` can go well past 12 characters; a name of capital `K`s may be cut
  before 11.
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

- The `|` marks the word that follows it, up to the next space. The word after the space is not highlighted
  unless it has its own `|`.
- The `|` is **not drawn**, but it **is stored**: it counts in the 16 stored bytes (it takes one), and it should
  not be counted in the displayed width.
- This was observed on **layer names**. A public guide describes the same `|` prefix for the labels of
  **custom controls** ("add the `|` character before it" to show a word as a badge); that guide is not Behringer
  documentation and does not mention layer names or any length. No Behringer manual passage was found for either.
  Whether every text field of the console (strip names, scribble strips, user layers, custom control labels)
  treats `|` the same way is **not known**: test each one before relying on it.
- Writing such a name through this server: a value that is not a bare token is quoted automatically
  (`name='|BUBBLE SMOKE'`, see the quoting rules in `05-node-tree/io-patch.md`), so the `|` and the space
  should be stored. That round trip has not been checked on hardware.

## What to remember when naming

1. Stored: 16 UTF-8 bytes at most, a `|` counts as one.
2. Displayed: about 11 to 12 ordinary characters on a layer name, fewer in capitals or with wide letters, more
   with narrow ones.
3. `|word` shows `word` highlighted and hides the `|`; useful to make one word stand out, costs one stored byte.
4. A name read back through this server shows the raw stored text, `|` included: the highlight is only on the
   console's screen.
