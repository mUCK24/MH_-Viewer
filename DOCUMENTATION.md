# MetaHuman Character Viewer: team documentation

A browser viewer for MetaHuman characters that aims for Unreal-like quality. It runs on
**three.js r186 with the WebGPU renderer**, and the skin, eyes, hair, cloth and teeth all have
custom shaders written in TSL (three.js's node shading language). Every look setting lives in
**one shared config file**, `Settings/Default.json`, which is applied to every character.

*Updated 24 Nov 2026.*

---

## 0. About this package

This zip has the complete viewer (source, tools, docs, config, animations and strand grooms) but
**no characters**: the character `.glb` files total about 4.4 GB and are shared separately.

* **Adding characters:** copy the character `.glb` files into the (empty) `Models/` folder. Every
  file there appears in the character picker; its name is the file name (`CineFemale02.glb` →
  "CineFemale02"). You can also drag a single `.glb` onto the page.
* **Viking_F:** use the fixed `Viking_F.glb` from the shared set, not the original library export
  (see "Recent changes").
* **Not included:** `node_modules/` (`npm install` or `Start Viewer.bat` recreates it), `dist/`
  (build output) and the git history.
* With no characters in `Models/`, the viewer opens on "Drop a .glb character to begin".

## Recent changes

* **Skin pore detail:** a tiling micro-normal (fine wrinkles and pores) blended into every
  character's skin normal map, plus a pore/cavity mask on the specular. Characters exported with
  an SRMF map (MetaHuman specular / roughness / metal / fuzz) use its specular channel as a
  per-pore specular map. Panel: Skin → *Micro detail*, *Micro tiling*, *Pore specular*,
  *Micro cavity*. A custom tile can be dropped in as `Textures/SkinMicroNormal.png` (RGB = tangent
  normal, A = height); it replaces the built-in procedural one.
* **Screen-space subsurface scattering:** the skin's diffuse light is blurred in screen space
  (separable, per colour channel), so shadow edges on the face turn soft and warm as in Unreal.
  Panel: Skin → *Scatter blur*, *Scatter radius*; config block `sss`.
* **Metal parts on clothes:** cloth materials read a per-texel metalness map (blue channel of the
  metal/roughness texture), so helmets and buckles in a shared clothing atlas can be metal.
* **Fur:** materials named `Fur` are rendered with soft, dithered alpha (resolved by TRAA)
  instead of a hard cut-out, and don't cast shadows on themselves.
* **Characters:** `Models/` is now a flat folder of full-quality characters (no group folders,
  `_Lite` versions left out).
* **Viking_F fixes** (in the `.glb`, made by `scripts/viking_f_fix/fix_viking.py` from the original
  export): metal helmet; coloured, softer fur collar that no longer turns with the head; no more
  black polygons poking through the forearm bracers (a hidden leather layer z-fought the bracer
  plates).

---

## 1. Quick start

**Requirements**

* [Node.js](https://nodejs.org) 18 or newer (LTS recommended).
* A WebGPU browser: **Chrome or Edge** (desktop). The viewer falls back to WebGL 2 elsewhere, at
  lower quality.

**Run it**

* **Windows:** double-click **`Start Viewer.bat`**. The first time, it installs the dependencies.
  It then starts the dev server and opens the viewer in your default browser. Close its window to
  stop the server.
* **Any OS:**
  ```bash
  npm install
  npm run dev        # opens on http://localhost:5173
  ```

**Build a static site:** `npx vite build` writes it to `dist/`. In a static build, Save keeps the
config in the browser's storage; use **Export** to get the file.

**URL options:** `?model=Pia` opens a specific character. In dev, `?debug` adds shader stack traces.

---

## 2. Using the viewer

### Toolbar (bottom)

| Control | What it does |
| --- | --- |
| Full body / Upper / Face | Camera shots (keys `1` `2` `3`) |
| Lit / Clay / Albedo / Normals / Wire | Render modes for checking the assets |
| ⟳ | Turntable (key `T`) |
| 📷 | Screenshot at 2× resolution (key `P`) |
| ⛶ | Fullscreen (key `F`) |

Other keys: `S` opens the Look panel and `A` opens the Animation panel. Drag a `.glb` file onto
the page to view it.

### Settings panel (top-right button)

**Look tab**

| Section | Controls |
| --- | --- |
| **Model** | Character picker, plus loading a local file |
| **Config** | Save / Reset / Export / Import of the shared config (see section 3) |
| **Lighting** | Light preset, light rotation, light strength, environment, exposure, tone mapping, shadow softness, floor shadow, backdrop colours |
| **Character** | Expression presets, jaw open, turntable speed, **camera FOV** |
| **Skin** | Subsurface on/off, scatter blur on/off and scatter radius (screen-space SSS), brightness, contrast, saturation, **roughness**, scatter, normal strength, micro detail, micro tiling, pore specular, micro cavity, softness, back scatter, specular, oily lobe |
| **Eyes** | Iris depth, pupil size, iris and sclera brightness, limbal ring, refraction, iris colour and tint, cornea roughness |
| **Teeth** | Brightness, whiteness, gloss, mouth shadow, gum scatter, tongue brightness, tongue wetness, tongue shadow |
| **Cloth** | Brightness, saturation, roughness, normal strength, fabric threshold, sheen (amount, roughness, tint), softness, fabric and gloss specular |
| **Post processing** | AO / SSGI, contact shadows, bloom, depth of field, sharpen, grain, vignette, image saturation, hue and contrast |
| **Performance** | Quality: Low, Medium, High (default) or Ultra |

**Hair tab**

* **Hair cards** and **Facial hair cards:** colour from the texture or from melanin, tint,
  brightness, specular, shine, jitter, volume, clip and blend layer switches, clip threshold and
  blend coverage.
* **Strand grooms** (hair, eyebrows, beard, moustache): which groom, on/off, melanin, redness,
  colours, tip blend, variation, width, shine, density, distance LOD, follow face.

**Animation tab**

* **Animations:** body clips (retargeted by bone name), plus loading your own `.fbx` / `.glb`.
* **Playback:** play/pause, timeline, speed, crossfade, loop, **Face idle** (automatic blinks,
  eye saccades and breathing).
* **Face animation:** blendshape animations exported from Unreal.

---

## 3. The shared config (`Settings/Default.json`)

* **There is one config for all characters.** Every character loads `Settings/Default.json` when it
  opens, so all characters get the same lighting, exposure, materials, post processing and
  animation settings.
* **Save** (Look tab → Config) overwrites `Settings/Default.json`, whichever character is on screen.
  In the dev server it writes the file to disk.
* **Reset** returns to the built-in defaults; the file stays until you Save again.
  **Export** downloads the file, and **Import** applies a config file (Save to keep it).
* **What stays per character:** only *which* hair groom a character wears, because a groom only
  fits its own head. The groom's colour and other settings come from the config.
* **Skin roughness is the same on every character.** Each character's roughness texture averages
  differently (0.42 to 0.95 across the set), so the viewer evens each one out to the same average
  first. The **Roughness** slider is that average.
* **What still differs between characters:** skin tone and the texture style itself. Some exports
  have shading baked into the skin texture, others have the raw Unreal texture.
* **Partial files work:** any key missing from the file keeps its current value.

### Config reference

Colours are sRGB hex strings. `[r, g, b]` arrays are per-channel values.

| Key | Meaning |
| --- | --- |
| `version` | Format version (currently 2) |
| `quality` | `low`, `medium`, `high` or `ultra` |
| **`lighting`** | |
| `preset` | `unreal`, `studio`, `portrait` (Warm portrait), `rim` (Dramatic rim) or `overcast` (Soft overcast) |
| `rotation` | Light rig rotation around the character, in degrees |
| `lightScale` | Multiplier on every light of the preset |
| `environment` | Strength of the environment (reflections and ambient light) |
| `exposure` | Camera exposure |
| `toneMapping` | `agx`, `aces` or `neutral` (Khronos Neutral keeps albedo colours closest to Unreal) |
| `shadowSoftness` | Key-light shadow blur |
| `floorShadow` | Opacity of the shadow on the floor (0 = none) |
| `backgroundTop`, `backgroundBottom` | Backdrop gradient colours |
| **`character`** | |
| `expression`, `jawOpen` | Expression preset and jaw opening (0–1) |
| `turntableSpeed` | Degrees per second |
| `fov` | Camera field of view in degrees |
| `skinNormalStrength` | Strength of the skin normal map (pores and wrinkles) |
| **`skin`** | |
| `albedoGain` | Skin brightness |
| `contrast` | Skin texture contrast around its own average colour (freckles, pores) |
| `saturation` | Skin colour saturation |
| `roughnessMul` | Skin roughness; the average skin roughness is 0.6 × this value on every character |
| `roughnessBias` | Added to the roughness |
| `specular`, `lobe0`, `lobe1`, `lobeMix` | Highlight strength and Unreal's two-lobe specular (roughness scales and their mix) |
| `wrap`, `scatterTint` | Light bleeding past the shadow line, per channel, and its tint |
| `normalBlur` | Per-channel softening of the normals (red softest), like subsurface scattering |
| `backScatter`, `backScatterColor` | Glow of thin parts (ears, nostrils) lit from behind |
| `enabled` | Subsurface on (1) or off (0) |
| `microNormal`, `microTiling` | Strength of the tiling pore / wrinkle micro-normal, and how many times it repeats across the face UVs |
| `cavity` | Strength of the SRMF per-pore specular map (characters that have one) |
| `microCavity` | Specular darkening in the micro-normal's pores and creases |
| **`sss`** | Screen-space subsurface scattering: `width` (blur radius, 1 = ±3 mm), `strength` and `falloff` per colour channel `[r, g, b]` |
| **`eyes`** | `irisDepth`, `pupilScale`, `irisBrightness`, `scleraBrightness`, `limbus`, `irisConcavity`, `corneaRoughness`, `refraction`, `pupilColor`, `irisColor`, `irisTint` (0 = the texture's colour, 1 = `irisColor`), `irisUVRadius` / `pupilUVRadius` (iris and pupil size in the texture) |
| **`cloth`** | `brightness`, `saturation`, `roughness`, `normalStrength`, `fabricThreshold` (what counts as fabric vs hard parts such as buckles), `sheen`, `sheenRoughness`, `sheenTint`, `softness`, `fabricSpecular`, `glossSpecular` |
| **`teeth`** | `brightness`, `whiteness`, `gloss`, `mouthShadow` (darkness inside the mouth), `scatter` (gums), `tongueBrightness`, `tongueWetness`, `tongueShadow` |
| **`hair`, `brows`, `beard`, `mustache`** | Strand grooms: `enabled`, `melanin` (0 blond to 1 black), `redness`, `color`, `tipColor`, `tipBlend`, `variation`, `widthScale`, `shine`, `density`, `lod`, `followMorphs` (follow face expressions) |
| **`cards.hair`, `cards.facial`** | Hair cards: `colorSource` (0 = texture, 1 = melanin), `melanin`, `redness`, `tint`, `brightness`, `shine`, `specular`, `jitter`, `volume`, `clipLayer` / `blendLayer` (on/off), `clip` (threshold), `coverage` |
| **`post.settings`** | `ao` (`gtao`, `ssgi` or `off`), `contactShadows`, `bloom`, `dof`, `sharpen`, `grain`, `vignette` |
| **`post.uniforms`** | `bloomStrength`, `vignette`, `grain`, `focalLength` (DoF range), `bokehScale`, `sharpness`, `saturation`, `hue`, `contrast` |
| **`animation`** | `clip`: body clip name, or `null` for the rest (A) pose. Also `speed`, `crossfade`, `loop`, `paused`, `faceIdle` (blinks and saccades) and `face.clip` (face animation name, or `null`) |
| `savedAt` | When it was saved |

---

## 4. What's new compared with a plain WebGL viewer

| Area | Plain WebGL / standard glTF materials | This viewer |
| --- | --- | --- |
| **Renderer** | WebGL with stock PBR materials | WebGPU with custom shaders for each material type |
| **Lighting** | A few lights or one HDRI | A photo-studio rig. Soft boxes are rendered into the environment, so they show up as shaped reflections in eyes and skin, with matching shadow-casting lights. There are five presets (one matched to an Unreal reference render), a shadow-catcher floor and a gradient backdrop |
| **Shadows and GI** | Shadow map only | Shadow maps plus screen-space AO or SSGI (indirect light), and contact shadows |
| **Skin** | Plastic-looking PBR | Unreal-style subsurface: screen-space diffusion of the skin's diffuse light, per-channel normal blur, warm wrapped diffuse, two-lobe specular, back-scatter, plus tiling pore detail and per-pore specular |
| **Eyes** | Painted sphere | The cornea refracts onto a recessed iris, with a limbal ring and a wet cornea |
| **Hair** | Alpha-blended cards with sorting artefacts | Real **strand hair** converted from Unreal grooms, plus Unreal-style **two-layer hair cards** (clip + blend) with strand-like shading |
| **Clothes** | One material for the whole outfit | Fabric (sheen, soft light) vs hard parts (glossy) decided per texel, per-texel metal, soft dithered fur |
| **Teeth and tongue** | Fully lit, often look gold or shiny | Mouth cavity occlusion, enamel vs gum shading, wet tongue in the palate's shadow, darkened mouth interior |
| **Image** | No post processing | Temporal AA, bloom, depth of field on the eyes, filmic or neutral tone mapping, sharpen, grain, vignette |
| **Animation** | Body clips only | Body clips retargeted by bone name, Unreal's MetaHuman idle with the face in sync, face blendshape animations, automatic blinks and saccades |
| **Asset fixes** | The export is shown as-is | Load-time fixes: "emissive = albedo" hacks are removed, unlit teeth are fixed, missing normals are generated, helper meshes are hidden |

**Performance (High quality, 1920×1440, median GPU time per frame):** about 6 ms for a face
close-up without strand hair, and about 12 ms with a full strand haircut (35k strands).

---

## 5. Adding content

| Content | Where | Notes |
| --- | --- | --- |
| **Characters** | `Models/*.glb` | They show up automatically (empty in the shared package, see section 0). In dev, the full version of every character in the external library folder is listed too. That folder defaults to `O:/Projects/MH2Web/viewer/public`; set the `CHARACTER_LIBRARY` environment variable to use another one (one character per folder; `*_Lite.glb` is skipped) |
| **Body animations** | `Animations/*.fbx` or `.glb` | Retargeted by bone name (Unreal / MetaHuman skeleton). Export from Unreal with `scripts/ue_export_anim_fbx.py` |
| **Face animations** | `FaceAnimations/*.json` | Blendshape curves exported from Unreal with `scripts/ue_export_face_anim.py`. A face file with the **same name** as a body clip plays in sync with it (e.g. `MetaHuman Idle`) |
| **Strand hair** | `Hair/*.hair` | Converted from Unreal grooms; see `claude/GROOM_PIPELINE.md` |
| **Look** | `Settings/Default.json` | Set it up in the panel and click Save |

**Recommended export settings for best quality:** 4K head textures, a clean albedo (no baked AO or
lighting), and KTX2 textures with Meshopt geometry (see `README.md`).

---

## 6. Project layout

```
Start Viewer.bat            double-click launcher (Windows)
DOCUMENTATION.md            this file
README.md                   technical overview (stack choice, rendering pipeline)
claude/                     detailed hand-over: ARCHITECTURE.md, GROOM_PIPELINE.md, NOTES.md
index.html, src/main.js     page, asset discovery, toolbar, config load/save
src/ui/Panel.js             the settings panel
src/viewer/Viewer.js        renderer, camera, loading, frame loop, quality levels
src/viewer/Studio.js        light presets, environment, backdrop, floor
src/viewer/PostFX.js        post processing
src/viewer/Character.js     loading, animation, expressions, face animation, idle face
src/viewer/Retarget.js      animation retargeting
src/viewer/Settings.js      config capture / apply
src/viewer/materials/       Skin, Eye, Cloth, Teeth shaders + material classification
src/viewer/hair/            strand hair and hair cards
scripts/                    Unreal / groom export tools; viking_f_fix/ (the Viking_F .glb repair)
reports/                    research: realistic real-time skin rendering
Models/                     characters (.glb), not included in the shared package
Animations/ FaceAnimations/ Hair/ Settings/   animations, strand grooms and the config
```

---

## 7. Known limitations

* Strand hair is rigid to the head (no simulation or collision) and can poke through hats.
* Only one scalp groom and one facial groom per character are shown at a time.
* Characters exported with baked "complete" skin textures already contain shading, so they can
  look slightly darker than ones with clean albedo under the same config.
* Characters from the external library folder only appear when running the dev server on a
  machine that has that folder.
