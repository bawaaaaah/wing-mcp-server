# Example conversation: a Christmas show, from first patch to patch sheet

A staged conversation with an MCP assistant, in five steps. The tool calls in it were really made, over MCP, against
the simulated console (`npm run fake-wing`), and the results shown are what the console answered; only the
assistant's wording was written by hand. How the pictures are made is in [screenshots.md](../screenshots.md).

The steps build on one another: each one starts from the console as the previous one left it.

## 1. Patch the show

> For the Christmas show I need to set up the patch on my desk. First, patch all the inputs on AES B, in order, and
> name and colour each input like its channel. Then match the icons to the instruments.
>
> Singers, on the first 8 strips: Karina purple, Armanda, Morgane, Bedsaida, Stanley and Theo pink.
> Instruments, from 9: GTR.A light green, GTR.E dark green, Piano blue.
> Drums, from 17, all in yellow: kick, snare, hi-hat, toms, overheads…
>
> Take the drums off the main and send them POST-fader to BUS 16. Rename that bus Drums, make it yellow, and send
> it to the main.

The assistant patches every strip on its own AES B input, names and colours the input as well as the strip (the patch
sheet draws the input's name and colour), looks the icons up with `wing_icon_search` rather than guessing numbers,
and reroutes the drums to a bus. It reads the names, the sends and the input patch back before it says it is done.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../screenshots/conversation-dark.png">
    <img alt="A request to patch a Christmas show: names, colours and icons for singers, instruments and drums, and the drums rerouted to a bus; the assistant answers with the tool calls it made and a summary" src="../screenshots/conversation-light.png" width="760">
  </picture>
</p>

## 2. Four follow-ups

> Now run the auto gain on the singers.
> Add a low cut at 120 Hz on the singers' channels.
> Route AES A 1 to Karina. Then route Karina's monitor bus to AES A 1-2, and check that the Karina bus is in stereo.
> In Karina's monitor mix, add 3 dB on Karina's strip and take 3 dB off Morgane.

Auto gain runs on each singer and reports the gain it found. The low cut is set on the six singer channels. Karina
moves to AES A 1 and keeps her gain; her bus is checked, and switched to stereo if it was mono, before it is routed
to AES A 1-2. The monitor mix change reads the two send levels before and after.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../screenshots/conversation-more-dark.png">
    <img alt="Four follow-ups: auto gain on the singers, a 120 Hz low cut on them, routing a singer's input and in-ear bus with the bus checked for stereo, and two level changes in that in-ear mix" src="../screenshots/conversation-more-light.png" width="760">
  </picture>
</p>

## 3. Check the patch against a message received

> I got more info for the day of the concert. Can you check my patch against it? Here is the message I received:
>
> - 6 singers, 1 of them the lead
> - a wireless mic for the host
> - 1 acoustic drum kit
> - 2 guitars: one acoustic, the other electric, in stereo for the electric
> - 1 piano, in stereo
>
> We are still waiting for confirmation, but we may have a violin.

This step only reads the console. The assistant lists what matches, what to fix (the electric guitar and the piano
are on mono inputs, and stereo is a property of the input pair, not of the strip) and what is missing (the host's
wireless mic, and maybe a violin).

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../screenshots/conversation-check-dark.png">
    <img alt="Checking the patch against a message received for the concert: the assistant reads the console and lists what matches, what to fix (the stereo routing of the guitar and the piano) and what is missing (the host's wireless mic)" src="../screenshots/conversation-check-light.png" width="760">
  </picture>
</p>

## 4. Fix it and make the patch sheet

> Yes. Put the electric guitar and the piano in stereo, on the first free inputs, preferably after the instruments,
> and tell me where you patched them. Then add the HF mic in white on the first empty strip after the singers, and
> a violin in orange on the first empty strip after the instruments. Patch the HF on local 1, and the violin on AES
> A 8 if it is free. Match the icons to the strips.
>
> Then make the patch PDF, so I can send it to the team who will help me set up on the day.

The guitar and the piano each move to a free input pair set to stereo (one strip each) and the assistant says which.
The HF and the violin go on the first empty strips, after it has checked that local 1 and AES A 8 are free. The
last call is `wing_patch_pdf`, and the picture shows the real page count and size of the file.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../screenshots/conversation-finish-dark.png">
    <img alt="Putting the electric guitar and the piano on stereo input pairs, then adding a white HF mic and an orange violin on the first empty strips, patching them on local input 1 and AES50-A 8, then making the patch PDF for the team who sets up on the day" src="../screenshots/conversation-finish-light.png" width="760">
  </picture>
</p>

## The result

The patch sheet this conversation ends with is in [patch-demo.pdf](patch-demo.pdf) (French: [patch-demo-fr.pdf](patch-demo-fr.pdf)).
The console with the whole show on it is the one the [dashboard guide](../ui/README.md) pictures are taken on.
