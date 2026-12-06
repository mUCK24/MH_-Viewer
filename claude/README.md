# Claude hand-over: MetaHuman character viewer

This folder is for Claude Code (or a person) picking the project up on another machine. Read
this file first, then the others as needed:

| File | What's in it |
| --- | --- |
| `README.md` (this) | What the project is, how to set it up and run it, the repo layout |
| `ARCHITECTURE.md` | What every module does and how the frame is rendered |
| `GROOM_PIPELINE.md` | How strand hair / eyebrows get from Unreal (or Alembic) into the viewer |
| `NOTES.md` | Gotchas that cost hours, how to measure performance, known limits, open to-dos |

## What it is

A browser viewer for Unreal **MetaHuman** characters exported as `.glb`, aiming for Unreal-like
quality with **three.js r186 (WebGPURenderer + TSL node shaders)** and **Vite**:

* Physically based studio lighting (procedural HDR softboxes + shadowed key light), GTAO / SSGI,
  screen-space contact shadows, bloom, TRAA, depth of field, tone mapping, colour grade.
* Custom shaders: skin (`SkinMaterial`), eyes with a refracting cornea (`EyeMaterial`), and
  **strand-based hair and eyebrows** (`hair/HairStrands.js`) converted from the characters' real
  Unreal grooms. The eyebrows follow the face's blendshapes.
* Body idle animations from FBX/glTF retargeted by bone name (default: Unreal's MetaHuman idle,
  body + synced face curves), facial expressions from MetaHuman
  morph targets, a settings panel (Look / Animation tabs) for every look parameter.

Characters in `Models/` (all MetaHuman exports, cm units, Unreal skeleton):

| Model | Hair | Eyebrows | Beard / moustache |
| --- | --- | --- | --- |
| `Pia.glb` | `Hair/Hair_M_BobStraight.hair` (84,913 strands) | `Hair/Eyebrows_L_Shaded.hair` (1,915) | — |
| `Chinese_F_V1.glb` | `Hair/Hair_S_UpdoBuns.hair` (89,680) — replaces the model's own `HairBlind`/`HairClip` cards | `Hair/Eyebrows_M_Thin.hair` (1,354) | — |
| `Stephane.glb` | `Hair/Hair_S_Messy.hair` (64,445) | `Hair/Eyebrows_M_Dense.hair` (3,074) | `Hair/Goatee_L_Wavy.hair` (7,626) + `Hair/Mustache_S_ChinStrap.hair` (1,904) |
| `Firefighter_M.glb` | none (wears a helmet) | none | — |

`Stephane.glb` (325 MB: 8K PNG normal/SRMF maps) is too big for GitHub's 100 MB file limit and is
not in the repo — copy it into `Models/` by hand (or shrink its textures first).

Each `.hair` file records which model it belongs to, so grooms only appear on their character.

## Set up on a new machine

Requirements:

* **Node.js 20.19+** (developed on Node 24) and npm.
* **A WebGPU browser**: Chrome / Edge 113+ on Windows/macOS. (It falls back to WebGL 2, but the
  hair and eye shaders are only tuned and tested on WebGPU.)
* Optional, only to make *new* grooms (see `GROOM_PIPELINE.md`):
  * Unreal Engine 5.x with the MetaHuman project (originally `O:\Projects\UE\MHC`, UE 5.8 at
    `Y:\UE\UE_5.8`) — to export strands from Unreal groom assets.
  * Blender 4.x — only to convert Alembic (`.abc`) grooms from Maya XGen / Houdini / Blender.

```bash
git clone https://github.com/mUCK24/MH_-Viewer.git
cd MH_-Viewer
npm install
npm run dev          # http://localhost:5173  (?model=Pia picks a character)
npx vite build       # production build in dist/ — must pass before you call anything done
```

On Windows, double-click **`Start Viewer.bat`** instead: it installs the dependencies the first time,
starts the dev server and opens the viewer in the default browser (close its window to stop it).

The binary assets (`Models/*.glb`, `Animations/*.fbx`, `Hair/*.hair`) are committed, so the viewer
works straight after `npm install`; nothing has to be re-exported.

Useful URLs: `?model=Pia`, `?model=Chinese%20F%20V1`, `?model=Firefighter%20M`; add `&debug` for TSL
shader stack traces. Keys: `1/2/3` body/upper/face shot, `T` turntable, `S` look panel, `A`
animation panel, `P` screenshot, `F` fullscreen.

