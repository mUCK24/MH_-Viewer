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

**Light gizmo** (`LightGizmo.js`): a ball per light in its colour plus three's `TransformControls`
on the selected one; a click without dragging selects a ball. Directional balls sit on a sphere of
1.2 radii and settle back onto it after a drag (only the direction counts); point / spot balls sit
at the light, so a drag also sets the distance (`studio.setLightFromPoint`). It lives in its own
overlay scene drawn onto the canvas after the post pipeline (tone mapping and output colour space
switched off for that call, or three renders through its framebuffer target and replaces the
frame), so it adds nothing to the render passes and is never blurred or hidden.

`TRAA` resolves every alpha-hashed surface (lashes, hair cards, strand hair) — that's why nothing
in the project uses alpha blending for hair.

## Character pipeline

`Character.load()` → GLTFLoader (Draco/Meshopt/KTX2 decoders bundled) → `upgradeCharacter()`
(`materials/CharacterMaterials.js`) classifies every material by name into a role and rebuilds it:

| Role | Name match | Material |
| --- | --- | --- |
| hidden | hide, proxy, collision | mesh hidden |
| eyeOcclusion | occlusion, tearline | black multiply overlay |
| hairCard | lash, brow, hair, beard, goatee…; or a blend / mask material whose colour texture is `T_Hair_C`, `T_Facial_*` | cards: `HairCardMaterial` (below); lashes / peach fuzz: MeshPhysical, alphaHash, double-sided |
| eye | eye, iris, cornea, sclera | `EyeMaterial` (falls back to a clearcoat material) |
| mouth | teeth, tongue… | `TeethMaterial` (teeth / mouth atlas; below), else MeshPhysical |
| skin | skin, head, face, body… | `SkinMaterial` |
| surface | anything else | `ClothMaterial` (opaque / masked, non-metal; below); metal or transparent: MeshPhysical |

Skinning has no 4-influence limit (`src/viewer/skinning/MultiInfluenceSkinning.js`): meshes with
extra glTF joint/weight sets (JOINTS_1.., WEIGHTS_1..) get every set packed into two interleaved
buffers (`skinIndexN*` / `skinWeightN*`, the original weights restored and renormalised), and a
patched `NodeMaterial.setupPosition` skins them with all influences (position, normal, tangent,
previous-frame position for TRAA). Meshes using ≤ 4 influences stay on three's skinning; CPU
helpers (bounds, `getVertexPosition`) still use the first 4. Chinese F V1 uses up to 12 influences,
Firefighter M 8, Pia's file only has 4.

Then `normalizeUnits()` scales cm/mm exports to meters (root scale `unitScale`, 0.01 for MetaHumans),
bones are indexed (`head`, `neck_01`…), morph targets are indexed by short name
(`CTRL_expressions_browRaiseInL` → `browRaiseInL`).

## Materials

* **SkinMaterial** — PhysicalLightingModel subclass: per-channel normal blur, wrapped red-tinted
  diffuse, dual-lobe GGX (0.75×/1.3× roughness), back-scatter. Shared uniforms `skinParams`.
  Environment specular is scaled (`envSpecular`) and, with the direct specular, occluded by a
  cavity term from the albedo (texels darker than the skin's mean, `cavity`). Its `mrtNode` writes
  the diffuse irradiance (diffuse light / albedo, assigned in the lighting model's `finish`) and
  the view z (< 0 marks skin) to the scene pass' `sss` target; every other material writes
  (0, 0, 0, 1), which also replaces the skin under blended hair / cloth.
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
* **EyeMaterial** — MetaHuman eyes are plain spheres with a planar-projected texture (iris at UV
  0.5,0.5, radius ≈ 0.152). `prepareEyeGeometry()` fits, per eyeball, centre / gaze axis / UV→eye
  mapping and stores them as attributes (`tangent` = +u axis so it is skinned; interleaved
  `eyeCoord`/`eyeUVCenter`/`eyeUVMap`). The shader rebuilds the eye frame, refracts the view ray
  (IOR 1.336) onto a recessed iris plane, remaps the pupil, adds limbal ring, concave-iris caustic,
  sclera normal map, wet clear-coat cornea, pupil colour and iris recolouring. Uniforms
  `eyeParams`.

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
* The Look tab's **Teeth** section has Brightness, Whiteness, Gloss, Mouth shadow, Gum scatter, Tongue
  bright, Tongue wet and Tongue shadow, saved as `teeth`.

## Cloth (`src/viewer/materials/ClothMaterial.js`)

The library exports bake each outfit into `Cloth1` / `Cloth2` (111 of 120 characters). Each has one
atlas per map (`*_complete` colour, roughness in G, normal), metallic 0 and emissive = albedo (dropped).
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
Idle.fbx` + `FaceAnimations/MetaHuman Idle.json`, Unreal's `Technical_Loops/Idle` `_b_idle` /
`_f_idle` pair, 45.3 s) are paired in `main.js` (`entry.face`). `Character.play()` starts the face with
`sync: true`, which takes its time from the body action (scaled to its length), so speed, pause, loop
and the timeline are the body's; another body clip stops it. It's the default idle
(`DEFAULTS.idleAnimation`).

## Shared config (`src/viewer/Settings.js`)

`captureSettings( viewer )` / `applySettings( viewer, data, { animations } )` turn everything the
panel controls into plain JSON and back: quality, lighting (preset, rotation, light scale,
all lights (`lights`: type, direction, distance, intensity, on, shadow, temperature / colour / tint, cone; preset lights are matched by order, `added` ones are created), environment, exposure, tone map, shadow softness, floor shadow, backdrop colours), character
(expression, jaw, turntable speed, skin normal strength), all `skinParams` / `eyeParams`, hair and
eyebrow layers (groom, on/off, melanin, redness, colours, tip blend, variation, width, shine,
density, LOD, follow face), post processing (`settings` switches + `uniforms` values, kept apart
because both have `grain` / `vignette`) and the animation tab (clip, speed, crossfade, loop,
paused, face idle). Missing keys keep their current value, so partial files work.

Storage (`src/main.js`): **one config for every character**, `Settings/Default.json` (`CONFIG`). Every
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

## UI

`Panel.js` builds everything with a tiny `h()` helper; sections: Model, Character settings
(Save / Reset / Export / Import, also on the Animation tab), Lighting (+ Background
colour), Lights (gizmo, add / remove, per-light type, on, shadow, intensity, distance, cone, temperature, tint, colour, azimuth / elevation), Character (expressions, jaw, turntable), Skin, Head maps, Eyes, Hair, Eyebrows, Post processing
(+ Image saturation / hue), Performance. Panel controls write straight into shared uniforms
(`skinParams`, `eyeParams`, `hairParams`, `browParams`, `post.uniforms`).
