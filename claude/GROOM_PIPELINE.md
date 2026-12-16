# Groom pipeline (strand hair and eyebrows)

glTF has no curves and three.js has no Alembic loader, so grooms go through a small offline
format, `.hair` (spec in `scripts/lib/hairfile.mjs`). Drop the result in `Hair/` and the viewer
picks it up (it's matched to a model by the target name stored in the file).

```
Unreal GroomAsset ──ue_dump_groom.py──► .ucurves ─┐
Alembic .abc ──(Blender, automatic)──► .json ─────┼──► groom2hair.mjs ──► Hair/<name>.hair
PLY / JSON curve dumps ───────────────────────────┘
procedural-groom.mjs (test groom on a head mesh) ─────────────────────► Hair/<model>_Procedural.hair
```

## 1. Exporting strands from Unreal (MetaHuman grooms)

Unreal has **no groom → Alembic exporter**, and the strand data isn't exposed to Python. The
experimental **HairCardGenerator** plugin's console command `HairCardSolver.CacheGroom <asset>`
resamples every strand and hands positions/widths to a Python controller;
`scripts/ue_dump_groom.py` patches the plugin's controller class so the data is written to a
`.ucurves` file instead. No C++ compiler is needed, and the Unreal project is not modified (the
plugin is enabled for that run only).

```bat
"<UE>\Engine\Binaries\Win64\UnrealEditor-Cmd.exe" "<Project>\<Project>.uproject" ^
  -run=pythonscript -script="<repo>\scripts\ue_dump_groom.py" ^
  -EnablePlugins=HairCardGenerator,PythonScriptPlugin ^
  "-ini:Engine:[/Script/PythonScriptPlugin.PythonScriptPluginSettings]:bRunPipInstallOnStartup=False" ^
  -unattended -nullrhi -nosplash -nop4 -nosound ^
  -GroomDumpAsset=/Game/MetaHumans/Pia/Grooms/Hair_M_BobStraight ^
  -GroomDumpOut=C:/tmp/Hair_M_BobStraight.ucurves -GroomDumpPoints=24
```

* **Always pass the `-ini:...bRunPipInstallOnStartup=False` override.** Without it the plugin
  pip-installs PyTorch (~2.5 GB) into `<Project>/Intermediate/PipInstall` on startup.
* From **Git Bash** set `MSYS_NO_PATHCONV=1`, otherwise `/Game/...` is rewritten into
  `C:/Program Files/Git/Game/...`.
* Takes about a minute (most of it editor start-up). Look for `[GroomDump] ... N strands` in the log
  (`-abslog=<file>` helps).
* Use `-GroomDumpPoints=24` for scalp hair, `16` for beards, `8` for eyebrows (they're ~5 mm long).
* Several grooms in one editor run: `-GroomDumpAsset=/Game/A/Hair:24,/Game/A/Goatee:16,/Game/A/Brows:8`
  with `-GroomDumpOut=<folder>` (each lands in `<folder>/<asset name>.ucurves`).
* Groom assets used so far (in the original MHC project): `/Game/MetaHumans/Pia/Grooms/Hair_M_BobStraight`,
  `/Game/MetaHumans/Pia/Grooms/Eyebrows_L_Shaded`, `/Game/MetaHumans/Pia/Grooms/Eyelashes_L_Curl` (856 strands, 8 points), `/Game/MetaHumans/Groom/Hair_S_UpdoBuns`,
  `/Game/MetaHumans/Groom/Eyebrows_M_Thin`; and in `O:\Projects\AS_MH` (UE 5.8, note the
  `Metahumans` spelling): `/Game/Metahumans/Stephane/Grooms/Hair_S_Messy`, `.../Goatee_L_Wavy`,
  `.../Eyebrows_M_Dense`, `.../Mustache_S_ChinStrap`, `/Game/Metahumans/Kioko/Grooms/Hair_L_AfroCurly`,
  `.../Eyebrows_M_Thick`, `/Game/Metahumans/Formal_OW_F3/Grooms/Hair_L_AfroCurly`,
  `.../Eyebrows_L_Shaded` (the ones her `BP_Formal_OW_F3` uses; the folder also has an unused
  `Eyebrows_M_Shaded`), `/Game/Metahumans/Realestate/Grooms/Hair_S_SweptUp`, `.../Eyebrows_M_Dense`,
  `.../Beard_S_Full`, `.../Mustache_S_ChinStrap`, `/Game/Metahumans/CineMale02/Hair/Del_hair13`,
  `.../Grooms/Eyebrows_M_FlatThick`, `.../Grooms/Eyelashes_L_SlightCurl` (787 strands), `.../Grooms/Beard_S_Full`, `.../Grooms/Mustache_S_ChinStrap`. AS_MH holds many more characters (Arab_M_*, Students, Concierge, …) with
  their own `Grooms` folders. The intermediate `.ucurves` files are not in the repo (re-export if
  needed).

## 2. Converting to `.hair`

```bash
node scripts/groom2hair.mjs <input> --fit Models/<Character>.glb [options] -o Hair/<Name>.hair
```

* Inputs: `.ucurves` (UE dump: cm, Z-up, left-handed), `.abc` (runs Blender in the background via
  `scripts/blender_curves_to_json.py`; set `BLENDER=` if it isn't in `C:\Program Files\Blender Foundation`),
  `.json` (`{ units, up, strands: [[x,y,z,...]], widths }`), `.ply` (ascii / binary LE; a `curve`
  element with `vertex_count`, or a per-vertex strand id).
* `--fit <glb>`: finds the model's head mesh (material `Head` / `Head.001`), picks the axis
  convention (four candidates, best mean root-to-scalp distance), fits scale + translation with ICP
  (two starts: as authored, and top-of-head aligned; translation only for small grooms), snaps every
  root onto the closest point of the skin surface (rigid for the first 3 cm, then fading), takes
  root UVs from the head and sets the target model name.
* `--align-only` (with `--fit`): only pick the axis convention / root UVs; keep the groom exactly as
  authored. **Use it for a character's own grooms** (e.g. Pia's grooms from `MetaHumans/Pia/Grooms`).
  Generic grooms from `MetaHumans/Groom` need the full fit (the updo fit at ×0.966).
* `--points <n>`: resample count (24 hair, 8 brows). `--width-scale`, `--max-strands`, `--units`,
  `--up`, `--target` also exist; run without arguments for the full help.
* **Name eyebrow / lash / beard grooms with that word in the file name** — the runtime routes them
  to their facial layer (`brows`, `lashes`, `beard`, `mustache`: blendshape following, own colour
  controls). A strand lash groom hides the model's lash cards (Panel → Hair → Eyelash strands;
  saved as `lashStrands`, since `lashes` is the card material's section).

Commands that produced the committed files:

```bash
node scripts/groom2hair.mjs Hair_M_BobStraight.ucurves --fit Models/Pia.glb --align-only -o Hair/Hair_M_BobStraight.hair
node scripts/groom2hair.mjs Eyebrows_L_Shaded.ucurves --fit Models/Pia.glb --align-only --points 8 -o Hair/Eyebrows_L_Shaded.hair
node scripts/groom2hair.mjs Eyelashes_L_Curl.ucurves --fit Models/Pia.glb --align-only --points 8 -o Hair/Eyelashes_L_Curl.hair
node scripts/groom2hair.mjs Hair_S_UpdoBuns.ucurves --fit Models/Chinese_F_V1.glb -o Hair/Hair_S_UpdoBuns.hair
node scripts/groom2hair.mjs Eyebrows_M_Thin.ucurves --fit Models/Chinese_F_V1.glb --points 8 -o Hair/Eyebrows_M_Thin.hair
node scripts/groom2hair.mjs Hair_S_Messy.ucurves --fit Models/Stephane.glb --align-only --points 24 -o Hair/Hair_S_Messy.hair
node scripts/groom2hair.mjs Goatee_L_Wavy.ucurves --fit Models/Stephane.glb --align-only --points 16 -o Hair/Goatee_L_Wavy.hair
node scripts/groom2hair.mjs Eyebrows_M_Dense.ucurves --fit Models/Stephane.glb --align-only --points 8 -o Hair/Eyebrows_M_Dense.hair
node scripts/groom2hair.mjs Mustache_S_ChinStrap.ucurves --fit Models/Stephane.glb --align-only --points 16 -o Hair/Mustache_S_ChinStrap.hair
node scripts/groom2hair.mjs Hair_L_AfroCurly.ucurves --fit Models/Kioko_Groom.glb --align-only --points 24 -o Hair/Hair_L_AfroCurly.hair
node scripts/groom2hair.mjs Eyebrows_M_Thick.ucurves --fit Models/Kioko_Groom.glb --align-only --points 8 -o Hair/Eyebrows_M_Thick.hair
```

Kioko's grooms target `Kioko_Groom`, not `Kioko`: the MH2Web library already has a "Kioko" (with
hair cards), and a library model wins a name clash, so the strand version is its own model,
`Models/Kioko_Groom.glb` (see README > Test models). Roots fit to 3.0 mm (hair) and 1.1 mm (brows).
Formal_OW_F3 likewise (`Models/Formal_OW_F3_Groom.glb`, target `Formal_OW_F3_Groom`); her grooms
share names with Kioko's and Pia's files, so they get an `_F3` suffix (a groom's file name only
has to contain "brow" for the brow layer; the target picks the character):

```bash
node scripts/groom2hair.mjs Hair_L_AfroCurly.ucurves --fit Models/Formal_OW_F3_Groom.glb --align-only --points 24 -o Hair/Hair_L_AfroCurly_F3.hair
node scripts/groom2hair.mjs Eyebrows_L_Shaded.ucurves --fit Models/Formal_OW_F3_Groom.glb --align-only --points 8 -o Hair/Eyebrows_L_Shaded_F3.hair
```

And Realestate (`Models/Realestate_Groom.glb`, target `Realestate_Groom`), all four layers, with a
`_Realestate` suffix (his brows and moustache share names with Stephane's):

```bash
node scripts/groom2hair.mjs Hair_S_SweptUp.ucurves --fit Models/Realestate_Groom.glb --align-only --points 24 -o Hair/Hair_S_SweptUp_Realestate.hair
node scripts/groom2hair.mjs Eyebrows_M_Dense.ucurves --fit Models/Realestate_Groom.glb --align-only --points 8 -o Hair/Eyebrows_M_Dense_Realestate.hair
node scripts/groom2hair.mjs Beard_S_Full.ucurves --fit Models/Realestate_Groom.glb --align-only --points 16 -o Hair/Beard_S_Full_Realestate.hair
node scripts/groom2hair.mjs Mustache_S_ChinStrap.ucurves --fit Models/Realestate_Groom.glb --align-only --points 16 -o Hair/Mustache_S_ChinStrap_Realestate.hair
```

CineMale02 (`Models/CineMale02_Groom.glb`, target `CineMale02_Groom`; fitted against the source file,
before the KTX2 conversion), with a `_CineMale02` suffix. **Take the grooms the BP actually shows**, not
the `Grooms/` folder's names: his `BP_CineMale02` has two hair and two beard components, and the
visible hair is the custom `Hair/Del_hair13` (`Grooms/Hair_S_Casual` and `Hair/Beard` are
`visible = False`). `scripts/ue_character_manifest.py` lists them for every character at once
(below, "What each Blueprint uses").
With a single `-GroomDumpAsset`, `-GroomDumpOut` is the output file, not a folder:

```bash
node scripts/groom2hair.mjs Del_hair13.ucurves --fit Models/Source/CineMale02_Groom.glb --align-only --points 24 -o Hair/Hair_Del_hair13_CineMale02.hair
node scripts/groom2hair.mjs Eyebrows_M_FlatThick.ucurves --fit Models/Source/CineMale02_Groom.glb --align-only --points 8 -o Hair/Eyebrows_M_FlatThick_CineMale02.hair
node scripts/groom2hair.mjs Eyelashes_L_SlightCurl.ucurves --fit Models/Source/CineMale02_Groom.glb --align-only --points 8 -o Hair/Eyelashes_L_SlightCurl_CineMale02.hair
node scripts/groom2hair.mjs Beard_S_Full.ucurves --fit Models/Source/CineMale02_Groom.glb --align-only --points 16 -o Hair/Beard_S_Full_CineMale02.hair
node scripts/groom2hair.mjs Mustache_S_ChinStrap.ucurves --fit Models/Source/CineMale02_Groom.glb --align-only --points 16 -o Hair/Mustache_S_ChinStrap_CineMale02.hair
```

The fit matches roots against the whole head mesh except the bottom of the neck (earlier versions
used only the upper 45 %, which missed chins and beards).

## Every character at once (`prepare-grooms.mjs`)

For the whole library (claude/PLAN_ALL_CHARACTERS.md, Phase 3), `scripts/prepare-grooms.mjs` runs
steps 1 and 2 for every visible groom of every built character's BP (the manifest below), against
the source GLBs `prepare-maps.mjs` writes to `Y:/MH_Build/Source/<C>_Groom.glb`:

```
node scripts/prepare-grooms.mjs list                      # -> Y:/MH_Build/grooms.txt: <asset> <points> <outname>
UnrealEditor-Cmd.exe … -script=…/ue_dump_groom.py -GroomDumpList=Y:/MH_Build/grooms.txt -GroomDumpOut=Y:/MH_Build/grooms
node scripts/prepare-grooms.mjs convert --jobs 6          # -> Y:/MH_Build/Hair/*.hair, Y:/MH_Build/grooms.report.json
```

* **Names**: `<groom>_<C>.hair`, with the layer's word in it (the viewer routes by file name): a
  scalp groom loses a facial word (Viking's `Hair_S_BaldingStubble` → `Hair_S_Balding`), a facial
  groom without one gets it prefixed.
* **Placement**: each groom is converted `--align-only` first, which prints how far its roots sit
  from this head's skin as authored (`as authored: roots to skin median … mm`).
  * Within 2 mm (238 of 252: the BP's own groom on its own head): kept as authored.
  * 2–6 mm off, when the full fit moves the roots by at most 10 mm (the library head differs a
    little from Unreal's; Viking, Waitress_01, CineFemale03): converted with the full fit.
  * Further off: the groom was made on another head and Unreal's binding warps it onto this one,
    which a rigid fit can't redo. It slid the Saudi women's `Hair_1` over their faces, so it is kept
    as authored and flagged. Under a hood or headband these look right (Saudi_Woman 1–3,
    MetaMike). CineFemale01 and CineMale03 did not: see "Grooms bound from another head".
  * Nowhere near the head (over 50 mm) when a scale and shift land it within 4 mm: made on a
    differently sized head: fitted. First check its binding for a source mesh (Gladiator_F's `Main_Hair`
    was fitted at ×0.80 this way, and sat wrong until it was bound).
* **Axis**: with `--align-only` the axis convention is chosen by the as-authored root distance,
  not by the distance after a fit it won't get. That rule had turned Attendant_F2's ponytail round.
* **One file per layer**: the viewer draws one groom per layer, so several grooms of one kind are
  converted to `Y:/MH_Build/Hair/parts/` and merged (`mergeHair` in `scripts/lib/hairfile.mjs`,
  reshuffled so LOD prefixes stay uniform) into one file, e.g. `Back_Hair_Main_Hair_Gladiator_F.hair`.
  Pack the files in `Y:/MH_Build/Hair`, not `parts/`.
* A head material not called `Head` / `Head.NNN` is passed with `--head-material <regex>`.
* Timings (Phase 3, 81 BPs, 73 built): export 252 grooms in under 2 min (2.1 GB of `.ucurves`);
  convert 382 s with 6 jobs (Gladiator_F's `Main_Hair` alone takes ~4 min); 251 files, 856 MB.

## Grooms bound from another head (`bind-groom.mjs`)

A GroomBindingAsset with a **Source Skeletal Mesh** moves the groom from that head to the character's
when Unreal draws it; the groom asset itself still has the source head's shape. Checked in Unreal
(2026-12-15): CineFemale01's `Hair` (source `Metapipe/Hair/head`) and CineMale03's `Art` (source
`Face/AWQAAD`), both with 100 interpolation points. CineFemale03's `Bun` has one too (fitted, not redone).
The normal MetaHuman grooms have none. Gladiator_F's two have one each: `Back_Hair` (source
`Viking_F_FaceMesh`) and `Main_Hair` (source `Base_FaceMesh`).

```
UnrealEditor-Cmd.exe … -EnablePlugins=GeometryScripting -script=…/ue_dump_mesh.py -MeshBindings=<binding>:<C> -MeshOut=Y:/MH_Build/heads
node scripts/bind-groom.mjs <groom.ucurves> <C>_src.tri <C>_dst.tri -o <groom>.bound.ucurves
```

`bind-groom.mjs` redoes what Unreal draws, which depends on the GroomAsset's **Enable Global Interpolation**:

* **Off** (every bound groom here): each strand is carried *rigidly* by its root triangle, from the source
  head's shape to this head's. It keeps its length and shape, also when the heads differ in size.
* **On** (`--global`): an RBF warps the whole groom.

The first version always warped. The roots were right, but the rest was not: Gladiator_F's `Main_Hair` shrank
to 0.8 with its head (tips 26 mm off, the fringe inside her crown), CineFemale01's tips were 28 mm off. So check
the result against Unreal, not only the root distance: `Y:/MH_Build/tools/ue_render.sh` renders a character's BP
headless (`MHBP=… MHTAG=…`, ~7 min, mostly shader compiling; in the viewer use the same camera: fov 35,
target 0, 1.5, 0.02).

`prepare-grooms.mjs convert` runs it for its `BOUND` table. A character with several bound grooms names
its meshes `<C>__<groom>_{src,dst}.tri` (the value in `BOUND`).

## Plaits (`groom2hair.mjs --split`)

`Hair_S_Cornrows` has two hair groups: 112,043 short hairs and 8,400 strands that form the plaits,
27 cm long on average and up to 85 cm, in a tight zigzag. Two things went wrong with them:

* 24 points per strand can't follow the zigzag: every plait strand was off, by up to 22 mm, so the
  plaits and the bun collapsed into fuzz;
* the `.ucurves` dump has the imported width (0.021 mm), but the GroomAsset overrides it (Hair Groups >
  Rendering > Hair Width, 0.1 mm), so they were drawn five times too thin.

```
(dump with 320 points)
node scripts/groom2hair.mjs <groom.ucurves> --fit <C>_Groom.glb --align-only --points 16 --split 0.35 --group-widths 0:0.01,1:0.01
```

`--split <mm>` cuts the strands that `--points` can't follow within that distance into shorter,
overlapping ones. FactoryWorker_F: 7,857 strands into 135,691 pieces, 24.2 MB (17.2 before).
`prepare-grooms.mjs` does it for its `PLAITED` table (`list` asks for the 320 points). Chef_F_2, Player_F_3
and Security_F use the same groom and are still the old way; StudentF_01's `Hair_S_UpdoBraids` is worth a look.

## What each Blueprint uses (character manifest)

`scripts/ue_character_manifest.py` reads every `BP_<C>` of AS_MH (one headless run, ~1 min of
editor start-up plus a few seconds per character, read-only) and writes
`Settings/characters.manifest.json`: per character, every GroomComponent with a groom asset (asset,
binding, `visible`, `hiddenInGame`, kind as HairStrands.js classifies it, the `--points` to use,
the hair material and its resolved scalar / vector parameters; components without an asset go to
`emptyGroomComponents`), the Face mesh's slot materials, and for the head (LOD0 slot) and eye
materials their static switches and texture parameters resolved through the instance chain.
`blink` is the head's animated maps, `teethMaterial` is for the report only.

```bash
MSYS_NO_PATHCONV=1 "<UE>/Engine/Binaries/Win64/UnrealEditor-Cmd.exe" O:/Projects/AS_MH/AS_MH.uproject \
  -run=pythonscript -script=O:/Projects/3DViewr/scripts/ue_character_manifest.py \
  "-ini:Engine:[/Script/PythonScriptPlugin.PythonScriptPluginSettings]:bRunPipInstallOnStartup=False" \
  -unattended -nullrhi -nosplash -nop4 -nosound \
  -ManifestChars=all -ManifestOut=O:/Projects/3DViewr/Settings/characters.manifest.json -abslog=<log>
```

`-ManifestChars=A,B` runs a subset and merges into an existing output (written after every
character). **Run it in batches of ~12 characters:** each BP loads its meshes, grooms (building
their card meshes) and 8K maps, and one run over all 81 ran out of memory (32 GB) after 33, even
with a garbage collection per character. A Git Bash loop over `ls Content/Metahumans` in groups of
12 takes ~15 min in all. The fields later steps use:
`faceMaps` (`baseColor`, `normal`, `srmf`, `scatter`: the head's baked maps), `eyeMaps` (`irisBC`,
`irisN`, `scleraBC`, `scleraN`: the eye material's baked maps), `blinkCM1`, and each groom's `asset`,
`visible`, `kind`, `points`; `notes` lists what needs a look (no lash groom, two visible grooms of a
kind, an eye material without baked maps, ...). `BP_<C>_NPC` can't be read in AS_MH (its parent
`/Game/Core/Modes/Game/Studio/AI_Studio` and the Convai plugin are missing), so only `BP_<C>` is used.

Texture parameters a material only reaches through a static switch that is off go to
`unusedTextures` (CineMale02's `Normal LOD Baked` = `Head_M2_N`; the eyes' generic iris maps when
`Use Baked Material` is on). The script exports the base material and every function it calls as
T3D (as `ue_export_t3d.py` does; `-ManifestT3D=<dir>` keeps the files for `t3d-graph.cjs`) and walks
from the outputs through named reroutes and into the functions, resolving a switch's value through
reroutes to its static bool. MaterialEditingLibrary can't do this walk: it doesn't resolve named
reroutes, and the MetaHuman skin material keeps its texture parameters inside functions. Where the
walk can't decide a branch it follows both, so a texture is never dropped wrongly, only kept
needlessly (`reach`: `graph` = decided by the walk, `unknown` = not in any graph read, kept). Asking a
material for every `MaterialProperty` input through MaterialEditingLibrary crashes the 5.8 editor.

## Body animations (FBX → GLB)

`scripts/ue_export_anim_fbx.py` exports a body AnimSequence through Unreal's FBX exporter
(`-AnimAsset=... -AnimOut=<repo>/Animations/Source/<name>.fbx`, `-AnimInspect` to only log it).
The FBX stays in `Animations/Source` (not loaded); the viewer loads a GLB converted from it:

```sh
node scripts/fbx2glb.mjs "Animations/Source/MetaHuman Idle.fbx" "Animations/MetaHuman Idle.glb"
```

It keeps the skeleton, every bone's rotation track and the hip's translation (what
`Retarget.js` reads), with repeated keys removed: the 23.3 MB idle became 2.0 MB and loads in ~25 ms
instead of ~4.4 s of FBXLoader parsing (the retargeted motion matches to < 0.05°). The
script's log lines (`[AnimFbx]`, `[FaceAnim]`) go to `<Project>/Saved/Logs`, not the console.
The MetaHuman idle pair (engine plugin content, loads from any MetaHuman project):

```bat
set IDLE=/MetaHumanCharacter/Optional/Animation/TemplateAnimations/Technical_Loops/Idle
... -script="<repo>/scripts/ue_export_anim_fbx.py" ... -AnimAsset=%IDLE%/mhc_mh001_fmn_b_idle -AnimOut="<repo>/Animations/Source/MetaHuman Idle.fbx"
... -script="<repo>/scripts/ue_export_face_anim.py" ... -FaceAnimAsset=%IDLE%/mhc_mh001_fmn_f_idle -FaceAnimOut="<repo>/FaceAnimations/MetaHuman Idle.json"
```

Same file name in both folders = the face plays in sync with the body (see ARCHITECTURE.md).

## Face animations (not grooms, same Unreal route)

```bat
"<UE>\Engine\Binaries\Win64\UnrealEditor-Cmd.exe" "<Project>\<Project>.uproject" ^
  -run=pythonscript -script="<repo>\scripts\ue_export_face_anim.py" ^
  "-ini:Engine:[/Script/PythonScriptPlugin.PythonScriptPluginSettings]:bRunPipInstallOnStartup=False" ^
  -unattended -nullrhi -nosplash -nop4 -nosound ^
  -FaceAnimAsset=/Game/mhc_mh001_fmn_rom_face -FaceAnimOut=<repo>/FaceAnimations/mhc_mh001_fmn_rom_face.json
```

Add `-FaceAnimInspect` to only log the asset's class, length, frame rate and curve names.
`mhc_mh001_fmn_rom_face` (MHC project): 45.3 s at 60 fps, 240 curves, 149-156 match the
characters' morph targets.

## 3. Procedural test groom

`node scripts/procedural-groom.mjs Models/Firefighter_M.glb` grows a short combed-back haircut on
the scalp (40k strands) — handy to test the renderer without any Unreal/Alembic data. Not
committed (the Firefighter wears a helmet).

## Adding a new character with hair

1. Put the `.glb` in `Models/` (MetaHuman export; the head material must classify as skin).
2. Export its groom(s) from Unreal (step 1), convert with `--fit Models/<new>.glb` (step 2).
3. If the export already contains hair cards, the scalp layer hides meshes named `Hair…` or
   classified `hairCard` (not lashes/brows) while strands are on.
