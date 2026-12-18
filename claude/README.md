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
* Custom shaders: skin (`SkinMaterial`), eyes on generated eyeballs with a traced cornea (`EyeMaterial`), and
  **strand-based hair and eyebrows** (`hair/HairStrands.js`) converted from the characters' real
  Unreal grooms. The eyebrows follow the face's blendshapes.
* Body idle animations and an in-place walk (GLB converted from Unreal FBX exports, scripts/fbx2glb.mjs) retargeted by bone name (default: Unreal's MetaHuman idle,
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

The binary assets (`Models/*.glb`, `Animations/*.glb` with their FBX sources in `Animations/Source`,
`Hair/*.hair`) are committed, so the viewer
works straight after `npm install`; nothing has to be re-exported.

Useful URLs: `?model=Pia`, `?model=Chinese%20F%20V1`, `?model=Firefighter%20M`; add `&debug` for TSL
shader stack traces. Keys: `1/2/3` body/upper/face shot, `T` turntable, `S` look panel, `A`
animation panel, `P` screenshot, `F` fullscreen, `O` open a folder of `.glb` files, `←` `→` step through it.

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
src/ui/FolderBrowser.js     a local folder of .glb files, listed and previewed one at a time (picker or drop);
                            main.js loadUrl runs one load at a time, the latest request wins
src/viewer/Viewer.js        renderer, camera, controls, model loading, per-frame loop, render modes
src/viewer/PostFX.js        the post-processing frame graph
src/viewer/Studio.js        light presets, environment, backdrop, shadow-catcher floor
src/viewer/Character.js     glTF loading, unit normalisation, animation mixer, expressions, idle face
src/viewer/Retarget.js      FBX/glTF clip retargeting by bone name
src/viewer/defaults.js      startup state
src/viewer/RetainPipelines.js  keeps compiled pipelines across character switches
src/viewer/Settings.js      per-character settings snapshot (capture / apply)
src/viewer/CharacterPack.js one-file characters: grooms, eye / teeth / blink maps, swapped head maps and look inside the .glb;
                            glTF animation clips are stripped (dropAnimations): a character file carries no animation
                            (MH3DV_character_pack); ExportCharacter.js writes one for the loaded character
src/viewer/materials/       CharacterMaterials (role classification + upgrades), SkinMaterial, EyeMaterial,
                            TeethMaterial, LashMaterial, ClothMaterial
src/viewer/eyes/            generated eyeballs turned by the gaze (EyeGeometry, EyeRig), light focused by the cornea
                            (EyeCaustics), tear line and lid outlines (TearLine, tearline.json)
src/viewer/ShadowFilter.js  shadow filter whose noise changes every frame, so TRAA averages it out
src/viewer/EyeMaps.js       per-character Unreal iris / sclera maps (Models/Eyes)
src/viewer/TeethMaps.js     the common Unreal teeth / tongue maps (Models/Teeth/Common_Teeth_*), loaded once
src/viewer/BlinkNormals.js  normal deltas for the blink morphs (closed lids), computed at load
src/viewer/AnimatedMaps.js  per-character Unreal blink colour map for closed lids (Models/Face; Pia only)
src/viewer/hair/HairStrands.js  strand groom runtime (hair + eyebrows layers)
src/viewer/Recorder.js      deterministic frame-by-frame MP4 capture of scripted shots (Video/README.md)
scripts/                    offline groom tools (Node + Python), see GROOM_PIPELINE.md;
                            bake-tearline.mjs binds Unreal's tear line mesh to the shared head (src/viewer/eyes/tearline.json);
                            strip-glb.mjs cuts a .glb to some meshes (test models, below);
                            fbx2glb.mjs converts an animation FBX to the compact GLB the viewer loads;
                            ktx2-textures.mjs converts a character's large textures to KTX2 (encoder
                            settings in ktx2-encode.mjs, also used by the dev server's /__ktx2);
                            pack-character.mjs writes one-file characters (Export/, not committed);
                            ue_character_manifest.py lists what each BP uses (grooms, face / eye maps)
                            into Settings/characters.manifest.json, with the project it came from (AS_MH,
                            or MHB_Project for MHbackup: PLAN_ALL_CHARACTERS.md) (GROOM_PIPELINE.md);
                            match-character.mjs maps it onto the library GLBs: strip arguments, head
                            images to swap (Settings/characters.match.json, PLAN_ALL_CHARACTERS.md);
                            prepare-maps.mjs exports (via ue_export_textures.py), converts and swaps
                            those head maps and the blink maps into Y:/MH_Build/Source/<C>_Groom.glb
                            prepare-grooms.mjs exports (via ue_dump_groom.py) and converts every BP's grooms
                            to Y:/MH_Build/Hair/<groom>_<C>.hair (GROOM_PIPELINE.md);
                            match-body-skin.mjs recolours the body skin in a Source GLB's outfit atlas to
                            match the swapped head (neck seam, PLAN_ALL_CHARACTERS.md);
                            split-body-skin.mjs gives that skin its own material, shaded as skin;
                            cloth-webp.mjs puts the original WebP cloth maps back into finished characters;
                            ktx2-maps.mjs writes the eye / blink / teeth maps' .ktx2 beside their images;
                            prepare-pack.mjs compresses every built character to KTX2, packs it and
                            publishes it to the MH2Web library, and checks every image is KTX2 with
                            sides that are multiples of 4
Models/ Animations/ Hair/   assets, auto-discovered (Models/Source, Animations/Source: the sources, not loaded)
FaceAnimations/             blendshape-curve face animations (JSON from scripts/ue_export_face_anim.py)
Settings/                   Default.json: the one shared config for all characters, written by the panel's Save;
                            characters.manifest.json: what every MetaHuman BP uses (AS_MH, MHbackup; generated);
                            characters.match.json: how each maps onto its library GLB (generated)
Video/                      demo video: script, shot files (Shots/), recorder usage (README.md), composite.sh +
                            cut_pia.py (composites and the edited cut); Captures/ not committed
claude/                     this hand-over
```

## Viewer and Testing modes

The top bar switch **Viewer | Testing** picks the mode (also `?mode=viewer` / `?mode=testing`; the
last pick is remembered). Each has its own config: the viewer `Settings/Default.json`, testing
`Settings/Testing.json` (a copy of Default.json until you first Save there), so lighting and shader
tuning in testing leaves the viewer alone. Testing opens Pia Head and adds Look > Lights (3D gizmo,
light types, add/remove) and Look > Head maps.

## Showcase (view-only build for the team)

`showcase.html` + `src/showcase.js`: a view-only page that ships **no characters**. You open
character files exported from the viewer (Settings > Export character file, or
`scripts/pack-character.mjs`) from disk with **Open character…** / **+ Character** or drag and drop;
each one opened is added to the toolbar (Left/Right switch). The config is `Settings/Testing.json` as saved,
animation included (its body clip off: the rest A-pose; a config with a body clip plays it). **Config…** (or dropping a `.json`) replaces it for the session
with one saved from the viewer. The character file's own look goes on top. Other controls: Full
body / Upper / Face (1/2/3), turntable (T), screenshot (P), fullscreen (F). No settings panel,
render modes or shader controls, and it ignores settings saved in the browser.

* Dev: `http://localhost:5173/showcase.html`.
* Share: `npm run build:showcase` writes `dist-showcase/` (not committed, ~12 MB: code, idle
  animations, no characters): `index.html`, the assets, and `Start Showcase.bat` / `serve.ps1` /
  `README.txt` from `scripts/showcase/`. The build also leaves out the per-character eye / blink map
  library (`Models/Eyes`, `Face`): exported files carry their own maps. The common teeth set ships
  (as `.ktx2`, see KTX2 maps below). Zip the
  folder and send it with the character `.glb` files. Teammates double-click the .bat, which
  serves the folder on http://localhost:8080 with plain Windows PowerShell and opens the browser
  (nothing to install; file:// does not work). The folder also works on any static web host.
* Rebuild after changing `Settings/Testing.json`: the built-in config is baked into the build.

## Test models

`Models/Pia_Head.glb` (the startup character in Testing mode, `DEFAULTS.testModel`) is Pia's head (skin, eyes, teeth, lashes), her clothes (`Body`: top, trousers) and her hair-card meshes, for
quick shading tests. It loads in a few seconds and stays in its bind pose: the file carries
`staticPose` (scene extras), so the viewer plays no idle, body or face clip and no procedural face
or body motion, and Save keeps the stored animation settings while it is loaded. It wears Pia's
strand grooms (a `<name> Head` model matches grooms whose target is `<name>`). Rebuild or make
others with:

```
node scripts/strip-glb.mjs O:/Projects/MH2Web/viewer/public/Pia/Pia.glb Models/Pia_Head.glb --keep BaseHead,Blend,Clip,Body --static --image T_Head_C=Models/Textures/Pia_T_Head_C.jpg --image T_Head_N1=Models/Textures/Pia_T_Head_N.png --srm T__roughness=Models/Textures/Pia_T_Head_SRM.jpg
```

Its base colour is `Models/Textures/Pia_T_Head_C.jpg` (2000², a clean MetaHuman-layout skin map) and
its normal map `Models/Textures/Pia_T_Head_N.png` (an Unreal 8K `T_Head_N`, downscaled to 4096² with
the green channel inverted: Unreal normal maps are DirectX-style, glTF expects OpenGL-style), not
Pia's original baked ones; `--image <glTF image name>=<png|jpg>` swaps any embedded image. Its
roughness texture is `Models/Textures/Pia_T_Head_SRM.jpg` (4096², from the MetaHuman 8K
`T_Head_SRMF`: R = specular, G = roughness, B = metalness (0); the A channel, a fuzz mask, is
dropped), replacing the 512² baked roughness. `--srm` swaps it like `--image` and flags the
material (`extras.packedSpecular`), so the skin takes its specular from the red channel. To make
one: `ffmpeg -i T_Head_SRMF.PNG -vf "format=rgba,scale=4096:4096:flags=lanczos,format=rgb24,lutrgb=b=0" -q:v 2 -pix_fmt yuvj444p out_SRM.jpg`.

The skeleton stays whole, so unit detection and the Face shot use the full figure's height.

`Models/Kioko_Groom.glb` is the full MH2Web Kioko (animated) with her hair cards removed (meshes
`Blend1` / `Clip1` dropped) and her Unreal head maps in place of the baked ones; it wears her strand
grooms (`Hair/Hair_L_AfroCurly.hair`, `Hair/Eyebrows_M_Thick.hair`, target `Kioko_Groom`). The maps
come from `/Game/Metahumans/Kioko/Face/Baked/T_Head_BC|T_Head_N|T_Head_SRMF` in `O:\Projects\AS_MH`,
exported headless with `scripts/ue_export_textures.py` (usage in its header), then converted as above
(`Kioko_T_Head_BC.jpg` 2048², `Kioko_T_Head_N.png` 4096² green-flipped, `Kioko_T_Head_SRM.jpg` 4096²):

```
node scripts/strip-glb.mjs O:/Projects/MH2Web/viewer/public/Kiko/Kioko.glb Models/Source/Kioko_Groom.glb --keep BaseHead,Bot.001,Top.001 --image T_Mat_head_lod1_mesh.055_complete=Models/Textures/Kioko_T_Head_BC.jpg --image T_Mat_head_lod1_mesh.055_normal=Models/Textures/Kioko_T_Head_N.png --srm T_Mat_head_lod1_mesh.055_roughness=Models/Textures/Kioko_T_Head_SRM.jpg
node scripts/ktx2-textures.mjs Models/Source/Kioko_Groom.glb Models/Kioko_Groom.glb
```

`Models/Formal_OW_F3_Groom.glb` is the same for Formal_OW_F3 (hair cards `HairBlind` / `HairClip`
dropped; grooms `Hair/Hair_L_AfroCurly_F3.hair`, `Hair/Eyebrows_L_Shaded_F3.hair`; maps from
`/Game/Metahumans/Formal_OW_F3/Face/Baked/`, saved as `Models/Textures/Formal_OW_F3_T_Head_*`):

```
node scripts/strip-glb.mjs O:/Projects/MH2Web/viewer/public/Formal_OW_F3/Formal_OW_F3.glb Models/Source/Formal_OW_F3_Groom.glb --keep Head_MH,cloth --image Formal_OW_F3_Headbaked_fixed=Models/Textures/Formal_OW_F3_T_Head_BC.jpg --image Formal_OW_F3_Headbaked_normal=Models/Textures/Formal_OW_F3_T_Head_N.png --srm Formal_OW_F3_Headbaked_roughness=Models/Textures/Formal_OW_F3_T_Head_SRM.jpg
node scripts/ktx2-textures.mjs Models/Source/Formal_OW_F3_Groom.glb Models/Formal_OW_F3_Groom.glb
```

`Models/Realestate_Groom.glb` likewise for Realestate, with four strand layers (hair, brows, beard,
moustache: `Hair/*_Realestate.hair`). His Unreal `T_Head_BC` is 8K, so it is scaled to 4096² too:

```
node scripts/strip-glb.mjs O:/Projects/MH2Web/viewer/public/Realestate/Realestate.glb Models/Source/Realestate_Groom.glb --keep Head_MH,cloth --image Realestate_Headbaked_fixed_emission=Models/Textures/Realestate_T_Head_BC.jpg --image Realestate_Headbaked_fixed_normal=Models/Textures/Realestate_T_Head_N.png --srm Realestate_Headbaked_roughness=Models/Textures/Realestate_T_Head_SRM.jpg
node scripts/ktx2-textures.mjs Models/Source/Realestate_Groom.glb Models/Realestate_Groom.glb
```

`Models/CineMale02_Groom.glb` the same for CineMale02, with five strand layers (hair, brows, lashes,
beard, moustache: `Hair/*_CineMale02.hair`) and no lash cards (`--drop-material Lashes.001` removes
that primitive from the head mesh). The maps are the ones his BP's face material
(`MI_Face_Skin_Baked_LOD0`) uses: base colour `Face/Baked/Head_M2_C` (a custom 2048² map with the
hairline and brows painted in, saved as `CineMale02_T_Head_BC.jpg`), normal `T_Head_N` and
`T_Head_SRMF` (8K, scaled to 4096²). The material's `Head_M2_N` ("Normal LOD Baked") is only blended
in when the static switch of that name is on, which it isn't. His arms are dark grey in the MH2Web
export itself:

```
node scripts/strip-glb.mjs O:/Projects/MH2Web/viewer/public/CineMale02/CineMale02.glb Models/Source/CineMale02_Groom.glb --keep Head_MH,cloth --drop-material Lashes.001 --image CineMale02_Headbaked_fixed_emission=Models/Textures/CineMale02_T_Head_BC.jpg --image CineMale02_Headbaked_fixed_normal=Models/Textures/CineMale02_T_Head_N.png --srm CineMale02_Headbaked_roughness=Models/Textures/CineMale02_T_Head_SRM.jpg
node scripts/ktx2-textures.mjs Models/Source/CineMale02_Groom.glb Models/CineMale02_Groom.glb
node scripts/pack-character.mjs Models/CineMale02_Groom.glb Export/CineMale02_Groom.glb
```

Many MH2Web models reference their webp images only through `EXT_texture_webp`; `--image` / `--srm`
point those textures at the replacement as a plain `source` (it is png / jpg now).

The groom characters' large textures (2048² and up: head and cloth maps) are KTX2
(`scripts/ktx2-textures.mjs`, needs KTX-Software's `ktx`): the GPU keeps them block-compressed
(BC7 on desktop), 1 byte per texel instead of 4, so a 4096² head map takes 21 MB of GPU memory
instead of 85. `Models/Source/` keeps the stripped files with the original images (not listed by
the viewer); rebuild a character from there. The script stores the skin averages the viewer reads
from those maps on the CPU (`skinMeans`, `skinAlbedoMean` image extras), since a compressed
texture can't be read back. The roughness map is scaled to 2048² (`--rough-size`, 0 keeps 4096²;
~10 MB smaller per character, no visible difference in a close-up); `--rough-rdo` sets its
compression (default 1).

**Eye maps:** `Models/Eyes/<Character>_{Iris,Sclera}_{BC,N}.jpg` are Unreal's baked eye maps
(2k iris colour / normal, sclera colour / normal), used by every model whose file name starts with
`<Character>` (`Realestate` → Realestate, Realestate_Groom; `Pia` → Pia, Pia_Head; the longest
name wins, so `Viking_F` beats `Viking`). There are 79 sets: every library character that has a
MetaHuman in `O:\Projects\AS_MH\Content\Metahumans` (82 of the 125 models incl. `Models/`), plus
`Kiko` (a copy of `Kioko`: the library folder is named Kiko). The 43 others (Busdriver, Chef, Doctor,
Firefighter, Pilot, Police, …) have no MetaHuman there and keep the glTF eye texture. The maps are
31 MB in the repo, ~7 MB in a static build (many characters share identical maps). Export from the MetaHuman's `Face/Baked` folder, then scale to 1024²
(normal maps stay DirectX, the shader expects that):

```
UnrealEditor-Cmd.exe O:/Projects/AS_MH/AS_MH.uproject -run=pythonscript -script=O:/Projects/3DViewr/scripts/ue_export_textures.py "-ini:Engine:[/Script/PythonScriptPlugin.PythonScriptPluginSettings]:bRunPipInstallOnStartup=False" -unattended -nullrhi -nosplash -nop4 -nosound -TexAssets=/Game/Metahumans/<C>/Face/Baked/T_EyeIrisL_BC,/Game/Metahumans/<C>/Face/Baked/T_EyeIrisL_N,/Game/Metahumans/<C>/Face/Baked/T_EyeScleraL_BC,/Game/Metahumans/<C>/Face/Baked/T_EyeScleraL_N -TexOut=O:/tmp/<C> -TexFormat=png
ffmpeg -i T_EyeIrisL_BC.png -vf "format=rgba,scale=1024:1024:flags=lanczos,format=rgb24" -q:v 2 -pix_fmt yuvj444p <C>_Iris_BC.jpg
```

**Blink maps:** `Models/Face/<Character>_Blink_CM1.jpg` is the MetaHuman's
`Face/Textures/T_Face_Basecolor_Animated_CM1` (a colour delta, kept linear: 0.5 = no change, 512²),
and `Models/Face/Blink_Mask.jpg` is the shared `Common/Face/Textures/Utilities/AnimMasks/T_head_wm1_msk_01`
(R / G = left / right lid, 1024²). They lighten the lid fold's painted shadow on closed eyes
(ARCHITECTURE.md, Blink maps). Only `Pia` has a set. Export with `ue_export_textures.py`, then:

```
ffmpeg -i T_Face_Basecolor_Animated_CM1.png -vf "format=rgb24,format=yuvj444p" -q:v 2 <C>_Blink_CM1.jpg
```

**Teeth maps:** `Models/Teeth/Common_Teeth_{BC,N,SRM}.jpg` (1024², 0.7 MB) are every character's
mouth (Unreal's teeth / tongue shading, ARCHITECTURE.md, Teeth): Pia's set, renamed. To replace it,
export a MetaHuman's `Face/Baked/T_Teeth_BC`, `T_Teeth_N`, `T_Teeth_SRM` and
`T_Teeth_Masks_001` the same way, then pack the teeth mask into SRM's blue:

```
ffmpeg -i T_Teeth_BC.png -vf "scale=1024:1024:flags=lanczos,format=yuvj444p" -q:v 2 Common_Teeth_BC.jpg
ffmpeg -i T_Teeth_N.png -vf "scale=1024:1024:flags=lanczos,format=yuvj444p" -q:v 2 Common_Teeth_N.jpg
ffmpeg -i T_Teeth_SRM.png -i T_Teeth_Masks_001.png -filter_complex "[0]scale=1024:1024:flags=lanczos,format=gbrp[a];[1]scale=1024:1024:flags=lanczos,format=gbrap,extractplanes=r[m];[a][m]mergeplanes=mapping=0x001002:format=gbrp,format=yuvj444p" -q:v 2 Common_Teeth_SRM.jpg
```

(the same for `_Iris_N`, `_Sclera_BC`, `_Sclera_N`). For many characters at once, use one Unreal run
with `-TexList=<file>` (lines `<asset path> <output name>`, e.g.
`/Game/Metahumans/Bellman/Face/Baked/T_EyeIrisL_BC Bellman_Iris_BC`) in place of `-TexAssets`.
Only the left eye's maps are used, for both eyes.

**KTX2 maps:** each eye / blink / teeth map may also be there as `<name>.ktx2` beside its image
(`node scripts/ktx2-maps.mjs [--only A,B] [--force]`: colour `_BC` → ETC1S sRGB, normal `_N` → UASTC,
the rest (CM1 delta, blink mask, teeth SRM) → UASTC linear at full size; skips Pia,
left as she was). The viewer loads the `.ktx2` when there is one (HeadMaps.js
`ktx2Last`, through the character's KTX2Loader), `pack-character.mjs` packs the `.ktx2`, and builds
ship only the `.ktx2` (vite.config.js `ktx2MapsOnly` keeps the images that have none). The image stays
as the source. A `.ktx2` is ~3× its JPEG on disk (all 370: 29.5 → 102 MB) but stays compressed on
the GPU, with its mipmaps.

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
