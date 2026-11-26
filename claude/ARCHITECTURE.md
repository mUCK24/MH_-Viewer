# Architecture

## Frame

`Viewer.frame()` (animation loop) → camera tween → turntable → `controls.update` →
`character.update` (mixer, expression easing, blinks/saccades) → DoF focus on the eyes →
`hair.update` (strand LOD, eyebrow blendshape deformation) → `post.render()`.

`PostFX` frame graph (all HDR until tone mapping):

```
pre-pass (depth, normals, velocity)            ← MRT, alpha-hashed materials discard here too
  ├─ GTAO (half-res, temporal)  → indirect light only (builtinAOContext)
  └─ screen-space contact shadows (key light, intensity 0.5) → builtinShadowContext
scene pass (output + diffuseColor + skinIrradiance MRT)
  → skin SSS (separable blur of the skin's diffuse irradiance, composited under the specular)
  → [SSGI composite on Ultra] → + bloom → TRAA → [DoF] → tone map → sharpen
  → image saturation / hue → vignette + grain
```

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
  diffuse, dual-lobe GGX (0.75×/1.3× roughness; `lobeMix` = weight of the 0.75× lobe, so 0.15 =
  Unreal's Lobe Mix 0.85 on the 1.3× lobe), back-scatter limited to edge-on surfaces (no thickness
  term: unrestricted, a light behind the head shone through the whole face). Shared uniforms
  `skinParams`; per material `albedoScale` (`Character.setSkinAlbedoScale`, see Shared config).
  `finish()` writes the diffuse irradiance (direct + indirect diffuse / albedo) to the material's
  `mrtNode` output `skinIrradiance` (alpha = skin mask).
