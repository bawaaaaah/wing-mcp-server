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

It starts the simulated console and the built server on spare ports (`8799`, `22220`-`22230`, so a real
console or your dev server on the usual ports is left alone), with a throw-away data directory, and
removes everything when it ends. It then:

1. opens the dashboard in Chromium at 1280 px wide, in **light and dark mode**, and writes
   `docs/screenshots/<name>-light.png` and `<name>-dark.png` (twice that size, for sharp text);
2. asks the server for the demo patch sheet and writes `docs/examples/patch-demo.pdf` (English) and
   `patch-demo-fr.pdf`;
3. turns pages 1, 3 and 5 of that PDF into `docs/screenshots/patch-pdf-*.png`.

Retake only some:

```bash
npm run docs:screenshots -- --list                # the names
npm run docs:screenshots -- mixer meters          # just these two, light and dark
npm run docs:screenshots -- patch-pdf             # the PDFs and their pictures
```

## What it needs

| | |
| --- | --- |
| A build | `npm run build` first: the script serves `dist/` and `web/dist/` |
| Chromium for Playwright | `npx playwright install chromium`, or point `PLAYWRIGHT_CHROMIUM_PATH` at an installed Chromium or Chrome |
| `pdftoppm` | From poppler, to turn the PDF pages into pictures: `apt install poppler-utils` or `brew install poppler` |
| Free ports | `8799` by default; set `SCREENSHOT_PORT` to change it |

## Reading the script

[`scripts/screenshots.ts`](../scripts/screenshots.ts) has one entry per picture in its `SHOTS` list: the
file name, the height to cut the page at, and a few lines that bring the page to the state worth showing
(open a tab, wait for the meters, right-click a strip). To add a picture, add an entry and reference
`<name>-light.png` and `<name>-dark.png` from the guide. When a label or a tab is renamed in the UI, the
`getByRole` / `getByText` lines naming it are what to update; a failing run says which one it was waiting for.

## What makes a good picture

- Pictures show a populated, realistic state: coloured strips, live meters, a drawn patch sheet, a bridge with
  a few protected strips. A page that is only a form (EQ / Gate / Dyn, Config) is described in words instead.
- The show is the simulated one, so names are stable: *Kick In*, *Snare Top*, *Vox Lead*… Changing the show
  means editing `scripts/fake-wing.ts`.
- The patch sheet is drawn from the stage in `BOX_MAP` at the top of the script (the console's local ports and
  a DL32 on AES50-A) and from the channel patching in `fake-wing.ts` (channels 1-24 on the DL32).
- Meters move, and the patch sheet is stamped with the day it was made, so two runs never give identical
  files. That is expected; commit the new ones only when the UI itself changed.
- Dark pictures matter as much as light ones: the guide uses both through `<picture>` and the reader's
  system theme.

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
