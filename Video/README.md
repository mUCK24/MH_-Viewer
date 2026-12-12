# Recording demo footage

`src/viewer/Recorder.js` renders a shot frame by frame on a fixed timestep and encodes it to MP4
(H.264 High, WebCodecs + mediabunny) straight from the canvas. Because it doesn't run in real time:

* the output is a clean 60 fps at any resolution, whatever the machine manages live;
* every take of a shot is the same: camera path, body / face animation, blinks, gaze, strand LOD
  and the per-frame noise (TRAA jitter, GTAO, skin scatter, facial-hair dither) all start from the
  same state. Two takes of an animated shot are bit-identical after the first ~second (> 68 dB
  before that), so a `lit` and a `standard` take line up pixel for pixel in a split screen or a wipe.

| Folder | What |
| --- | --- |
| `Video/Shots/*.json` | shot definitions (committed) |
| `Video/Captures/` | recorded MP4s (`<shot>_<take>.mp4`, not committed) |
| `Video/Demo_Script.md` | the demo video script |

## Recording

Dev server only (`npm run dev`): the MP4 streams to the dev server, which writes it to
`Video/Captures/`. In a static build the file downloads instead. In the browser console:

```js
recorder.recordShot( 'example_orbit' )   // a file in Video/Shots/, every take
recorder.record( { name: 'test', duration: 3, camera: [ { t: 0, shot: 'face' } ] } )   // inline
recorder.key( 2.5 )                      // the current camera as a keyframe at t = 2.5 s
recorder.recordShot( '04_eye', { name: 'draft_04_eye', width: 480, height: 270, fps: 15, warmup: 16 } )   // quick draft
for ( const s of Object.keys( recorder.shots ) ) await recorder.recordShot( s )                           // everything
```

Draft first: a low-res pass of every shot takes about 20 s (judge strand hair at 960 px or more). Contact-sheet the drafts with ffmpeg
(`select` + `tile`) to check framing before the full-quality pass.

A red badge shows progress; **Esc** stops. The viewer's settings (quality, lighting, post) are used
as they are, so set them first. Use **Ultra** quality for the final footage. Keep the app window
visible: a minimised or covered window runs the page at 10 fps, which makes a recording slower but
not different.

## Shot format

```json
{
	"config": "Testing",
	"model": "Pia Head",
	"quality": "ultra",
	"animation": "MetaHuman Idle",
	"takes": [ "lit", "standard" ],
	"duration": 6,
	"fps": 60, "width": 1920, "height": 1080, "bitrate": 40000000,
	"animationTime": 4,
	"seed": 1,
	"rotation": 0,
	"turntable": 0,
	"expression": "neutral",
	"lightRotation": [ { "t": 0, "deg": 150, "ease": "linear" }, { "t": 6, "deg": 290 } ],
	"follow": "head",
	"warmup": 32,
	"camera": [
		{ "t": 0, "shot": "face", "azimuth": 35, "elevation": 3, "distance": 1.1 },
		{ "t": 6, "shot": "face", "azimuth": 5, "elevation": 2, "distance": 0.9, "offset": [ 0, 0.02, 0 ] },
		{ "t": 8, "position": [ 0.2, 1.64, 0.55 ], "target": [ -0.02, 1.62, 0.05 ] }
	],
	"events": [ { "t": 3, "mode": "standard" }, { "t": 4, "expression": "smile" } ]
}
```

* **takes**: one file per entry, either a render mode (`lit`, `standard` = the three.js
  comparison, `clay`, `albedo`, `normals`, `wireframe`) or an object
  `{ "name": "noscatter", "mode": "lit", "post": { "skinScatter": false } }`, whose `post` keys
  (`PostFX.settings`: `ao`, `contactShadows`, `skinScatter`, `bloom`, `sharpen`, `grain`, …) apply for
  that take only. Default: the current mode.
* **lightRotation**: the light rig's rotation in degrees (Look > Lighting > Rotation; the shared
  config uses 180), fixed or as keys `{ t, deg }`. **expression**: at the start (default neutral).
* **follow**: `"head"` carries the framed point with the head, turns and nods included, and moves
  the camera with it (without turning it), so a tight close-up like one eye stays in frame while
  the idle sways and nods.