* **Skin SSS** (`src/viewer/SkinSSS.js`) — Jimenez's Separable SSS (BSD, the technique behind
  Unreal's "Separable" Subsurface Profile path): 25-tap horizontal + vertical blur of
  `skinIrradiance` with d'Eon's sum-of-Gaussians profile stretched per channel (`falloff` 1 / 0.37 /
  0.3), sized in world millimetres (±3 mm × `width`, default 3 → ±9 mm) and projected by depth. Taps
  off the skin or across a depth step larger than their offset fall back to the centre (no bleeding
  into eyes, hair, cloth). PostFX adds `albedo × (blurred − original)` irradiance: albedo is applied
  after scattering (Unity HDRP's choice for scanned albedo), so pores stay sharp while light, shadow
  edges and AO soften and redden, and specular is never blurred. `strength` = scattered fraction
  per channel (0.85 / 0.6 / 0.45). Cost ≈ 0.2 ms at 1024×768.
* **Skin pore detail** (`SkinMaterial.js`, `SkinMicroNormal.js`) — every MetaHuman head shares one
  UV layout, so one tiling micro-normal fits all: a 512² tile generated at startup (Worley grooves +
  pores, height in alpha), or `/Textures/SkinMicroNormal.png` if present (tangent space, GL green-up,
  tileable), whiteout-blended into the baked normal (`microNormal` 0.5, `microTiling` 16 repeats per
  UV). `specularIntensityNode` (F0 and F90 scale) = SRMF S / its skin average (`cavity`, only when
  the roughness map is named `*SRMF*`, i.e. Formal M3; the others' "roughness" maps have no S) ×
  micro height / its average (`microCavity` 0.6). Both average to 1 with distance (mips).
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
  storage buffers hold 12 bytes per strand point (unorm16 position + curvature, snorm8
  tangent + width); a shared index buffer for one strand's ribbon (2 vertices per point) keeps
  vertex reuse, so the shader reads point `vertexIndex / 2` of strand `instanceIndex`. The mesh
  matrix dequantises; `setupPosition` assigns `positionPrevious` from the centreline so TRAA motion
  vectors stay right. CPU copies are dropped after upload. WebGL 2 fallback: per-vertex attributes
  (`position` uint16x4, `hairTan` snorm8x4) + a full index buffer.
  The 16 bits after z hold the point's curvature (turn angle per meter at the nearest segment
  joint, sqrt-encoded up to `MAX_CURVATURE` = 8000 rad/m), precomputed in `buildGeometry`. The
  strand parameter t is not stored: the shader derives it from `vertexIndex` (point index / (P − 1)).
* Vertex shader (`positionNode`): camera-facing ribbon in world space, min on-screen width
  0.9 px with coverage = real width / drawn width → alphaHash → TRAA. Same node is reused by the
  shadow pass (ribbons face the light); `maskShadowNode` hashes coverage into the shadow map,
  with the threshold offset by the strand's random value (`.add( rand ).fract()`) so overlapping
  strands add up instead of passing or failing together.
* Facial layers (brows / beard / moustache) use `temporalDither` instead of alphaHash: the
  coverage threshold is interleaved gradient noise + golden-ratio steps per frame + the strand's
  random value. Without the per-strand offset every strand in a pixel shared one threshold, so k
  strands of coverage c covered it with probability ~c instead of 1 − (1 − c)^k and the beard
  thinned out as the camera moved back.
* Shading: custom `LightingModel` (`HairLightingModel`, also used by `HairCards.js`) — Kajiya-Kay
  diffuse with a volume-normal wrap, Marschner-style R / TRT (shifted tangents, per-strand sparkle)
  / TT (back-lit) lobes, env diffuse + spec, AO.
* Specular anti-aliasing: the vertex shader turns the stored curvature into the angle the strand
  turns over `specularAA` pixels (`frameParams.specularAA`, default 8, 0 = off) at its distance,
  and passes its square (clamped to 1) as the `vHairTangentVariance` varying. The R / TRT lobe
  exponent n becomes `n / (1 + n * variance)` (Toksvig-like), so tight curls seen from afar get
  wide, stable highlights instead of sparkle. Hair cards pass no variance (0 = unchanged).
* Render style (`HairStrands.style`, `setStyle()`, panel "Render style", saved as `style` per layer
  in `Settings/Default.json`): `'strands'` (default, everything above) or `'preview'`, a port of
  the Groom-Preview fur demo (`previewHairShading`): opaque ribbons (no alphaHash, no shadow
  casting, `lights = false`) that taper to a fine tip, shaded from one key light, one rim light and
  a hemisphere fill derived from the hair colours, with Beer-Lambert self-shadowing (depth from the
  layer's `density` uniform), follicle AO, R / TRT lobes (with the same specular AA), forward
  scattering and a cylinder profile across the ribbon. `syncPreviewLights` copies the studio's key
  light (shadow caster) and the light most behind the character (rim) into `previewLights` every
  frame, intensities / π; the fill follows the environment intensity. The LOD fade still applies.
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
environment, exposure, tone map, shadow softness, floor shadow, backdrop colours), character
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
the shared Roughness value gives every character the same average skin roughness. The one
per-character value is `skinAlbedoScale` (`{ "<model file>": k }`, 1 when missing): baked "complete"
head maps with AO in them (Chinese F V1, Firefighter M, Pia) use 2, clean MetaHuman albedo exports
(Formal M3) 1. It is only edited in the file; Save keeps it. The screen-space SSS parameters are
saved as `sss` (`width`, `strength`, `falloff`).
Older per-character files (`Settings/<model>.json`) are no longer read. In dev, Save POSTs to
`/__settings` (a small plugin in `vite.config.js`) which writes the file; `GET /__settings?file=`
reads it back fresh (`Settings/` is excluded from the watcher so saving doesn't reload the page). A
static build bundles `Default.json` as it was at build time and saves to `localStorage` instead
(+ **Export** to download it). **Reset** re-applies the startup state.

## UI

`Panel.js` builds everything with a tiny `h()` helper; sections: Model, Character settings
(Save / Reset / Export / Import, also on the Animation tab), Lighting (+ Background
colour), Character (expressions, jaw, turntable), Skin, Eyes, Hair, Eyebrows, Post processing
(+ Image saturation / hue), Performance. Panel controls write straight into shared uniforms
(`skinParams`, `eyeParams`, `hairParams`, `browParams`, `post.uniforms`).
