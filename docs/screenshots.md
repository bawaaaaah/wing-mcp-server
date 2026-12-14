# Retaking the screenshots

Every picture in the [README](../README.md) and in the [dashboard guide](ui/README.md) is generated, not
hand-made, so they can be redone in one command when the UI changes. They come from the simulated console of
`npm run fake-wing`, which has a named and coloured 40-channel show, so no real desk is needed and no real
data appears in them.

## One command

```bash
npm install
npm run build
npm run docs:screenshots
```

It starts the simulated console and the built server on spare ports (`8799`, `22220`-`22231`, so a real
console or your dev server on the usual ports is left alone), with a throw-away data directory, and
removes everything when it ends. It then:

1. plays the example conversation (below) against the simulated console, so that every picture shows the same
   Christmas show;
2. opens the dashboard in Chromium at 1280 px wide, in **light and dark mode**, and writes
   `docs/screenshots/<name>-light.png` and `<name>-dark.png` (twice that size, for sharp text);
3. asks the server for the patch sheet (the Christmas show) and writes `docs/examples/patch-demo.pdf` (English) and
   `patch-demo-fr.pdf`;
4. turns pages 1, 3 and 5 of that PDF into `docs/screenshots/patch-pdf-*.png`;
5. draws the conversation into `docs/screenshots/conversation-{light,dark}.png`, `conversation-more-*`,
   `conversation-check-*` and `conversation-finish-*`.

Retake only some:

```bash
npm run docs:screenshots -- --list                # the names
npm run docs:screenshots -- mixer meters          # just these two, light and dark
npm run docs:screenshots -- patch-pdf             # the PDFs and their pictures
npm run docs:screenshots -- conversation          # the conversation pictures
```

## What it needs

| | |
| --- | --- |
| A build | `npm run build` first: the script serves `dist/` and `web/dist/` |
| Chromium for Playwright | `npx playwright install chromium`, or point `PLAYWRIGHT_CHROMIUM_PATH` at an installed Chromium or Chrome |
| `pdftoppm`, `pdftotext` | From poppler, to turn the PDF pages into pictures and check pages 3 and 5: `apt install poppler-utils` or `brew install poppler` |
| Free ports | `8799` by default (set `SCREENSHOT_PORT` to change it) and `22221`, plus UDP `22220`, `22230` and `22231` |

## Reading the script

[`scripts/screenshots.ts`](../scripts/screenshots.ts) has one entry per picture in its `SHOTS` list: the
file name, the height to cut the page at, and a few lines that bring the page to the state worth showing
(open a tab, wait for the meters, right-click a strip). To add a picture, add an entry and reference
`<name>-light.png` and `<name>-dark.png` from the guide. When a label or a tab is renamed in the UI, the
`getByRole` / `getByText` lines naming it are what to update; a failing run says which one it was waiting for.

## What makes a good picture

- Pictures show a populated, realistic state: coloured strips, live meters, a drawn patch sheet, a bridge with
  a few protected strips. A page that is only a form (EQ / Gate / Dyn, Config) is described in words instead.
- The show is the Christmas one that the conversation sets up on the simulated console (*Karina*, *GTR.A*,
  *Kick*…), so names are stable. Changing it means editing `scripts/demo-conversation.ts`, and the desk it starts
  from is in `scripts/fake-wing.ts`.
- The patch sheet is made after the conversation, so it follows the console as the conversation leaves it. Its
  boxes are set by the conversation's staging (a DL8 on AES50-A, a DL32 on AES50-B, the console's local ports),
  not by `BOX_MAP` at the top of the script, which is only the initial config: the conversation's staging replaces it before any picture is taken.
- Meters move, and the patch sheet is stamped with the day it was made, so two runs never give identical
  files. That is expected; commit the new ones only when the UI itself changed.
- Dark pictures matter as much as light ones: the guide uses both through `<picture>` and the reader's
  system theme.

## The conversation

The conversation pictures (the first one in the README, all four in [examples/conversation.md](examples/conversation.md)) are made by [`scripts/demo-conversation.ts`](../scripts/demo-conversation.ts).
It is a real MCP client: it connects to the server's `/mcp` endpoint and makes the tool calls of the scenario
(`wing_set_scribble`, `wing_set_send`, `wing_auto_gain`, `wing_bulk_set`...) against the simulated console, and
fails if a tool reports an error or a `MISMATCH`, or if the names, the input and output patch or the send levels
are not what the answer claims when it reads them again. The tool names, their counts and the numbers in the answers (the
auto-gain results, the output patch) come from those calls. Only the user's requests and the assistant's wording
and the PDF's file name are written in the script, and the picture says so in a note at its top.

The `check` conversation only reads: the assistant compares the console with a message received for the
concert. Its findings are checked in the script (a strip that is not where the answer says makes it fail), but
the comparison itself, such as "a stereo source needs two inputs", is the assistant's wording. The `finish` conversation then puts the electric guitar and the piano on stereo input pairs, adds two strips, patches them (after checking that
the two inputs are free) and makes the patch sheet with `wing_patch_pdf`; the PDF card shows the real page count
and size.

To change the scenario, edit the requests and the calls in that file. To add a request, add a `Turn` to `setup`,
`followups`, `check` or `finish`, with the tool calls that go with it in `runConversation`; a new picture also needs an
entry in `shootConversation` in `scripts/screenshots.ts`.

The conversation runs first, because it changes the console (names, colours, sends, patch) and every other
picture is taken from what it leaves. A little staging is done quietly before it starts, so that the requests have something to
change:

- the desk starts from an older show: every strip the scenario does not use is blanked and unpatched, `clink` is
  off on every strip, the names of the AES50-A inputs 1-24 and local inputs 1-16 are blank, every strip is unmuted with its DCA and mute-group tags cleared and its gate off, and AES50-A outputs 1-8 are off;
- the box map is set: a DL8 on AES50-A, a DL32 on AES50-B, the console's local ports;
- Karina's monitor mix already has the show in it (her strip at -8 dB, the other singers at -12, the band at
  -14, the drums at -20), so that "+3 dB" and "-3 dB" start from a real level;
- bus 6, Karina's, starts in mono (`scripts/fake-wing.ts`).

The first request then patches every strip on AES50-B, which leaves AES50-A free for the later ones. The pictures
use a neutral chat layout and imitate no product.

## On the package page

The pictures are not in the tarball: a registry page loads them from GitHub.

The README keeps relative paths (`docs/screenshots/mixer-light.png`), which is what makes it work for every
branch on GitHub and in a checkout. On a registry page (GitHub Packages, npmjs.com) the README is read out of
the tarball, where those paths lead nowhere. So `npm pack` and `npm publish` rewrite them for the length of
the pack:

- `prepack` runs [`scripts/readme-for-registry.ts`](../scripts/readme-for-registry.ts), which keeps a copy of
  `README.md` and turns its relative links and pictures into absolute GitHub URLs (pictures from
  `raw.githubusercontent.com`, the rest `github.com/.../blob/...`);
- `postpack` puts the original back, so the working tree is never left modified.

In the tag-triggered release workflow the URLs point at the release tag, so the pictures on a published
version stay those of that version. Anywhere else (`npm pack` on your machine) they point at `main`, which
means the pictures only show once they are merged there.