* **quality**: the viewer quality for the take (Performance tab: `"ultra"`, `"high"`, …), put back
  afterwards. **supersample**: render at that many times the video size and scale each frame down
  (default 2 on Ultra, as Ultra renders above 1× live too; 1 otherwise). 2× takes about four times
  as long to record.
* **config**: `"Testing"` or `"Default"`, the config the shot was tuned under. The recorder refuses
  to record it on a page with the other one (`?mode=testing` / `?mode=viewer`).
* **model**: loaded first, by display or file name (`"Pia Head"`, `"Realestate_Groom"`).
  **animation**: the body clip to play (its face animation follows), `null` for the rest pose.
  Default: whatever is playing.
* **animationTime**: where the body clip (and the face animation synced to it) starts. **seed**:
  blink and gaze timing. **rotation / turntable**: the character's yaw at the start (degrees) and
  its spin (degrees per second).
* **camera** keys: `shot` (`body`, `upper`, `face`, the toolbar's framings, taken from the start
  pose, the recording's aspect ratio and the config's field of view). `distance` multiplies the
  framing's distance: on `face`, 3 with `offset [ 0, -0.13, 0 ]` is chest-up and 0.17 one eye. with `azimuth` / `elevation` in degrees around its target (0 = straight in front, positive =
  the character's left), `distance` × the shot's distance and an optional `offset` (metres) on the
  target. Or absolute `position` / `target` from `recorder.key()`. Between keys: eased in and out,
  or set `"ease"` on the earlier key: `"in"` starts slow and speeds up (the opening and the hair
  shots), `"out"` slows down at the end, `"linear"` is a constant move. Before the first and after the last
  key the camera holds.
