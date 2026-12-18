# Plan: every Unreal MetaHuman into the web viewer

Hand-off plan for an agent that brings **all MetaHumans of the Unreal project `O:\Projects\AS_MH`**
(UE 5.8 at `Y:\UE\UE_5.8`, characters in `Content/Metahumans/<C>/`, note the spelling) into the
viewer as `<C>_Groom` characters, the way Kioko, Formal_OW_F3, Realestate and CineMale02 were done
by hand. Read `claude/README.md` (Test models, Eye / Teeth / Blink maps), `claude/GROOM_PIPELINE.md`
and `claude/NOTES.md` first: every tool this plan uses is described there.

## Hard requirements (from the user)

1. **Face skin and eye textures = the ones the Blueprint's materials use.** For each character,
   the head (face) skin and eye textures must be the textures that the materials
   *assigned in `BP_<C>`* actually sample, resolved through the material-instance chain and its
   static switches. Not the folder's names, not the MH2Web baked images. (CineMale02 lesson: his
   face uses a custom `Face/Baked/Head_M2_C`, and `Head_M2_N` is unused because its static switch
   is off.)
2. **Body skin and clothing textures = the GLB's own** (one exception, the user's 2026-12-13: body
   skin recoloured to match the swapped head, `match-body-skin.mjs`, below). Ignore the Unreal body textures
   (`Body/Baked/T_Body_*`): body skin (hands, arms, neck, legs) keeps whatever the library GLB has,
   compressed like everything else. **Clothing textures** likewise: Clothing meshes keep the textures already in the
   library GLB (whatever their names: `M_Top`, `Cloth1`, `*_complete`, …). Don't export or swap
   any Unreal cloth texture; only compress the GLB's ones (requirement 5).
3. **Grooms = the ones the Blueprint uses.** Every `GroomComponent` of `BP_<C>` that is visible,
   with the groom asset it points at. Not the `Grooms/` folder's contents. (CineMale02 lesson: the
   visible hair is `Hair/Del_hair13`; `Grooms/Hair_S_Casual` and `Hair/Beard` are `visible = False`.)
4. **The old hair cards and lash cards are removed.** Every character ships with no card
   geometry for hair or lashes: the hair-card meshes (`Blend*`, `Clip*`, `Blind*`, `Blind_Clip`,
   `HairBlind`, `HairClip`, `Hair*`, any material named like `T_Hair_*` / `MI_Hair*` / `*Hair*Card*`)
   are dropped from the GLB, and the lash primitive (material `Lashes*`, texture
   `T_Eyelashes_*_Coverage`) is dropped from the head mesh. Their textures go with them (strip-glb
   removes unused images). Strands replace them: the BP's lash groom is always exported (MetaHuman
   BPs have one, e.g. Bellman's `Eyelashes_S_Sparse`); a BP without a visible lash groom is
   reported, and its lash cards are still removed. Same for eyebrow cards if a GLB has any.
5. **Every texture compressed.** No PNG / JPEG / WebP left in a shipped character: all images
   KTX2 (Basis Universal), including the small ones, the clothing, and the eye / teeth / blink maps.
6. **One common teeth material for every face.** All characters share one teeth texture set
   (colour, normal, SRM with the teeth mask), loaded into memory **once** and reused by every
   character's teeth, across character switches. No per-character teeth maps are exported, packed
   or loaded (see Phase 2b).

## Current state (2026-12-10)

* Done by hand, head maps only: `Kioko_Groom`, `Formal_OW_F3_Groom`, `Realestate_Groom`,
  `CineMale02_Groom` (`Models/`, sources in `Models/Source/`, maps in `Models/Textures/`, grooms in
  `Hair/*_<C>.hair`). Their eye and teeth textures are still the MH2Web bakes, only
  CineMale02 has no lash cards, and only textures ≥ 2048² are KTX2: they must be redone to this
  plan too (their clothing textures stay as they are, compressed).
* Older: `Pia`, `Stephane`, `Chinese_F_V1` (from the MHC project; leave them alone unless asked:
  Stephane and Chinese_F_V1 have `_Groom` versions since 2026-12-16).
