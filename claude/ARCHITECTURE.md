# Architecture

## Frame

`Viewer.frame()` (animation loop) → camera tween → turntable → `controls.update` →
`character.update` (mixer, expression easing, blinks/saccades) → DoF focus on the eyes →
`hair.update` (strand LOD, eyebrow blendshape deformation) → `post.render()` → `lightGizmo.render()`
(only while the light gizmo is on).

`PostFX` frame graph (all HDR until tone mapping):

```
pre-pass (depth, normals, velocity)            ← MRT, alpha-hashed materials discard here too
  ├─ GTAO (half-res, temporal)  → indirect light only (builtinAOContext)
  └─ screen-space contact shadows (key light) → builtinShadowContext
scene pass (output + diffuseColor + sss MRT)
  → [skin scattering: Burley disk blur of the skin irradiance (SkinScatter.js), recombine under the albedo]
  → [SSGI composite on Ultra] → + bloom → TRAA → [DoF] → tone map → sharpen
  → image saturation / hue → vignette + grain
```

**Lights** (`Studio.js`, Look > Lights). Presets create the lights; each keeps its settings in
`light.userData` and `studio.applyLight()` writes them into the three.js light: `type`
(directional / point / spot; `setLightType` swaps the light object, so hold on to the returned
one), `dir` [azimuth, elevation] in degrees before the rig rotation, `reach` (distance in character
radii, point / spot only; directional lights sit at 4), `baseIntensity` (× the global Light slider),
`enabled`, `kelvin` / `color` (a picked colour wins until the temperature moves; `kelvinToColor` is
Tanner Helland's black-body fit) and `tint` (−1 green … +1 magenta, scales green by 1 − 0.35 t),
the colour normalised to a brightest channel of 1, plus `cone` / `penumbra` for spots. Point and
spot intensity is stored as the brightness at the default 4 radii (candela = value × (4 r)², decay
2), so switching type keeps the look, moving in brightens, and saved values suit every character.
`addLight()` adds a spot aimed at the character, `removeLight()` only removes added lights. Any
light can cast shadows (point maps capped at 1024², spot at 2048², each costs a shadow pass); the
first caster is `keyLight` and drives the screen-space contact shadows unless it is a point light
(they trace towards the light's target). A preset change rebuilds the lights and drops the edits;
the environment's softboxes (reflections) belong to the preset and don't move with the lights.

Every light is placed around and aimed at `studio.aim`: by default the character's `head` bone,
followed every frame (`studio.updateAim()` after the character update; animation, turntable), or
the centre of the bounds (Look > Lights > Aim at, `setAimMode( 'head' | 'body' )`, saved as
`lighting.aim`; old configs without it get the head). Directional lights only change their shadow
frustum with it (centred on the aim point, grown by its distance from the bounds centre so the
whole figure and the floor shadow stay in); point / spot lights move with it and spots point at it.
The gizmo handles sit around the aim point too.

**Light gizmo** (`LightGizmo.js`): a ball per light in its colour plus three's `TransformControls`
on the selected one; a click without dragging selects a ball. Directional balls sit on a sphere of
1.2 radii and settle back onto it after a drag (only the direction counts); point / spot balls sit
at the light, so a drag also sets the distance (`studio.setLightFromPoint`). Spot lights also show a
wireframe cone (`coneGeometry`: outer ring at the cone angle, inner ring where the penumbra starts,
reaching 1.15 × the distance to the character), rebuilt when angle or penumbra change. It lives in its own
overlay scene drawn onto the canvas after the post pipeline (tone mapping and output colour space
switched off for that call, or three renders through its framebuffer target and replaces the
frame), so it adds nothing to the render passes and is never blurred or hidden.

`TRAA` resolves every alpha-hashed surface (lashes, hair cards, scalp strand hair). The one
exception is facial strand hair (brows, beards, moustaches), which is alpha blended: see Strand hair.

## Character pipeline

`Character.load()` → GLTFLoader (Draco/Meshopt/KTX2 decoders bundled) → `upgradeCharacter()`
(`materials/CharacterMaterials.js`) classifies every material by name into a role and rebuilds it:

| Role | Name match | Material |
| --- | --- | --- |
| hidden | hide, proxy, collision | mesh hidden |
| eyeOcclusion | occlusion, tearline | multiply overlay; hidden where the tear line shades the eye (below) |
| hairCard | lash, brow, hair, beard, goatee…; or a blend / mask material whose colour texture is `T_Hair_C`, `T_Facial_*` | cards: `HairCardMaterial` (below); lashes: `LashMaterial` (below); peach fuzz: MeshPhysical, alphaHash, double-sided |
| eye | eye, iris, cornea, sclera | `EyeMaterial` on a generated eyeball (falls back to a clearcoat material) |
| mouth | teeth, tongue… | `TeethMaterial` (teeth / mouth atlas; below), else MeshPhysical |
| skin | skin, head, face, body… | `SkinMaterial` |
| surface | anything else | `ClothMaterial` (opaque / masked, non-metal, or an outfit atlas with a metallic map; below); metal or transparent: MeshPhysical |

Skinning has no 4-influence limit (`src/viewer/skinning/MultiInfluenceSkinning.js`): meshes with
extra glTF joint/weight sets (JOINTS_1.., WEIGHTS_1..) get every set packed into two interleaved
buffers (`skinIndexN*` / `skinWeightN*`, the original weights restored and renormalised), and a
patched `NodeMaterial.setupPosition` skins them with all influences (position, normal, tangent,
previous-frame position for TRAA). Meshes using ≤ 4 influences take the same path with their
`skinIndex` / `skinWeight`, not three's skinning: its bone-matrix buffers are unnamed, so every build
of a skinned shader got a fresh `NodeBuffer_<id>` in its WGSL and no two builds (passes, characters)
shared a compiled shader. Ours are named (`boneMatrices`, `previousBoneMatrices`), and the same
patch names three's morph-weight buffer (`morphTargetInfluences`, Morph.js), which had the same
problem for every morphed mesh (head, eyes, lashes, teeth and their shadow passes). CPU helpers (bounds,
`getVertexPosition`) still use the first 4. Chinese F V1 uses up to 12 influences,
Firefighter M 8, Pia's file only has 4.

Then `normalizeUnits()` scales cm/mm exports to meters (root scale `unitScale`, 0.01 for MetaHumans),
bones are indexed (`head`, `neck_01`…), morph targets are indexed by short name
(`CTRL_expressions_browRaiseInL` → `browRaiseInL`).

**Load order** (`Viewer.loadModel`): the idle clip starts downloading with the character
(`Character.loadClipSource`, kept for the session, so a switch only re-runs the ~15 ms retarget); the
baked eye / teeth / blink maps load together; hair binds in the bind pose; the idle starts; the
caller's settings are applied (`prepare`, main.js); only then does the character join the scene
(`Viewer.reveal`), drawn once behind the loader so that frame compiles exactly the shaders the
passes use, and the GPU finishes before the loader hides. Until then the render loop never sees it,
so it doesn't compile shaders for half-set-up materials. `renderer.compileAsync` is not used: it
compiles for the canvas, which no scene draw here uses (PostFX renders into its own MRT targets), so
its pipelines all went unused. An async compile per pass (renderer state set as each PassNode sets
it) did match, but was ~0.5 s slower than the warm-up frame: three waits for each pipeline in turn.
`PostFX.rebuild()` keeps the current graph when the settings haven't changed (they're re-applied on
every switch; a new graph recompiles every post shader). `retainPipelines` (`RetainPipelines.js`,
installed in `Viewer.init`) keeps unused render pipelines (up to 300, oldest released first) and all
shader programs, where three releases them as soon as the last object using them is gone: the driver
then had to compile a character's pipelines again on every load, even with identical shader code.

**Character files** (`CharacterPack.js`): a `.glb` may carry the `MH3DV_character_pack` extension,
files appended to its binary chunk (`Hair/*.hair`, `Eyes/`, `Teeth/`, `Face/` maps) plus a look
(the character sections of a settings snapshot, `lookSettings`). `Character.load` reads it into
`character.pack` (Files); `Viewer.loadModel` hands each folder to the map loaders (`files`: used
whatever the model is called, instead of the by-name library match) and the grooms to
`HairStrands.setPackGrooms` (listed first in `available()`, keyed `pack:<file>`); main.js applies
the look after the shared config. `ExportCharacter.js` writes one for the loaded character (only
drawn grooms: a layer keeps its last `current` on a character without one) and
`scripts/pack-character.mjs` batches it. `packGlb` replaces an earlier pack, so re-exporting a
packed file doesn't grow it; gltf-transform drops the extension, so pack after any KTX2 conversion.

## Materials

* **SkinMaterial** — PhysicalLightingModel subclass: per-channel normal blur, wrapped red-tinted
  diffuse, dual-lobe GGX (0.75×/1.3× roughness), back-scatter. Shared uniforms `skinParams`.
  Environment specular is scaled (`envSpecular`) and, with the direct specular, occluded by a
  cavity term from the albedo (texels darker than the skin's mean, `cavity`). Its `mrtNode` writes
  the diffuse irradiance (diffuse light / albedo, assigned in the lighting model's `finish`) and
  the view z (< 0 marks skin) to the scene pass' `sss` target; every other material writes
  (0, 0, 0, 1), which also replaces the skin under blended hair / cloth.
* **Packed SRM specular**: when the skin's roughness texture is a MetaHuman SRM(F) map (glTF
  material extras `packedSpecular: "r"`, or a Head maps roughness file named `*SRM*`), its red
  channel is the specular. `setPackedSpecular( mean )` takes the channel's skin average, and
  red / mean (×Cavity) replaces the albedo-derived cavity as specular occlusion, so the Specular
  level stays as tuned and each pore gets its own highlight strength. G stays the roughness, B
  (metalness) is ignored at metalness 0.
* **Skin roughness** = G × (REF / map average) × `roughnessMul` + `roughnessBias`, then floored at
  `roughnessMin` (panel Min roughness, 0.25). The SRMF maps hold G ≈ 0 on the lid margins, eye
  corners and between the lips (~0.2% of texels); a multiplier can't lift those, so without the
  floor they stayed mirror-glossy at any Roughness setting.
* **Pore detail**: the per-channel normal softening (`normalBlur`, panel Softness) is the cheap
  stand-in for scattering, so it is scaled by (1 − SSS amount) while SkinScatter runs
  (`skinScreenScatter`, set by PostFX); both at once blurred the pores away. The skin normal map
  has its own texture node (`SkinMaterial.setupNormal`, following `material.normalMap` so Head maps
  swaps still work) sampled with a mip bias of −`poreDetail` (default 0.75): at portrait framing
  pores are 1–2 px and the GPU's mip choice averaged them out; TRAA resolves the shimmer.
* **SkinScatter** (screen-space subsurface scattering with Burley's normalized diffusion, like
  Unreal's Subsurface Profile in Burley mode and Unity HDRP): one pass, 32 taps on a disk around
  each skin pixel. Radii are importance-sampled from the red profile (Fibonacci spiral, rotated per
  pixel and frame; TRAA averages the rotations). Each tap weighs R(r3d) / pdf(r), with r3d including
  the depth difference, so the profile follows the surface; off-skin taps weigh 0 and the weights
  are normalised per channel. `sssRadius` = red scattering distance d (metres; light reaches ~13 d),
  `sssColor` = per-channel ratio of d, `sssStrength` = mix. PostFX composites
  `colour + (scattered − irradiance) × albedo`, so light, shadow edges and normal-map pores soften
  while albedo detail and specular stay sharp. Non-skin pixels skip the loop; the cost was within
  measurement noise at 1280×960.
* **HeadMaps** (`src/viewer/HeadMaps.js`, `character.headMaps`, panel Look > Head maps): runtime
  swap of the head skin's `map` / `normalMap` / `roughnessMap`. Head materials = skin materials named
  head/face, else the one on the mesh with the most morphs. Images decode with `createImageBitmap`
  (no flip, no colour conversion, max 4096²) into glTF-style textures; every swap recomputes the
  albedo mean and roughness normalisation (`skinAlbedoMean` / `skinRoughnessMean`), a loaded
  roughness map drops the packed metalness map. Normal maps: `normalMapConvention()` correlates
  dR/dy with dG/dx (curl of a height field's normals; glTF ≈ −0.3, Unreal DirectX ≈ +0.8) and the
  green flip goes through `userData.baseNormalScale.y`, so the Normal slider keeps working.
* **Eyeballs** (`src/viewer/eyes/`) — the files hold 386 vertices an eye, whose normals never turn (the gaze is a
  set of linear morph targets with positions only). `EyeRig.replace()` swaps them for generated ones:
  - `EyeGeometry.js` measures each eyeball (centre, gaze axis F, +u axis U, uv mapping, what every morph does) and
    builds a smooth one with the same silhouette: a spline-fitted sclera and a conic cornea, which agrees with the
    measured human cornea (Chiang & Burley 2018) to ~0.1 mm. ≤ 0.08 mm from the original, 5,821 vertices an eye;
  - eye space = U, V = F × U, F; mm; the origin is the corneal apex (z ≤ 0 inside). Attributes: `tangent` = U (so it is
    skinned) and the interleaved `eyeCoord` / `eyeNormal` / `eyeUVCenter` / `eyeUVMap` / `eyeIndex`;
  - each eyeball has its own bone (`viewerEye0` …) under the head's. `EyeRig.update()` turns it by weight × angle: at full
    weight the gaze targets are exact rotations, half way the linear ones shrink the eye by up to 1 mm. All eyeballs of a
    character share one `Skeleton` (meshes with the same compiled shader must: the skinning's history is per skeleton);
  - not skinned: `prepareEyeGeometry()` puts the same attributes on the file's mesh; not an eyeball: `simpleEyeMaterial`.
* **EyeMaterial** — everything below the surface is worked out per pixel in eye space:
  - the view ray is refracted at the real cornea (IoR 1.336) and followed to the iris, a shallow cone 3.735 mm below
    the apex (`irisRecess` scales it), then through the iris' relief (8 steps; bright fibres stand proud, `irisRelief`);
  - light on the iris comes from a table traced through the cornea (`eyes/EyeCaustics.js`, 48 × 24 × 24 half floats, ~40 ms
    once): the crescent opposite the light, light caught from the side, the dark near side (`irisFocus`; 0 = plain
    N·L). The iris normal map is lit with the refracted light, with three short shadow steps along the relief;
  - limbal arc (Chiang & Burley): light from the side glows on the opposite limbus (`limbalArc`);
  - one GGX lobe (F0 ≈ 0.028; `corneaRoughness` / `scleraRoughness`), no separate iris specular, no clear coat;
  - sclera: its irradiance goes through the skin's screen-space scattering (the `sss` target), `scleraSoft` of it: the
    scatter adds (blurred − sharp) × the `diffuseColor` target, so the eye writes a scaled albedo there. With the pass off
    an energy-normalised wrap (`scleraScatter`) stands in;
  - lids: `lidUniforms` holds both lids' outlines in lid space (mm) and the matrix from eye space. Near a margin the
    ambient light falls off (3 mm under the upper lid, 1.5 mm at the lower), and reflections whose ray runs into a
    lid or its lashes are dropped (`lidShade`);
  - masks as Unreal's `MF_circularMask` with the baked maps, a crisp edge at the painted limbus otherwise. The iris
    normal-map frame is the inverse of the eye → uv map; Unreal's normal maps stay DirectX (green = +v).
  `scleraLevel` replaced `scleraBrightness`, and `irisRecess` / `irisFocus` replaced `irisDepth` / `caustic` / `causticBoost`: values
  saved for the older shader (settings, character files) are ignored instead of misread.
* **Tear line** (`eyes/TearLine.js`) — the wet strip along both lid margins and over the inner corner. The exports lack
  Unreal's `eyeEdge` mesh; `scripts/bake-tearline.mjs` bound the 268 vertices of CineFemale01's to the head mesh
  (`eyes/tearline.json`: head triangle, barycentrics, offset in the triangle's frame). 125 of the 127 groom characters have
  that head layout (12,227 vertices, checked by count and a few uvs); Jesse and Saudi_Woman_3 don't. Every frame the strip is
  rebuilt on the CPU from ~300 head vertices and the active morph targets (with the rig 0.09 ms), its normals bent into
  a meniscus, and the lids' outlines are taken from its margin. It replaces the file's occlusion shell
  (`userData.standardOnly`: shown in the three.js mode only); heads without the layout keep the shell.
* **KTX2 maps** — the eye, blink, teeth and swapped head maps all load through `HeadMaps.loadMapTexture`:
  an image is decoded with `createImageBitmap`; a `.ktx2` (by URL or File name) goes through the
  character's KTX2Loader, which `Character.load` hands to `setKtx2Loader` once it knows the renderer.
  The map folders hold both a map's image (its source) and its `.ktx2` (`scripts/ktx2-maps.mjs`):
  `ktx2Last` orders a folder's entries so the `.ktx2` wins, and builds ship only the `.ktx2`
  (vite.config.js `ktx2MapsOnly`). A compressed map can't be read back on the CPU: the eye and teeth
  normals are DirectX by convention, and a head map's green flip travels in the pack's settings.
* **Eye maps** (`src/viewer/EyeMaps.js`) — the glTF exports carry one 512² eye texture. Unreal's
  baked eye maps (`Face/Baked/T_EyeIrisL_BC|N`, `T_EyeScleraL_BC|N`, 2k) live in `Models/Eyes` as
  `<Character>_{Iris,Sclera}_{BC,N}.jpg`; `Viewer.loadModel` loads the set whose name starts the
  model's file name (longest wins) and calls `EyeMaterial.setEyeMaps()`, which swaps the texture
  nodes' values and sets `hasBakedMaps` (no recompile). The baked iris map holds the iris alone out
  to the cornea size: sampled at `(uvIris − centre) / (2 · 0.165) + 0.5`, clamped; its painted
  pupil is 0.125 of the map. Look > Eyes > Unreal eye maps (`eyeParams.bakedMaps`) switches back to
  the glTF texture for comparison.

* **Blink normals** (`src/viewer/BlinkNormals.js`, every skin mesh, at load): the glTF morph targets
  carry no normals, so a closed lid kept the open lid's fold normals (facing down and in) and shaded
  as a dark band, even in Clay mode. Only the two blink targets get normal deltas (smooth normals of
  the closed-lid mesh − the rest mesh, on vertices welded by position across UV seams, only round the
  ~2k vertices that move), stored as the `blinkNormalL / R` attributes. `SkinMaterial.setupPosition`
  adds them times the live `eyeBlinkL / R` morph weights before skinning. ~6 ms a character, ~0.3 MB.
  (Normals for every morph target through `morphAttributes.normal` worked too but cost ~0.3 s and
  doubled the morph texture.)
* **Blink maps** (`src/viewer/AnimatedMaps.js`, Pia only for now): a closed lid shows skin the open
  lid folds away, painted with the fold's shadow (a dark band over the closed lid). Unreal fixes it
  with its animated maps (MF_skin_animated, Use Delta Maps): the "cm1" colour delta is added in sRGB,
  `sRGB( base ) + ( cm1 − 0.5 ) · 0.5`, through the T_head_wm1_msk_01 region mask (R = left lid,
  G = right) times the head_wm1_blink_L / R curves. `SkinMaterial.setBlinkMaps()` does the same, with
  the head mesh's own `CTRL_expressions_eyeBlinkL / R` morph weights (read per object) as the curves.
  Maps: `Models/Face/<Character>_Blink_CM1.jpg` (T_Face_Basecolor_Animated_CM1) and the shared
  `Models/Face/Blink_Mask.jpg`. The WM1 normal delta and the other regions (brows, squint, smile,
  …) aren't used.

## Strand hair (`src/viewer/hair/HairStrands.js`)

* `.hair` files (format in `scripts/lib/hairfile.mjs`): fixed points per strand, uint16 positions
  in a bbox (meters, glTF axes, the target model's character space), per-strand width + root UV,
  strands shuffled so any prefix is a uniform subsample.
* GPU data (WebGPU): instanced, one instance per strand, no vertex attributes. Two read-only
  storage buffers hold 12 bytes per strand point (unorm16 position + strand parameter t, snorm8
  tangent + width); a shared index buffer for one strand's ribbon (2 vertices per point) keeps
  vertex reuse, so the shader reads point `vertexIndex / 2` of strand `instanceIndex`. The mesh
  matrix dequantises; `setupPosition` assigns `positionPrevious` from the centreline so TRAA motion
  vectors stay right. CPU copies are dropped after upload. WebGL 2 fallback: per-vertex attributes
  (`position` uint16x4, `hairTan` snorm8x4) + a full index buffer.
* Vertex shader (`positionNode`): camera-facing ribbon in world space, min on-screen width
  0.9 px with coverage = real width / drawn width → alphaHash → TRAA. Same node is reused by the
  shadow pass (ribbons face the light); `maskShadowNode` hashes coverage into the shadow map.
* Shading: custom `LightingModel` — Kajiya-Kay diffuse with a volume-normal wrap, Marschner-style
  R / TRT (shifted tangents, per-strand sparkle) / TT (back-lit) lobes, env diffuse + spec, AO.
  Shine scales the R / TRT highlights and the env specular from 0 (matte) up and tightens the lobes
  (R exponent 60 → 500). Lobe gains are kept low (R 0.01, TRT 0.02 before Shine): with the
  normalised Kajiya-Kay lobes, higher gains turned dark hair silver from Shine ≈ 0.25.
* Colour: root → tip gradient (`tipBlend`), per-strand / clump (MaterialX noise) / along-strand
  variation, stray light strands, darker roots; melanin + redness ramps (`melaninColor`) set root
  and tip colour.
* Attachment: the mesh is a child of the `head` bone with the bind-pose offset → follows the idle
  animation rigidly.
* LOD: coverage-preserving — draws fewer, proportionally wider strands when strands are
  sub-pixel (`lodBias` 1.5, floor 8%); on WebGPU that's just the instance count.
* Layers: `viewer.hair` is the scalp layer (params `hairParams`) and owns the facial layers
  `viewer.hair.brows` (`browParams`, grooms named brow/lash), `viewer.hair.beard`
  (`beardParams`, beard/goatee/stubble/sideburn) and `viewer.hair.mustache` (`mustacheParams`,
  mustache/moustache); one groom per layer at a time, each layer has its own
  panel section and saved settings, and facial layers follow the blendshapes.
  The scalp layer hides the model's own hair cards (`HairBlind`/`HairClip`-style meshes) while
  strands are shown.
* Loading: only the first 512 bytes of each `.hair` file are read to learn its target model;
  whole files are fetched (and not kept) only for the current character's grooms.
* Eyebrows follow blendshapes: on load every root is bound to the closest head-mesh triangle
  (barycentric, via a 5 mm spatial grid). When `morphTargetInfluences` change, the bound vertices' morph deltas are summed on
  the CPU, and per strand an offset + the triangle frame's rotation quaternion + rest root go into
  an RGBA32F `DataTexture` (3 texels/strand) that the vertex shader reads with `textureLoad`.
* Facial coverage (`HairMaterial` coverage modes): facial strands stay sub-pixel at a few %
  coverage. Hashed or dithered, each frame held only a sparse sample and the beard existed only
  in the TRAA history, which broke up into grainy smears whenever the camera or the face moved
  (motion raises the current frame's weight and clips the history; blendshapes have no motion
  vectors). So each facial layer is two meshes on one geometry:
  * `BeardStrands` etc. (`'blend'`): alpha blended, no depth write, complete every frame. Its
    `sss` MRT alpha is the coverage, so skin scatter keeps the skin showing through.
  * child `BeardStrandsPrePass` (`'prepass'`): the same strands dithered per pixel and frame,
    only in the pass whose MRT has `velocity` (it collapses to a point elsewhere), so GTAO / SSGI
    / contact shadows still see the beard. That self-shadowing is most of a dense beard's
    darkness; without it the blended beard looks grey-white.

## Teeth and mouth (`src/viewer/materials/TeethMaterial.js`)

The MetaHuman mouth mesh (teeth, gums, tongue, palate; colour map only, no normals in the file) sat in
a fully lit, fully reflective "cavity": the teeth looked like polished gold.

* **Cavity occlusion:** depth into the mouth along +z on the rest pose (front of the incisors = 0).
  Colour falls off from the incisors to near black half way back. Highlights get the square of that,
  times a lip factor, times a grazing-angle damp.
* **Enamel vs soft tissue,** per texel in linear colour: min/max > 0.3–0.42, luminance > 0.03–0.12 and
  g/r > 0.6–0.7 (enamel ~0.75; pale gum patches are pink, ~0.5). Enamel is satin and whitened towards
  ivory ("Whiteness"); gums and tongue are a little rougher, with a much weaker highlight.
* **The head's mouth (`bindMouthCavity`):** the skin material darkens a per-vertex texture
  (`setMouthCavity`) on colour, direct specular and AO. It covers the mouth bag (the MetaHuman head UV
  islands at the top corners, u < 0.12 or > 0.88, v < 0.08, round the teeth) and the lips' inner wet
  faces (face island; in front of the incisors, |n.y| > 0.6, n.z < 0.25). Their grazing reflection was
  the "silver rim" round the teeth.
* **Debugging tip:** to find which mesh a highlight is on, paint a material with a flat `outputNode`
  colour, or match the frame's pixels to `getVertexPosition()` projections. CPU raycasts don't follow
  the animated pose.
* **Tongue:** its UV island is the atlas' lower left (u < 0.45, v > 0.38).
  * Colour: its own brightness, plus a palate / upper-teeth shadow on colour, highlight and AO.
  * Wetness: low roughness, broken up by the papillae (texture luminance over the tongue's mean, rougher,
    weaker highlight), and a water-like F0.
* **Gums and tongue:** a red-tinted wrapped diffuse (`TeethLightingModel`), so they look fleshy, not plastic.
* The Look tab's **Teeth** section has Brightness, Teeth bright (`teethBrightness`: the teeth alone,
  by the enamel detection or Unreal's teeth mask, so it also works on the baked maps), Whiteness,
  Gloss, Mouth shadow, Gum scatter, Tongue bright, Tongue wet and Tongue shadow, saved as `teeth`.
* **Unreal teeth maps** (`src/viewer/TeethMaps.js`): one set for every character,
  `Models/Teeth/Common_Teeth_{BC,N,SRM}.jpg` (Pia's MetaHuman `Face/Baked` T_Teeth_BC / T_Teeth_N /
  T_Teeth_SRM, with T_Teeth_Masks_001.R, the teeth mask, packed into SRM's blue). The three textures
  load once (a module-level promise) and are marked `userData.shared`, so `Character.dispose` leaves
  them for the next character: a switch uploads no teeth textures. An older character pack's own
  `Teeth/` set still applies to it (freed with it); new packs and exports carry none. The cavity depth
  is uniforms, not constants, so every character's teeth share one shader and pipeline. Every
  TeethMaterial gets a new `TeethMaterial( params, geometry, maps )` (`setupUnrealMaps`), after
  Unreal's M_teeth_unified in its baked mode (MI_Teeth_Baked):
  * Colour = T_Teeth_BC, with Unreal's mouth occlusion (T_Teeth_Masks_002.R^1.5) already baked in.
  * Specular = SRM.R (Unreal F0 = 0.08 · specular: teeth 0.09, gums / tongue 0.35), times Unreal's
    "Dim Reflections" `smoothstep( 0, 0.05, 2 (N·V)² − 1 )` on the vertex normal (no highlight on faces
    turned > ~45° from the view) and the cavity fade. Roughness = SRM.G (teeth 0.17, tongue 0.35).
  * Normal = T_Teeth_N (DirectX: the glTF's normalScale with green flipped). The micro-normal
    (T_MicroDetail001_N, 2.5 tiling at 0.2) and Unreal's 2 mm depth offset are left out.
  * Subsurface profile (SSP_teeth_unified) → the wrap scatter on the soft tissue (1 − teeth mask).
  * Environment light still fades with depth (Unreal gets that from the lips occluding the sky
    light); Mouth shadow scales it. The other Teeth sliders, tuned on the painted atlas, don't apply.
  Pia's MH2Web export has no base-colour texture on the teeth (its colour is a lit capture in the
  emissive slot), so the painted path rendered her mouth flat grey.

## Lashes (`src/viewer/materials/LashMaterial.js`)

MetaHuman lashes are cards: a coverage texture times a dark colour factor, with an opacity factor > 1
as a coverage boost, double-sided, dithered alpha (alphaHash, resolved by TRAA), no shadow casting
(too fine for the shadow map). `LashMaterial` keeps that and adds one shared set of uniforms
(`lashParams`), the Look tab's **Lashes** section, saved as `lashes`:

* Visible (opacity × 0: every texel is dithered away).
* Colour and Tint: recolour, keeping the texture's coverage detail (the colour factor's luminance
  divided out); picking a colour sets Tint to 1, like the iris colour.
* Brightness, Density (× the coverage boost: fuller or sparser lashes), Roughness (× the export's,
  at least 0.6) and Shine (specular intensity, 0.25: strands are seen edge-on, a full dielectric
  Fresnel turns them white).

## Cloth (`src/viewer/materials/ClothMaterial.js`)

The library exports bake each outfit into `Cloth1` / `Cloth2` (111 of 120 characters). Each has one
atlas per map (`*_complete` colour, roughness in G, normal), metallic 0 and emissive = albedo (dropped). Gladiator_F's has a metallic map (B, factor 1): those texels are metal, never fabric.
Fabric, leather, plastic and buttons share one material, so every texel is classified by its
roughness (texture G × glTF factor × the Roughness control): rougher than **Fabric above** (default
0.5, soft over ±0.12) is fabric.

* **Fabric:** Charlie sheen tinted by the fabric colour (`sheenNode`, masked to fabric), wrapped
  diffuse added in `ClothLightingModel.direct` ((N·L + w) / (1 + w) over Lambert, w = Softness), and
  specular intensity 0.5 (F0 ≈ 0.02).
* **Hard parts:** plain GGX, full dielectric specular, no sheen.
* One shared uniform set `clothParams` drives the Look tab's **Cloth** section and is saved as
  `cloth` in the character settings.

## Hair cards (`src/viewer/hair/HairCards.js`)

The MetaHuman exports in the character library (MH2Web `viewer/public`) have no grooms: each card
haircut is two meshes on the same geometry, an alpha-clip one (`Blind_Clip` / `Clip` / `hair_clip`,
glTF MASK) and an alpha-blend one (`Blind` / `Blend` / `hair_blend`, BLEND, alpha factor 2-5.6 as a
coverage boost), sharing `T_Hair_C` (colour + coverage in alpha) and `T_Hair_R` (roughness in G).
Material names vary, so cards are recognised by the texture name. Facial hair cards
(`Facial_Beard_*`, `Facial_Goatee_*`, `Facial_Mustache_*`) are blend-only primitives of the head mesh.

* **Clip layer:** opaque, `alphaTestNode` = the set's clip threshold (initialised from the file's
  cut-off), in the pre-pass (depth, normals, velocity → GTAO / TRAA), casts the shadow.
* **Blend layer:** transparent, no depth write, drawn after it. It only adds the coverage the clip
  layer cut away (alpha below the threshold, using the clip material's own alpha boost). Drawing it
  everywhere turned the cards into smooth sheets with one broad grey highlight.
* `addClipLayers()` gives blend-only cards a clip copy (same geometry, skeleton and morph weights).
* **Shading:** the strand `HairLightingModel`. The strand direction comes from screen-space
  derivatives of position and UV (dP/dv: strands run along V, roots at the top of each atlas tile),
  so it follows skinning and morphs. The roughness map tilts it per strand ("Strand jitter"). The
  normal mixes towards a volume normal out from a head-bone-following centre ("Volume").
  `params.specular` (default 0.08) scales the highlights. Planar cards catch the whole Kajiya-Kay band
  at once, so the strand groom's strength (1) made dark hair look silver.
* Two control sets, `cardHairParams` and `cardFacialParams`, on the **Hair** tab (colour from texture or
  melanin, tint, brightness, specular, shine, jitter, volume, clip / blend switches, clip threshold,
  blend coverage). They're saved as `cards` in the character settings.

## Face animation (blendshape curves)

`scripts/ue_export_face_anim.py` samples every float curve of a MetaHuman face AnimSequence at its
frame rate and writes `FaceAnimations/<name>.json` (`{ name, fps, frames, duration, curves: { name:
[value per frame] } }`, constant-zero curves dropped). `Character.playFace( entry )` matches curves to
morph targets by control name, case-insensitively (`ctrl_expressions_browdownl` -> `browDownL`);
`_faceAnimation()` writes the interpolated values into the per-frame morph set after expressions and
face idle, so animated controls win and untouched ones (blinks, saccades) keep working. Facial
groom layers follow it like any blendshape change. Unmatched curves are skipped: the wrinkle-map
masks (`head_cm*_color_head_wm*`) have no morph target, and bone tracks are ignored (the glb exports
have no facial joints). The Animation tab's **Face animation** section plays / pauses / scrubs it
(speed, loop), and it's part of the saved character settings. Curve values are clamped to 0–1.

**Body / face pairs:** a body clip and a face animation with the same name (`Animations/MetaHuman
Idle.glb` + `FaceAnimations/MetaHuman Idle.json`, Unreal's `Technical_Loops/Idle` `_b_idle` /
`_f_idle` pair, 45.3 s) are paired in `main.js` (`entry.face`). `Character.play()` starts the face with
`sync: true`, which takes its time from the body action (scaled to its length), so speed, pause, loop
and the timeline are the body's; another body clip stops it. It's the default idle
(`DEFAULTS.idleAnimation`).

**Walk:** `Animations/Walk.glb` is `FTN_N_Walk_F` (female, normal weight, 4.1 s = 4 gait cycles, about
1.37 m/s) from the Convai SDK plugin's `MetaHumans/Animations/Motions2/FT/Walk` in the
`Said_AvatarStudio_HQ_UE57` project (`metahuman_base_skel`). It is a root-motion walk, but the character
walks **in place**: `fbx2glb.mjs` keeps only the pelvis translation, which has no forward drift,
and drops the root bone's. In place, the stance foot slides back at the walk speed like a treadmill.
There is no face animation for it: the face idle (blinks, saccades) runs on top when it is on.

## Shared config (`src/viewer/Settings.js`)

`captureSettings( viewer )` / `applySettings( viewer, data, { animations } )` turn everything the
panel controls into plain JSON and back: quality, lighting (preset, rotation, light scale,
all lights (`lights`: type, direction, distance, intensity, on, shadow, temperature / colour / tint, cone; preset lights are matched by order, `added` ones are created), environment, exposure, tone map, shadow softness, floor shadow, backdrop colours), character
(expression, jaw, turntable speed, skin normal strength), all `skinParams` / `eyeParams`, hair and
eyebrow layers (groom, on/off, melanin, redness, colours, tip blend, variation, width, shine,
density, LOD, follow face), post processing (`settings` switches + `uniforms` values, kept apart
because both have `grain` / `vignette`) and the animation tab (clip, speed, crossfade, loop,
paused, face idle). Missing keys keep their current value, so partial files work.

**Modes** (`src/mode.js`, top bar **Viewer | Testing**): each mode has its own config, so tuning in
testing never touches the viewer. Viewer: `Settings/Default.json`, opens `DEFAULTS.model` (null = the
first character). Testing: `Settings/Testing.json` (until its first Save it starts from a copy of
Default.json), opens `DEFAULTS.testModel` (Pia Head) and shows the test tools (Look > Lights with the
gizmo, Look > Head maps; `buildPanel( …, { testing } )`). The mode comes from `?mode=viewer|testing`,
else the last pick in this browser (localStorage `viewerMode`); switching reloads the page. The
rendering code is the same in both.

Storage (`src/main.js`): **one config for every character** per mode, `Settings/Default.json` or
`Settings/Testing.json` (`CONFIG`). Every
character load applies it (or the startup state while there is none), so all characters share one
look; the panel's **Config** section **Save** overwrites it. Which groom file a layer wears (`groom`)
is left out of the saved file, since a groom only fits its own character; everything else is shared.
Skin roughness is normalised per character (`SKIN_ROUGHNESS_REF`, the maps average 0.42 to 0.95), so
the shared Roughness value gives every character the same average skin roughness.
Older per-character files (`Settings/<model>.json`) are no longer read. In dev, Save POSTs to
`/__settings` (a small plugin in `vite.config.js`) which writes the file; `GET /__settings?file=`
reads it back fresh (`Settings/` is excluded from the watcher so saving doesn't reload the page). A
static build bundles `Default.json` as it was at build time and saves to `localStorage` instead
(+ **Export** to download it). **Reset** re-applies the startup state.

The dev server also encodes KTX2: `POST /__ktx2?kind=map|normalMap|roughnessMap` (body: an image)
answers it as `.ktx2`, encoded like `scripts/ktx2-textures.mjs` (both use `scripts/ktx2-encode.mjs`;
roughness scaled to 2048²). **Export character file** sends the face maps swapped in under Look > Head
maps through it (once per image, cached) and packs them as `Head/<kind>/<name>.ktx2`, with the skin
averages a compressed map can't give back (`headMaps.albedoMean`, `roughnessMeans`) in the file's
look; `HeadMaps.applyPackHeadMaps` puts them back on load. Without the dev server or `ktx`, the export
keeps the image as it was and its status line says so.

## Render modes (toolbar)

`Viewer.setRenderMode()`: Lit (the custom materials), **three.js** (`standard`), Clay, Albedo,
Normals, Wire. `standard` is the before/after comparison for demos: every mesh gets a clone of the
material GLTFLoader made (`gltfMaterials`, recorded by `upgradeCharacter` before it replaces it;
three's MeshStandard / MeshPhysical with the file's textures, alpha mode and sides), and the strand
layers give way to the model's own hair cards (`HairStrands.setRenderHidden`, which leaves the
saved `enabled` alone). The one change from the raw file: an emissive map that repeats the base
colour (the MH2Web bake trick) is dropped, or everything glows flat. Card clip copies the viewer
adds are hidden. Lights, shadows and post-processing stay the same in every mode, so only the
materials and hair differ. The `*_Groom` models had their cards stripped, so in this mode they
show no hair: compare on a model that still has its cards (Pia Head, Pia).

## UI

`Panel.js` builds everything with a tiny `h()` helper; sections: Model, Character settings
(Save / Reset / Export / Import, also on the Animation tab), Lighting (+ Background
colour), Lights (gizmo, add / remove, per-light type, on, shadow, intensity, distance, cone, temperature, tint, colour, azimuth / elevation), Character (expressions, jaw, turntable), Skin, Head maps, Eyes, Hair, Eyebrows, Post processing
(+ Image saturation / hue), Performance. Panel controls write straight into shared uniforms
(`skinParams`, `eyeParams`, `hairParams`, `browParams`, `post.uniforms`).
