# Yamaha Console

A [Rack Control Surface](https://github.horinetech.com/rcs-releases/) module for Yamaha digital mixers:
CL and QL, TF, DM3, DM7 and Rivage PM. It puts the desk's mute groups, DCAs, stereo master and scenes on
the Stream Deck, and shows every channel's name, colour, on state, fader and meter on screen.

- **Mutes**: the mute groups on one row and the DCAs under them, with their names, colours and fader
  levels. Red is muted. Tap to mute or unmute (with Allow controls on). KEY marks those on a Stream Deck key.
- **Channels**: inputs, stereo inputs, FX returns, mixes, matrices, the stereo master and DCAs, a tab each,
  24 strips at a time (72 on a 1920×1080 screen): name, colour, ON or OFF, fader position, dB and, where the
  desk meters that kind remotely, a meter. Read only.
- **Scenes**: every stored scene with its number and title, the current one marked. Tap to recall, after a
  confirmation.
- **Setup**: the desk's address, the console family (Auto reads it from the desk), Allow controls, meters,
  and what the desk reports about itself.

The header shows the current scene and the main (stereo master) state; tapping the main asks before muting
it or turning it back on.

The web view has the same pages. Its Setup page also picks which mute groups and DCAs go on the keys.
Channels there is a table per kind with every channel at once.

## Stream Deck

| Key | Does |
| --- | --- |
| 1-10 | Mute groups, then DCAs (those picked in Setup). Press: mute or unmute, at once. Red is muted |
| 11 | More mute groups and DCAs (when there are more than 10) |
| 12 | MAIN: the stereo master on or off. Press, then press again within 3 seconds |
| 13 | The current scene. Press for the Scenes view |
| 14 / 15 | Recall the previous / next scene in the list. The key shows which; press again within 3 seconds |

Mute group and DCA keys act on one press because they are toggles that show the desk's own state: a
second press puts it back. The main mute and scene recalls change much more at once, so they need the
second press (PRESS AGAIN shows on the key); any other key, or a scene recalled at the desk, lets go of it.

On a larger deck (an XL, 8×4, or a Stream Deck + XL, 9×4) mute groups and DCAs fill every row but the bottom
one and the middle of the bottom row; the bottom row starts with the page key and ends with main, scene,
previous and next. An XL shows 27 at once. This needs controller 0.21.0 or later; older controllers show the
15-key layout.

## The desk is the source of truth

The desk belongs to the audio engineer. Everything shown is read from it and kept only in memory. State
holds the key page; config holds the address, port, family, the keys picked, the meters switch and Allow
controls (off by default), so named saves carry exactly those and never a mute or a scene. Starting,
restoring a save, resuming after a power cut and reconnecting only read. Commands go out only when someone
presses a key or taps the screen, and only with Allow controls on. After every command the module reads the
setting back, so what it shows is what the desk says, not what was sent.

The protocol has no login, so the module holds no secrets.

## What it reads and sends

Yamaha's Remote Control Protocol: text lines over TCP port 49280. It works with real consoles only, not
Yamaha's editor software.

| | Lines |
| --- | --- |
| On connect | `devinfo productname`, `devinfo devicename`, `devstatus runmode`; for every channel `get …/Fader/On`, `…/Fader/Level`, `…/Label/Name`, `…/Label/Color`; `get MIXER:Current/MuteMaster/On` (and its name); the current scene (`sscurrent_ex`) and each scene's title (`ssinfo_ex`, scene by scene) |
| Rivage PM, DM7 | `scpmode sstype "text"` first (scene numbers as text, `12.00`), then the `…t_ex` scene commands |
| Meters | `mtrstart <kind>/PostOn 100` every 8 seconds while connected (Setup can turn it off) |
| Keep-alive | `devstatus runmode` when the desk has said nothing for 5 seconds |
| Mute group key | `set MIXER:Current/MuteMaster/On <n> 0 1` (or `0`) |
| DCA key | `set MIXER:Current/DCA/Fader/On <n> 0 0` (muted) or `1` |
| MAIN | `set MIXER:Current/St/Fader/On 0 0 <0/1>` and the same for channel 1 (L and R) |
| Scene recall | `ssrecall_ex MIXER:Lib/Scene <n>` (CL/QL), `ssrecall_ex scene_a <n>` (TF, DM3), `ssrecallt_ex … "<n>.00"` (PM, DM7) |

After that the desk sends a `NOTIFY` line for every change made anywhere, so the module follows without
polling. When a scene is recalled from anywhere it reads everything again.

The parameter names and counts per family come from the Companion module's tables
([bitfocus/companion-module-yamaha-rcp](https://github.com/bitfocus/companion-module-yamaha-rcp), MIT). A
smaller model of a family (a CL3 next to a CL5) answers ERROR for channels it lacks, and those are left out.
Over RCP the DM3 has no mute groups or DCAs, the DM7 has DCAs but no mute groups, and CL/QL and Rivage meter
only mixes and matrices remotely; the module shows what each family offers.

**Only tried against the simulator.** Not yet checked on a desk: the exact `ssinfo_ex` answer layout (the
module accepts the title with or without the number repeated), what an empty scene answers (taken to be
ERROR), the meter line's layout and scale, whether `St` channels 0 and 1 are the stereo master's L and R on
every family, how TF and DM banks behave, and how many RCP connections a desk takes at once. Reading is safe;
ask before pointing a development build with Allow controls on at a show desk.

## Develop

Node.js 22 or later, and a checkout of the main `rack-control-surface` repo, which holds the SDK
until it is published to npm.

```sh
# next to this folder: git clone …/rack-control-surface && cd rack-control-surface && npm install && npm run build
npm install            # links the SDK from ../rack-control-surface when it is there
npm run link-sdk -- C:\src\rack-control-surface    # or point at a checkout somewhere else (or set RCS_REPO)
npm test               # protocol, client and module tests against the simulator and the SDK's fake controller
npm run sim            # a simulated CL5 on 127.0.0.1:49280 (--family tf|dm3|dm7|pm, --inputs 64)
npm run dev            # the rack simulator at http://127.0.0.1:5173/sim, web view at http://127.0.0.1:5174
```

Set the address to `127.0.0.1` in the module's Setup and turn on Allow controls. Lines typed into the
simulator act as the engineer at the desk, in RCP, and every client is told: for example
`set MIXER:Current/MuteMaster/On 0 0 1` (mute group 1), `set MIXER:Current/DCA/Fader/On 2 0 0` (DCA 3 muted),
`ssrecall_ex MIXER:Lib/Scene 8` (a scene recalled at the desk), or `silent` (the desk stops answering).
`nc 127.0.0.1 49280` is a second client too. `RCS_YAMAHA_FAST=1` shortens timeouts for tests.

## Icon

`assets/icon.svg` is a plain fader glyph, not Yamaha's tuning-fork mark: Yamaha's trademark terms restrict
the mark, and the module covers several console families.

## Releasing

Every merge to `master` (the default branch) is a release (`.github/workflows/release.yml`), versioned from
the PR title: `feat:` is a minor bump, `!:` or `BREAKING CHANGE` a major one, anything else a patch;
`[skip release]` skips it. The workflow tests, stamps the version into `module.json`, packs, signs and
publishes `yamaha-<version>.zip` and its `.sig` as a GitHub release here, where units find it through the
module index in [horinezachary/rcs-releases](https://github.com/horinezachary/rcs-releases).

It needs two Actions secrets:

- `RCS_SIGNING_KEY`: the module's private signing key, made with
  `node node_modules/@rcs/module-sdk/dist/pack-cli.js keygen`. Its public key is this module's entry in
  `index.json` in rcs-releases.
- `RCS_SOURCE_TOKEN`: a fine-grained token with Contents read-only on `rack-control-surface`, so the
  workflows can link the SDK from it. CI uses the tag in `package.json` `rcs.sdkRef`.