In dev, `window.viewer`, `window.skinParams` and `window.eyeParams` are exposed for poking around.

### Machine-specific settings to check

* `vite.config.js` uses **polling** file watching (`usePolling: true`) because native file events
  were unreliable on the original network/mapped `O:` drive. Harmless elsewhere; remove if you want.
* `.claude/launch.json` has two dev-server configs (`viewer` on 5173 with `--strictPort`,
  `viewer-5174`). If 5173 is taken by another app, use the second one.
* Paths to Unreal / Blender / the MetaHuman project only matter for the groom pipeline and are
  passed on the command line (or via the `BLENDER` env var); nothing is hard-coded in the viewer.

## Repo layout

```
index.html, src/main.js     page shell, asset discovery (import.meta.glob over /Models, /Animations, /Hair), toolbar, loader
src/ui/Panel.js, style.css  the settings panel (Look + Animation tabs)
src/viewer/Viewer.js        renderer, camera, controls, model loading, per-frame loop, render modes
src/viewer/PostFX.js        the post-processing frame graph
src/viewer/Studio.js        light presets, environment, backdrop, shadow-catcher floor
src/viewer/Character.js     glTF loading, unit normalisation, animation mixer, expressions, idle face
src/viewer/Retarget.js      FBX/glTF clip retargeting by bone name
src/viewer/defaults.js      startup state
src/viewer/Settings.js      per-character settings snapshot (capture / apply)
src/viewer/materials/       CharacterMaterials (role classification + upgrades), SkinMaterial, EyeMaterial
src/viewer/hair/HairStrands.js  strand groom runtime (hair + eyebrows layers)
scripts/                    offline groom tools (Node + Python), see GROOM_PIPELINE.md;
                            strip-glb.mjs cuts a .glb to some meshes (test models, below)
Models/ Animations/ Hair/   assets, auto-discovered
FaceAnimations/             blendshape-curve face animations (JSON from scripts/ue_export_face_anim.py)
Settings/                   Default.json: the one shared config for all characters, written by the panel's Save
claude/                     this hand-over
```

## Test models

`Models/Pia_Head.glb` (the startup character, `DEFAULTS.model`) is Pia's head (skin, eyes, teeth, lashes) and her hair-card meshes only, for
quick shading tests. It loads in a few seconds and stays in its bind pose: the file carries
`staticPose` (scene extras), so the viewer plays no idle, body or face clip and no procedural face
or body motion, and Save keeps the stored animation settings while it is loaded. It wears Pia's
strand grooms (a `<name> Head` model matches grooms whose target is `<name>`). Rebuild or make
others with:

```
node scripts/strip-glb.mjs O:/Projects/MH2Web/viewer/public/Pia/Pia.glb Models/Pia_Head.glb --keep BaseHead,Blend,Clip --static --image T_Head_C=Models/Textures/Pia_T_Head_C.jpg --image T_Head_N1=Models/Textures/Pia_T_Head_N.png
```

Its base colour is `Models/Textures/Pia_T_Head_C.jpg` (2000², a clean MetaHuman-layout skin map) and
its normal map `Models/Textures/Pia_T_Head_N.png` (an Unreal 8K `T_Head_N`, downscaled to 4096² with
the green channel inverted: Unreal normal maps are DirectX-style, glTF expects OpenGL-style), not
Pia's original baked ones; `--image <glTF image name>=<png|jpg>` swaps any embedded image.

The skeleton stays whole, so unit detection and the Face shot use the full figure's height.

**Swapping head maps without re-exporting:** Look > Head maps replaces the head skin's base colour,
normal or roughness map at runtime, either from an image in `Models/Textures/` (listed
automatically) or a file from disk (png, jpg, webp; capped at 4096²), and `Original` puts the
model's own map back. A loaded normal map is checked for its green convention and flipped when it
looks DirectX (Unreal); `Flip normal green` overrides that. Swaps are not saved with the config and
are lost when another character loads; bake a set you like into a test model with `--image`.

## Working conventions used so far

* Code style: tabs, spaces inside parentheses (`foo( a, b )`), blank line after `{` of blocks —
  the three.js / mrdoob style. Match the surrounding code.
* Verify visually in the browser (the preview pane) and run `npx vite build` after changes.
* The pane is often throttled/hidden: drive frames manually for screenshots and timings — see
  `NOTES.md`, "Driving frames by hand". Plain `viewer.frame()` calls do **not** re-render the passes.
