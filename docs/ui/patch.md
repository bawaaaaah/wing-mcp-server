# Patch and the patch sheet

**Wing › Patch** describes the stage (which box is plugged into which console ports) and prints it.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../screenshots/patch-dark.png">
  <img alt="The Patch tab: patch sheet options and the stage-box map with the full-size WING's local ports, a DL8 on AES50-A and a DL32 on AES50-B" src="../screenshots/patch-light.png">
</picture>

## Stage boxes

Each box is a range of ports on a console group: `LCL 1-24` is the console's own inputs, `A 1-32` is a
box on AES50 port A. Give each a name and a model so the sheet can draw it. **Detect from console** builds
the list from what the AES50 and StageConnect links report; hubs (a HUB4 shared between boxes), personal mixers (a P16-M monitor mixer plugged into a box) and box output
modes are under *Hubs, personal mixers and box options*. Boxes can be reordered, hidden from the PDF, and the
whole map saved as a preset. Unsaved edits are not in the PDF until you press **Save boxes**. The *Console links* card lists what each link reports.

The reference for the map is in [configuration.md](../configuration.md#pluginswing).

## The patch sheet

**Generate PDF** reads the live patch and builds the sheet: an overview of the cabling, a page of the
console's own ports, then the pages of each box (a box with many ports takes more than one). Options: a **visual** layout (drawn fronts, colours) or a plain
table, which name to print (channel name first, the input's own name, or both), English or French, and
whether to include the console page.

A demo made on the simulated console is in this repository:
[**patch-demo.pdf**](../examples/patch-demo.pdf) (English) and
[patch-demo-fr.pdf](../examples/patch-demo-fr.pdf) (French).

![A page of the patch sheet: a DL32 with each XLR input coloured like its channel, then lists of what is on each input and output](../screenshots/patch-pdf-stagebox.png)

The page of a stage box: each connector wears the colour of the channel it feeds, inputs and outputs are
listed under it with the channel name and the port, and unused ports are greyed out.

| Overview | The local ports (WING) |
| --- | --- |
| ![Overview page: the console, its local ports, a DL8 on AES50-A and a DL32 on AES50-B](../screenshots/patch-pdf-overview.png) | ![Local ports page: the rack's front panel and its inputs](../screenshots/patch-pdf-console.png) |

The same sheet is available to an assistant as the `wing_patch_pdf` tool, and as
`GET /api/plugins/wing/io/patch.pdf`.
