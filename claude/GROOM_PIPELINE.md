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
  `/Game/MetaHumans/Pia/Grooms/Eyebrows_L_Shaded`, `/Game/MetaHumans/Groom/Hair_S_UpdoBuns`,
  `/Game/MetaHumans/Groom/Eyebrows_M_Thin`; and in `O:\Projects\AS_MH` (UE 5.8, note the
  `Metahumans` spelling): `/Game/Metahumans/Stephane/Grooms/Hair_S_Messy`, `.../Goatee_L_Wavy`,
  `.../Eyebrows_M_Dense`, `.../Mustache_S_ChinStrap`. AS_MH holds many more characters (Arab_M_*, Students, Concierge, …) with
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
  to the facial layer (blendshape following, own colour controls).

Commands that produced the committed files:

```bash
node scripts/groom2hair.mjs Hair_M_BobStraight.ucurves --fit Models/Pia.glb --align-only -o Hair/Hair_M_BobStraight.hair
node scripts/groom2hair.mjs Eyebrows_L_Shaded.ucurves --fit Models/Pia.glb --align-only --points 8 -o Hair/Eyebrows_L_Shaded.hair
node scripts/groom2hair.mjs Hair_S_UpdoBuns.ucurves --fit Models/Chinese_F_V1.glb -o Hair/Hair_S_UpdoBuns.hair
node scripts/groom2hair.mjs Eyebrows_M_Thin.ucurves --fit Models/Chinese_F_V1.glb --points 8 -o Hair/Eyebrows_M_Thin.hair
node scripts/groom2hair.mjs Hair_S_Messy.ucurves --fit Models/Stephane.glb --align-only --points 24 -o Hair/Hair_S_Messy.hair
node scripts/groom2hair.mjs Goatee_L_Wavy.ucurves --fit Models/Stephane.glb --align-only --points 16 -o Hair/Goatee_L_Wavy.hair
node scripts/groom2hair.mjs Eyebrows_M_Dense.ucurves --fit Models/Stephane.glb --align-only --points 8 -o Hair/Eyebrows_M_Dense.hair
node scripts/groom2hair.mjs Mustache_S_ChinStrap.ucurves --fit Models/Stephane.glb --align-only --points 16 -o Hair/Mustache_S_ChinStrap.hair
```

The fit matches roots against the whole head mesh except the bottom of the neck (earlier versions
used only the upper 45 %, which missed chins and beards).

## Body animations (FBX)

`scripts/ue_export_anim_fbx.py` exports a body AnimSequence through Unreal's FBX exporter
(`-AnimAsset=... -AnimOut=<repo>/Animations/<name>.fbx`, `-AnimInspect` to only log it). The
script's log lines (`[AnimFbx]`, `[FaceAnim]`) go to `<Project>/Saved/Logs`, not the console.
The MetaHuman idle pair (engine plugin content, loads from any MetaHuman project):

```bat
set IDLE=/MetaHumanCharacter/Optional/Animation/TemplateAnimations/Technical_Loops/Idle
... -script="<repo>/scripts/ue_export_anim_fbx.py" ... -AnimAsset=%IDLE%/mhc_mh001_fmn_b_idle -AnimOut="<repo>/Animations/MetaHuman Idle.fbx"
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