* **events**: a hard switch at time `t`: `mode`, `expression` or `lightRotation`.
* **params**: look settings that change during the shot, the panel's skin and hair sliders:
  `{ "key": "skin.sssStrength", "label": "SSS amount", "min": 0, "max": 1, "keys": [ { "t": 1, "value": 0.57 }, { "t": 3, "value": 0 } ] }`
  (or a fixed `value`, or neither to just show the current value). Keys: `skin.<uniform>`
  (`sssStrength`, `backScatter`, `albedoGain`, `specular`, `saturation`, `contrast`, `cavity`,
  `poreDetail`, `envSpecular`), `skin.scatter` and `skin.roughness` (the panel's scales),
  `hair.melanin` / `hair.redness` (move the config's colours along the panel's melanin ramp) and
  `hair.<uniform>` (`shine`, `tipBlend`, `variation`, `widthScale`). Put back after each take.
* **sliders**: `{ "title": "Skin", "from": 0.5, "to": 14 }` draws the params as a slider panel on
  the right of the frames (styled like the viewer's; the moving slider is highlighted), so the
  panel and the render always match. `x` / `y` (1920-wide pixels) and `scale` move and size it.
  See `05b_skin_tune.json` / `05b_hair_tune.json`.
* Keys starting with `_` (like `_about`) are ignored: notes for people.

## Compositing the takes (ffmpeg)

`bash Video/composite.sh` builds the comparison composites from the Pia takes into
`Video/Captures/Composites/` (about 3 minutes; `bash Video/composite.sh 04_eye` rebuilds only that
shot's composite, and `LABELS=0` leaves out the captions):

| File | What |
| --- | --- |
| `02_baseline_wipe` | three.js for 5.6 s (while the narrator describes it), then our render wipes in from the left over 1.4 s |
| `03_skin_split_wipe` | three.js, then the divider slides across to ours from 1.2 s to 5.7 s (`03_skin_split_split`, a fixed split, is no longer built) |
| `03_skin_scatter_wipe` | skin scattering off, wipes to on at 3 s |
| `04_eye_wipe` | three.js eye, wipes to ours at 2.6 s (after the opening double blink) |
| `05_hair_orbit_wipe` | hair cards, wipe to strands at 7.5 s |

`python Video/cut_pia.py` then assembles the Pia cut (`Video/Captures/Cut/pia_cut.mp4`). Its
`SECTIONS` list holds each section's clips, on-screen text and narration. The narration becomes a
subtitle track and `pia_cut.srt`. The script prints each section's length against its narration and
flags any where the narration is longer than the picture. Each section is encoded once and joined
without re-encoding, so `python Video/cut_pia.py 4` rebuilds only section 4. A clip is a file in
`Captures/`, or `( file, from, to )` to use part of it (seconds). The cut is the ~2:00 version
(`Demo_Script.md`); the earlier 3:11 cut is kept as `Cut/pia_cut_long_3m11.mp4`.

## Narration (voice-over)

`python Video/narrate.py` voices each section's `vo` from `cut_pia.py` with
[Kokoro](https://github.com/thewh1teagle/kokoro-onnx), an open-source text-to-speech model that runs
locally (US male voice `am_michael` by default; `--voice am_fenrir` etc., `--samples` writes one line in
each US male voice to `Captures/Voice/samples/`). Setup, once: `pip install kokoro-onnx soundfile`, and
`kokoro-v1.0.onnx` + `voices-v1.0.bin` from the kokoro-onnx GitHub release `model-files-v1.0` into
`Video/Captures/Voice/models/` (not committed, ~340 MB).

Order: `python Video/narrate.py` (the voice, fitted to each section's length from its clips), then
`python Video/cut_pia.py`, which joins the cut with the voice as its audio (AAC, levelled to -16 LUFS)
and the subtitles timed to the spoken sentences.

* Each sentence is spoken separately with set pauses; `Voice/timing.json` records when. A section's
  voice starts 0.4 s in; `'vo_at': { 3: 15.0 }` in a section holds sentence 3 until 15 s (e.g. until its
  clip starts).
* A voice longer than its section is sped up to 1.12× at most and reported if it still doesn't fit:
  shorten the text. The voice runs at about 2.4 words a second.
* `SPOKEN` in `narrate.py` maps on-screen spellings to how they're said (`three.js` → "three J S",
  `.hair` → "dot hair", `23 MB` → "23 megabytes"); the subtitles keep the written form.
* Change a section's `vo` and run `narrate.py` again: the cut leaves out (and reports) a voice whose
  text no longer matches.

On-screen text is set in Euclid Circular B (installed for this user under
`%LOCALAPPDATA%\Microsoft\Windows\Fonts`, not in the repo; Segoe UI if it is missing). `heading()`
(top-left) and `centred()` build the titles from `anim()` and `accent()`: the title comes in letter
by letter (each fades in and rises a little while the letter spacing tightens), an accent-coloured
line draws out under it, the detail line follows word by word, and at the end everything fades out
and drifts up while the line retracts. Letters and words are separate `drawtext`s placed with PIL's
measurements (taken at 10× size: PIL rounds advances to whole pixels at small sizes).

The takes of a shot have the same frames, so a wipe is a moving mask over the two takes while both
keep playing. Don't use ffmpeg's `xfade` with an offset for this: it starts the second take from its
first frame at the transition, so the two no longer match. A static split:

```sh
ffmpeg -i shot_standard.mp4 -i shot_lit.mp4 -filter_complex "[0]crop=iw/2:ih:0:0[l];[1]crop=iw/2:ih:iw/2:0[r];[l][r]hstack,drawbox=x=iw/2-1:y=0:w=3:h=ih:color=white@0.85:t=fill" -c:v libx264 -crf 15 shot_split.mp4
```

Or drop both takes into an editor on top of each other and animate a crop / mask.

## How it stays deterministic (for changes to the viewer)

Each take stops three's requestAnimationFrame loop (`renderer._animation`, which keeps advancing the
node frame id even with no animation loop set) and steps the frame itself: `nodeFrame.update()`,
then `viewer.frame( ms )` with `viewer.clock` swapped for a fixed clock and `viewer.now()` (strand
LOD easing) returning the recording's time. Then, in order:

* `Character.resetIdle( seededRandom, animationTime )` resets the blink / gaze state and sets the
  mixer time;
* one frame renders in the start pose before the camera path is built, since the shot framings
  come from the skinned eyes' bounds;
* the frame id jumps forward to a multiple of 192, so `frameId % 6`, `% 4` (GTAO) and `% 192`
  (facial-hair dither) have the same phase in every take; the SkinScatter counter and the TRAA
  jitter index are reset;
* `warmup` still frames at t = 0 settle TRAA.

Anything new that uses `Math.random()`, `performance.now()` or the absolute frame id per frame
breaks this. Use `character.random`, `viewer.now()` or the frame id modulo 192 instead. To check,
record a shot twice with an `onFrame( i, canvas )` callback that reads chosen frames, and compare
the two.
