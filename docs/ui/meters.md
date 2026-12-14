# Meters and Auto EQ

## Meters

**Wing › Meters** shows what the console's metering stream reports, live: a real-time
analyser (**RTA**) and a bar per strip (green, then orange as it gets hot), with a peak hold.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../screenshots/meters-dark.png">
  <img alt="The RTA spectrum and the level bars of the channels, live" src="../screenshots/meters-light.png">
</picture>

The **Live stream connected** badge says the stream is up. *Set RTA source* chooses which strip, and which
tap point, the analyser listens to. The same readings feed the automatic setup tools (auto-gain,
auto-compress, auto-gate).

## Auto EQ

**Wing › Auto EQ** equalises a system with pink noise: send it through the PA or a wedge, put a
measurement mic in front, mute the mic's channel so it does not feed the PA (the analyser listens to the
channel's input, before the mute, so the measurement is unaffected), and run.

- **Mic channel** and **orientation**: which channel carries the mic, and whether it points at the source or
  at the ceiling.
- **Zones**: each is a matrix, bus or main, a frequency range, and the EQ to use (a graphic EQ when the strip
  has one else the 8-band EQ, or only one of the two), with optional low and high cuts and their slopes.
- **Target**: flat, or a custom curve.
- **Mic calibration**: add the measurement mic's calibration file (text, CSV, FRD and similar formats) so the
  result is not coloured by the mic.
- **Limits and timing**: how much boost and cut is allowed, how many rounds, how long each measurement lasts.
- **Preview** shows what would be written; **Measure & apply** does it; **Undo last run** restores the
  previous values.
