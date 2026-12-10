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
2. **Body skin and clothing textures = the GLB's own.** Ignore the Unreal body textures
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
* Older: `Pia`, `Stephane`, `Chinese_F_V1` (from the MHC project; leave them alone unless asked).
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