* Geometry source: the MH2Web library `O:\Projects\MH2Web\viewer\public\<Folder>\<Folder>.glb`
  (144 entries, ~125 models; it is the dev server's `CHARACTER_LIBRARY`). Folder names differ from
  AS_MH in places (AS_MH `Kioko` = MH2Web `Kiko`; `Ettore` / `Ettorre` both exist, …).
* AS_MH has 81 character folders (plus `Common`); each has `BP_<C>` and `BP_<C>_NPC`, and
  `Body/Baked` (`T_Body_BC/N/SRMF`: **not used**), `Face/Baked` (`T_Head_BC/N/SRMF`, eye, teeth maps),
  `Cloth/Maps` (`T_<piece>_C/N/ORM` + `M_<piece>` materials: **not used**, clothing keeps the GLB's
  textures), `Grooms/`.
* Library GLBs differ in naming, so meshes and materials must be classified per file, not by a
  fixed list: `Bellman.glb` has `Mesh.002` (`Head`, `Teeth.002`, `Eyes.002`, `Eyeocclusion.001`,
  `Lashes.002`, `Hide.001`), cloth `M_Pants` / `M_Top`, and head-card images `Head_Top_*` /
  `Head_Bottom_*`; `Realestate.glb` has cloth `Cloth1` / `Cloth2`, hair cards `Blind.002` and
  `Blind_Clip` (`T_Hair_C` / `T_Hair_R`), head `Head.001` with `Lashes.001`. The head always uses
  MetaHuman UVs, so the UE head maps fit (as already done).

## Decisions the agent must get from the user before Phase 2 (ask once, in one message)

| Question | Default if the user says "your call" |
| --- | --- |
| `BP_<C>` or `BP_<C>_NPC` as the source of truth? | `BP_<C>` (the NPC BP usually only wraps it; check that its components / materials don't differ, report any that do) |
| Where do the finished characters go? 80 × ~40 MB will not fit in git (100 MB file limit, repo size). | Build to `Export/<C>_Groom.glb` (packed, not committed) and a library folder `O:\Projects\MH2Web\viewer\public\<C>_Groom\` so the dev server lists them; commit only the `.hair` files, scripts, the manifest and docs |
| Characters in AS_MH with no MH2Web GLB | Skip and list them |

**Answers (2026-12-10):** source of truth `BP_<C>` (Phase 0); characters without a library GLB are
skipped. **Build on Y:, publish to O:**: exported maps and intermediate GLBs in `Y:/MH_Build/`
(`export/`, `maps/`, `Source/<C>_Groom.glb`), each finished character copied to the MH2Web library
`O:/Projects/MH2Web/viewer/public/<C>_Groom/`; no GLB committed. **`.hair` files stay out of git**
(build them next to the GLBs; `.gitignore` them). **Eyes of the 9 refractive-eye BPs** (procedural
iris, which the viewer can't do): the folder's baked `Face/Baked/T_Eye{Iris,Sclera}L_{BC,N}`, as
today. **Concierge_M and Gladiator_F**: `T_Head_BC`, not the BP's low-detail `T_Head_LOD5to7_BC`.

## Phase 0 — Inventory: what each Blueprint really uses (one Unreal run)

Write `scripts/ue_character_manifest.py` (same style and headless invocation as
`scripts/ue_export_textures.py`: `-unattended -nullrhi`, the `bRunPipInstallOnStartup=False` ini
override, `MSYS_NO_PATHCONV=1` from Git Bash, log prefix `[Manifest]`). For every
`/Game/Metahumans/<C>/BP_<C>` (argument `-ManifestChars=all|A,B,…`, `-ManifestOut=<file.json>`):

1. Gather the BP's components: `unreal.SubobjectDataSubsystem.k2_gather_subobject_data_for_blueprint`,
   then for each subobject its object (as done for CineMale02, GROOM_PIPELINE.md).
2. **GroomComponents:** name, `groom_asset`, `binding_asset`, `visible`, `hidden_in_game`, the
   attach parent (Face / Body), any material override (`override_materials` / `get_materials`) and
   that hair material instance's scalar / vector parameters (melanin, redness, dye colour,
   roughness …: used for the look in Phase 5). Classify the kind from the asset name as
   `HairStrands.js` does (hair, brows, lashes, beard, mustache).
3. **The Face SkeletalMeshComponent** only (body and clothing keep the GLB's textures): the
   mesh, and for each skin material slot the material actually used: the component's override if set, else the mesh's slot material. Record the slot name too.
4. For each of those skin materials, **resolve the textures**: walk the `MaterialInstanceConstant` →
   parent chain; take `texture_parameter_values` overrides from the most-derived instance, then the
   parents' defaults (`MaterialEditingLibrary.get_texture_parameter_value` on the instance does this
   resolution for you); record static switch values (`get_static_switch_parameter_value`) and drop
   texture parameters whose sampler is only reached through a switch that is off. When in doubt,
   dump the base material with `scripts/ue_export_t3d.py` + `scripts/t3d-graph.cjs` and follow the
   switch. For each texture: asset path, size, sRGB, compression settings (TC_Normalmap → normal),
   and its role (`BaseColor`, `Normal`, `SRMF`, `Scatter`, mask, …).
5. Also record the eye (`T_EyeIrisL_BC/N`, `T_EyeScleraL_BC/N`) and blink (`Face/Textures/T_Face_Basecolor_Animated_CM1`) textures **as the
   BP's eye / face material instances reference them** (not assumed from `Face/Baked`). Teeth are
   not per character (requirement 6); just record which teeth material instance the BP uses, for
   the report.

Output: `Settings/characters.manifest.json` (committed), one entry per character:

```json
{
  "Bellman": {
    "bp": "/Game/Metahumans/Bellman/BP_Bellman",
    "library": "Bellman",
    "grooms": [ { "component": "Hair", "asset": "/Game/Metahumans/Bellman/Grooms/Hair_S_BuzzCut", "kind": "hair", "visible": true, "material": { "Melanin": 0.6 } } ],
    "materials": [ { "component": "Face", "slot": "head_shader", "material": "/Game/…/MI_HeadSynthesized_Baked",
                     "switches": { "Normal LOD Baked": false },
                     "textures": { "Basecolor": "/Game/…/T_Head_BC", "Normal": "/Game/…/T_Head_N", "SRMF": "/Game/…/T_Head_SRMF" } } ],
    "eyes": { … }, "blink": "…", "teethMaterial": "…",
    "notes": []
  }
}
```

**Check before going on:** run it on the four done characters and compare with what the docs say
they use (CineMale02: `Head_M2_C`, `Del_hair13`, Formal_OW_F3: `Eyebrows_L_Shaded` not
`Eyebrows_M_Shaded`). If the manifest disagrees with those, fix the script, not the docs.

### Phase 0 results (2026-12-10, done)

`scripts/ue_character_manifest.py` (usage: GROOM_PIPELINE.md, "What each Blueprint uses") wrote
`Settings/characters.manifest.json`: 78 of the 81 folders, 270 visible grooms (69 hair, 76 brows,
77 lashes, 24 beard, 23 moustache, 1 peach fuzz). It agrees with the four done characters (CineMale02
`Head_M2_C` kept and `Head_M2_N` dropped by its off switch, `Del_hair13` visible, `Hair_S_Casual` /
`Beard` hidden; Formal_OW_F3 `Eyebrows_L_Shaded`; Kioko / Realestate `T_EyeIrisL_*` eye maps) and
with Pia's blink (her skin MI sets no animated map: `blinkCM1` null). Use the summary fields
(`faceMaps`, `eyeMaps`, `blinkCM1`, `grooms[].kind / points`), not the raw parameter lists.

Answered: **`BP_<C>` is the source of truth.** No `BP_<C>_NPC` loads in AS_MH (parent
`/Game/Core/Modes/Game/Studio/AI_Studio` and the Convai plugin are missing). BP names don't always
match the folder (`BP_Arab_M1`, `BP_African_M1`, `BP_Indian_F2`, `BP_Mike` in both `Mike` and
`MetaMike`, `BP_Ettore` in `Ettorre`): the script finds them.

For Phase 1+ / the user:

* **No usable BP (skip, list):** `Ettore` (no BP; its assets are used by `Ettorre`'s `BP_Ettore`),
  `FactoryWorker_F`, `FactoryWorker_M` (only an NPC BP, which doesn't load).
* **Eyes not baked in the BP** (no `T_EyeIrisL_*` / `T_EyeScleraL_*`): CineMale01-03, Concierge_F,
  Concierge_M, Formal_M3, Mike use the older refractive eye (`MI_EyeRefractive_Inst_*`: generic
  `T_Sclera_D/N`, `T_Iris_A_*`); Saudi_Woman and Saudi_Woman_2 use `MI_EyeL_Baked*` with `Use Baked
  Material` off (generic lookdev textures). Requirement 1 vs. the viewer's eye maps: decide whether
  these keep their glTF eyes, take the `Face/Baked` eye maps anyway, or get the generic textures.
* **Face base colour other than `T_Head_BC`** (the BP's choice, kept): `T_Head_BC1` (CineFemale03,
  CineMale03, Formal_F1, StudentM_01/03/04, Traindriver_F/M, Viking_F, Waitress_02), CineMale01
  `ExtrapolateImage` + `FaceNormal_MAIN`, CineMale03 normal `Normal_Wrapped`, Saudi_Woman_2 normal
  `T_Head_N_Edit01`, Saudi_Woman face MI `…_LOD0_Backup02`; **Concierge_M and Gladiator_F use
  `T_Head_LOD5to7_BC` (the low-LOD 2048² bake) in their LOD0 material**: confirm with the user.
* **Non-MetaHuman-baked face materials:** MetaMike (virtual-texture variants, `Mike_C__1_`), Mike
  (older `M_Head_Baked`: colour / normal / roughness only, no SRMF), NNP_CH2 and PNN_CH1 (custom
  `M_Face`: base colour and normal taken; roughness unclear, only a `Mask` parameter, and only a lash
  groom: no hair or brows).
* **Grooms:** Formal_ov_01 has no visible lash groom; Gladiator_F shows two scalp grooms
  (`Back_Hair` + `Main_Hair`; the viewer shows one scalp groom); Viking's scalp hair
  `Hair_S_BaldingStubble` would be read as a beard by `HairStrands.js` (name the `.hair` file without
  "Stubble", or fix the name rule).
* Running it: batches of ~12 characters per editor run (one run over all ran out of memory).

## Phase 1 — Map the manifest onto each library GLB

Write `scripts/match-character.mjs <manifest> <library dir>` → `Settings/characters.match.json`
(committed). For each character:

* Find its library folder (exact name, then a case-/underscore-insensitive match, then a hand-kept
  alias table: `Kioko → Kiko`, …). No GLB → mark `skip: "no library model"`.
* List the GLB's meshes, materials and images (`node` reading the JSON chunk is enough) and give
  every primitive one role, using the same rules as `CharacterMaterials.js` (role classification)
  plus names:
  * `head` (material classified skin / named `Head*`) ↔ the Face component's head slot: images
    swapped with the UE maps;
  * `body` skin (hands, arms, legs, if a separate skin material exists): **kept with the GLB's
    textures** (Unreal body textures are ignored);
  * `cloth` (everything that's clothing, shoes, accessories): **kept with the GLB's textures**;
  * `eyes`, `eyeocclusion`, `hide`: kept (the viewer's own maps replace the eye shading, Phase 2
    step 4);
  * `teeth`: kept as geometry; its GLB teeth images (`Teeth`, `Teeth_spec`, `Teeth_normal`,
    `T_Teeth`, …) are **removed** from the file, since the common teeth set replaces them at load
    (Phase 2b): no point shipping and compressing 80 copies;
  * `hairCard` (scalp, brow or beard cards, incl. `Head_Top_*` / `Head_Bottom_*`-style card images
    if they belong to a card mesh) and `lashes`: **removed** (requirement 4).
* From the roles, write the strip arguments: `--keep` = every node with a head / body / cloth /
  eyes / teeth mesh, so whole card meshes (`Blind*`, `Clip*`, `HairBlind`, …) disappear;
  `--drop-material` = the lash material(s) and any card material that shares a mesh with the head
  or cloth.
* Ambiguous primitives (a role that can't be decided from names and classification) are not
  guessed: list them in the match file with a thumbnail of their texture and stop that character
  until resolved.

### Phase 1 results (2026-12-10, done)

`node scripts/match-character.mjs [--only A,B] [--review <dir>]` (reads the GLBs' JSON chunks only,
< 10 s for all) wrote `Settings/characters.match.json`: **76 ok, 5 skipped**
(Ettore, FactoryWorker_F / _M: no usable BP; FormalWomen1, Mike: no library model; AS_MH MetaMike
matches library MetaMike). Per character: `file`, `head`, every primitive with its role, and
`strip` = `keep` (nodes), `dropMaterial` (lash cards, and beard / moustache cards inside the head
mesh: `Facial_*`), `images` (glTF image name → `{ role: baseColor | normal | srmf | roughness, ue:
<texture asset> }`), `addTexture` (empty for all: every head has the three slots) and `dropImages`
(the teeth images, for Phase 2b; strip-glb can't drop a kept material's images yet: add an option).

* Checked: the four done characters get the same `--keep` and head images as README's commands (plus
  their lash material, now always dropped); strip-glb ran with the generated arguments on Bellman,
  Arab_M_1, MetaMike, Kioko and Viking: no `T_Hair_*`, `*Coverage*` or `Facial_*` image left, eyes /
  teeth / eye occlusion kept.
* **Hair cards removed without a groom (the user's decision, 2026-12-10; `REMOVE_WITHOUT_GROOM` in
  the script):** NNP_CH2 and PNN_CH1 (their hair is a card mesh on the BP's `Feet` skeletal mesh
  component, GLB node `Hair.001` / mesh `Feet`: in Unreal they wear card hair, no groom) and
  Formal_F3 and Indian_F_2 (the BP's Hair groom component is empty; the library GLB had hair cards).
  All four end up without scalp hair. PNN_CH1's hair mesh also had `M_Lines`, an untextured strip
  hanging from the hairline: an untextured part of a card mesh goes with the cards.
* MetaMike (`MetaMike_Face`), NNP_CH2 and PNN_CH1 (`FACE_Unreal`): groom2hair's `--fit` looks for a
  head material named `Head` / `Head.NNN`; Phase 3 needs a way to name the head material.
* 19 BPs have beard and moustache grooms, 10 a hair groom, where the GLB has no such cards (painted
  or absent in the export): the strands add them.

## Phase 2 — Export and convert the textures

1. **One Unreal run** with `scripts/ue_export_textures.py -TexList=<file>` for every texture in the
   manifest (lines `<asset path> <C>_<role>`), PNG out to a scratch folder outside the repo
   (e.g. `O:/tmp/mh_export/<C>/`). EXR for any HDR / >8-bit source if the exporter reports it.
2. **Normalise** with `sharp` (or ffmpeg, commands in README), in a new `scripts/prepare-maps.mjs`:
   * colour maps: sRGB, cap at 4096² (8K `T_Head_BC` → 4096²);
   * glTF normal maps (head): **flip green** (Unreal is DirectX), cap at 4096²;
   * `SRMF` → `SRM` (drop A, force B = 0) for skin;
   * body skin and clothing: nothing to export or prepare (their GLB textures are compressed in Phase 4);
   * eye normals stay DirectX (the shaders expect it); eye maps to 1024², blink CM1 kept linear.
3. **Swap into the GLB** with `scripts/strip-glb.mjs` (`--keep …`, `--image <gltf image>=<file>`,
   `--srm <gltf image>=<file>` for skin roughness, `--drop-material …`) → `Models/Source/<C>_Groom.glb`
   (or the build folder chosen in Decisions). This same call removes the hair cards and lash cards
   (the `--keep` / `--drop-material` lists from Phase 1). Extend `strip-glb.mjs` only if needed
   (e.g. a skin material that has no normal or roughness texture yet needs one added: add a
   `--add-texture <material>:<slot>=<file>` rather than abusing `--image`).
   Then check the result: no primitive with role `hairCard` or `lashes` left, no `T_Hair_*`,
   `*Eyelashes*Coverage*` or card image left, and the head still has its eyes, teeth and eye
   occlusion.
4. Eye / blink maps → `Models/Eyes`, `Models/Face` as `<C>_…` (now for every character, not only
   Pia), then compressed in Phase 4.

### Phase 2 results (2026-12-11, done)

`scripts/prepare-maps.mjs` does the three steps (`list` → Unreal → `convert` → `strip`, usage in its
header; build folder `Y:/MH_Build`). 73 characters (the 76 matched minus Pia, Stephane and
Chinese_F_V1, left alone: `LEAVE_ALONE` in the script).

| Step | Time | Output |
| --- | --- | --- |
| `list` | < 1 s | 299 textures: 3 head maps each (NNP_CH2 / PNN_CH1: 2, their custom face has no SRMF), 73 blink deltas; eye maps already in `Models/Eyes` for all (same `Face/Baked/T_Eye*L_*` assets), so none |
| Unreal export (one headless run) | 17 min (~13 s a character) | `Y:/MH_Build/export`, 11 GB of PNG (head maps mostly 8192², BC 1024–8192²) |
| `convert` (sharp) | 5 min (~4 s a character) | `Y:/MH_Build/maps` 2.2 GB (BC jpg, N png, SRM jpg, ≤ 4096²); `Models/Face/<C>_Blink_CM1.jpg` × 71 (+ Pia's) |
| `strip` | 12 s | `Y:/MH_Build/Source/<C>_Groom.glb`, 3.8 GB (42.6–82.2 MB each; Kioko 61.2, Realestate 58.5, Formal_OW_F3 49.4 MB) |

* Checks, all 73 pass: no card or lash material or image left; head, eyes, teeth and eye occlusion
  kept; the head's base colour / normal / roughness images are byte-identical to the converted maps
  (217 of 217) and the head material has `packedSpecular`. In the viewer (`viewer-build` launch
  entry: library `Y:/MH_Build/preview`) Kioko and Scientist_M load without console errors, with
  the Unreal head maps and no lash or hair cards.
* Normal maps: the converter measures each map's green convention (as `HeadMaps.normalMapConvention`)
  and flips only DirectX ones. 71 DirectX; **CineMale03** (`Normal_Wrapped`, flagged `flip_green`
  in Unreal) and **Scientist_M** (`T_Head_N`, *not* flagged: Unreal probably shades it inverted)
  are OpenGL and stay as they are. Weakest reading: Gladiator_F +0.18 (DirectX).
* `ue_export_textures.py` gained a per-line format, a `flipGreen` log field and garbage collection
  every 6 textures (299 textures, 8K, in one run without running out of memory).
* Still JPEG / PNG / WebP inside the GLBs (1004 images): Phase 4. Teeth keep the GLB's images until
  Phase 2b. Lashes, brows and hair: none until Phase 3 (Kioko, Formal_OW_F3, Realestate wear their
  existing `.hair` grooms in the viewer already).

## Phase 2b — The common teeth material (once, not per character)

1. **Source:** one teeth set for everyone: `Models/Teeth/Common_Teeth_{BC,N,SRM}` (same layout as
   today: BC with mouth occlusion, N DirectX, SRM with the `T_Teeth_Masks_001` mask in blue,
   1024²). Default: build it from Pia's existing set (`Models/Teeth/Pia_Teeth_*`, already tuned
   in the viewer). If the user prefers Unreal's shared lookdev textures instead
   (`/Game/Metahumans/Common/Lookdev_UHM/Teeth/Textures/T_Teeth_BaseColor`, `T_Teeth_Normal`,
   `T_Teeth_Masks_001`, used by `MI_teeth_unified`), export those with `ue_export_textures.py`
   and pack them the same way (README, Teeth maps); they carry no baked mouth occlusion, so
   compare a Face-shot render with Pia's set before switching. Compress to `.ktx2` (Phase 4).
2. **Viewer (`src/viewer/TeethMaps.js`):** every character whose teeth material is a
   `TeethMaterial` gets the common set (no more per-character name matching; drop the
   `<Character>_Teeth_*` lookup or keep it only as an explicit override, unused by this batch).
   Load the three textures **once** into a module-level cache (a promise, so two characters loading
   at the same time don't load twice) and hand the same `Texture` objects to every
   `TeethMaterial`. One shared `TeethMaterial` per distinct `sourceParams` is better still, so the
   pipeline also compiles once.
3. **Don't free them on a character switch:** check the dispose path (`Viewer.js` / `Character.js`
   unload, `RetainPipelines.js`) and skip textures marked shared (e.g. `texture.userData.shared =
   true`), or they'll be uploaded again on the next character. Verify with the renderer's
   `info.memory.textures` count: loading character A, B, A must not add three textures per load.
4. **Packs and builds:** `CharacterPack.js` / `pack-character.mjs` no longer pack teeth maps (and
   loading a pack that has old ones still works). The common set ships once with the app: the
   showcase build currently excludes `Models/Teeth` (README, Showcase) — include
   `Common_Teeth_*.ktx2` in it, so exported character files don't need their own.

### Phase 2b results (2026-12-11, done)

* `Models/Teeth/Common_Teeth_{BC,N,SRM}.jpg` = Pia's set, renamed (the default; no Unreal run).
  Pia's mouth is unchanged; every other character whose mouth is a `TeethMaterial` (the 73 built,
  the older Stephane / Chinese_F_V1, the library characters) now wears it instead of the painted
  atlas.
* `TeethMaps.js`: no name matching; the common set loads once (shared promise), its textures are
  `userData.shared` and `Character.dispose` skips them. An old pack's `Teeth/` set still loads (and
  is freed with its character). `TeethMaterial`'s cavity depth became uniforms: one teeth shader for
  every character.
* `ExportCharacter.js` and `pack-character.mjs` no longer pack teeth maps; the showcase build ships
  `Common_Teeth_*` (both builds checked: the three files are in `dist/` and `dist-showcase/`).
* Checked in the viewer: Kioko and Scientist_M use the same three texture objects; loading
  K, S, K, S, K, S gives 68 / 66 / 68 / 66 / 68 / 66 textures (`info.memory.textures`). That
  check also found a leak of one texture per load, from before this work: the head skin's
  mouth-cavity texture (`bindMouthCavity`) was only held by shader nodes and never freed. Fixed:
  `SkinMaterial.setMouthCavity` frees it with the material.
* Phase 4 still converts the common set to `.ktx2`; the build's `strip.dropImages` (the GLBs' own
  teeth images, unused now) are removed there or by a strip-glb option.

## Phase 3 — Grooms from the BP

1. **One Unreal run** of `scripts/ue_dump_groom.py` with every visible groom of every character:
   `-GroomDumpAsset=<asset>:<points>,…` (`24` hair, `16` beard / moustache, `8` brows / lashes)
   `-GroomDumpOut=<folder>`. Assets with the same name in different characters collide in one
   folder: run per character (`<folder>/<C>/`) or extend the script to write `<C>_<name>.ucurves`.
   Watch the log for `[GroomDump] … N strands` per asset; zero strands = failed.
   The lash groom is required (the lash cards are gone): a character whose lash groom fails to
   export is not done; report it rather than shipping it without lashes. Brows and beard likewise
   replace any brow / beard cards that were removed.
2. Convert each: `node scripts/groom2hair.mjs <C>/<name>.ucurves --fit Models/Source/<C>_Groom.glb
   --align-only --points <n> -o Hair/<name>_<C>.hair` (the character's own grooms always use
   `--align-only`; fit against the source GLB, before KTX2). The file name must contain the kind
   word (brow, lash, beard, mustache) and the target becomes `<C>_Groom`.
3. Reject a groom whose root fit is bad (the script prints the fit; done characters fit at ~3 mm
   hair / ~1 mm brows). Report anything over ~6 mm.
4. More than one scalp or facial groom visible at once: the viewer shows only one scalp + one facial
   groom per layer (NOTES, Known limitations): keep all files, report which one shows.

## Phase 4 — Compress every texture

1. `scripts/ktx2-textures.mjs` only converts images ≥ `--min` (2048). Run it with `--min 1` so
   every embedded image becomes KTX2 (keep `--rough-size 2048`). Check that small and alpha images
   (eye occlusion, `T_Head_CWithAlpha`, clothing alpha masks) encode correctly: `encodeKtx2` keeps alpha
   when the image isn't opaque; colour as ETC1S, normals / data as UASTC (see `ktx2-encode.mjs`).
   If ETC1S visibly bands a small map (eye occlusion gradient), use UASTC for it.
2. **Eye / blink maps and the common teeth set** are loaded as JPEGs today (`EyeMaps.js`,
   `TeethMaps.js`, `AnimatedMaps.js`); eye / blink maps are packed by `CharacterPack.js` /
   `pack-character.mjs`. Convert them to
   `.ktx2` (same encoder: colour → ETC1S sRGB, normal → UASTC linear, CM1 → linear) and change
   those three loaders to load `.ktx2` through the renderer's `KTX2Loader` (the one the GLTFLoader
   already uses), falling back to `.jpg` when no `.ktx2` exists, and `pack-character.mjs` to pack
   the `.ktx2` (its MIME table already has `image/ktx2`). Keep the jpg sources out of the build.
3. `node scripts/pack-character.mjs <C>_Groom.glb Export/<C>_Groom.glb` **last** (rewriting the
   glTF afterwards drops the pack).
4. Verify with a script that walks every output GLB (and its packed files): **no image whose MIME
   is not `image/ktx2`**. This check is the acceptance test for requirement 5.

## Phase 5 — Look per character

* Hair colour: map the BP's groom material parameters (melanin, redness, dye, roughness) onto the
  viewer's groom look sections, written into the character pack's look (`pack-character.mjs
  --settings`, or a per-character override merged over `Settings/Default.json`). Don't change
  `Settings/Default.json` itself.
* Leave skin / eye shader tuning to the shared config; note characters that look clearly off.

## Phase 6 — Batch driver

`scripts/build-characters.mjs [--only A,B] [--from-phase n]` runs Phases 1–5 per character from the
manifest, writes `Export/build-report.json` and continues past a failing character. Idempotent:
skips a step whose output is newer than its inputs. Three Unreal runs in total (manifest, textures,
grooms), each ~1 min of editor start-up, not one per character.

## Verification (for every character, before calling it done)

* `npx vite build` passes.
* Load each character in the dev server in a WebGPU browser (`?model=<C>%20Groom`), Browser pane
  displayed; screenshot the Face shot (`3`) and full body (`1`). Drive frames as in NOTES.md
  ("Driving frames by hand": advance `renderer._nodes.nodeFrame` before `viewer.frame()`).
* Compare against an Unreal screenshot of `BP_<C>` (a headless `-nullrhi` run can't render: use the
  thumbnail or ask the user for reference shots) — at least: hair shape, hair colour, beard, brows,
  lashes.
* No hair cards or lash cards visible anywhere (look at the hairline, the temples, behind the ears
  and the eyelids with strands switched off in the panel: only skin should show), and the strand
  lashes are on (Panel → Hair → Eyelash strands).
* Console: no texture / KTX2 / groom errors.
* Per the user's standing rule, on **Kioko Groom, Realestate Groom, Formal OW F3 Groom** report:
  each character's size (GLB, its .hair files, eye / blink maps; the common teeth set once) before
  and after, GPU texture count / memory after loading all three in turn (the teeth set must be
  counted once), and a
  per-step `loadModel` time breakdown (first load and switching back, from Chef F 1).

## Report to hand back

`Export/build-report.json` and a short Markdown summary with, per character: library folder, BP
used, grooms (asset → `.hair`, strands, root fit), face skin / eye textures (UE asset → glTF
image), meshes and materials removed (hair cards, lashes), skipped items and why, final sizes. Plus the list of characters skipped entirely.

## Docs to update when done

`claude/README.md` (Test models / character list, new scripts in the layout), `claude/GROOM_PIPELINE.md`
(batch groom export), `claude/NOTES.md` (new limitations), `DOCUMENTATION.md` for
the team. Code style: mrdoob / three.js (tabs, `foo( a, b )`, blank line after a block's `{`).

## Pitfalls already paid for

* Always pass `-ini:Engine:[/Script/PythonScriptPlugin.PythonScriptPluginSettings]:bRunPipInstallOnStartup=False`
  (else 2.5 GB of PyTorch lands in the project). `MSYS_NO_PATHCONV=1` from Git Bash.
* Script logs go to `<Project>/Saved/Logs`, not the console; use `-abslog=<file>`.
* A library model wins a name clash: that's why the strand versions are `<C>_Groom`.
* Grooms with the same asset name across characters: always suffix `_<C>`.
* Fit grooms against `Models/Source/<C>_Groom.glb` (uncompressed), not the KTX2 file.
* `ktx2-textures.mjs` stores the skin averages (`skinMeans`, `skinAlbedoMean`) from the source
  images; run it on the uncompressed GLB, never on an already-KTX2 one.
* Do not modify the Unreal project: only read it (headless, `-nullrhi`).
* GPU memory creeps ~0.5–1 MB per character switch (NOTES to-do 3): don't chase it here.

## Phase 3 results

* Export (`ue_dump_groom.py -GroomDumpList`): 252 `.ucurves` in under 2 min, 2.1 GB in `Y:/MH_Build/grooms`, none failed.
* Convert (`prepare-grooms.mjs convert --jobs 6`): 252 of 252 in 382 s, giving 251 files and 856 MB in `Y:/MH_Build/Hair`. The report is in `Y:/MH_Build/grooms.report.json`. How each groom is placed is described in GROOM_PIPELINE.md, "Every character at once".
  * 238 grooms are kept as authored: their roots are within 2 mm of the skin, with a median of ~0 mm.
  * 14 are fitted:
    * all of Viking's grooms
    * Waitress_01 (3)
    * CineFemale03 (3)
    * MetaMike's brows
    * Gladiator_F's Back_Hair
    * Gladiator_F's Main_Hair: made on a larger head, scaled ×0.80, roots snapped 1.3 mm.
  * 6 are flagged "off the head" and kept as authored: Saudi_Woman 1–3 `Hair_1`, CineFemale01, CineMale03 and MetaMike `Main1`. Unreal's binding warps these from another head. Saudi_Woman and CineFemale01 look right in the viewer; CineMale03 and MetaMike have not been looked at.
  * Gladiator_F's Main_Hair and Back_Hair are merged into one file. Formal_ov_01 has no lash groom.
* Fixes along the way:
  * `--align-only` picks the axis by the as-authored distance (Attendant_F2's ponytail had been turned round).
  * `hairfile.mjs` no longer overflows the stack at 128k strands, and has `readHair` / `mergeHair`.
  * `groom2hair.mjs` has `--head-material`.
  * The manifest records groom component transforms (identity for the five checked).
* Viewer check (built preview library), no console errors:
  * Kioko
  * Viking: beard, moustache, balding stubble
  * Saudi_Woman
  * Attendant_F2
  * CineFemale01
  * Gladiator_F: merged hair

## Phase 4 results

Every built character is compressed, packed and published:
`O:/Projects/MH2Web/viewer/public/<C>_Groom/<C>_Groom.glb`, 73 characters, 3.6 GB in all.

**Steps**

```
node scripts/ktx2-maps.mjs --jobs 6            # eye / blink / teeth maps -> .ktx2 beside the images
node scripts/prepare-pack.mjs ktx2 --jobs 4    # Y:/MH_Build/Source -> Y:/MH_Build/KTX2 (every image, teeth images dropped)
node scripts/prepare-pack.mjs pack             # + Y:/MH_Build/Hair + the .ktx2 maps -> the library
node scripts/prepare-pack.mjs check            # the acceptance test: every image KTX2 -> Y:/MH_Build/pack.report.json
```

**Timings and sizes**

* `ktx2-maps`: 370 maps in 146 s. They go from 29.5 to 102 MB on disk: a `.ktx2` is ~3× its JPEG, but it stays compressed on the GPU and carries its mipmaps.
  * Pia, Stephane and Chinese_F_V1 were skipped (since 2026-12-16 only Pia). They keep their images, and builds keep those images too.
* `ktx2`: 73 GLBs in 47 min, 4 jobs, ~2–3.5 min each. The 4096² head normal map (UASTC) takes ~1 min of that.
  * On disk: 3.8 GB in `Source` → 2.7 GB in `KTX2`.
  * The match file's `dropImages` (88 GLB teeth images) are removed: the common set replaces them.
* `pack` takes 10 s. Published packs are 37–72 MB (median 49.6 MB): Formal_F3 is the smallest, Gladiator_F the largest.
* `check`: all 73 pass. No image in a GLB or a pack is anything but KTX2, judged both by MIME type and by the file's bytes. The check fails a source GLB as it should.
  * Formal_ov_01 has no lash groom.
  * NNP_CH2 and PNN_CH1 have no blink map: their Blueprints use none.

**Before and after, per character**

Before is the source GLB, its `.hair` files and the eye / blink JPEGs; after is the published pack.

| Character | Before | Published | GLB images | GPU texture memory, whole viewer |
| --- | --- | --- | --- | --- |
| Kioko | 61.2 + 7.5 + 0.4 = 69.1 MB | 47.2 MB (KTX2 GLB 38.4) | 25.4 MB | 455 MB (Chef F 1: 598 MB) |
| Realestate | 58.5 + 16.8 + 0.4 = 75.7 MB | 60.4 MB (KTX2 GLB 42.2) | 23.1 MB | 454 MB |
| Formal_OW_F3 | 49.4 + 7.5 + 0.4 = 57.3 MB | 43.9 MB (KTX2 GLB 35.0) | 20.1 MB | 453 MB |

* Kioko's own textures: 284 → 55 MB of GPU memory.
* The common teeth set is 0.7 MB of JPEG → 1.5 MB of `.ktx2`, shipped once with the viewer.
  * Every character holds the same three teeth texture objects, all compressed, so they are uploaded once.
  * Loading Kioko three times in a row stays at 94 textures.
  * The count creeps by one per load of Chef F 1, a plain library model: that's NOTES to-do 3, not this work.

**Load time**

The published files on the dev server, each load switching from Chef F 1, Browser pane visible. Milliseconds from the start of `loadModel`:

| Character | Downloaded | Character + maps | Hair | Idle clip | First frame | GPU idle |
| --- | --- | --- | --- | --- | --- | --- |
| Kioko, first time | 127 | 706 | 955 | 970 | 3767 | 3829 |
| Kioko, again | 135 | 699 | 944 | 953 | 1464 | 1466 |
| Realestate, first time | 209 | 887 | 1733 | 1742 | 4805 | 4910 |
| Realestate, again | 167 | 883 | 1590 | 1600 | 2087 | 2091 |
| Formal_OW_F3, first time | 153 | 648 | 878 | 888 | 2871 | 2885 |
| Formal_OW_F3, again | 125 | 683 | 926 | 935 | 1425 | 1435 |

Against NOTES' earlier numbers (only large maps KTX2), a load is ~0.2–0.4 s slower: 1.1–1.3 s before against 1.4–1.5 s now. The extra time is the small maps' Basis transcodes, the teeth and eye maps among them.

**Viewer sweep**

All 73 published characters were loaded in turn.

* No load error.
* No texture left uncompressed.
* Eye maps on all 73. Blink maps on all but NNP_CH2 and PNN_CH1. The common teeth set on all.
* Lash strands on all but Formal_ov_01.
* No scalp groom on 9:
  * Formal_F3, Indian_F_2, NNP_CH2 and PNN_CH1: cards removed without a groom, the user's decision.
  * NNP_Modernsold, NPC_Man and Soldier_6A–C: their BP's Hair component is empty.
* Every groom character logs three's `AttributeNode: Vertex attribute "position" not found`. The hand-made `Models/Kioko_Groom.glb` does too, so it predates this phase. The likely source is the strand hair's geometry.
* Screenshots checked: Kioko, Realestate, Formal_OW_F3.

**Viewer and build changes**

* `HeadMaps.loadMapTexture` loads `.ktx2` through the character's KTX2Loader (`setKtx2Loader`).
* `EyeMaps`, `AnimatedMaps` and `TeethMaps` prefer a map's `.ktx2` (`ktx2Last`).
* `pack-character.mjs` packs the `.ktx2` and takes `--hair-dir`.
* `ktx2-textures.mjs` gained `--drop-images`.
* `ktx2-encode.mjs` forces 3 or 4 channels, so grey masks encode.
* `vite.config.js`: `ktx2MapsOnly` makes builds ship only the `.ktx2`, keeping images that have none. Both builds pass. The showcase ships only `Common_Teeth_*.ktx2` (14 MB).


## MHbackup run (2026-12-12)

The library had 48 characters with no AS_MH MetaHuman. Their Unreal sources are in
`O:/Convai/UE_Projects/MHbackup`, a MetaHumans content folder with no project and no Common folder.
The user chose Phases 0–4 for 44 of them, built from a scratch project.

**Which characters**

* 40 have the same folder name in MHbackup and the library.
* 4 have renamed folders. `ALIASES` in `match-character.mjs` maps the Unreal folder to the library
  folder:
  * Chinese_M_V2 → Chinese_M2
  * Laborer → Laborer_M
  * Police_F → Police2_F
  * Sales_Women → Sales_F
* Not built:
  * Scientist_F: MHbackup has only Face/Baked, no BP (built later from another project, "The last six").
  * Pia, Stephane and Chinese_F_V1: left alone, as before.

**The scratch project**

`Y:/MH_Build/MHB_Project/MHB_Project.uproject` has AS_MH's plugins (less MHRoundtrip) and its Config.
Its `Content/Metahumans/` holds:

* a directory junction for each of the 44 MHbackup character folders;
* `Common`, a junction to AS_MH's Common.

The MHbackup packages ask for `/Game/MetaHumans/...` and the folder is `Metahumans`; Unreal paths
ignore case. Every Unreal step ran headless with `-nullrhi` and saved nothing, so neither MHbackup nor
AS_MH was changed. Every manifest entry now records its `project`.

**Results**

41 of the 44 are published. All 41 pass the check, and so do all 114 published characters (5.5 GB).

* **Phase 0, manifest.** FactoryWorker_F, FactoryWorker_M and Nurse_F_V2 have only an `_NPC` BP.
  Its parent class (`/Game/Core/Modes/Game/Studio/AI_Studio`) isn't in MHbackup, so their components
  can't be read and they are skipped. The other 41 read their `BP_<C>` (not the `_NPC`) as in AS_MH.
* **Phase 1, match.** All 41 resolve.
  * `Pilot_F_1/Pilot_F_1.glb` in the library is an empty 132-byte glTF. The match now falls back to
    a folder's `*_Lite.glb` when the full model has no meshes.
  * Busdriver_F, Nurse_F, Paramedic_F and Player_F_2 have an empty Hair component, the same case as
    Formal_F3. They got the same decision (`REMOVE_WITHOUT_GROOM`): their cards go, and they have no
    scalp hair.
* **Phase 2, maps.** 328 maps exported. All 41 head normals measured DirectX and were flipped. Every
  character has eye and blink maps.
* **Phase 3, grooms.** 120 grooms converted.
  * 114 kept as authored.
  * 6 fitted: Player_F_3's three grooms and Police_F's three, 3–4 mm off; each fit moved them 4 mm.
  * None flagged.
  * `Y:/MH_Build/grooms.report.json` now holds both runs (114 characters).
* **Phase 4, KTX2.** Myles's 265² cloth roughness map was encoded at that size and failed on the GPU.
  The encoder now rounds sides to multiples of 4, the check fails such a texture, and Myles was rebuilt.

| Step | Time | Output |
| --- | --- | --- |
| Manifest (Unreal) | 5.0 + 2.5 min | the first run ran out of memory after 26; the other 18 ran in 2 batches |
| Match | < 1 min | 41 ok |
| Map export (Unreal) | 17 min | 328 PNG, 17 GB |
| Map convert | 344 s | head, eye and blink maps |
| Strip | 6 s | 41 source GLBs, 2.0 GB |
| Groom export (Unreal) | 2.6 min | 120 `.ucurves`, 3.2 GB |
| Groom convert | 77 s | 418 MB of `.hair` |
| Eye and blink maps to KTX2 | 100 s | 205 maps |
| GLBs to KTX2 (4 jobs) | 1557 s | 41 GLBs |
| Pack and publish | 10 s | 41 GLBs |

**Sizes and checks**

* The published GLBs are 33–57 MB, median 47 MB.
  * Smallest: Busdriver_F. Largest: School_OfficerF.
* All 41 come to 1.82 GB, against 1.18 GB for the library models they replace. The extra is the strand
  hair (418 MB) and the BPs' 4K head maps.
* A typical character, Male_Nurse: file 47.2 → 31.7 MB, GPU textures 284 → 55 MB.

**Viewer sweep**

All 41 were loaded in turn.

* No load errors and no uncompressed textures.
* Eye maps, blink maps and the common teeth on every one.
* Strands per character:
  * Brows and lashes on all 41.
  * Scalp hair on 30.
  * Beard and moustache on Ettore, Indian_M_1, Laborer and Police_M.
* No scalp hair on 11. The BP has none: African_F01/F02, Busdriver_F/M, Firefighter_F/F_2/M_2,
  Nurse_F, Paramedic_F, Player_F_2, Security_M.
* Screenshots checked: Myles, Ettore, Police_F, Pilot_F_1.

## Body skin to match the head (2026-12-13)

The user asked for African_F01, African_F02 and Viking, then the other 5 with bare neck skin:
Fitness, Indian_F_2, Player_F, Player_F_2 and Player_F_3. Their body didn't match their new head.

**Cause.** The library paints the visible body skin into an outfit atlas (`Cloth1` / `Cloth2` /
`Top`), to match the library's own head texture. Phase 2 swapped the head for the BP's `T_Head_BC`,
which was 2–6x brighter, and redder or more golden. A MetaHuman head mesh runs down the neck to the
collarbones, so the join crosses the shoulders.

**Fix.** `scripts/match-body-skin.mjs` runs on `Y:/MH_Build/Source/<C>_Groom.glb`, after
`prepare-maps.mjs strip` and before `prepare-pack.mjs ktx2`. The originals are kept in
`Y:/MH_Build/Source/before-body-skin/`.

* **Finding the body.** The body is the welded component of an outfit primitive that shares the
  head's neck seam: 98 vertices on a MetaHuman.
* **Matching.** Colours are measured on skin-coloured texels only, and only the dominant colour among
  them, so fabric painted onto the body doesn't count.
  * **Colour balance:** from the body's skin as a whole. Taken at the neck, it turned Indian_F_2's
    arms yellow, because her neck is redder than the rest.
  * **Brightness:** from the neck, so the body's neck comes out as bright as the head's. Sized on the
    whole body, Viking's torso came out paler than his face.
  * **Seam pass:** a local pass then fits the neck. It smooths the head/body ratio along the seam over
    4 cm (median, outliers dropped) and fades it into the body over 12 cm.
* **Which texels change.** Only skin-coloured texels of the body, with their island padding (1/64
  of the atlas width), so the UV seams don't show. Fabric painted onto the body and the garments in
  the same atlas keep their colours.
* **No re-runs.** The fixed texture is marked (`extras.bodySkinGain`) and skipped by later runs. To
  redo a character, copy its original back from `before-body-skin/` (or strip it again) first.
* `--report` measures without changing anything.

| Character | Gain (R G B) | Seam pass |
| --- | --- | --- |
| African_F01 | +147 % +72 % −15 % | up to 53 % |
| African_F02 | +138 % +47 % −48 % | up to 81 % |
| Viking | +188 % +185 % +169 % | up to 35 % |
| Fitness | +213 % +229 % +219 % | up to 94 % |
| Indian_F_2 | +207 % +165 % +76 % | up to 82 % |
| Player_F | +463 % +438 % +408 % | up to 40 % |
| Player_F_2 | +236 % +136 % +24 % | up to 59 % |
| Player_F_3 | +277 % +191 % +75 % | up to 35 % |

All 8 were checked in the viewer: no seam at the neck or shoulders. African_F02, Fitness and Viking
were also checked from behind.

Gladiator_F, Indian_F_1 and PNN_CH1 have a body at the neck, but their outfit is painted over it, so
there is nothing to fix. The other 103 have no body at the neck.

**Cloth (same day).** `Settings/Default.json`'s `cloth` section had brightness 0.3, saturation 0.16
and roughness 0.52, from the Pia Head session (`c2f5ee3`). That made every outfit black and glossy.
It now has Testing.json's tuning: brightness 1.09, saturation 1, roughness 0.77. All 114 published
GLBs were repacked, since a pack carries the look.

## Neck seam: shading (African_F01 / F02, 2026-12-16)

The seam was still visible on both after the colour match above. In the three.js view it nearly vanished, so it
was the Lit shading: the body shares the outfit's material, so shoulders and arms were drawn as cloth (brightness
x1.09, weak highlights, no scattering) beside a head drawn as skin. Second cause: ETC1S stores colours in coarse
steps, which turned dark skin into red and brown blocks.

`scripts/split-body-skin.mjs --only A,B`, on the Source GLB after `match-body-skin.mjs`, before
`prepare-pack.mjs ktx2` (its header has the details):

* the body's skin triangles get their own material, `BodySkin`, which the viewer's name rules shade as skin.
  Triangles painted with fabric stay cloth;
* tint and brightness are smoothed over the body and meet the head's at the seam, as do roughness and specular;
  the seam vertices share one normal (they differed by up to 11 degrees);
* the body's colour map is encoded as UASTC (`extras.fine`, read by `ktx2-textures.mjs`).

Colour beside the seam, head against body: within 3 of 255 all round (African_F02's was up to 8 off).
File sizes: 39.1 and 39.8 MB. Viewer: `bindMouthCavity` now takes the skin mesh with morph targets as the head,
because the body has more vertices.

Left: very close up, African_F02's strip of chest under the seam is smoother than the skin above it (the body's
maps have less pore detail). Not done: the other characters with bare necks (Viking, Fitness, Indian_F_2, Player_F,
Player_F_2, Player_F_3) still draw their body as cloth.

Originals: `Y:/MH_Build/Source/before-split/`, `Y:/MH_Build/published-before-neck-split/`.

## Fix: head roughness / specular maps (2026-12-14)

**Bug.** `prepare-maps.mjs convert` resized the 8K `T_Head_SRMF` with sharp, which resamples
premultiplied by alpha. The SRMF's alpha is the fuzz mask, 0 on the lips and around the lids, so R
(specular) and G (roughness) came out 0 there, blocky where the mask was low: mirror-glossy lower lips
and wet patches under the eyes at any Roughness setting. 99 of the 112 maps were hit (lower-lip G ≈ 0.08,
Unreal's is ≈ 0.6); the 13 with a 2048² SRMF (no resize) were not. The test maps in `Models/Textures`
(ffmpeg) were fine. Convert now drops alpha before resizing (NOTES.md).

**Republish, without the full KTX2 rebuild.** `scripts/swap-head-roughness.mjs` puts each new SRM map
into `Source/<C>_Groom.glb` (JPEG) and `KTX2/<C>_Groom.glb` (KTX2 2048², UASTC λ1, skinMeans recomputed);
nothing else in the files changes (checked on Male_Nurse: same JSON but the image and its averages).

| Step | Time | Output |
| --- | --- | --- |
| `prepare-maps.mjs convert` | 701 s | 114 of 114; lower-lip G now 0.50–0.6x in all 112 SRM maps |
| `swap-head-roughness.mjs --jobs 4` | 633 s (median 22 s a character) | 112 swapped, 0 failed (NNP_CH2 / PNN_CH1: no SRMF) |
| `prepare-pack.mjs pack` | 22 s | 114 published |
| `prepare-pack.mjs check` | 2 s | 114 of 114 pass, 5489 MB |

Skin G average +0.018 (median), R +0.018. Kioko 47.3 MB, Realestate 60.4 MB, Formal_OW_F3 44.0 MB published.

## Borrowed hair, and Saudi_Woman_2's turned round (2026-12-15)

**No scalp hair.** Busdriver_F, Indian_F_2, Nurse_F and Paramedic_F have an empty Hair component in
their BP, and their cards had been removed (`REMOVE_WITHOUT_GROOM`). Their library cards are the same
mesh (triangles and UVs) as characters that do have the groom, so the hairstyle is known:

| Character | Groom | From (closest head) | Roots moved |
| --- | --- | --- | --- |
| Busdriver_F | `Hair_M_BobStraight` | Concierge_F | 3.4 mm |
| Indian_F_2 | `Hair_S_LowPonytail` | Indian_F_1 | 3.5 mm |
| Nurse_F | `Hair_S_LowPonytail` | Deliverydriver_F | 3.6 mm |
| Paramedic_F | `Hair_S_LowPonytail` | Doctor_F | 1.2 mm |

* `scripts/transfer-groom.mjs` moves a groom to another MetaHuman head (2 s); `prepare-grooms.mjs convert`
  runs it for its `BORROWED` table. Convert the donors first when using `--only`.
* Checked against real grooms: School_OfficerF's ponytail moved to Indian_F_1 is 0.2 mm (root), 1.3 mm
  (middle) and 0.8 mm (tip) from Indian_F_1's own (medians). The bob, Concierge_F to StudentF_03 (heads
  12 mm apart): 0.4, 8.8 and 2.2 mm. On Busdriver_F it lies as close to her cards as real grooms to theirs.
* Formal_F3's cards are `Hair_M_BobStraight` too (done later that day, see below). Player_F_2's match no character with a groom.

**Turned round.** Saudi_Woman_2's `Hair_1` was on backwards (parting through the back of the scarf, bald
forehead): off the head, two facings scored 14.7 and 15.1 mm and `groom2hair.mjs` took the wrong one. An
Unreal dump now keeps the MetaHuman facing unless another is twice as close. Of the 69 scalp grooms with
cards to compare with, hers was the only one turned.

The five published GLBs got the `.hair` file put in directly (no repack; the rest is byte for byte the
same). The old ones are in `Y:/MH_Build/published.before-hair`. 114 of 114 pass the check, 5549 MB.

## Three more characters, bound hair, necks (2026-12-15)

117 of 117 published characters pass the check (5710 MB).

**New: FactoryWorker_F, FactoryWorker_M, Nurse_F_V2.** They only have an `_NPC` BP, which doesn't load.
`ue_character_manifest.py` now rebuilds the grooms and face mesh from the package's references
(`components_from_references`); groom visibility can't be read that way and is assumed on. FactoryWorker_M
has no scalp groom in Unreal (beard, moustache, brows, lashes only; bald under the helmet).
KTX2 107 s for the three. Their look is copied from the published Nurse_F, not `Settings/Default.json`
(`prepare-pack.mjs pack` takes that one, and it no longer matches the published look: skin `albedoGain`
0.5 against 1).

**Hair.** CineFemale01 and CineMale03: bound as in Unreal (GROOM_PIPELINE.md, "Grooms bound from another
head"). Formal_F3: the bob from Formal_OW_F1 (`BORROWED`), roots moved 2 mm.

**Necks.**

| Character | Fault | Fix |
| --- | --- | --- |
| Concierge_F, Chef_F_1, Chef_F_2 | neck skin through the collar | hidden skin removed, the rest tucked up to 5 mm |
| Attendant_F01 | neck skin through the collar, up to 6 mm | same, tucked up to 9 mm, fading out up the neck |
| Fitness | head and body mesh both draw the same strip of shoulder: z-fighting patches | each triangle kept in one mesh, the join under the straps |
| Nurse_F | neck painted darker and yellower than the face, in her own head map | `scripts/match-neck-tone.mjs` (her `Source/` and `KTX2/` too) |

No other published character has Fitness's doubled skin (5 of the 114 couldn't be read by the check:
Firefighter_F_2, Firefighter_M_2, MetaMike, NNP_CH2, PNN_CH1).

**The geometry fixes are only in the published GLBs**, not in `Source/` or `KTX2/`: a repack of
Concierge_F, Chef_F_1, Chef_F_2, Attendant_F01 or Fitness loses them. The tools are in
`Y:/MH_Build/tools` (`skin.mjs`, `lapfix.mjs`).

Old files: `Y:/MH_Build/published.before-neck`, `Y:/MH_Build/published.before-hair-neck`,
`Y:/Web_MH_backup_ktx2`, `Y:/Web_MH_backup_hair-neck`.

## Gladiator's metal and hair, Factory Worker's plaits (2026-12-15)

117 of 117 pass the check (5721 MB). Old files: `Y:/MH_Build/published.before-metal-plaits`.

* **Gladiator_F, armour.** The library's outfit maps never had metal (factor 0), and `ClothMaterial` forced
  it to 0. Unreal's material takes metallic from the B of each `T_*_ORM`. It is baked into the GLB's own
  atlases by nearest point on `SK_Gladiator_02` (the meshes match exactly), with the sharper roughness, at
  2048² (512² before). The library's base colour is a lit bake, 0.6 of Unreal's on metal: metal texels get
  Unreal's colour back, times the baked shading. The crown's disc is all metal (Unreal's map has stray
  diamond-shaped patches of metal on it). Tools: `Y:/MH_Build/tools/gladiator-metal`, `swapimg.mjs`.
  Only in the published GLB: a repack from `Source/` loses it.
* **Gladiator_F, hair.** Bound as in Unreal (GROOM_PIPELINE.md); redone on 2026-12-16, below.
* **FactoryWorker_F, hair.** Plaits (GROOM_PIPELINE.md, "Plaits").
* **FactoryWorker_M.** Nothing found: roots on the skin, beard follows the jaw, helmet, goggles and
  earmuffs weighted to the head bone only. Unchanged.

## Bound hair, second pass (2026-12-16)

Gladiator_F, CineFemale01 and CineMale03: strands carried rigidly instead of warped (GROOM_PIPELINE.md,
"Grooms bound from another head"), compared with Unreal renders of Gladiator_F and CineFemale01. CineMale03
changes by under 2 mm. Old files: `Y:/MH_Build/published.before-rigid-binding`. Gladiator_F's crown is modelled
slightly off centre (2–5 mm inside the skin on her left, hidden by the hair; its tip shows at the back), as in Unreal.

MetaMike (`Main1`, `MIke_Brows_01`) and CineFemale03 (`Bun`) have source meshes too and are not bound yet.

The dev server now reads the character library on every page load; before, characters added while it ran were
missing until a restart.

## The last six (2026-12-16)

Chinese_F_V1, Pilot_F_2, Sales_Man (library folder `Sales_M`), School_OfficerM, Scientist_F, Stephane.
Why they had been skipped, and where they come from:

| Character | Skipped because | Unreal source | Model |
| --- | --- | --- | --- |
| Stephane, Chinese_F_V1 | `LEAVE_ALONE` (now only Pia) | AS_MH | library |
| Pilot_F_2, Sales_Man, School_OfficerM | the library folder only has `*_Lite.glb` | MHbackup | full model in `O:/Downloads/Web_MH` (`FULL_MODELS` in match-character.mjs: 242–251 face morphs, Lite 94–103) |
| Scientist_F | MHbackup has no BP of her | `O:/Convai/UE_Projects/Said_UE56_Current` | library |

The four that aren't in AS_MH are junctions in `Y:/MH_Build/MHB_Project/Content/Metahumans`, like the others.
No binding has a source mesh. All 22 grooms sit as authored (median root distance 0–0.2 mm).

* **Pilot_F_2, hair.** `BP_Pilot_F2` has an empty Hair component; `BP_PilotF2_NPC` wears `Hair_L_HighPonytail`
  (`NPC_HAIR` in ue_character_manifest.py). It wears it twice: `Hair`, and `Tail`, the same groom pinned to
  the head bone 4.2 cm lower and 1.3 cm further back, so that the ponytail hangs out under the hat. Built as
  one: the first one's scalp hair, and the ponytail at the second one's height, 2 cm further forward (its
  base sits in the hair; at Unreal's depth, without the second scalp, it floated 1 cm behind it) (`MOVED` in prepare-grooms.mjs,
  `groom2hair.mjs --move-group`). The library's cards have no ponytail at all.
  The NPC BP doesn't load (missing parent class): the offset was read from the .uasset's own property tags.
* Look: copied from the published characters, not `Settings/Default.json` (as on 2026-12-15).

* **Hands.** The head is the BP's map, up to 4x brighter than the library's; the hands are in the library's
  outfit atlas, coloured for the library's head. `match-body-skin.mjs` found the body only by its seam with
  the head, so where a collar covers the neck the hands stayed dark. It now falls back to the hands ("covered
  neck" in its header). These six: hand over face 2.2–4.1x apart before, 0.95–1.12 after.
  **The characters published before have the same fault and weren't changed** (measure:
  `Y:/MH_Build/tools/handtone.mjs`, run from the repo root; face over hand, 1 = equal).

| Character | File | Strands (hair) |
| --- | --- | --- |
| Chinese_F_V1 | 50.4 MB | 89,680 |
| Pilot_F_2 | 51.0 MB | 99,493 |
| Sales_Man | 66.6 MB (4K outfit maps) | 63,085 |
| School_OfficerM | 44.5 MB | 24,845 |
| Scientist_F | 46.4 MB | 84,913 |
| Stephane | 57.3 MB | 64,445 |

Time: Unreal manifest 1.9 min, 32 maps 1 min, 22 grooms about 1 min, hair 17 s, KTX2 4.2 min. 123 of 123 pass the check (6037 MB).

## Gladiator_M and Female_Doctor (2026-12-16)

Both from MHbackup (Unreal folders `GLADIATOR`, `Female_Doctor`; junctions as above), on the full models in
`O:/Downloads/Web_MH` (`FULL_MODELS`). Built in `Y:/MH_Build/two` with its own manifest and match file; the
manifest entry `GLADIATOR` is renamed `Gladiator_M`. No binding has a source mesh.

* **Gladiator_M, hair.** Authored 2.2-3.3 mm off the model's head, so fitted to it (moves 3-4.3 mm). His BP has
  no lash groom: `Eyelashes_S_Sparse` is borrowed from Security_M (`transfer-groom.mjs`).
* **Gladiator_M, outfit.** The model's atlases are dark lit bakes (about a quarter of Unreal's colour, metal/rough
  at 512). The UVs are Unreal's, so `two/outfit.py` takes `T_outfit` / `T_male_body` BC and ORM (2048) and keeps
  the bake only as soft shading. Don't run `match-body-skin.mjs` on him: it takes the leather gloves for hands.
* **Female_Doctor, skin.** Hands by `match-body-skin.mjs` (x3.3-3.7); the ankles are in the trousers' atlas, which
  it doesn't touch: same gain in `two/outfit.py`.

| Character | File | Strands (hair) |
| --- | --- | --- |
| Gladiator_M | 47.4 MB | 46,900 |
| Female_Doctor | 50.6 MB | 112,880 |

## FormalWomen1 and Jesse (2026-12-16)

On the full models the user supplied (`Y:/MH_Build/three/models`, `FULL_MODELS`), not the Lite ones. FormalWomen1's
Blueprint is in AS_MH, Jesse's in MHbackup (both junctions in MHB_Project). Built in `Y:/MH_Build/three`. No binding has
a source mesh; all 8 grooms sit as authored (0-0.1 mm).

* **Jesse, moustache.** His cards' material is `Stach`: match-character.mjs took it for cloth; it now matches `stach`.
* **Jesse, trousers.** No metallicFactor over a roughness image with a white blue channel, so solid metal in the viewer:
  factor set to 0 (`three/nonmetal.py`).
* **Ankles.** In the top's atlas but not joined to the hands, so `match-body-skin.mjs` leaves them 7-10x too dark:
  brought to the hands' tone by `three/ankles.py` (run it after match-body-skin).

| Character | File | Strands (hair) |
| --- | --- | --- |
| FormalWomen1 | 52.0 MB | 112,880 |
| Jesse | 59.7 MB | 111,789 |

## WebP cloth (2026-12-16)

`Y:/Web_MH - WebP` is `Y:/Web_MH` (the finished KTX2 characters, 123 files) with the cloth's colour, normal and
roughness maps as WebP from the original GLBs. Head, eyes, hair, geometry and the saved looks are the same bytes.
24 files had it already; `scripts/cloth-webp.mjs "Y:/Web_MH - WebP"` did the other 99 (its header has the options).

* 685 of the 744 material slots (an atlas counts once per slot) hold the original WebP byte for byte.
* Corrected since the original, so the corrected image goes in, not the original: the outfit atlases with bare skin
  painted in (African_F01 / F02, Chinese_F_V1, Female_Doctor, Fitness, FormalWomen1, Gladiator_M, Indian_F_2, Jesse,
  Pilot_F_2, Sales_Man, School_OfficerM, Scientist_F, Stephane, Viking), and the Gladiators' metal. Gladiator_F's was
  fixed in the finished file only: `--image`, with the PNGs in `Y:/MH_Build/tools/gladiator-metal`.
* Originals that are not WebP: PNG as lossless WebP (Bellman, FormalWomen1, Jesse, Myles), Sales_Man's 4096 maps as
  WebP of quality 95.

6,081 MB against 6,065. The GPU holds WebP uncompressed: about 65 MB more per character with four 2048 maps, about
290 MB more for Sales_Man. `prepare-pack.mjs check` wants KTX2 everywhere, so it fails on these files by design.

## Review fixes (2026-12-16)

The Embody review held 30 of the 120 submitted files (`Y:/Web_MH - WebP`, left as submitted). 29 revised ones are in
`Y:/Web_MH - Revised`, same names; Female_Doctor had no visual request. Built by `Y:/MH_Build/tools/review/revise.mjs`
(`JOBS` says what each gets), checked against the submitted files by `verify.mjs`.

* **Skin through cloth** (11 files, `tuck.mjs`). Covered skin (480-845 vertices a head) takes the weights of the cloth over
  it and is lowered, at most 8.3 mm. The joint sets stay as they were (8 influences where there were 8). Skin that
  shows at rest and joins the neck opening must not move (`cover.mjs`): lowering it left a jagged edge on Pilot_F_2's
  collar. 42 test poses with shoulder raises to 12 degrees: 6 files clean, 5 with at most 0.31 cm2 in a few poses.
* **Hands darker than the face** (16 files, `bodyskin.mjs`). The outfit's skin is its own `BodySkin` material, toned to
  the face per UV island, with the seams levelled. Scientist_F's ankles are as submitted.
* **Pilot_F_1** was built from the 94-target Lite file; now 242. **Formal_ov_01**'s Blueprint has no lash groom: it wears
  Eyelashes_S_Sparse, like Formal_M2. **Formal_M2**'s glasses hinges follow the head. **Myles**' occlusion shell is rewound.
* **Waitress_02**: albedoGain 1.1 -> 1 and saturation 1.35 -> 0.95, Waitress_01's values.
* **Police_F**'s pale shapes by the radio strap are the back light, not the texture: gone with that light off.
* **roughnessFactor above 1** (265 materials, 94 files): 264 have the same factor in the source library. Not changed.
* **StudentF_04** (2026-12-18). 1,384 strands on their way to the ponytail ran through the upper ears: lifted over the rim
  (`earlift.mjs`), not cut, which would thin the ponytail; loose wisps on the ears are trimmed. The grey painted scalp
  and its soft edge are replaced by skin carried in from around it (`scalp` in `headmap.mjs`).
