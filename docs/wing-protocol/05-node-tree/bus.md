<!-- GÉNÉRÉ — ne pas éditer à la main. Source : src/plugins/wing/wing-param-catalog.ts -->

# Bus Node Tree

135 parameters from `WING_PARAM_CATALOG`.

| Path | Type | Range/Enum | Unit | RO | Models | Description |
|---|---|---|---|---|---|---|
| `/bus/{n}/fdr` | float | -144..10 | dB |  | all | 1024 steps; -144 renders as "-oo". |
| `/bus/{n}/mute` | int | 0..1 |  |  | all |  |
| `/bus/{n}/pan` | float | -100..100 |  |  | all |  |
| `/bus/{n}/wid` | float | -150..150 |  |  | all |  |
| `/bus/{n}/busmono` | int | 0..1 |  |  | all |  |
| `/bus/{n}/name` | string |  |  |  | all | Up to 16 characters. |
| `/bus/{n}/col` | int | 1..18 |  |  | all | 1=Blue, 2=Azure, 3=Indigo, 4=Turquoise, 5=Green, 6=Lime, 7=Yellow, 8=Brown, 9=Red, 10=Salmon, 11=Magenta, 12=Purple, 13=Amber, 14=Sky Blue, 15=Orange Red, 16=Mint Green, 17=Gray, 18=White |
| `/bus/{n}/icon` | int | 0..999 |  |  | all | General [0-14]: 0=Empty, 1=XLR, 2=Jack TRS, 3=Mini-jack TRS, 4=RCA, 5=Faders, 6=FX, 7=Routing / modular, 8=Bass clef, 9=Treble clef, 10=Multi-EQ / matrix faders, 11=Sends / bus arrows, 12=Multi-out / parallel lines, 13=Smiley, 14=W \| Vocals & Mics [100-114]: 100=Handheld mic, 101=Handheld mic, ball head, 102=Wireless mic, 103=Shotgun mic, 104=Stage / broadcast mic, 105=Gooseneck / podium mic, 106=Interview mic (with flag), 107=Headset with mic, 108=Light headset mic, 109=Mic on table stand (studio), 110=Vintage broadcast mic, 111=Condenser mic on tripod, 112=Choir / group, 113=Singer (female), 114=Singer (male) \| Drums & Percussion [200-224]: 200=Kick in (pedal side), 201=Kick out (front head), 202=Snare top, 203=Snare bottom, 204=Snare and sticks, 205=Hi-hat, 206=High tom (H), 207=Mid tom (M), 208=Low tom (L), 209=Floor tom (F), 210=Full drum kit, 211=Crash cymbal (C), 212=Ride cymbal (R), 213=Cowbell, 214=Tambourine, 215=Congas, 216=Bongos, 217=Timpani, 218=Cajon, 219=Maracas, 220=Xylophone / vibraphone, 221=Handpan / steel drum, 222=Triangle, 223=Drum machine / electronic pad, 224=Hand clap \| Strings & Winds [300-319]: 300=Electric guitar, 301=Hollow-body guitar, 302=Jazz guitar (archtop), 303=Banjo, 304=Acoustic guitar (folk), 305=Electric guitar (Les Paul type), 306=Electric guitar (superstrat type), 307=Electric guitar (Flying V), 308=Violin, 309=Electric violin, 310=Cello, 311=Clarinet, 312=Saxophone, 313=Trombone, 314=Trumpet, 315=Harp, 316=Accordion, 317=Harmonica / melodica, 318=Flute, 319=Oboe / bass clarinet \| Keys [400-409]: 400=Grand piano, 401=Upright / electric piano, 402=Synthesizer / workstation, 403=Synthesizer (sliders and knobs), 404=Workstation keyboard (screen), 405=Synthesizer, 406=Keytar, 407=Keyboard on stand, 408=Keyboard on X stand, 409=Organ / two-manual keyboard \| Speakers [500-524]: 500=Guitar amp (combo), 501=Amp stack (head + cabinet), 502=Amp, 4 speakers, 503=PA speaker, 504=Studio monitors (pair), 505=Speaker + mic, 506=Subwoofer, 507=Full-range speaker, 508=Dual horizontal speaker, 509=Flown speakers (pair), 510=Speakers on truss / pole, 511=Flown speaker, 512=Speaker on stand, 513=Speakers on poles (pair), 514=Speakers with delay (Δt), 515=Left speaker (L), 516=Right speaker (R), 517=Center / dual speaker, 518=PA column, 519=PA speakers (pair), 520=Stage monitor (left wedge), 521=Stage monitor (right wedge), 522=Floor monitor (front view), 523=Line array / curved speaker, 524=Ceiling speaker \| Specials [600-614]: 600=Rock hand sign (horns), 601=Ear (listen), 602=Headphones, 603=Talkback A, 604=Talkback B, 605=Laptop, 606=Media player, 607=Smartphone, 608=USB stick, 609=Memory card / SD, 610=CD / disc, 611=Vinyl / turntable, 612=Tape recorder, 613=Cassette, 614=Server / disk array |
| `/bus/{n}/led` | int | 0..1 |  |  | all |  |
| `/bus/{n}/eq/on` | int | 0..1 |  |  | all |  |
| `/bus/{n}/eq/mdl` | enum | STD, SOUL, E88, E84, F110, PULSAR, PIA |  |  | all |  |
| `/bus/{n}/eq/mix` | float | 0..125 | % |  | all |  |
| `/bus/{n}/eq/lg` | float | -15..15 | dB |  | all |  |
| `/bus/{n}/eq/lf` | float | 20..20000 | Hz |  | all |  |
| `/bus/{n}/eq/lq` | float | 0.44..10 |  |  | all |  |
| `/bus/{n}/eq/leq` | enum | PEQ, SHV, CUT, BW6, BW12, BS12, LR12, BW18, BW24, BS24, LR24, BW48, LR48 |  |  | all |  |
| `/bus/{n}/eq/1g` | float | -15..15 | dB |  | all |  |
| `/bus/{n}/eq/1f` | float | 20..20000 | Hz |  | all |  |
| `/bus/{n}/eq/1q` | float | 0.44..10 |  |  | all |  |
| `/bus/{n}/eq/2g` | float | -15..15 | dB |  | all |  |
| `/bus/{n}/eq/2f` | float | 20..20000 | Hz |  | all |  |
| `/bus/{n}/eq/2q` | float | 0.44..10 |  |  | all |  |
| `/bus/{n}/eq/3g` | float | -15..15 | dB |  | all |  |
| `/bus/{n}/eq/3f` | float | 20..20000 | Hz |  | all |  |
| `/bus/{n}/eq/3q` | float | 0.44..10 |  |  | all |  |
| `/bus/{n}/eq/4g` | float | -15..15 | dB |  | all |  |
| `/bus/{n}/eq/4f` | float | 20..20000 | Hz |  | all |  |
| `/bus/{n}/eq/4q` | float | 0.44..10 |  |  | all |  |
| `/bus/{n}/eq/5g` | float | -15..15 | dB |  | all |  |
| `/bus/{n}/eq/5f` | float | 20..20000 | Hz |  | all |  |
| `/bus/{n}/eq/5q` | float | 0.44..10 |  |  | all |  |
| `/bus/{n}/eq/6g` | float | -15..15 | dB |  | all |  |
| `/bus/{n}/eq/6f` | float | 20..20000 | Hz |  | all |  |
| `/bus/{n}/eq/6q` | float | 0.44..10 |  |  | all |  |
| `/bus/{n}/eq/hg` | float | -15..15 | dB |  | all |  |
| `/bus/{n}/eq/hf` | float | 20..20000 | Hz |  | all |  |
| `/bus/{n}/eq/hq` | float | 0.44..10 |  |  | all |  |
| `/bus/{n}/eq/heq` | enum | PEQ, SHV, CUT, BW6, BW12, BS12, LR12, BW18, BW24, BS24, LR24, BW48, LR48 |  |  | all |  |
| `/bus/{n}/eq/tilt` | float | -6..6 | dB |  | all |  |
| `/bus/{n}/dyn/on` | int | 0..1 |  |  | all |  |
| `/bus/{n}/dyn/mdl` | string |  |  |  | all | Compressor model selector; not individually enumerated. A gate/dyn `ratio` depends on the model loaded in the slot — a number (4), a negative step (-5 on B560) or a label ("NUKE", "ALL", "1:3") — so it is passed through unchecked: read the values the slot accepts with wing_describe on it (e.g. /ch/1/dyn). The console refuses anything else (VALUE ERROR) and snaps a number to its nearest step (MISMATCH). Approximate — exact values not confirmed against hardware/firmware, transcribed best-effort from the protocol reference. |
| `/bus/{n}/dyn/thr` | float | -60..0 | dB |  | all |  |
| `/bus/{n}/dyn/knee` | float | 0..10 |  |  | all | Approximate — exact values not confirmed against hardware/firmware, transcribed best-effort from the protocol reference. |
| `/bus/{n}/dyn/det` | enum | PEAK, RMS |  |  | all | Approximate — exact values not confirmed against hardware/firmware, transcribed best-effort from the protocol reference. |
| `/bus/{n}/dyn/att` | float | 0..100 | ms |  | all | Approximate — exact values not confirmed against hardware/firmware, transcribed best-effort from the protocol reference. |
| `/bus/{n}/dyn/hld` | float | 0..2000 | ms |  | all | Approximate — exact values not confirmed against hardware/firmware, transcribed best-effort from the protocol reference. |
| `/bus/{n}/dyn/rel` | float | 0..4000 | ms |  | all | Approximate — exact values not confirmed against hardware/firmware, transcribed best-effort from the protocol reference. |
| `/bus/{n}/dyn/env` | string |  |  |  | all | Approximate — exact values not confirmed against hardware/firmware, transcribed best-effort from the protocol reference. |
| `/bus/{n}/dyn/auto` | int | 0..1 |  |  | all |  |
| `/bus/{n}/dyn/mix` | float | 0..100 | % |  | all |  |
| `/bus/{n}/dyn/gain` | float | -20..20 | dB |  | all | Approximate — exact values not confirmed against hardware/firmware, transcribed best-effort from the protocol reference. |
| `/bus/{n}/send/1/on` | int | 0..1 |  |  | all |  |
| `/bus/{n}/send/1/lvl` | float | -144..10 | dB |  | all |  |
| `/bus/{n}/send/1/pre` | int | 0..1 |  |  | all | WING Edit: 1 = PRE, 0 = POST. |
| `/bus/{n}/send/2/on` | int | 0..1 |  |  | all |  |
| `/bus/{n}/send/2/lvl` | float | -144..10 | dB |  | all |  |
| `/bus/{n}/send/2/pre` | int | 0..1 |  |  | all | WING Edit: 1 = PRE, 0 = POST. |
| `/bus/{n}/send/3/on` | int | 0..1 |  |  | all |  |
| `/bus/{n}/send/3/lvl` | float | -144..10 | dB |  | all |  |
| `/bus/{n}/send/3/pre` | int | 0..1 |  |  | all | WING Edit: 1 = PRE, 0 = POST. |
| `/bus/{n}/send/4/on` | int | 0..1 |  |  | all |  |
| `/bus/{n}/send/4/lvl` | float | -144..10 | dB |  | all |  |
| `/bus/{n}/send/4/pre` | int | 0..1 |  |  | all | WING Edit: 1 = PRE, 0 = POST. |
| `/bus/{n}/send/5/on` | int | 0..1 |  |  | all |  |
| `/bus/{n}/send/5/lvl` | float | -144..10 | dB |  | all |  |
| `/bus/{n}/send/5/pre` | int | 0..1 |  |  | all | WING Edit: 1 = PRE, 0 = POST. |
| `/bus/{n}/send/6/on` | int | 0..1 |  |  | all |  |
| `/bus/{n}/send/6/lvl` | float | -144..10 | dB |  | all |  |
| `/bus/{n}/send/6/pre` | int | 0..1 |  |  | all | WING Edit: 1 = PRE, 0 = POST. |
| `/bus/{n}/send/7/on` | int | 0..1 |  |  | all |  |
| `/bus/{n}/send/7/lvl` | float | -144..10 | dB |  | all |  |
| `/bus/{n}/send/7/pre` | int | 0..1 |  |  | all | WING Edit: 1 = PRE, 0 = POST. |
| `/bus/{n}/send/8/on` | int | 0..1 |  |  | all |  |
| `/bus/{n}/send/8/lvl` | float | -144..10 | dB |  | all |  |
| `/bus/{n}/send/8/pre` | int | 0..1 |  |  | all | WING Edit: 1 = PRE, 0 = POST. |
| `/bus/{n}/send/9/on` | int | 0..1 |  |  | all |  |
| `/bus/{n}/send/9/lvl` | float | -144..10 | dB |  | all |  |
| `/bus/{n}/send/9/pre` | int | 0..1 |  |  | all | WING Edit: 1 = PRE, 0 = POST. |
| `/bus/{n}/send/10/on` | int | 0..1 |  |  | all |  |
| `/bus/{n}/send/10/lvl` | float | -144..10 | dB |  | all |  |
| `/bus/{n}/send/10/pre` | int | 0..1 |  |  | all | WING Edit: 1 = PRE, 0 = POST. |
| `/bus/{n}/send/11/on` | int | 0..1 |  |  | all |  |
| `/bus/{n}/send/11/lvl` | float | -144..10 | dB |  | all |  |
| `/bus/{n}/send/11/pre` | int | 0..1 |  |  | all | WING Edit: 1 = PRE, 0 = POST. |
| `/bus/{n}/send/12/on` | int | 0..1 |  |  | all |  |
| `/bus/{n}/send/12/lvl` | float | -144..10 | dB |  | all |  |
| `/bus/{n}/send/12/pre` | int | 0..1 |  |  | all | WING Edit: 1 = PRE, 0 = POST. |
| `/bus/{n}/send/13/on` | int | 0..1 |  |  | all |  |
| `/bus/{n}/send/13/lvl` | float | -144..10 | dB |  | all |  |
| `/bus/{n}/send/13/pre` | int | 0..1 |  |  | all | WING Edit: 1 = PRE, 0 = POST. |
| `/bus/{n}/send/14/on` | int | 0..1 |  |  | all |  |
| `/bus/{n}/send/14/lvl` | float | -144..10 | dB |  | all |  |
| `/bus/{n}/send/14/pre` | int | 0..1 |  |  | all | WING Edit: 1 = PRE, 0 = POST. |
| `/bus/{n}/send/15/on` | int | 0..1 |  |  | all |  |
| `/bus/{n}/send/15/lvl` | float | -144..10 | dB |  | all |  |
| `/bus/{n}/send/15/pre` | int | 0..1 |  |  | all | WING Edit: 1 = PRE, 0 = POST. |
| `/bus/{n}/send/16/on` | int | 0..1 |  |  | all |  |
| `/bus/{n}/send/16/lvl` | float | -144..10 | dB |  | all |  |
| `/bus/{n}/send/16/pre` | int | 0..1 |  |  | all | WING Edit: 1 = PRE, 0 = POST. |
| `/bus/{n}/send/MX1/on` | int | 0..1 |  |  | all |  |
| `/bus/{n}/send/MX1/lvl` | float | -144..10 | dB |  | all |  |
| `/bus/{n}/send/MX1/pre` | int | 0..1 |  |  | all | WING Edit: 1 = PRE, 0 = POST. |
| `/bus/{n}/send/MX2/on` | int | 0..1 |  |  | all |  |
| `/bus/{n}/send/MX2/lvl` | float | -144..10 | dB |  | all |  |
| `/bus/{n}/send/MX2/pre` | int | 0..1 |  |  | all | WING Edit: 1 = PRE, 0 = POST. |
| `/bus/{n}/send/MX3/on` | int | 0..1 |  |  | all |  |
| `/bus/{n}/send/MX3/lvl` | float | -144..10 | dB |  | all |  |
| `/bus/{n}/send/MX3/pre` | int | 0..1 |  |  | all | WING Edit: 1 = PRE, 0 = POST. |
| `/bus/{n}/send/MX4/on` | int | 0..1 |  |  | all |  |
| `/bus/{n}/send/MX4/lvl` | float | -144..10 | dB |  | all |  |
| `/bus/{n}/send/MX4/pre` | int | 0..1 |  |  | all | WING Edit: 1 = PRE, 0 = POST. |
| `/bus/{n}/send/MX5/on` | int | 0..1 |  |  | all |  |
| `/bus/{n}/send/MX5/lvl` | float | -144..10 | dB |  | all |  |
| `/bus/{n}/send/MX5/pre` | int | 0..1 |  |  | all | WING Edit: 1 = PRE, 0 = POST. |
| `/bus/{n}/send/MX6/on` | int | 0..1 |  |  | all |  |
| `/bus/{n}/send/MX6/lvl` | float | -144..10 | dB |  | all |  |
| `/bus/{n}/send/MX6/pre` | int | 0..1 |  |  | all | WING Edit: 1 = PRE, 0 = POST. |
| `/bus/{n}/send/MX7/on` | int | 0..1 |  |  | all |  |
| `/bus/{n}/send/MX7/lvl` | float | -144..10 | dB |  | all |  |
| `/bus/{n}/send/MX7/pre` | int | 0..1 |  |  | all | WING Edit: 1 = PRE, 0 = POST. |
| `/bus/{n}/send/MX8/on` | int | 0..1 |  |  | all |  |
| `/bus/{n}/send/MX8/lvl` | float | -144..10 | dB |  | all |  |
| `/bus/{n}/send/MX8/pre` | int | 0..1 |  |  | all | WING Edit: 1 = PRE, 0 = POST. |
| `/bus/{n}/main/1/on` | int | 0..1 |  |  | all |  |
| `/bus/{n}/main/1/lvl` | float | -144..10 | dB |  | all |  |
| `/bus/{n}/main/1/pre` | int | 0..1 |  |  | all | WING Edit: 1 = PRE, 0 = POST. |
| `/bus/{n}/main/2/on` | int | 0..1 |  |  | all |  |
| `/bus/{n}/main/2/lvl` | float | -144..10 | dB |  | all |  |
| `/bus/{n}/main/2/pre` | int | 0..1 |  |  | all | WING Edit: 1 = PRE, 0 = POST. |
| `/bus/{n}/main/3/on` | int | 0..1 |  |  | all |  |
| `/bus/{n}/main/3/lvl` | float | -144..10 | dB |  | all |  |
| `/bus/{n}/main/3/pre` | int | 0..1 |  |  | all | WING Edit: 1 = PRE, 0 = POST. |
| `/bus/{n}/main/4/on` | int | 0..1 |  |  | all |  |
| `/bus/{n}/main/4/lvl` | float | -144..10 | dB |  | all |  |
| `/bus/{n}/main/4/pre` | int | 0..1 |  |  | all | WING Edit: 1 = PRE, 0 = POST. |
